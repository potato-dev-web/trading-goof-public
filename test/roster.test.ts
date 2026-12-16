import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crossCheck } from '../src/config.js';
import { inWindow, Roster } from '../src/roster.js';
import { copyCostPct, evaluateHistory, score, screen, wilsonLower, type ScoutLike, type WalletStats } from '../src/scout.js';
import type { TargetSwap } from '../src/types.js';
import { config, MINT, tempStore, W1, W2, W3 } from './helpers.js';

const MIN = 60_000;
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 13, 12);

function sw(wallet: string, mint: string, side: 'buy' | 'sell', sol: number, tokens: number, tSec: number, pre = 0): TargetSwap {
  return {
    signature: `${wallet}-${mint}-${side}-${tSec}-${sol}`, wallet, mint, side, solAmount: sol, tokenAmount: tokens,
    preTokenBalance: pre, priceSol: sol / tokens, slot: 1, blockTime: tSec,
  };
}

/** A wallet that does `n` round trips on different tokens, holding `holdSec`, with the given PnLs. */
function history(wallet: string, pnls: number[], holdSec: number, startSec: number, gapSec = 600): TargetSwap[] {
  return pnls.flatMap((p, i) => {
    const t = startSec + i * gapSec;
    const mint = `mint${i}`;
    return [sw(wallet, mint, 'buy', 0.5, 1000, t), sw(wallet, mint, 'sell', 0.5 + p, 1000, t + holdSec, 1000)];
  });
}

const goodStats = (now: number): WalletStats => ({
  swaps: 24, txPerHour: 10, swapsPerHour: 6, lastSwapTs: now - 5 * MIN, closedTrades: 12, staleBags: 0, openCostSol: 0, distinctTokens: 12,
  wins: 7, winRate: 0.58, netSol: 0.8, netSolExBest: 0.4, profitFactor: 2.1, medianHoldSec: 400, medianBuySol: 0.5,
});
const rules = {
  minClosedTrades: 8, minDistinctTokens: 5, minSwapsPerHour: 1, maxSwapsPerHour: 60, maxTxPerHour: 600,
  maxMinutesSinceLastSwap: 60, minMedianHoldSec: 120, minProfitFactor: 1.3, minWinRate: 0.35, minTargetBuySol: 0.05,
  maxMedianBuySol: 5,
};

test('evaluateHistory: round trips, PnL, best-trade removal, hold, rates', () => {
  const start = T0 / 1000;
  const s = evaluateHistory(history(W1, [0.2, -0.1, 0.3, 0.1], 300, start), [start, start + 3600]);
  assert.equal(s.closedTrades, 4);
  assert.equal(s.distinctTokens, 4);
  assert.equal(s.wins, 3);
  assert.ok(Math.abs(s.netSol - 0.5) < 1e-9);
  assert.ok(Math.abs(s.netSolExBest - 0.2) < 1e-9);
  assert.ok(Math.abs(s.profitFactor - 6) < 1e-9);
  assert.equal(s.medianHoldSec, 300);
  assert.equal(s.medianBuySol, 0.5);
  assert.equal(s.txPerHour, 2);
});

test('evaluateHistory: entryPenaltyPct shrinks sell proceeds by 1/(1+x) and can turn a small win into a loss', () => {
  const t = T0 / 1000;
  const swaps = [sw(W1, MINT, 'buy', 1, 1000, t), sw(W1, MINT, 'sell', 1.08, 1000, t + 100, 1000)];
  assert.ok(Math.abs(evaluateHistory(swaps).netSol - 0.08) < 1e-9);
  assert.ok(Math.abs(evaluateHistory(swaps, [], { entryPenaltyPct: 5 }).netSol - (1.08 / 1.05 - 1)) < 1e-9);
  assert.ok(evaluateHistory(swaps, [], { entryPenaltyPct: 10 }).netSol < 0);
  assert.ok(Math.abs(evaluateHistory(swaps, [], { entryPenaltyPct: 0, costPct: 2 }).netSol - 0.06) < 1e-9); // cost stacks with the penalty
});

test('evaluateHistory: sells without a seen buy are ignored; partial sells close at 98%', () => {
  const t = T0 / 1000;
  const s = evaluateHistory([
    sw(W1, 'old', 'sell', 1, 100, t), // bought before the sample: unknown cost
    sw(W1, MINT, 'buy', 1, 1000, t + 10),
    sw(W1, MINT, 'sell', 0.6, 500, t + 100, 1000),
    sw(W1, MINT, 'sell', 0.7, 485, t + 200, 500), // 985/1000 = 98.5% sold -> closed
  ]);
  assert.equal(s.closedTrades, 1);
  assert.ok(Math.abs(s.netSol - 0.3) < 1e-9);
  assert.equal(s.medianHoldSec, 190);
});

test('evaluateHistory: unsold stale bags count as losses; recent open positions only show as open cost', () => {
  const t = T0 / 1000;
  const swaps = [
    sw(W1, 'win', 'buy', 0.5, 1000, t), sw(W1, 'win', 'sell', 1, 1000, t + 300, 1000),
    sw(W1, 'rug', 'buy', 0.5, 1000, t + 10), // never sold, 3 h before the end of the sample
    sw(W1, 'fresh', 'buy', 0.4, 1000, t + 3 * 3600 - 60), // 1 min before the end: still open
    sw(W1, 'end', 'buy', 0.1, 1000, t + 3 * 3600), sw(W1, 'end', 'sell', 0.2, 1000, t + 3 * 3600, 1000),
  ];
  const ignore = evaluateHistory(swaps);
  assert.equal(ignore.closedTrades, 2);
  assert.equal(ignore.staleBags, 0);
  const s = evaluateHistory(swaps, [], { staleOpenSec: 2 * 3600 });
  assert.equal(s.closedTrades, 3);
  assert.equal(s.staleBags, 1);
  assert.ok(Math.abs(s.netSol - (0.5 + 0.1 - 0.5)) < 1e-9); // win +0.5, end +0.1, rug -0.5
  assert.ok(Math.abs(s.openCostSol - 0.4) < 1e-9);
  assert.equal(s.medianHoldSec, 300, 'stale bags do not feed the hold time');
});

test('evaluateHistory: copy costs are taken off every trade', () => {
  const t = T0 / 1000;
  const s = evaluateHistory(history(W1, [0.1, 0.1], 300, t), [], { costPct: 10 }); // 10% of 0.5 = 0.05 each
  assert.ok(Math.abs(s.netSol - 0.1) < 1e-9);
  const thin = evaluateHistory(history(W1, [0.04, 0.04], 300, t), [], { costPct: 10 });
  assert.ok(thin.netSol < 0, 'a thin edge does not survive our costs');
});

test('copyCostPct: legs, fixed fees and rent scale with trade size', () => {
  const d = { startingBalanceSol: 1, platformFeePercent: 1, curveFeePercent: 1.25, dexFeePercent: 0.3, assumedSlippagePercent: 1, feePerTradeSol: 0.0005, networkFeeSol: 0, tokenAccountRentSol: 0.002, rentRefundedOnClose: false };
  const small = copyCostPct({ dryRun: d }, 0.02);
  const big = copyCostPct({ dryRun: d }, 0.2);
  assert.ok(Math.abs(small - (2 * 3.25 + ((0.001 + 0.002) / 0.02) * 100)) < 1e-9);
  assert.ok(small > big);
  assert.ok(copyCostPct({ dryRun: { ...d, rentRefundedOnClose: true } }, 0.02) < small);
});

test('wilsonLower: small samples are discounted', () => {
  assert.ok(wilsonLower(3, 3) < wilsonLower(30, 30));
  assert.equal(wilsonLower(0, 0), 0);
  assert.ok(wilsonLower(7, 12) < 7 / 12);
});

test('screen: good wallet passes; each bad trait is named', () => {
  const now = T0;
  assert.deepEqual(screen(goodStats(now), rules, now), []);
  const fails = (over: Partial<WalletStats>) => screen({ ...goodStats(now), ...over }, rules, now).join(' | ');
  assert.match(fails({ closedTrades: 3 }), /only 3 closed trades/);
  assert.match(fails({ swapsPerHour: 200 }), /too busy/);
  assert.match(fails({ txPerHour: 5000 }), /bot-like/);
  assert.match(fails({ lastSwapTs: now - 3 * HOUR }), /not trading right now/);
  assert.match(fails({ medianHoldSec: 40 }), /median hold 40s/);
  assert.match(fails({ netSol: -0.1 }), /net -0.100 SOL/);
  assert.match(fails({ netSolExBest: -0.5 }), /one lucky trade/);
  assert.match(fails({ profitFactor: 1.1 }), /profit factor/);
  assert.match(fails({ winRate: 0.2 }), /win rate 20%/);
  assert.match(fails({ medianBuySol: 0.01 }), /too small/);
  assert.match(fails({ medianBuySol: 20 }), /whale/);
});

test('score: more evidence and better edge rank higher', () => {
  const now = T0;
  assert.ok(score({ ...goodStats(now), profitFactor: 3 }) > score(goodStats(now)));
  assert.ok(score({ ...goodStats(now), closedTrades: 20 }) > score({ ...goodStats(now), closedTrades: 8 }));
});

class FakeScout implements ScoutLike {
  evaluated: string[] = [];
  constructor(private stats: Record<string, (now: number) => WalletStats>, private clock: () => number) {}
  async candidates(skip: Set<string>) {
    return Object.keys(this.stats).filter((w) => !skip.has(w));
  }
  async evaluate(w: string) {
    this.evaluated.push(w);
    return this.stats[w]!(this.clock());
  }
}

function setup(over: { wallets?: string[]; scoutStats?: Record<string, (now: number) => WalletStats> } = {}) {
  let now = T0;
  const clock = () => now;
  const cfg = config({ wallets: (over.wallets ?? [W1]).map((address) => ({ address, enabled: true })) });
  cfg.discovery.enabled = true;
  cfg.discovery.maxActiveWallets = 2;
  const store = tempStore();
  const scout = new FakeScout(over.scoutStats ?? {}, clock);
  const roster = new Roster(store, cfg, scout, clock);
  const events: string[] = [];
  let watchChanges = 0;
  roster.onEvent = (t) => events.push(t);
  roster.onWatchChange = () => watchChanges++;
  roster.init();
  return { roster, store, scout, events, cfg, advance: (ms: number) => (now += ms), now: () => now, watchChanges: () => watchChanges };
}

test('roster: config wallets start active; scout fills empty slots with the best eligible wallet', async () => {
  const bad = (now: number) => ({ ...goodStats(now), profitFactor: 0.5 });
  const ok = (now: number) => goodStats(now);
  const better = (now: number) => ({ ...goodStats(now), profitFactor: 4 });
  const r = setup({ scoutStats: { [W2]: bad, [W3]: ok, ['8k9uCJWUyss6z8ixJaWVQDh7Da1fVMeV9iFK33EeCFQw'.slice(0, 43) + 'v']: better } });
  assert.deepEqual(r.roster.active().map((x) => x.address), [W1]);
  await r.roster.tick();
  const active = r.roster.active().map((x) => x.address);
  assert.equal(active.length, 2); // W1 + one scouted
  assert.ok(!active.includes(W2), 'failing wallet not added');
  assert.equal(r.store.rosterGet(W2)!.status, 'benched'); // remembered so it is not re-checked every scan
  assert.ok(r.events.some((e) => /Added/.test(e)));
  assert.equal(r.watchChanges(), 1);
});

test('roster: idle wallet benched after minActiveMinutes + idleMinutes; config wallet returns after rest', async () => {
  const r = setup({ wallets: [W1, W2] });
  r.store.recordTargetSwap(sw(W1, MINT, 'buy', 0.5, 1000, r.now() / 1000));
  r.advance(30 * MIN);
  await r.roster.tick();
  assert.equal(r.roster.active().length, 2, 'too early to bench');
  r.advance(40 * MIN); // W2: on roster 70 min, never traded; W1 last traded 70 min ago
  r.store.recordTargetSwap(sw(W1, 'm2', 'buy', 0.5, 1000, (r.now() - 5 * MIN) / 1000)); // W1 traded recently
  await r.roster.tick();
  assert.deepEqual(r.roster.active().map((x) => x.address), [W1]);
  assert.match(r.store.rosterGet(W2)!.reason!, /no trades for/);
  r.advance(r.cfg.discovery.benchHours * HOUR + MIN);
  await r.roster.tick();
  assert.ok(r.roster.isActive(W2), 'config wallet back after its rest');
});

test('roster: fast flipper benched by hold time; money-loser banned for days', async () => {
  const r = setup({ wallets: [W1, W2] });
  for (const s of history(W1, [0.1, 0.1, 0.1, 0.1, 0.1, 0.1], 40, r.now() / 1000 - 4000, 100)) r.store.recordTargetSwap(s);
  for (let i = 0; i < 5; i++) {
    r.store.addToPosition(`loss${i}`, W2, 100, 0.1);
    r.store.reducePosition(`loss${i}`, 100, 0.1, 0.05, 'dry-run', null);
  }
  await r.roster.tick();
  assert.match(r.store.rosterGet(W1)!.reason!, /median hold 40s/);
  assert.equal(r.store.rosterGet(W2)!.status, 'banned');
  assert.ok(r.store.rosterGet(W2)!.until_ts! - r.now() >= r.cfg.discovery.lossBanDays * 24 * HOUR);
});

test('roster: benched wallet stays watched while we hold its position; buys stop', async () => {
  const r = setup({ wallets: [W1, W2] });
  r.store.addToPosition(MINT, W2, 1000, 0.1);
  r.advance(2 * HOUR);
  r.store.recordTargetSwap(sw(W1, 'x', 'buy', 0.5, 1000, (r.now() - MIN) / 1000));
  await r.roster.tick();
  assert.ok(!r.roster.isActive(W2));
  assert.ok(r.roster.watchList().includes(W2), 'still watched for its sells');
  assert.ok(r.events.some((e) => /Still watching it/.test(e)));
});

test('roster: manageConfigWallets=false never benches config wallets; disabled config wallet is never active', async () => {
  const r = setup({ wallets: [W1] });
  r.cfg.discovery.manageConfigWallets = false;
  r.advance(5 * HOUR);
  await r.roster.tick();
  assert.ok(r.roster.isActive(W1));
  r.cfg.wallets[0]!.enabled = false;
  r.roster.init();
  assert.ok(!r.roster.isActive(W1));
});

test('roster: scans are rate-limited by scanCooldownMinutes', async () => {
  const r = setup({ wallets: [], scoutStats: {} });
  await r.roster.tick();
  await r.roster.tick();
  const scout = r.scout as FakeScout;
  let scans = 0;
  const orig = scout.candidates.bind(scout);
  scout.candidates = async (s) => (scans++, orig(s));
  await r.roster.tick();
  assert.equal(scans, 0, 'within cooldown');
  r.advance(r.cfg.discovery.scanCooldownMinutes * MIN);
  await r.roster.tick();
  assert.equal(scans, 1);
});

test('pickCandidates: drops wallets seen too often in the scan (bots), keeps the rest', async () => {
  const { pickCandidates } = await import('../src/scout.js');
  const counts = new Map([[W1, 1], [W2, 9], [W3, 3]]);
  const out = pickCandidates(counts, 3, () => 0.5);
  assert.deepEqual(new Set(out), new Set([W1, W3]));
});

test('roster: quick bot rejections do not use up the full-evaluation budget', async () => {
  const bot = (now: number) => ({ ...goodStats(now), txPerHour: 5000, quickReject: true });
  const stats: Record<string, (now: number) => WalletStats> = {};
  for (let i = 0; i < 10; i++) stats[`bot${i}`] = bot;
  stats[W3] = (now) => goodStats(now);
  const r = setup({ wallets: [], scoutStats: stats });
  r.cfg.discovery.maxEvaluationsPerScan = 4; // cheap-reject cap = 12 > 10 bots
  await r.roster.tick();
  assert.ok(r.roster.isActive(W3), 'found the good wallet after 10 cheap bot rejections');
});

test('roster: full roster swaps a quiet wallet for an actively trading one (quietest first)', async () => {
  const fresh = (now: number) => ({ ...goodStats(now), lastSwapTs: now - 2 * MIN });
  const r = setup({ wallets: [W1, W2], scoutStats: { [W3]: fresh } });
  r.cfg.discovery.replaceQuietMinutes = 15;
  r.advance(20 * MIN);
  r.store.recordTargetSwap(sw(W1, MINT, 'buy', 0.5, 1000, (r.now() - MIN) / 1000)); // W1 busy, W2 quiet 20 min
  await r.roster.tick();
  assert.deepEqual(new Set(r.roster.active().map((x) => x.address)), new Set([W1, W3]));
  assert.match(r.store.rosterGet(W2)!.reason!, /swapped for a more active wallet/);
  assert.ok(r.events.some((e) => /Swapped out/.test(e)));
});

test('roster: quiet wallet stays when no replacement is found, or the replacement is not trading now', async () => {
  const stale = (now: number) => ({ ...goodStats(now), lastSwapTs: now - 40 * MIN });
  const r = setup({ wallets: [W1, W2], scoutStats: { [W3]: stale } });
  r.cfg.discovery.replaceQuietMinutes = 15;
  r.advance(20 * MIN);
  await r.roster.tick();
  assert.deepEqual(new Set(r.roster.active().map((x) => x.address)), new Set([W1, W2]), 'nobody swapped for a stale wallet');
  assert.ok(!r.roster.isActive(W3));
});

test('inWindow: normal, midnight-wrapping and all-day windows', () => {
  assert.ok(inWindow(6, 6, 22) && inWindow(21, 6, 22));
  assert.ok(!inWindow(22, 6, 22) && !inWindow(5, 6, 22));
  assert.ok(inWindow(13, 13, 5) && inWindow(23, 13, 5) && inWindow(0, 13, 5) && inWindow(4, 13, 5));
  assert.ok(!inWindow(5, 13, 5) && !inWindow(12, 13, 5));
  assert.ok(inWindow(3, 0, 0) && inWindow(15, 7, 7), 'start = end is all day');
});

test('roster: region wallets are copied only while their region is awake, and come back by themselves', async () => {
  const r = setup({ wallets: [W1, W2, W3] });
  r.cfg.discovery.maxActiveWallets = 3;
  r.cfg.discovery.manageConfigWallets = false; // regions work even so
  r.cfg.discovery.regions = { eu: { startHourUtc: 6, endHourUtc: 22 }, na: { startHourUtc: 13, endHourUtc: 5 } };
  r.cfg.wallets[0]!.region = 'eu';
  r.cfg.wallets[1]!.region = 'na';
  // W3 has no region: always on.
  r.roster.init(); // 12:00 UTC: EU awake, NA asleep
  assert.deepEqual(r.roster.active().map((x) => x.address).sort(), [W1, W3].sort());
  assert.equal(r.store.rosterGet(W2)!.reason, 'off-hours (na)');
  assert.match(r.roster.regionSummary(), /EU awake \(1\/1 copied\), NA asleep \(0\/1 copied\)/);

  r.advance(2 * HOUR); // 14:00: both awake
  await r.roster.tick();
  assert.ok(r.roster.isActive(W2), 'NA woke up');
  assert.ok(r.events.some((e) => /back: NA is awake/.test(e)));

  r.advance(8 * HOUR); // 22:00: EU asleep
  await r.roster.tick();
  assert.ok(!r.roster.isActive(W1), 'EU went to sleep');
  assert.ok(r.roster.isActive(W2) && r.roster.isActive(W3));
  assert.equal(r.store.rosterGet(W1)!.until_ts, null, 'no timed rest: it returns when its window opens');

  r.advance(9 * HOUR); // 07:00 next day: EU awake again, NA asleep (window ends 05:00)
  await r.roster.tick();
  assert.ok(r.roster.isActive(W1));
  assert.ok(!r.roster.isActive(W2));
});

test('roster: a region wallet that lost money stays banned when its window opens', async () => {
  const r = setup({ wallets: [W1] });
  r.cfg.discovery.regions = { eu: { startHourUtc: 6, endHourUtc: 22 } };
  r.cfg.wallets[0]!.region = 'eu';
  r.roster.init();
  const row = r.store.rosterGet(W1)!;
  r.store.rosterSet({ ...row, status: 'banned', reason: 'copied PnL -0.1 SOL over 5 trades', until_ts: r.now() + 7 * 24 * HOUR });
  r.advance(HOUR);
  await r.roster.tick();
  assert.equal(r.store.rosterGet(W1)!.status, 'banned');
});

test('crossCheck: a wallet region must be defined in discovery.regions', () => {
  const cfg = config({ wallets: [{ address: W1, enabled: true, region: 'eu' }] });
  assert.ok(crossCheck(cfg).some((p) => /region "eu"/.test(p)));
  cfg.discovery.regions = { eu: { startHourUtc: 6, endHourUtc: 22 } };
  assert.ok(!crossCheck(cfg).some((p) => /region/.test(p)));
});
