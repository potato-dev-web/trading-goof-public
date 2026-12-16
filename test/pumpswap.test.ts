import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PublicKey } from '@solana/web3.js';
import { PriceService } from '../src/pricing.js';
import { WSOL_MINT } from '../src/pumpCurve.js';
import { TokenInfoService } from '../src/tokenInfo.js';

// The A9H9 / MUFFINS case (2026-11-19). The bot stopped that position out at "-61%" on a DexScreener number while
// the pool, read on-chain, was about 6% under our entry. chainQuote() is the independent on-chain second opinion.
const MUFFINS = 'A9H9vp1X6URdmzmHYn7KoySsytWBrucmWJnXPa2zEEpK';
const TTWO = 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo'; // tokenized Take-Two stock, the pool's quote token
const POOL = 'CG7MBukX8RWgPZrQvDuY2tLvfrsB9SrZ5w13UjX8JCN7';

type Vaults = Record<string, number | 'throw' | 'none'>;

function poolSetup(opts: { vaults: Vaults; staleUsd?: string; dexId?: string; ttwoUsd?: string | null }) {
  const stats = { dexCalls: {} as Record<string, number>, vaultCalls: 0 };
  const vaults = opts.vaults;
  const conn: any = {
    getAccountInfo: async () => null,
    getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: {} } } } }),
    getParsedTokenAccountsByOwner: async (_owner: PublicKey, f: { mint: PublicKey }) => {
      stats.vaultCalls++;
      const v = vaults[f.mint.toBase58()];
      if (v === 'throw') throw new Error('rpc down');
      if (v === undefined || v === 'none') return { value: [] };
      return { value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmountString: String(v) } } } } } }] };
    },
  };
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const mint = String(url).split('/').pop()!;
    stats.dexCalls[mint] = (stats.dexCalls[mint] ?? 0) + 1;
    if (mint === WSOL_MINT) return Response.json([{ baseToken: { address: mint }, priceUsd: '74.37', liquidity: { usd: 1e8 } }]);
    if (mint === TTWO) {
      if (opts.ttwoUsd === null) return Response.json([]);
      return Response.json([{ baseToken: { address: mint }, priceUsd: opts.ttwoUsd ?? '219.29', liquidity: { usd: 6e5 } }]);
    }
    if (mint === MUFFINS) {
      // DexScreener's number is a stale one: 2.4x under where the pool actually is
      return Response.json([
        {
          dexId: opts.dexId ?? 'pumpswap',
          pairAddress: POOL,
          baseToken: { address: MUFFINS },
          quoteToken: { address: TTWO, symbol: 'TTWO' },
          priceNative: '8.7e-8',
          priceUsd: opts.staleUsd ?? '1.93e-5',
          liquidity: { usd: 13000 },
        },
      ]);
    }
    return Response.json([]);
  }) as typeof fetch;
  return { conn, stats, restore: () => void (globalThis.fetch = real) };
}

const TTWO_SOL = 219.29 / 74.37;
const STALE_DEX_SOL = 1.93e-5 / 74.37; // what the DexScreener USD path reports
const fresh = (s: ReturnType<typeof poolSetup>) => new PriceService(s.conn, new TokenInfoService(s.conn));

test('chainQuote: a PumpSwap pool is priced from its vaults, while the main quote still comes from the feed', async () => {
  // Vaults a moment after the stop: 20.85 TTWO and 100M tokens = 2.085e-7 TTWO per token
  const s = poolSetup({ vaults: { [MUFFINS]: 100_000_000, [TTWO]: 20.85 } });
  try {
    const prices = fresh(s);
    const chain = (await prices.chainQuote(MUFFINS))!;
    const onchain = (20.85 / 100_000_000) * TTWO_SOL;
    assert.ok(Math.abs(chain.priceSol / onchain - 1) < 1e-9, `got ${chain.priceSol}, expected ${onchain}`);
    assert.equal(chain.quoteAsset?.mint, TTWO);
    assert.ok(Math.abs(chain.solReserve - 20.85 * TTWO_SOL) < 1e-9);
    assert.equal(chain.tokenReserve, 100_000_000);

    const feed = (await prices.quote(MUFFINS))!;
    assert.ok(Math.abs(feed.priceSol / STALE_DEX_SOL - 1) < 1e-9, 'the main quote is unchanged: DexScreener');

    // What the stop saw, against our recorded entry of 6.648e-7 SOL per token
    const entry = 6.648e-7;
    const feedPct = (feed.priceSol / entry - 1) * 100;
    const chainPct = (chain.priceSol / entry - 1) * 100;
    assert.ok(feedPct < -55, `the feed said ${feedPct.toFixed(0)}%`);
    assert.ok(chainPct > -10 && chainPct < 0, `the pool said ${chainPct.toFixed(0)}%`);
  } finally {
    s.restore();
  }
});

test('chainQuote: the pool address is remembered, repeat reads skip the DexScreener lookup', async () => {
  const s = poolSetup({ vaults: { [MUFFINS]: 100_000_000, [TTWO]: 20.85 } });
  try {
    const prices = fresh(s);
    await prices.chainQuote(MUFFINS);
    assert.equal(s.stats.dexCalls[MUFFINS], 1);
    const before = s.stats.vaultCalls;
    assert.ok((await prices.chainQuote(MUFFINS))!.priceSol > 0);
    assert.equal(s.stats.dexCalls[MUFFINS], 1, 'no second lookup for the pair');
    assert.ok(s.stats.vaultCalls > before, 'the vaults were read again');
  } finally {
    s.restore();
  }
});

test('chainQuote: null whenever any piece is missing, and a dead pool is looked up again', async () => {
  // vault reads fail
  let s = poolSetup({ vaults: { [MUFFINS]: 'throw', [TTWO]: 'throw' } });
  try {
    assert.equal(await fresh(s).chainQuote(MUFFINS), null);
  } finally {
    s.restore();
  }
  // the quote token cannot be priced
  s = poolSetup({ vaults: { [MUFFINS]: 100_000_000, [TTWO]: 20.85 }, ttwoUsd: null });
  try {
    assert.equal(await fresh(s).chainQuote(MUFFINS), null);
  } finally {
    s.restore();
  }
  // a known pool that goes empty: null now, forgotten, looked up again next time
  const vaults: Vaults = { [MUFFINS]: 100_000_000, [TTWO]: 20.85 };
  s = poolSetup({ vaults });
  try {
    const prices = fresh(s);
    assert.ok(await prices.chainQuote(MUFFINS));
    vaults[MUFFINS] = 'none';
    assert.equal(await prices.chainQuote(MUFFINS), null);
    assert.equal(s.stats.dexCalls[MUFFINS], 2, 'the pool was looked up again after it failed');
  } finally {
    s.restore();
  }
});

test('chainQuote: only PumpSwap pools are read, any other DEX gives null without touching the chain', async () => {
  const s = poolSetup({ vaults: { [MUFFINS]: 100_000_000, [TTWO]: 20.85 }, dexId: 'raydium' });
  try {
    assert.equal(await fresh(s).chainQuote(MUFFINS), null);
    assert.equal(s.stats.vaultCalls, 0);
  } finally {
    s.restore();
  }
});

test('chainQuote: a pool quoted in wSOL needs no conversion and carries no quoteAsset', async () => {
  const real = globalThis.fetch;
  const conn: any = {
    getAccountInfo: async () => null,
    getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: {} } } } }),
    getParsedTokenAccountsByOwner: async (_o: PublicKey, f: { mint: PublicKey }) => ({
      value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmountString: f.mint.toBase58() === WSOL_MINT ? '80' : '4000000000' } } } } } }],
    }),
  };
  globalThis.fetch = (async (url: string | URL) => {
    const mint = String(url).split('/').pop()!;
    if (mint === WSOL_MINT) return Response.json([{ baseToken: { address: mint }, priceUsd: '74.37', liquidity: { usd: 1e8 } }]);
    return Response.json([
      { dexId: 'pumpswap', pairAddress: POOL, baseToken: { address: MUFFINS }, quoteToken: { address: WSOL_MINT }, priceNative: '1', priceUsd: '1', liquidity: { usd: 12000 } },
    ]);
  }) as typeof fetch;
  try {
    const q = (await new PriceService(conn, new TokenInfoService(conn)).chainQuote(MUFFINS))!;
    assert.ok(Math.abs(q.priceSol - 80 / 4_000_000_000) < 1e-18);
    assert.equal(q.solReserve, 80);
    assert.equal(q.quoteAsset, undefined);
  } finally {
    globalThis.fetch = real;
  }
});
