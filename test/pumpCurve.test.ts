import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { PriceService } from '../src/pricing.js';
import { curveStateFrom, decodeCurveAccount, getCurveInfo, getCurveState, PUMP_FUN_PROGRAM, WSOL_MINT } from '../src/pumpCurve.js';
import { TokenInfoService } from '../src/tokenInfo.js';

// Real numbers from the Bou6 case (2026-11-19): a curve priced in PUMP, not SOL. The target paid
// 0.1517 SOL for 3,071,302 tokens (4.94e-8 SOL/token) while the old decoder read 1.376e-6.
const BOU6 = 'Bou6ektoGVHZJehde4iuSWmKPDe3AAw2iHGsYfuQpump';
const PUMP_TOKEN = 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn';
const TARGET_FILL_SOL = 0.151705 / 3071302.4152930006;

/** Build a 166-byte curve account the way the program lays it out. */
function curveAccount(o: { vTok: bigint; vQuote: bigint; rTok: bigint; rQuote: bigint; complete?: boolean; quoteMint?: string | 'zero' | 'none' }): Buffer {
  const d = Buffer.alloc(o.quoteMint === 'none' ? 81 : 166);
  d.writeBigUInt64LE(o.vTok, 8);
  d.writeBigUInt64LE(o.vQuote, 16);
  d.writeBigUInt64LE(o.rTok, 24);
  d.writeBigUInt64LE(o.rQuote, 32);
  d.writeBigUInt64LE(1_000_000_000_000_000n, 40);
  d.writeUInt8(o.complete ? 1 : 0, 48);
  if (o.quoteMint && o.quoteMint !== 'zero' && o.quoteMint !== 'none') new PublicKey(o.quoteMint).toBuffer().copy(d, 83);
  return d;
}

const bou6Account = () =>
  curveAccount({ vTok: 959004561605641n, vQuote: 1319207365824n, rTok: 679104561605641n, rQuote: 140152490767n, quoteMint: PUMP_TOKEN });

function fakeConn(accountData: Buffer) {
  return {
    getAccountInfo: async () => ({ owner: PUMP_FUN_PROGRAM, data: accountData }),
    getParsedAccountInfo: async (k: PublicKey) => ({
      value: { data: { parsed: { info: k.toBase58() === PUMP_TOKEN ? { decimals: 6 } : {} } } },
    }),
  } as any;
}

function mockDex(prices: Record<string, string | null>) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const mint = String(url).split('/').pop()!;
    const p = prices[mint];
    if (!p) return Response.json([]);
    return Response.json([{ baseToken: { address: mint }, quoteToken: { address: 'USDC' }, priceUsd: p, liquidity: { usd: 1e7 } }]);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

test('decode: the quote mint is read from the account, old/short/zero accounts are SOL curves', () => {
  const pump = decodeCurveAccount(bou6Account())!;
  assert.equal(pump.quoteMint, PUMP_TOKEN);
  assert.equal(curveStateFrom(pump, 6)!.quoteIsSol, false);

  const classic = { vTok: 1_072_999_000_000_000n, vQuote: 30_000_000_000n, rTok: 793_100_000_000_000n, rQuote: 0n };
  for (const quoteMint of ['zero', 'none', WSOL_MINT] as const) {
    const raw = decodeCurveAccount(curveAccount({ ...classic, quoteMint }))!;
    assert.equal(raw.quoteMint, WSOL_MINT, `quoteMint=${quoteMint} is SOL`);
  }
  const sol = curveStateFrom(decodeCurveAccount(curveAccount(classic))!, 9)!;
  assert.equal(sol.quoteIsSol, true);
  assert.ok(Math.abs(sol.priceQuote - 30 / 1_072_999_000) < 1e-15, 'classic curve: 30 SOL / 1.073B tokens');
  assert.equal(sol.progressPct, 0);
  assert.equal(decodeCurveAccount(Buffer.alloc(10)), null);
  assert.equal(curveStateFrom(decodeCurveAccount(curveAccount({ ...classic, vTok: 0n }))!, 9), null);
});

test('pricing: a curve priced in PUMP is valued in SOL and matches the target\'s real fill', async () => {
  const restore = mockDex({ So11111111111111111111111111111111111111112: '74.44', [PUMP_TOKEN]: '0.002688' });
  try {
    const conn = fakeConn(bou6Account());
    const q = (await new PriceService(conn, new TokenInfoService(conn)).quote(BOU6))!;
    assert.equal(q.source, 'curve');
    const drift = (q.priceSol / TARGET_FILL_SOL - 1) * 100;
    assert.ok(Math.abs(drift) < 3, `drift vs target fill ${drift.toFixed(1)}% (the old decoder said +2676%)`);
    assert.ok(q.solReserve < 100 && q.solReserve > 20, `virtual reserve in SOL, got ${q.solReserve}`);
  } finally {
    restore();
  }
});

test('token info: curve liquidity and market cap use the quote token, not lamports', async () => {
  const restore = mockDex({ So11111111111111111111111111111111111111112: '74.44', [PUMP_TOKEN]: '0.002688' });
  try {
    const conn = fakeConn(bou6Account());
    const info = await new TokenInfoService(conn).get(BOU6);
    assert.equal(info.onCurve, true);
    // 140,152 PUMP in the curve at $0.002688, doubled: about $753 (the old decoder said $20,866)
    assert.ok(Math.abs(info.liquidityUsd! - 2 * 140152.490767 * 0.002688) < 1, `liquidity ${info.liquidityUsd}`);
    // price 4.97e-8 SOL x 1B supply = about 49.7 SOL = about $3,700 (the old decoder said about $102,000)
    assert.ok(info.marketCapUsd! > 3_600 && info.marketCapUsd! < 3_800, `market cap ${info.marketCapUsd}`);
  } finally {
    restore();
  }
});

test('token info: a quote token that can\'t be priced falls back to DexScreener, never to a guess', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const mint = String(url).split('/').pop()!;
    if (mint === WSOL_MINT) return Response.json([{ baseToken: { address: WSOL_MINT }, priceUsd: '74.44', liquidity: { usd: 1e8 } }]);
    if (mint === BOU6) return Response.json([{ baseToken: { address: BOU6, symbol: 'B6' }, quoteToken: { address: PUMP_TOKEN }, priceUsd: '0.0000037', priceNative: '0.0013', liquidity: { usd: 4200 }, marketCap: 3700 }]);
    return Response.json([]); // the quote token has no pairs
  }) as typeof fetch;
  try {
    const conn = fakeConn(bou6Account());
    const tokens = new TokenInfoService(conn);
    assert.equal(await tokens.quoteTokenInSol(PUMP_TOKEN), null);
    const info = await tokens.get(BOU6);
    assert.equal(info.liquidityUsd, 4200, 'DexScreener figure, not quote lamports x SOL price');
    const q = (await new PriceService(conn, tokens).quote(BOU6))!;
    assert.equal(q.source, 'dex');
    assert.ok(Math.abs(q.priceSol - 0.0000037 / 74.44) < 1e-12, 'priced from USD, not from priceNative (which is in PUMP)');
  } finally {
    globalThis.fetch = real;
  }
});

test('pricing: classic SOL curves are unchanged', async () => {
  const restore = mockDex({ So11111111111111111111111111111111111111112: '74.44' });
  try {
    const conn = fakeConn(curveAccount({ vTok: 1_000_000_000_000_000n, vQuote: 40_000_000_000n, rTok: 720_000_000_000_000n, rQuote: 10_000_000_000n, quoteMint: 'zero' }));
    const tokens = new TokenInfoService(conn);
    const q = (await new PriceService(conn, tokens).quote(BOU6))!;
    assert.equal(q.source, 'curve');
    assert.ok(Math.abs(q.priceSol - 40 / 1e9) < 1e-18);
    assert.equal(q.solReserve, 40);
    const info = await tokens.get(BOU6);
    assert.ok(Math.abs(info.liquidityUsd! - 2 * 10 * 74.44) < 1e-6);
  } finally {
    restore();
  }
});

test('fresh quotes skip every cache: the quote token and SOL prices are re-read', async () => {
  const real = globalThis.fetch;
  const calls: Record<string, number> = {};
  let pumpUsd = '0.002688';
  globalThis.fetch = (async (url: string | URL) => {
    const mint = String(url).split('/').pop()!;
    calls[mint] = (calls[mint] ?? 0) + 1;
    if (mint === WSOL_MINT) return Response.json([{ baseToken: { address: mint }, priceUsd: '74.44', liquidity: { usd: 1e8 } }]);
    if (mint === PUMP_TOKEN) return Response.json([{ baseToken: { address: mint }, priceUsd: pumpUsd, liquidity: { usd: 1e7 } }]);
    return Response.json([]);
  }) as typeof fetch;
  try {
    const conn = fakeConn(bou6Account());
    const tokens = new TokenInfoService(conn);
    const prices = new PriceService(conn, tokens);
    const a = (await prices.quote(BOU6))!;
    assert.equal(calls[PUMP_TOKEN], 1);
    assert.deepEqual(Object.keys(a.quoteAsset ?? {}).sort(), ['mint', 'solPerUnit']);
    assert.equal(a.quoteAsset!.mint, PUMP_TOKEN);

    pumpUsd = '0.001344'; // the quote token halves
    const cached = (await prices.quote(BOU6))!;
    assert.equal(cached.priceSol, a.priceSol, 'inside the 1 s share the old number is returned');
    assert.equal(calls[PUMP_TOKEN], 1);

    const fresh = (await prices.quote(BOU6, { fresh: true }))!;
    assert.equal(calls[PUMP_TOKEN], 2, 'fresh asked again');
    assert.equal(calls[WSOL_MINT], 2, 'and re-read SOL/USD too');
    assert.ok(Math.abs(fresh.priceSol / a.priceSol - 0.5) < 1e-9, 'the halved quote token halves the SOL price');

    // A classic SOL curve carries no quoteAsset
    const sol = fakeConn(curveAccount({ vTok: 1_000_000_000_000_000n, vQuote: 40_000_000_000n, rTok: 720_000_000_000_000n, rQuote: 10_000_000_000n, quoteMint: 'zero' }));
    const q = (await new PriceService(sol, new TokenInfoService(sol)).quote(BOU6))!;
    assert.equal(q.quoteAsset, undefined);
  } finally {
    globalThis.fetch = real;
  }
});

test('curve state: a quote token whose decimals cannot be read gives no curve, not a guessed price', async () => {
  const UNREADABLE_QUOTE = 'DCTYUKJbSzYUpmGx4Wk2fVG9bnu8wFNDPUmvJ9Jgpump';
  const conn: any = {
    getAccountInfo: async () => ({
      owner: PUMP_FUN_PROGRAM,
      data: curveAccount({ vTok: 959004561605641n, vQuote: 1319207365824n, rTok: 679104561605641n, rQuote: 140152490767n, quoteMint: UNREADABLE_QUOTE }),
    }),
    getParsedAccountInfo: async () => {
      throw new Error('rpc down');
    },
  };
  assert.equal(await getCurveState(conn, BOU6), null);
});

test('Mayhem flag: byte 81 of the curve account, kept when the state is null', async () => {
  const base = { vTok: 1000n, vQuote: 30_000_000_000n, rTok: 500n, rQuote: 1_000_000_000n };
  const normal = curveAccount(base);
  assert.equal(decodeCurveAccount(normal)!.mayhem, false);
  const may = curveAccount(base);
  may.writeUInt8(1, 81);
  assert.equal(decodeCurveAccount(may)!.mayhem, true);
  assert.equal(decodeCurveAccount(may)!.quoteMint, WSOL_MINT, 'flag does not disturb the quote mint');
  // Old short account (no flag byte) is not Mayhem.
  assert.equal(decodeCurveAccount(curveAccount({ ...base, quoteMint: 'none' }))!.mayhem, false);
  // Graduated curve with zeroed reserves: no state, but the flag still comes through.
  const grad = curveAccount({ vTok: 0n, vQuote: 0n, rTok: 0n, rQuote: 0n, complete: true });
  grad.writeUInt8(1, 81);
  const info = await getCurveInfo(fakeConn(grad), 'So11111111111111111111111111111111111111112');
  assert.equal(info.state, null);
  assert.equal(info.mayhem, true);
  const none = await getCurveInfo({ getAccountInfo: async () => null } as any, 'So11111111111111111111111111111111111111112');
  assert.deepEqual(none, { state: null, mayhem: false, creator: null });
});
