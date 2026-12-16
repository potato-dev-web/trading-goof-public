import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { crossCheck, dipbuyDefaults, loadConfig, type Config, type DipbuyConfig } from '../src/config.js';
import { Copier } from '../src/copier.js';
import { dipExit, lowStopPrice, retraceTarget } from '../src/dipExits.js';
import { DipStore } from '../src/dipStore.js';
import { DipExitProfile, DipStrategy, DIPBUY_WALLET } from '../src/dipStrategy.js';
import { evalEntry, insiderReject, parseOhlcv, scoreEntry, universeReject, type Candle, type EntryInput, type PairSnap } from '../src/dipbuy.js';
import { DipFeed } from '../src/dipFeed.js';
import { PaperExecutor } from '../src/executor.js';
import type { HolderSnap } from '../src/momentum.js';
import { PositionMonitor } from '../src/monitor.js';
import { RateLimiter } from '../src/rateLimit.js';
import { RiskEngine } from '../src/risk.js';
import { Store } from '../src/store.js';
import { config, FakeNotifier, FakePrices, FakeTokens, MINT, MINT2, swap, tempStore } from './helpers.js';

// ---------- fixtures (no network) ----------

const NOW = 1_800_000_000_000;
const D: DipbuyConfig = dipbuyDefaults({ enabled: true });

/**
 * A textbook dip: flat at 0.95, a high of 1.0 two hours ago, a steady slide to 0.70 (no big candle), then a bounce to 0.74.
 * 72 five-minute candles (6 h) and 30 one-minute candles; the lowest low is about 0.6993.
 */
function candles5(): Candle[] {
  const close = (i: number) => (i < 48 ? 0.95 : i === 48 ? 0.98 : i <= 66 ? 0.98 - (i - 48) * (0.28 / 18) : 0.7 + (i - 66) * 0.008);
  const out: Candle[] = [];
  for (let i = 0; i < 72; i++) {
    const o = i === 0 ? close(0) : close(i - 1);
    const c = close(i);
    out.push({ t: NOW - (72 - i) * 300_000, o, h: i === 48 ? 1.0 : Math.max(o, c) * 1.002, l: Math.min(o, c) * 0.998, c, v: 100 });
  }
  return out;
}
function candles1(): Candle[] {
  const close = (k: number) => (k <= 10 ? 0.715 - 0.0015 * k : 0.7 + (k - 10) * (0.04 / 19));
  const out: Candle[] = [];
  for (let k = 0; k < 30; k++) {
    const o = k === 0 ? 0.716 : close(k - 1);
    const c = close(k);
    out.push({ t: NOW - (30 - k) * 60_000, o, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * 0.999, c, v: 10 });
  }
  return out;
}
const HIGH_TS = NOW - 120 * 60_000 + 150_000; // middle of the candle that made the high

function input(over: Partial<EntryInput> = {}): EntryInput {
  return {
    now: NOW, price: 0.74, liqUsd: 95_000, buysM5: 60, sellsM5: 40, volM5: 5000,
    c5: candles5(), c1: candles1(), liq: [{ ts: HIGH_TS + 60_000, liqUsd: 100_000 }],
    ...over,
  };
}
const reject = (over: Partial<EntryInput>, cfg: DipbuyConfig = D) => {
  const r = evalEntry(input(over), cfg);
  assert.equal(r.ok, false, 'should be rejected');
  return r as Extract<ReturnType<typeof evalEntry>, { ok: false }>;
};

// ---------- A-D ----------

test('a textbook dip passes A-D and reports its numbers', () => {
  const r = evalEntry(input(), D);
  assert.ok(r.ok, r.ok ? '' : r.reason);
  if (!r.ok) return;
  assert.ok(Math.abs(r.f.dipPct - 26) < 0.5, `dip ${r.f.dipPct}`);
  assert.ok(r.f.bouncePct > 5 && r.f.bouncePct < 6.5, `bounce ${r.f.bouncePct}`);
  assert.ok(Math.abs(r.f.recentHigh - 1.0) < 1e-9);
  assert.ok(Math.abs(r.f.localLow - 0.6993) < 0.002, `low ${r.f.localLow}`);
  assert.equal(r.f.highTs, HIGH_TS);
  assert.ok(r.f.liqRetentionPct > 94);
});

test('A: dip too small, dip so big it is a dump, high too old', () => {
  assert.match(reject({ price: 0.85 }).reason, /dip .* below 20%/);
  const dump = reject({ price: 0.5 });
  assert.equal(dump.stage, 'A');
  assert.match(dump.reason, /dump, not a dip/);
  assert.match(reject({}, { ...D, maxHighAgeMin: 60 }).reason, /high is 118 min old/);
});

test('A: minHighAgeMin rejects a dip whose high is too young; 0 = off', () => {
  assert.equal(D.minHighAgeMin, 0, 'default off');
  const r = reject({}, { ...D, minHighAgeMin: 120 }); // the textbook high is 118 min old
  assert.equal(r.stage, 'A');
  assert.match(r.reason, /high is only 118 min old \(min 120\)/);
  assert.ok(evalEntry(input(), { ...D, minHighAgeMin: 110 }).ok, 'old enough passes');
});

test('B: the cliff rule rejects a pullback that was really one dump candle', () => {
  const c5 = candles5();
  c5[55] = { ...c5[55]!, o: 0.9, c: 0.7, l: 0.69 }; // -22% in one candle
  const r = reject({ c5 });
  assert.equal(r.stage, 'B');
  assert.match(r.reason, /fell 22\.2%/);
  // 19% is allowed
  const ok5 = candles5();
  ok5[55] = { ...ok5[55]!, o: 0.9, c: 0.729 };
  assert.ok(evalEntry(input({ c5: ok5 }), D).ok);
});

test('C: liquidity pulled (below 80% of its level at the high) is a hard reject; no history is a reject too', () => {
  const r = reject({ liqUsd: 70_000 });
  assert.equal(r.stage, 'C');
  assert.match(r.reason, /70% of its level/);
  assert.equal(evalEntry(input({ liqUsd: 80_000 }), D).ok, true, 'exactly 80% is fine');
  const none = reject({ liq: [] });
  assert.equal(none.stage, 'C');
  assert.match(none.reason, /no liquidity sample near the high/);
  assert.match(reject({ liq: [{ ts: HIGH_TS - 3_600_000, liqUsd: 100_000 }] }).reason, /no liquidity sample/); // sample is an hour from the high
});

test('D: falling knife (a new low in the last 3 candles)', () => {
  const c1 = candles1();
  c1[28] = { ...c1[28]!, l: 0.69 };
  const r = reject({ c1 });
  assert.equal(r.stage, 'D');
  assert.match(r.reason, /falling knife/);
  // The same low four candles ago is not a knife.
  const older = candles1();
  older[25] = { ...older[25]!, l: 0.699 };
  older[10] = { ...older[10]!, l: 0.7 };
  assert.ok(evalEntry(input({ c1: older }), D).ok);
});

test('D: chasing (bounce above 10%), not bounced yet, sellers ahead, no volume', () => {
  assert.match(reject({ price: 0.79 }).reason, /chasing/);
  assert.match(reject({ price: 0.71 }).reason, /above the low \(min 3%\)|only .* above the low/);
  assert.match(reject({ buysM5: 30, sellsM5: 40 }).reason, /buys 30 below sells 40/);
  assert.match(reject({ volM5: 0 }).reason, /no 5 min volume/);
});

test('universe filter names the failing floor', () => {
  const s: PairSnap = { mint: MINT, pair: 'P', symbol: 'X', priceSol: 1, priceUsd: 1, mcUsd: 800_000, liqUsd: 95_000, vol24: 400_000, vol1h: 40_000, volM5: 1, buysM5: 1, sellsM5: 1, h1: 0, h6: 0, createdMs: 0 };
  assert.equal(universeReject(s, 600, D), null);
  assert.match(universeReject(s, 100, D)!, /min since graduation/);
  assert.match(universeReject(s, 80 * 60, D)!, /more than 72 h ago/);
  assert.match(universeReject({ ...s, mcUsd: 400_000 }, 600, D)!, /market cap/);
  assert.match(universeReject({ ...s, liqUsd: 60_000 }, 600, D)!, /liquidity 60000 below/);
  assert.match(universeReject({ ...s, mcUsd: 2_000_000 }, 600, D)!, /of market cap/); // 95K is 4.75% of 2M
  assert.match(universeReject({ ...s, vol24: 100_000 }, 600, D)!, /24 h volume/);
  assert.match(universeReject({ ...s, vol1h: 5_000 }, 600, D)!, /1 h volume/);
});

test('OHLCV parsing: newest-first lists become ascending candles, junk rows are dropped', () => {
  const out = parseOhlcv([[200, 1, 2, 0.5, 1.5, 9], [100, 1, 1.2, 0.9, 1.1, 3], ['x'], [300, 0, 0, 0, 0, 0]]);
  assert.deepEqual(out.map((c) => c.t), [100_000, 200_000]);
});

// ---------- E: insiders ----------

const snap = (creatorPct: number, top: [string, number][]): HolderSnap => ({ creator: 'CREATOR', creatorPct, top: top.map(([owner, pct]) => ({ owner, pct })) });

test('E: creator or a top-5 holder cutting its bag by 30%+ rejects; smaller cuts pass', () => {
  const base = snap(3, [['A', 6], ['B', 4], ['C', 3], ['D', 2], ['E', 1.5], ['F', 1]]);
  assert.match(insiderReject(base, snap(1.5, [['A', 6], ['B', 4]]), D)!, /creator 3\.0% -> 1\.5%/);
  assert.match(insiderReject(base, snap(3, [['A', 3.5], ['B', 4], ['C', 3], ['D', 2], ['E', 1.5]]), D)!, /top holder .* 6\.0% -> 3\.5%/);
  assert.equal(insiderReject(base, snap(2.5, [['A', 5], ['B', 3.5], ['C', 3], ['D', 2], ['E', 1.5]]), D), null, 'cuts under 30% pass');
  // The 6th holder is outside the top 5: its sale does not count.
  assert.equal(insiderReject(base, snap(3, [['A', 6], ['B', 4], ['C', 3], ['D', 2], ['E', 1.5]]), D), null);
  // A holder that left the top list entirely counts as having sold everything.
  assert.match(insiderReject(base, snap(3, [['B', 4], ['C', 3], ['D', 2], ['E', 1.5]]), D)!, /top holder .* 6\.0% -> 0\.0%/);
});

test('score: a clean textbook dip scores high, a marginal one lands under minScore', () => {
  const r = evalEntry(input(), D);
  assert.ok(r.ok);
  if (!r.ok) return;
  const good = scoreEntry(r.f, true);
  assert.ok(good.score >= D.minScore, `score ${good.score}`);
  const marginal = scoreEntry({ ...r.f, dipPct: 44, bouncePct: 9, maxCandleDropPct: 15, liqRetentionPct: 82, liqUsd: 80_000, buySellRatio: 1 }, false);
  assert.ok(marginal.score < D.minScore, `score ${marginal.score}`);
});

// ---------- strategy flow (fake feed, no network) ----------

interface Harness {
  strategy: DipStrategy;
  store: DipStore;
  buys: { signature: string; priceSol: number }[];
  exits: string[];
  holdersCalls: number;
  setHolders: (fn: (n: number) => HolderSnap | null) => void;
  snapNow: PairSnap;
  c1: Candle[];
}

function tmpDb(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dip-test-')), 'd.db');
}

function harness(over: { cfg?: Partial<DipbuyConfig>; withBaseline?: boolean } = {}): Harness {
  const cfg = dipbuyDefaults({ enabled: true, confirmWaitSec: 0, ...over.cfg });
  const store = new DipStore(tmpDb());
  store.addWatch({ mint: MINT, symbol: 'DIP', pair: 'PAIR', creator: 'CREATOR', gradTs: NOW - 10 * 3_600_000 }, NOW - 5 * 3_600_000);
  store.touchWatch(MINT, 'last_snapshot_ts', NOW); // no baseline round during the test
  // price / liquidity history: the high two hours ago with $100K liquidity, now lower
  store.addSample(MINT, { ts: HIGH_TS, priceUsd: 1, priceSol: 1.0, liqUsd: 100_000, mcUsd: 900_000, buysM5: 10, sellsM5: 10 });
  if (over.withBaseline !== false) store.addHolderSnap(MINT, HIGH_TS - 600_000, JSON.stringify(snap(3, [['A', 6], ['B', 4], ['C', 3], ['D', 2], ['E', 1.5]])));
  const h = {
    buys: [] as { signature: string; priceSol: number }[], exits: [] as string[], holdersCalls: 0, c1: candles1(),
    snapNow: { mint: MINT, pair: 'PAIR', symbol: 'DIP', priceSol: 0.74, priceUsd: 0.74, mcUsd: 800_000, liqUsd: 95_000, vol24: 400_000, vol1h: 40_000, volM5: 5000, buysM5: 60, sellsM5: 40, h1: -8, h6: -20, createdMs: NOW - 10 * 3_600_000 } as PairSnap,
  } as Harness;
  let holders: (n: number) => HolderSnap | null = () => snap(3, [['A', 6], ['B', 4], ['C', 3], ['D', 2], ['E', 1.5]]);
  h.setHolders = (fn) => (holders = fn);
  h.store = store;
  h.strategy = new DipStrategy({
    cfg, store,
    feed: { pairsFor: async () => new Map([[MINT, h.snapNow]]), ohlcv: async (_p, kind) => (kind === '5m' ? candles5() : h.c1) },
    discover: async () => [],
    verify: async () => ({ creator: 'CREATOR', complete: true, mayhem: false }),
    holders: async () => holders(++h.holdersCalls),
    held: () => new Set(),
    onCooldown: () => false,
    buy: (swap) => h.buys.push({ signature: swap.signature, priceSol: swap.priceSol }),
    exit: (_m, r) => h.exits.push(r),
    prices: async () => new Map(),
    rpcCalls: () => 0,
    rug: null,
    positions: () => [],
    now: () => NOW,
    sleep: async () => {},
  });
  return h;
}
const signalOf = (h: Harness) => h.store.getSignal(1)!;

test('strategy: a clean dip is shadow-logged, passes E and F and queues exactly one buy', async () => {
  const h = harness();
  // Our own samples show the dip: make the poll shortlist it.
  await h.strategy.watchTick();
  assert.equal(h.buys.length, 1, h.strategy.summary());
  assert.match(h.buys[0]!.signature, new RegExp(`^signal:${DIPBUY_WALLET}:${MINT}:`));
  assert.equal(h.buys[0]!.priceSol, 0.74);
  const s = signalOf(h);
  assert.equal(s.status, 'queued');
  assert.ok(s.score! >= 70);
  assert.ok(Math.abs(s.dip_pct - 26) < 0.5);
  assert.equal(s.mint, MINT);
});

test('strategy: unreadable holders reject the signal (stricter than momentum on purpose)', async () => {
  const h = harness();
  h.setHolders(() => null);
  await h.strategy.watchTick();
  assert.equal(h.buys.length, 0);
  assert.equal(signalOf(h).status, 'rejected');
  assert.equal(signalOf(h).reason, 'holders unreadable');
});

test('strategy: no holder baseline from before the high is a reject', async () => {
  const h = harness({ withBaseline: false });
  await h.strategy.watchTick();
  assert.equal(h.buys.length, 0);
  assert.match(signalOf(h).reason!, /no holder baseline/);
});

test('strategy: insiders selling during the dip reject the signal and say who', async () => {
  const h = harness();
  h.setHolders(() => snap(3, [['A', 3.5], ['B', 4], ['C', 3], ['D', 2], ['E', 1.5]]));
  await h.strategy.watchTick();
  assert.equal(h.buys.length, 0);
  assert.match(signalOf(h).reason!, /insider selling: top holder/);
});

test('strategy: the rug check (block mode) rejects a coin held by a few wallets', async () => {
  const h = harness();
  (h.strategy as any).d.rug = { maxTop10Pct: 35, maxTop1Pct: 12, maxCreatorPct: 5 };
  h.setHolders(() => snap(3, [['A', 14], ['B', 4], ['C', 3], ['D', 2], ['E', 1.5]]));
  // keep the baseline equal so only the concentration rule fires
  h.store.addHolderSnap(MINT, HIGH_TS - 300_000, JSON.stringify(snap(3, [['A', 14], ['B', 4], ['C', 3], ['D', 2], ['E', 1.5]])));
  await h.strategy.watchTick();
  assert.equal(h.buys.length, 0);
  assert.match(signalOf(h).reason!, /rug check: one wallet holds 14\.0%/);
});

test('strategy: the confirmation poll must still pass (a new low during the wait rejects)', async () => {
  const h = harness({ cfg: { confirmWaitSec: 20 } });
  (h.strategy as any).d.sleep = async () => {
    h.c1 = candles1();
    h.c1[28] = { ...h.c1[28]!, l: 0.69 }; // the market fell again while we waited
  };
  await h.strategy.watchTick();
  assert.equal(h.buys.length, 0);
  assert.match(signalOf(h).reason!, /confirmation failed: D: new low/);
});

test('strategy: one entry per dip event, however many times the coin is polled', async () => {
  const h = harness();
  await h.strategy.watchTick();
  assert.equal(h.buys.length, 1);
  h.store.touchWatch(MINT, 'last_ohlcv_ts', 0);
  await h.strategy.watchTick();
  h.store.touchWatch(MINT, 'last_ohlcv_ts', 0);
  await h.strategy.watchTick();
  assert.equal(h.buys.length, 1, 'the same dip never signals twice');
  assert.equal(h.store.hasSignalForDip(MINT, HIGH_TS), true);
});

test('strategy: a risk.ts refusal marks the shadow signal rejected with the reason; a fill marks it traded and stores the exit levels', async () => {
  const h = harness();
  await h.strategy.watchTick();
  const sig = h.buys[0]!.signature;
  const fake = { signature: sig, mint: MINT, priceSol: 0.74 } as any;
  h.strategy.onRejected(fake, 'price already 9% above target\'s fill');
  assert.equal(signalOf(h).status, 'rejected');
  assert.match(signalOf(h).reason!, /^risk: price already 9%/);

  const h2 = harness();
  await h2.strategy.watchTick();
  h2.strategy.onFilled({ signature: h2.buys[0]!.signature, mint: MINT, priceSol: 0.74 } as any, 42);
  const s = signalOf(h2);
  assert.equal(s.status, 'traded');
  assert.equal(s.trade_id, 42);
  const row = h2.store.getPosition(MINT)!;
  assert.equal(row.recent_high_sol, 1.0);
  assert.ok(Math.abs(row.local_low_sol - 0.6993) < 0.002);
  assert.equal(h2.store.hasEntry(MINT, HIGH_TS), true);
});

test('strategy: forward returns are filled at +15/+30/+60/+120 minutes from the shadow log', async () => {
  let clock = NOW;
  const h = harness();
  const prices = new Map<string, number | null>([[MINT, 0.81]]);
  (h.strategy as any).d.now = () => clock;
  (h.strategy as any).d.prices = async () => prices;
  await h.strategy.watchTick();
  assert.equal(signalOf(h).fwd_15, null);
  clock = NOW + 16 * 60_000;
  await h.strategy.forwardTick();
  assert.ok(Math.abs(signalOf(h).fwd_15! - ((0.81 / 0.74 - 1) * 100)) < 1e-9);
  assert.equal(signalOf(h).fwd_30, null);
  clock = NOW + 125 * 60_000;
  prices.set(MINT, 0.6);
  await h.strategy.forwardTick();
  const s = signalOf(h);
  assert.ok(s.fwd_30 !== null && s.fwd_60 !== null && s.fwd_120 !== null);
  assert.ok(s.fwd_120! < 0);
});

test('strategy: watchlist coins that fall under the floors are dropped; the sample history is kept for the dip checks', async () => {
  const h = harness();
  h.snapNow = { ...h.snapNow, liqUsd: 20_000 };
  await h.strategy.watchTick();
  assert.equal(h.store.watchlist().length, 0);
});

// ---------- exits ----------

const E = 1.0;
const st = (over = {}) => ({ entryPrice: E, recentHigh: 1.5, localLow: 0.97, peakSol: 0, bestPct: 0, heldMin: 5, tp1Done: false, ...over });

test('exit rules: stop below the low, TP1, retrace, trail, time stop (pure)', () => {
  const stopAt = lowStopPrice(0.97, D);
  assert.ok(Math.abs(stopAt - 0.9215) < 1e-9);
  assert.equal(dipExit(0.93, st(), D), null);
  const stop = dipExit(0.92, st(), D)!;
  assert.equal(stop.action, 'stop');
  const tp1 = dipExit(1.12, st(), D)!;
  assert.deepEqual([tp1.action, (tp1 as any).fraction], ['sell', 0.5]);
  assert.match(tp1.reason, /^dip:tp1/);
  assert.ok(Math.abs(retraceTarget(0.97, 1.5, D) - (0.97 + 0.618 * 0.53)) < 1e-9);
  const retrace = dipExit(1.3, st({ tp1Done: true, peakSol: 1.3 }), D)!;
  assert.match(retrace.reason, /^dip:retrace/);
  assert.equal((retrace as any).fraction, 1);
  assert.match(dipExit(1.10, st({ tp1Done: true, peakSol: 1.2 }), D)!.reason, /^dip:trail/);
  assert.equal(dipExit(1.12, st({ tp1Done: true, peakSol: 1.2 }), D), null, 'trail needs a full 8% fall from the peak');
  assert.match(dipExit(1.02, st({ heldMin: 61, bestPct: 3 }), D)!.reason, /^dip:time-stop/);
  assert.equal(dipExit(1.02, st({ heldMin: 61, bestPct: 6 }), D), null, 'it already reached +5%, so no time stop');
  assert.equal(dipExit(1.02, st({ heldMin: 30, bestPct: 1 }), D), null, 'not yet 60 minutes');
});

function bookWith(cfgOver: Partial<DipbuyConfig> = {}) {
  const dip = dipbuyDefaults({ enabled: true, ...cfgOver });
  const cfg = config({ sizing: { mode: 'fixed', value: 0.02 }, limits: { stopLossPercent: dip.stopLossPct, maxHoldMinutes: dip.maxHoldMinutes, reentryCooldownLossMinutes: dip.lossCooldownHours * 60 } });
  const store = tempStore();
  const ds = new DipStore(tmpDb());
  const prices = new FakePrices();
  const COSTS = { slippagePercent: 0, platformFeePercent: 0, feePerTradeSol: 0.0002, tokenAccountRentSol: 0.002, rentRefundedOnClose: true };
  const exec = new PaperExecutor(prices as any, COSTS, () => store.getPaperBalance());
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, () => exec.balance(), prices as any);
  risk.isActive = (w) => w === DIPBUY_WALLET;
  const copier = new Copier(store, risk, exec, new FakeNotifier() as any, cfg.notify, () => 'dip', async () => 300, 'dipbuy');
  copier.reentryCooldown = { minutes: 0, lossMinutes: dip.lossCooldownHours * 60 };
  let chain = Promise.resolve();
  const monitor = new PositionMonitor({} as any, store, prices as any, copier, cfg.limits, (t) => void (chain = chain.then(t)), COSTS);
  monitor.stopConfirmMs = 0;
  monitor.reconcileTarget = false;
  monitor.profile = new DipExitProfile(dip, ds);
  const tick = async () => {
    await (monitor as any).tick(false);
    await chain;
  };
  const open = async (levels: { high: number; low: number }) => {
    await copier.handle(swap({ wallet: DIPBUY_WALLET, solAmount: 1, priceSol: 1e-6 }));
    const pos = store.getPosition(MINT)!;
    ds.openPosition({ mint: MINT, signalId: null, recentHighSol: pos.entry_price_sol! * levels.high, localLowSol: pos.entry_price_sol! * levels.low, entryPriceSol: pos.entry_price_sol!, ts: Date.now() });
    return pos.entry_price_sol!;
  };
  const lastReason = () => (store.recentTrades(1) as any[])[0].reason as string;
  return { store, ds, prices, copier, monitor, tick, open, lastReason, dip };
}
/** Run `fn` with the clock moved forward (positions age without waiting). */
async function later<T>(minutes: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => real() + minutes * 60_000;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

test('monitor: stop under the dip low sells everything (reason dip:low-stop)', async () => {
  const b = bookWith();
  const e = await b.open({ high: 1.5, low: 0.97 });
  b.prices.price = e * 0.93;
  await b.tick();
  assert.ok(b.store.getPosition(MINT), 'above the stop level (0.97 x 0.95 = 0.9215)');
  b.prices.price = e * 0.91;
  await b.tick();
  assert.equal(b.store.getPosition(MINT), undefined);
  assert.match(b.lastReason(), /^dip:low-stop/);
});

test('monitor: the low stop is confirmed by a fresh re-read before it fires', async () => {
  const b = bookWith();
  b.monitor.stopConfirmMs = 1;
  const e = await b.open({ high: 1.5, low: 0.97 });
  b.prices.price = e * 0.9;
  b.prices.freshPrice = e * 0.97; // the first read was a bad wick
  await b.tick();
  assert.ok(b.store.getPosition(MINT), 'held: the fresh read is above the stop level');
  b.prices.freshPrice = e * 0.9;
  await b.tick();
  assert.equal(b.store.getPosition(MINT), undefined);
});

test('monitor: the on-chain veto also holds a low stop when the pool vaults say the price is fine', async () => {
  const b = bookWith();
  b.monitor.stopConfirmMs = 1;
  const e = await b.open({ high: 1.5, low: 0.97 });
  b.prices.price = e * 0.9;
  b.prices.chainPrice = e * 1.0;
  await b.tick();
  assert.ok(b.store.getPosition(MINT));
  assert.ok(b.prices.chainCalls > 0);
});

test('monitor: -18% from entry stops out even when the dip low sits far below', async () => {
  const b = bookWith();
  const e = await b.open({ high: 1.5, low: 0.5 }); // low stop at 0.475 x entry: never reached first
  b.prices.price = e * 0.85;
  await b.tick();
  assert.ok(b.store.getPosition(MINT), '-15% is inside both stops');
  b.prices.price = e * 0.8;
  await b.tick();
  assert.equal(b.store.getPosition(MINT), undefined);
  assert.match(b.lastReason(), /^stop-loss \(price -\d+%\)$/);
});

test('monitor: TP1 sells half at +12%, then the retrace target sells the rest', async () => {
  const b = bookWith();
  const e = await b.open({ high: 1.5, low: 0.97 });
  const full = b.store.getPosition(MINT)!.token_amount;
  b.prices.price = e * 1.13;
  await b.tick();
  let p = b.store.getPosition(MINT)!;
  assert.ok(Math.abs(p.token_amount - full / 2) / full < 0.001, `half left: ${p.token_amount} of ${full}`);
  assert.match(b.lastReason(), /^dip:tp1/);
  await b.tick(); // same price again: TP1 must not fire twice
  assert.ok(Math.abs(b.store.getPosition(MINT)!.token_amount - full / 2) / full < 0.001);
  b.prices.price = e * (0.97 + 0.618 * 0.53 + 0.01); // above low + 0.618 x (high - low)
  await b.tick();
  assert.equal(b.store.getPosition(MINT), undefined);
  assert.match(b.lastReason(), /^dip:retrace/);
});

test('monitor: after TP1 an 8% fall from the peak sells the rest (trail)', async () => {
  const b = bookWith();
  const e = await b.open({ high: 2.0, low: 0.97 });
  b.prices.price = e * 1.13;
  await b.tick(); // TP1
  b.prices.price = e * 1.25;
  await b.tick();
  assert.ok(b.store.getPosition(MINT), 'new peak, still holding');
  b.prices.price = e * 1.16; // 7.2% under the 1.25 peak
  await b.tick();
  assert.ok(b.store.getPosition(MINT));
  b.prices.price = e * 1.14; // 8.8% under
  await b.tick();
  assert.equal(b.store.getPosition(MINT), undefined);
  assert.match(b.lastReason(), /^dip:trail/);
});

test('monitor: no +5% within 60 minutes is a time stop; a position that did reach +5% is not', async () => {
  const slow = bookWith();
  const e = await slow.open({ high: 1.5, low: 0.97 });
  slow.prices.price = e * 1.02;
  await later(30, () => slow.tick());
  assert.ok(slow.store.getPosition(MINT), 'not yet 60 minutes');
  await later(61, () => slow.tick());
  assert.equal(slow.store.getPosition(MINT), undefined);
  assert.match(slow.lastReason(), /^dip:time-stop/);

  const touched = bookWith();
  const e2 = await touched.open({ high: 1.5, low: 0.97 });
  touched.prices.price = e2 * 1.06;
  await touched.tick(); // saw +6%
  touched.prices.price = e2 * 1.01;
  await later(61, () => touched.tick());
  assert.ok(touched.store.getPosition(MINT), 'it reached +5% once, so the time stop does not apply');
});

test('monitor: max hold of 180 minutes closes whatever is left', async () => {
  const b = bookWith();
  const e = await b.open({ high: 1.5, low: 0.97 });
  b.prices.price = e * 1.08; // above +5%, below TP1
  await later(179, () => b.tick());
  assert.ok(b.store.getPosition(MINT));
  await later(181, () => b.tick());
  assert.equal(b.store.getPosition(MINT), undefined);
  assert.match(b.lastReason(), /max hold 180 min/);
});

test('a position of another book (no profile) is untouched by the profile hook', async () => {
  const b = bookWith();
  b.monitor.profile = null;
  const e = await b.open({ high: 1.5, low: 0.97 });
  b.prices.price = e * 0.91;
  await b.tick();
  assert.ok(b.store.getPosition(MINT), 'only the global stop applies without a profile');
});

// ---------- cooldown ----------

test('a losing close puts the coin on a 12 hour cooldown, and the book refuses to buy it again', async () => {
  const b = bookWith();
  const e = await b.open({ high: 1.5, low: 0.97 });
  b.prices.price = e * 0.8;
  await b.tick();
  assert.equal(b.store.getPosition(MINT), undefined);
  const until = b.store.cooldownUntil(MINT);
  assert.ok(Math.abs(until - (Date.now() + 12 * 3_600_000)) < 60_000, 'cooldown is about 12 h');
  const cfg = config({ limits: { reentryCooldownLossMinutes: 720 } });
  const risk = new RiskEngine(cfg, b.store, new FakeTokens() as any, async () => 10, new FakePrices() as any);
  const d = await risk.checkBuy(swap({ wallet: cfg.wallets[0]!.address, priceSol: 1e-6 }));
  assert.equal(d.ok, false);
  assert.match((d as any).reason, /re-entry cooldown/);
});

test('a dev blacklist entry is kept by creator (the per-book table the strategy uses)', () => {
  const s = tempStore();
  assert.equal(s.blacklistDev('CREATOR', MINT, 'lost 55%'), true);
  assert.equal(s.devBlacklisted('CREATOR')!.mint, MINT);
  assert.equal(s.devBlacklisted('OTHER'), null);
});

// ---------- config ----------

function cfgWith(over: { mode?: Config['mode']; allowLive?: boolean; dip?: boolean; wallets?: Config['wallets'] }): Config {
  const c = config({ mode: over.mode ?? 'dry-run', wallets: over.wallets });
  return { ...c, strategy: { ...c.strategy, dipbuy: dipbuyDefaults({ enabled: over.dip ?? true, allowLiveDipbuy: over.allowLive ?? false }) } };
}

test('config: dipbuy is off by default, with every threshold in the schema', () => {
  const d = dipbuyDefaults();
  assert.equal(d.enabled, false);
  assert.equal(d.allowLiveDipbuy, false);
  assert.deepEqual(
    [d.minAgeSinceGradMin, d.minMcUsd, d.minLiqUsd, d.minLiqPctOfMc, d.minVol24hUsd, d.minVol1hUsd, d.watchPollSec],
    [360, 500_000, 75_000, 8, 250_000, 20_000, 60],
  );
  assert.deepEqual([d.minDipPct, d.maxDipPct, d.maxHighAgeMin, d.maxSingleCandleDropPct, d.minLiqRetentionPct], [20, 45, 180, 20, 80]);
  assert.deepEqual([d.minBounceFromLowPct, d.maxBounceFromLowPct, d.maxInsiderSellPct, d.sizeSol, d.maxOpenPositions, d.maxDailyLossSol, d.lossCooldownHours], [3, 10, 30, 0.02, 3, 0.1, 12]);
  assert.deepEqual([d.stopBelowLowPct, d.stopLossPct, d.tp1Pct, d.tp1SellFraction, d.retraceFraction, d.trailPct, d.timeStopMinutes, d.timeStopMinGainPct, d.maxHoldMinutes], [5, 18, 12, 0.5, 0.618, 8, 60, 5, 180]);
});

test('config: dry-run dipbuy may run with no wallets and no copying; without a strategy it still may not', () => {
  assert.deepEqual(crossCheck(cfgWith({ wallets: [] })).filter((p) => p.startsWith('wallets')), []);
  assert.equal(crossCheck(cfgWith({ wallets: [], dip: false })).some((p) => p.startsWith('wallets')), true);
});

test('config: dipbuy in live mode is refused unless allowLiveDipbuy is true', () => {
  const refused = crossCheck(cfgWith({ mode: 'live' })).filter((p) => p.includes('dipbuy'));
  assert.equal(refused.length, 1);
  assert.match(refused[0]!, /allowLiveDipbuy/);
  assert.deepEqual(crossCheck(cfgWith({ mode: 'live', allowLive: true })).filter((p) => p.includes('dipbuy')), []);
  assert.deepEqual(crossCheck(cfgWith({ mode: 'live', dip: false })).filter((p) => p.includes('dipbuy')), []);
});

test('config: nonsense dip ranges are refused', () => {
  const c = cfgWith({});
  c.strategy.dipbuy.minDipPct = 50;
  assert.ok(crossCheck(c).some((p) => /minDipPct must be below maxDipPct/.test(p)));
});

test('config.dipbuy.yaml loads: dry-run, no wallets, momentum off, dipbuy on, its own database, [DIP] prefix', () => {
  const c = loadConfig(path.join(process.cwd(), 'config.dipbuy.yaml'));
  assert.equal(c.mode, 'dry-run');
  assert.equal(c.copyTrading, false);
  assert.deepEqual(c.wallets, []);
  assert.equal(c.strategy.momentum.enabled, false);
  assert.equal(c.strategy.dipbuy.enabled, true);
  assert.equal(c.strategy.dipbuy.dbFile, 'data/dipbuy.db');
  assert.equal(c.dryRun.startingBalanceSol, 0.5);
  assert.equal(c.dryRun.simulatedDelayMs, 1500);
  assert.equal(c.notify.prefix, '[DIP]');
  assert.equal(c.limits.rugCheck.mode, 'block');
});

// ---------- strategy tag migration ----------

test('migration: an old database gets the strategy column; momentum rows are backfilled, the rest default to copy', () => {
  const file = tmpDb();
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE trades (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, mode TEXT NOT NULL, target_signature TEXT NOT NULL,
      wallet TEXT NOT NULL, mint TEXT NOT NULL, side TEXT NOT NULL, status TEXT NOT NULL, sol_amount REAL, token_amount REAL, pnl_sol REAL,
      our_signature TEXT, reason TEXT);
    CREATE TABLE positions (mint TEXT PRIMARY KEY, source_wallet TEXT NOT NULL, token_amount REAL NOT NULL, cost_sol REAL NOT NULL, opened_ts INTEGER NOT NULL);
    CREATE TABLE closed_positions (id INTEGER PRIMARY KEY AUTOINCREMENT, mode TEXT NOT NULL, mint TEXT NOT NULL, source_wallet TEXT NOT NULL,
      opened_ts INTEGER NOT NULL, closed_ts INTEGER NOT NULL, cost_sol REAL NOT NULL, proceeds_sol REAL NOT NULL, pnl_sol REAL NOT NULL, pnl_pct REAL NOT NULL, sol_pln REAL);
    INSERT INTO trades (ts, mode, target_signature, wallet, mint, side, status) VALUES (1, 'dry-run', 's1', 'momentum-burst', 'M1', 'buy', 'filled'), (2, 'dry-run', 's2', 'SomeTargetWallet', 'M2', 'buy', 'filled');
    INSERT INTO closed_positions (mode, mint, source_wallet, opened_ts, closed_ts, cost_sol, proceeds_sol, pnl_sol, pnl_pct) VALUES
      ('dry-run', 'M1', 'momentum', 1, 2, 1, 1.1, 0.1, 10), ('dry-run', 'M2', 'SomeTargetWallet', 1, 2, 1, 0.9, -0.1, -10);
  `);
  old.close();
  const s = new Store(file, 1); // opening runs the migration
  s.close();
  const db = new DatabaseSync(file, { readOnly: true });
  const tags = (sql: string) => (db.prepare(sql).all() as { strategy: string }[]).map((r) => r.strategy);
  assert.deepEqual(tags('SELECT strategy FROM trades ORDER BY id'), ['momentum', 'copy']);
  assert.deepEqual(tags('SELECT strategy FROM closed_positions ORDER BY id'), ['momentum', 'copy']);
  assert.ok((db.prepare('PRAGMA table_info(positions)').all() as { name: string }[]).some((c) => c.name === 'strategy'));
  db.close();
  new Store(file, 1).close(); // a second open changes nothing
});

test('a dipbuy Store tags everything it writes with its strategy', async () => {
  const file = tmpDb();
  const s = new Store(file, 1, 'dipbuy');
  s.recordTrade({ mode: 'dry-run', targetSignature: 'x', wallet: DIPBUY_WALLET, mint: MINT, side: 'buy', status: 'filled' });
  s.addToPosition(MINT2, DIPBUY_WALLET, 100, 0.02, 1e-6);
  const closed = s.reducePosition(MINT2, 100, 0.02, 0.03, 'dry-run', null);
  assert.ok(closed);
  s.close();
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal((db.prepare('SELECT strategy FROM trades').get() as any).strategy, 'dipbuy');
  assert.equal((db.prepare('SELECT strategy FROM closed_positions').get() as any).strategy, 'dipbuy');
  db.close();
});

// ---------- plumbing ----------

test('rate limiter spaces calls and a pause pushes everyone back', async () => {
  let t = 0;
  const slept: number[] = [];
  const rl = new RateLimiter(30, () => t, async (ms) => void (slept.push(ms), (t += ms)));
  await rl.take();
  await rl.take();
  await rl.take();
  assert.deepEqual(slept, [2000, 2000]);
  rl.pause(10_000);
  await rl.take();
  assert.ok(slept[2]! >= 8000);
});

test('feed: a 429 pauses GeckoTerminal and returns null; a good reply is parsed into SOL candles', async () => {
  const urls: string[] = [];
  let status = 429;
  const limiter = { take: async () => {}, pause: (ms: number) => void urls.push(`pause ${ms}`) } as unknown as RateLimiter;
  const feed = new DipFeed(limiter, limiter, async (url) => {
    urls.push(url);
    return { status, body: { data: { attributes: { ohlcv_list: [[200, 1, 2, 0.5, 1.5, 9], [100, 1, 1.2, 0.9, 1.1, 3]] } } } };
  });
  assert.equal(await feed.ohlcv('POOL', '5m'), null);
  assert.ok(urls.includes('pause 60000'));
  status = 200;
  const c = (await feed.ohlcv('POOL', '1m'))!;
  assert.equal(c.length, 2);
  assert.match(urls.at(-1)!, /pools\/POOL\/ohlcv\/minute\?aggregate=1&limit=30&currency=token/);
  assert.equal(feed.stats.gecko429, 1);
});

// ---------- scoreboard ----------

import { haircutPnl, statsOf, strategyReport } from '../src/tools/scoreboard.js';

test('scoreboard: PF, win rate, average win/loss, PnL without the best trade, worst drawdown', () => {
  const s = statsOf([0.01, -0.005, 0.03, -0.01, -0.01, 0.002]);
  assert.equal(s.n, 6);
  assert.ok(Math.abs(s.winRate - 0.5) < 1e-9);
  assert.ok(Math.abs(s.pf! - 0.042 / 0.025) < 1e-9);
  assert.ok(Math.abs(s.avgWin! - 0.014) < 1e-9);
  assert.ok(Math.abs(s.avgLoss! - -0.025 / 3) < 1e-9);
  assert.ok(Math.abs(s.pnl - 0.017) < 1e-9);
  assert.ok(Math.abs(s.pnlWithoutBest - -0.013) < 1e-9);
  assert.ok(Math.abs(s.maxDrawdown - 0.02) < 1e-9, `dd ${s.maxDrawdown}`); // peak 0.035 after the third trade, trough 0.015
  assert.equal(statsOf([0.01]).pf, null);
});

test('scoreboard: a 3% per-side haircut takes cost and proceeds off the PnL', () => {
  // in 0.02, out 0.0224 (+0.0024): 3% of 0.02 + 3% of 0.0224 = 0.001272
  assert.ok(Math.abs(haircutPnl({ costSol: 0.02, pnlSol: 0.0024 }, 3) - (0.0024 - 0.001272)) < 1e-12);
  assert.equal(haircutPnl({ costSol: 0.02, pnlSol: 0.0024 }, 0), 0.0024);
});

test('scoreboard: the report shows raw and haircut tables plus exit-type and dip-size breakdowns', () => {
  const lines = [
    { closedTs: 1, costSol: 0.02, pnlSol: 0.003, exit: 'retrace', dipPct: 27 },
    { closedTs: 2, costSol: 0.02, pnlSol: -0.002, exit: 'low-stop', dipPct: 41 },
    { closedTs: 3, costSol: 0.02, pnlSol: 0.001, exit: 'trail', dipPct: 22 },
  ];
  const out = strategyReport(lines, 3);
  assert.match(out, /Results \(paper, as booked\)/);
  assert.match(out, /After a 3% cost haircut per side/);
  assert.match(out, /By exit type/);
  assert.match(out, /By dip size/);
  assert.match(out, /low-stop/);
  assert.match(out, /25-30%/);
});
