import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import { holderSummary, rugReasons, solRecipients } from '../src/rugCheck.js';
import { TokenInfoService } from '../src/tokenInfo.js';
import { decodeCurveAccount } from '../src/pumpCurve.js';
import { RiskEngine } from '../src/risk.js';
import { config, FakePrices, FakeTokens, MINT, swap, tempStore } from './helpers.js';

function setupRisk(mode: 'off' | 'log' | 'block') {
  const cfg = config({ limits: { rugCheck: { mode, maxTop10Pct: 35, maxTop1Pct: 12, maxCreatorPct: 5, maxCreatorFundedPct: 5, fundingTxLimit: 50 } } });
  const store = tempStore(10);
  const tokens = new FakeTokens();
  const risk = new RiskEngine(cfg, store, tokens as any, async () => store.getPaperBalance(), new FakePrices() as any);
  return { tokens, risk };
}

const rules = { maxTop10Pct: 35, maxTop1Pct: 12, maxCreatorPct: 5 };

test('rugReasons: each rule fires on its own, 0 turns a rule off, unknown creator is not judged', () => {
  assert.deepEqual(rugReasons({ top10Pct: 30, top1Pct: 10, creatorPct: 4 }, rules), []);
  assert.match(rugReasons({ top10Pct: 40, top1Pct: 10, creatorPct: 4 }, rules).join(), /top-10 wallets hold 40.0%/);
  assert.match(rugReasons({ top10Pct: 30, top1Pct: 15, creatorPct: 4 }, rules).join(), /one wallet holds 15.0%/);
  assert.match(rugReasons({ top10Pct: 30, top1Pct: 10, creatorPct: 6 }, rules).join(), /creator holds 6.0%/);
  assert.deepEqual(rugReasons({ top10Pct: 30, top1Pct: 10, creatorPct: null }, rules), []);
  assert.deepEqual(rugReasons({ top10Pct: 90, top1Pct: 90, creatorPct: 90 }, { maxTop10Pct: 0, maxTop1Pct: 0, maxCreatorPct: 0 }), []);
  assert.equal(holderSummary({ top10Pct: 30, top1Pct: 10, creatorPct: null }), 'top10 30.0%, top1 10.0%, creator ?, creator-funded ?');
});

test('curve decoder reads the creator (bytes 49..81)', () => {
  const creator = Keypair.generate().publicKey;
  const d = Buffer.alloc(166);
  d.writeBigUInt64LE(1000n, 8);
  creator.toBuffer().copy(d, 49);
  assert.equal(decodeCurveAccount(d)!.creator, creator.toBase58());
  assert.equal(decodeCurveAccount(Buffer.alloc(166))!.creator, null);
});

test('holders: pools/curve vaults skipped, top10/top1 of wallets, creator share', async () => {
  const pool = PublicKey.findProgramAddressSync([Buffer.from('x')], new PublicKey(MINT))[0]; // off-curve owner
  const w = Array.from({ length: 12 }, () => Keypair.generate().publicKey);
  const creator = w[11]!;
  // supply 1000: pool 500, w0 100, w1..w10 20 each, w11 (creator) 10
  const rows = [{ owner: pool, amt: 500 }, { owner: w[0]!, amt: 100 }, ...w.slice(1, 11).map((o) => ({ owner: o, amt: 20 })), { owner: creator, amt: 10 }];
  const conn = {
    getTokenLargestAccounts: async () => ({ value: rows.map((r, i) => ({ address: new PublicKey(Buffer.alloc(32, i + 1)), uiAmount: r.amt })) }),
    getTokenSupply: async () => ({ value: { uiAmount: 1000 } }),
    getMultipleParsedAccounts: async () => ({ value: rows.map((r) => ({ data: { parsed: { info: { owner: r.owner.toBase58() } } } })) }),
    getParsedTokenAccountsByOwner: async () => ({ value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmount: 10 } } } } } }] }),
  } as any;
  const h = (await new TokenInfoService(conn).holders(MINT, creator.toBase58()))!;
  assert.equal(h.top1Pct, 10);
  assert.ok(Math.abs(h.top10Pct - (10 + 9 * 2)) < 1e-9); // w0 + nine of the 20s; the pool is not a wallet
  assert.equal(h.creatorPct, 1);
  const noCreator = (await new TokenInfoService(conn).holders(MINT, null))!;
  assert.equal(noCreator.creatorPct, null);
});

test('risk: rug check off / log / block', async () => {
  const off = setupRisk('off');
  assert.equal((await off.risk.checkBuy(swap())).ok, true);
  assert.equal(off.tokens.holderCalls, 0, 'off = no RPC calls');

  const log = setupRisk('log');
  log.tokens.holderStats = { top10Pct: 60, top1Pct: 30, creatorPct: 20 };
  assert.equal((await log.risk.checkBuy(swap())).ok, true, 'log mode never blocks');
  assert.equal(log.tokens.holderCalls, 1);

  const block = setupRisk('block');
  block.tokens.holderStats = { top10Pct: 60, top1Pct: 5, creatorPct: 1 };
  const r = await block.risk.checkBuy(swap());
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /rug check: top-10 wallets hold 60.0%/);
  block.tokens.holderStats = { top10Pct: 20, top1Pct: 5, creatorPct: 1 };
  assert.equal((await block.risk.checkBuy(swap())).ok, true);
  block.tokens.holderStats = null; // unreadable: allowed
  assert.equal((await block.risk.checkBuy(swap())).ok, true);
});

test('risk: sell probe refuses a coin with no sell route or a big round-trip loss', async () => {
  const cfg = config({ limits: { sellProbe: { enabled: true, maxRoundTripLossPct: 12 } } });
  const store = tempStore(10);
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, async () => store.getPaperBalance(), new FakePrices() as any);
  assert.equal((await risk.checkBuy(swap())).ok, true, 'no probe wired: buy allowed');

  let back: { returnedSol: number } | { error: string } = { returnedSol: 0 };
  risk.sellProbe = async (_m, sol) => (back as any).returnedSol !== undefined ? { returnedSol: sol * (back as any).returnedSol } : (back as { error: string });
  back = { returnedSol: 0.97 };
  assert.equal((await risk.checkBuy(swap())).ok, true, '3% round trip is fine');
  back = { returnedSol: 0.8 };
  const bad = await risk.checkBuy(swap());
  assert.equal(bad.ok, false);
  assert.match((bad as { reason: string }).reason, /sell probe: round trip loses 20\.0% \(max 12%\)/);
  back = { error: 'no sell quote (Failed to get quotes)' };
  const none = await risk.checkBuy(swap());
  assert.match((none as { reason: string }).reason, /no sell route: no sell quote/);
  risk.sellProbe = async () => {
    throw new Error('HTTP 400');
  };
  assert.match(((await risk.checkBuy(swap())) as { reason: string }).reason, /no sell route: HTTP 400/);
});

test('solRecipients: SOL sent by the creator (outer and inner, transfer and createAccount); failed txs and others ignored', () => {
  const C = 'Creator1111111111111111111111111111111111111';
  const sys = (type: string, info: object) => ({ program: 'system', parsed: { type, info } });
  const txs = [
    { meta: { err: null, innerInstructions: [{ instructions: [sys('transfer', { source: C, destination: 'B' })] }] }, transaction: { message: { instructions: [sys('transfer', { source: C, destination: 'A' })] } } },
    { meta: { err: null }, transaction: { message: { instructions: [sys('createAccount', { source: C, newAccount: 'D' }), sys('transfer', { source: 'X', destination: 'E' })] } } },
    { meta: { err: { InstructionError: [0, 'x'] } }, transaction: { message: { instructions: [sys('transfer', { source: C, destination: 'F' })] } } },
    { meta: { err: null }, transaction: { message: { instructions: [{ program: 'spl-token', parsed: { type: 'transfer', info: { source: C, destination: 'G' } } }, sys('transfer', { source: C, destination: C })] } } },
    null,
  ];
  assert.deepEqual([...solRecipients(txs, C)].sort(), ['A', 'B', 'D']);
});

test('rugReasons: creator-funded wallets rule', () => {
  const r = { ...rules, maxCreatorFundedPct: 5 };
  assert.deepEqual(rugReasons({ top10Pct: 20, top1Pct: 5, creatorPct: 0, creatorFundedPct: 4, creatorFundedWallets: 2 }, r), []);
  assert.match(rugReasons({ top10Pct: 20, top1Pct: 5, creatorPct: 0, creatorFundedPct: 8, creatorFundedWallets: 3 }, r).join(), /^3 wallet.s. funded by the creator hold 8.0%/);
  assert.deepEqual(rugReasons({ top10Pct: 20, top1Pct: 5, creatorPct: 0, creatorFundedPct: null }, r), [], 'unknown = not judged');
  assert.deepEqual(rugReasons({ top10Pct: 20, top1Pct: 5, creatorPct: 0, creatorFundedPct: 50 }, rules), [], 'rule off when max missing');
});

test('holders: share of top wallets the creator funded (creator itself excluded), cached per creator', async () => {
  const w = Array.from({ length: 4 }, () => Keypair.generate().publicKey.toBase58());
  const creator = w[3]!;
  const amounts = [400, 60, 30, 10]; // supply 1000
  let sigCalls = 0;
  const conn = {
    getTokenLargestAccounts: async () => ({ value: amounts.map((a, i) => ({ address: new PublicKey(Buffer.alloc(32, i + 1)), uiAmount: a })) }),
    getTokenSupply: async () => ({ value: { uiAmount: 1000 } }),
    getMultipleParsedAccounts: async () => ({ value: w.map((o) => ({ data: { parsed: { info: { owner: o } } } })) }),
    getParsedTokenAccountsByOwner: async () => ({ value: [] }),
    getSignaturesForAddress: async () => (sigCalls++, [{ signature: 's1', err: null }, { signature: 's2', err: { x: 1 } }]),
    getParsedTransactions: async (sigs: string[]) => {
      assert.deepEqual(sigs, ['s1'], 'failed signatures are not fetched');
      const t = (d: string) => ({ program: 'system', parsed: { type: 'transfer', info: { source: creator, destination: d } } });
      return [{ meta: { err: null }, transaction: { message: { instructions: [t(w[1]!), t(w[2]!), t(creator)] } } }];
    },
  } as any;
  const svc = new TokenInfoService(conn);
  const h = (await svc.holders(MINT, creator, 50))!;
  assert.equal(h.creatorFundedWallets, 2);
  assert.ok(Math.abs(h.creatorFundedPct! - 9) < 1e-9); // 60 + 30 of 1000
  assert.equal((await svc.holders(MINT, creator, 0))!.creatorFundedPct, null, 'limit 0 = not read');
  await svc.holders(MINT, creator, 50);
  assert.equal(sigCalls, 1, 'creator history cached');
});

test('creatorFunded: falls back to one-by-one reads when the RPC refuses batches', async () => {
  const creator = Keypair.generate().publicKey.toBase58();
  let single = 0;
  const conn = {
    getSignaturesForAddress: async () => [{ signature: 'a', err: null }, { signature: 'b', err: null }],
    getParsedTransactions: async () => {
      throw new TypeError('unsafeRes.map is not a function');
    },
    getParsedTransaction: async (sig: string) => {
      single++;
      return { meta: { err: null }, transaction: { message: { instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source: creator, destination: `W${sig}` } } }] } } };
    },
  } as any;
  const set = await new TokenInfoService(conn).creatorFunded(creator, 50);
  assert.equal(single, 2);
  assert.deepEqual([...set].sort(), ['Wa', 'Wb']);
});

test('risk: slow checks re-read the price, and a stale signal is refused', async () => {
  const cfg = config({ limits: { maxPriceDriftPercent: 10, maxSignalAgeMs: 8000, rugCheck: { mode: 'log', maxTop10Pct: 35, maxTop1Pct: 12, maxCreatorPct: 5, maxCreatorFundedPct: 5, fundingTxLimit: 50 } } });
  const store = tempStore(10);
  const tokens = new FakeTokens();
  const prices = new FakePrices();
  const risk = new RiskEngine(cfg, store, tokens as any, async () => store.getPaperBalance(), prices as any);
  const now = () => Math.floor(Date.now() / 1000);
  const s0 = swap({ blockTime: now() });
  assert.equal((await risk.checkBuy({ ...s0, priceSol: prices.price })).ok, true);
  const old = await risk.checkBuy({ ...s0, priceSol: prices.price, blockTime: now() - 20 });
  assert.equal(old.ok, false);
  assert.match((old as { reason: string }).reason, /too slow/);
  // Slow holder read while the price runs 50%: refused on the re-check.
  const orig = tokens.holders.bind(tokens);
  tokens.holders = async (...a: Parameters<typeof orig>) => {
    await new Promise((r) => setTimeout(r, 1600));
    prices.price *= 1.5;
    return orig(...a);
  };
  const r = await risk.checkBuy({ ...s0, priceSol: prices.price, blockTime: now() });
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /price ran to 50%/);
});

test('risk: holder reads run in parallel with the price check, and a refused price still stops the buy', async () => {
  const cfg = config({ limits: { maxPriceDriftPercent: 10, rugCheck: { mode: 'block', maxTop10Pct: 35, maxTop1Pct: 12, maxCreatorPct: 5, maxCreatorFundedPct: 5, fundingTxLimit: 50 } } });
  const store = tempStore(10);
  const tokens = new FakeTokens();
  const prices = new FakePrices();
  const risk = new RiskEngine(cfg, store, tokens as any, async () => store.getPaperBalance(), prices as any);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const origH = tokens.holders.bind(tokens);
  let holderCalls = 0;
  tokens.holders = async (...a: Parameters<typeof origH>) => {
    holderCalls++;
    await wait(400);
    return origH(...a);
  };
  const origQ = prices.quote.bind(prices);
  prices.quote = async (...a: Parameters<typeof origQ>) => {
    await wait(400);
    return origQ(...a);
  };
  const t0 = Date.now();
  assert.equal((await risk.checkBuy(swap({ priceSol: prices.price }))).ok, true);
  assert.ok(Date.now() - t0 < 750, `checks took ${Date.now() - t0} ms, expected the two 400 ms reads to overlap`);
  const r = await risk.checkBuy(swap({ priceSol: prices.price / 2 }));
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /price already/);
  assert.equal(holderCalls, 2, 'holder reads started before the price verdict');
});
