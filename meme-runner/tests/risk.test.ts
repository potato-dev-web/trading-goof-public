import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { parseConfig, type Config } from '../src/config/index.js';
import { percentRank, featureRisk, riskScore, bucketOf, buySellRisk, extractRaw, FEATURES, type RawFeatures } from '../src/risk/score.js';
import { candles1m, swingPct, stopDistance } from '../src/exits/swing.js';
import { evaluatePreset, newPresetPos, tp1FractionFor, roundTripFeesPct, clampBuffer, beStopPrice, type ExitCosts } from '../src/exits/preset.js';
import { StrategyBook, STRATEGY_DEFS, type BookEvent, type Decision, type Snap } from '../src/strategy/book.js';
import { Engine, insertCandidate } from '../src/strategy/engine.js';
import { Db } from '../src/state/db.js';
import { loadReplayData, replay } from '../src/replay/replay.js';
import { neighbours, plateauHolds, allParams, paramsOf, keyOf } from '../src/replay/optimizer.js';
import { fit, predict, auc, vec } from '../src/risk/model.js';
import { labelStep, labelFromPath } from '../src/risk/label.js';
import { exitSlipBuffer, strategyBreakdown } from '../src/report/daily.js';

const cfg: Config = parseConfig(fs.readFileSync('config.yaml', 'utf8'));
const R0 = { vSol: 30_000_000_000n, vToken: 1_073_000_000_000_000n };
const VT = R0.vToken;
/** reserves whose spot price is exactly `price` SOL per token */
const atPrice = (price: number) => ({ vSol: BigInt(Math.round(price * (Number(VT) / 1e6) * 1e9)), vToken: VT });
const mk = (mint: string, ts: number, price: number, complete = false): Snap => ({ mint, ts, ...atPrice(price), complete });

describe('config', () => {
  it('has every number of the add-on', () => {
    expect(Object.values(cfg.risk.weights).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    expect(cfg.risk.buckets).toEqual({ low: 35, medium: 65, high: 85 });
    expect(cfg.presets.medium.tp1Fraction).toBe(0.6); expect(cfg.presets.high.tp1Fraction).toBe(0.7);
    expect(cfg.presets.low.sizeMult).toBe(1); expect(cfg.presets.medium.sizeMult).toBe(0.6); expect(cfg.presets.high.sizeMult).toBe(0.3);
    expect(cfg.exposure.maxSol).toBeCloseTo(5 * cfg.paper.sizeSol);
    expect(cfg.strategies).toEqual(['presets', 'baseline', 'medium_for_all', 'zero_delay']);
  });
});

describe('risk score', () => {
  it('percentile rank uses mid-rank for ties', () => {
    expect(percentRank([1, 2, 3, 4], 3)).toBeCloseTo(0.625);
    expect(percentRank([1, 1, 1, 1], 1)).toBe(0.5);
    expect(percentRank([], 5)).toBe(0.5);
    expect(percentRank([1, 2, 3], 0)).toBe(0); expect(percentRank([1, 2, 3], 9)).toBe(1);
  });
  const pool = Array.from({ length: 100 }, (_, i) => i);
  it('direction flips: higher-is-riskier vs lower-is-riskier', () => {
    expect(featureRisk('top10', 90, pool, cfg.risk)).toBeGreaterThan(0.85);
    expect(featureRisk('liqToMcap', 90, pool, cfg.risk)).toBeLessThan(0.15);   // lots of liquidity = safe
    expect(featureRisk('liqToMcap', 5, pool, cfg.risk)).toBeGreaterThan(0.9);
    expect(featureRisk('volume', 50, pool, cfg.risk)).toBeLessThan(0.1);        // middle of the pool: normal
    expect(featureRisk('volume', 99, pool, cfg.risk)).toBeGreaterThan(0.9);     // wash
    expect(featureRisk('volume', 0, pool, cfg.risk)).toBeGreaterThan(0.9);      // dead
  });
  it('buy/sell ratio: far below 1 and above 6 are risky', () => {
    expect(buySellRisk(0.1)).toBeCloseTo(0.9); expect(buySellRisk(2)).toBe(0); expect(buySellRisk(12)).toBe(1); expect(buySellRisk(9)).toBeCloseTo(0.5);
  });
  it('falls back to fixed ranges while the pool is small', () => {
    expect(featureRisk('top10', 40, [1, 2, 3], cfg.risk)).toBe(1);
    expect(featureRisk('top10', 10, [1, 2, 3], cfg.risk)).toBe(0);
    expect(featureRisk('top10', 25, [1, 2, 3], cfg.risk)).toBeCloseTo(0.5);
  });
  it('weights sum to 1, missing features are dropped and the rest re-scaled', () => {
    const raw = Object.fromEntries(FEATURES.map((f) => [f, null])) as RawFeatures;
    Object.assign(raw, { top10: 40, dev: 10 });
    const r = riskScore(raw, {}, cfg.risk);
    expect(r.parts.map((p) => p.w).reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(r.parts.length).toBe(2); expect(r.missing).toContain('bundle');
    expect(r.risk).toBeCloseTo(100);                    // both at the dangerous end of their range
    const safe = riskScore({ ...raw, top10: 10, dev: 0 }, {}, cfg.risk);
    expect(safe.risk).toBeCloseTo(0);
    expect(r.drivers.length).toBe(2);
  });
  it('bucket edges', () => {
    const b = cfg.risk.buckets;
    expect([34.99, 35, 64.99, 65, 84.99, 85, 100].map((x) => bucketOf(x, b))).toEqual(['low', 'medium', 'medium', 'high', 'high', 'skip', 'skip']);
  });
  it('extractRaw is pure and leaves unmeasurable wallet features null', () => {
    const ev = Array.from({ length: 20 }, (_, i) => ({ ts: 1000 + i * 1000, side: (i % 4 === 0 ? 'sell' : 'buy') as 'buy' | 'sell', sol: 0.1, trader: 'unknown' }));
    const inp = { top10Pct: 20, devPct: 1, vSol: R0.vSol, vToken: R0.vToken, realSol: 10_000_000_000n, supply: 1_000_000_000_000_000n, events: ev, now: 21_000, windowMin: 5, createdTs: 0 };
    const a = extractRaw(inp), b = extractRaw(inp);
    expect(a).toEqual(b);
    expect(a.bundle).toBeNull(); expect(a.sniper).toBeNull(); expect(a.holders).toBeNull(); expect(a.smartHits).toBeNull();
    expect(a.top10).toBe(20); expect(a.buySell).toBeCloseTo(15 / 5); expect(a.attention).toBeCloseTo(3);
  });
});

describe('swing stop', () => {
  it('builds 1-minute candles', () => {
    const c = candles1m([{ ts: 0, price: 1 }, { ts: 30_000, price: 1.2 }, { ts: 59_000, price: 0.9 }, { ts: 60_000, price: 1 }]);
    expect(c.length).toBe(2);
    expect(c[0]).toMatchObject({ open: 1, high: 1.2, low: 0.9, close: 0.9 });
  });
  it('averages (high-low)/close over the last N candles, fallback when fewer than min', () => {
    const pts = Array.from({ length: 12 }, (_, i) => [{ ts: i * 60_000, price: 1 }, { ts: i * 60_000 + 1000, price: 1.1 }, { ts: i * 60_000 + 2000, price: 1.0 }]).flat();
    expect(swingPct(pts, 10, 5, 0.5)).toBeCloseTo(0.1);
    expect(swingPct(pts.slice(0, 9), 10, 5, 0.5)).toBe(0.5);   // only 3 candles
  });
  it('clamps the stop distance to the preset limits', () => {
    const m = cfg.presets.medium;
    expect(stopDistance(0.01, m.stopK, m.stopMinPct, m.stopMaxPct)).toBeCloseTo(0.18);
    expect(stopDistance(0.5, m.stopK, m.stopMinPct, m.stopMaxPct)).toBeCloseTo(0.40);
    expect(stopDistance(0.12, m.stopK, m.stopMinPct, m.stopMaxPct)).toBeCloseTo(0.24);
  });
});

const costs: ExitCosts = { buyFeePct: 0.0125, sellFeePct: 0.0125, exitCostsSol: 0.0011, bufferPct: 0.05 };
const entryCosts = cfg.paper.priorityFeeSol + cfg.paper.tipEntrySol;

describe('TP1 fee guard', () => {
  it('sell fraction is max(preset, (1+fees)/x + 0.10)', () => {
    const fees = roundTripFeesPct(costs, entryCosts, 0.06);
    expect(fees).toBeGreaterThan(0.05);
    const f = tp1FractionFor(cfg.presets.medium, fees);
    expect(f).toBeCloseTo((1 + fees) / 2 + 0.10);
    expect(f).toBeGreaterThan(0.6);
    expect(tp1FractionFor(cfg.presets.high, 0)).toBe(0.7);       // the preset wins when it is already bigger
  });
  it('gives at least 1.05x of the initial SOL after fees when selling at 2x (every preset, tiny and large size)', () => {
    for (const b of ['low', 'medium', 'high'] as const) for (const size of [0.03, 0.06, 0.1]) {
      const c = { ...cfg, latency: { ...cfg.latency, failRate: 0 }, exposure: { maxSol: 99 } };
      const ev: BookEvent[] = [];
      const book = new StrategyBook(STRATEGY_DEFS.presets, { ...c, paper: { ...c.paper, sizeSol: size / c.presets[b].sizeMult } }, (e) => ev.push(e));
      book.decide(dec(1, 'm', 0, 'low' === b ? 10 : b === 'medium' ? 50 : 70));
      book.onSnapshot(mk('m', 0, spot0)); book.onSnapshot(mk('m', 5000, spot0));
      const o = book.open.get('m')!; expect(o).toBeTruthy();
      book.onSnapshot(mk('m', 6000, o.entryPrice * 2.02));
      book.onSnapshot(mk('m', 20_000, o.entryPrice * 2.02));
      const tp1 = ev.find((e) => e.type === 'leg') as Extract<BookEvent, { type: 'leg' }>;
      expect(tp1.reason).toContain('TP1');
      expect(tp1.sol / o.sizeSol).toBeGreaterThanOrEqual(1.05);
    }
  });
});

const spot0 = Number(R0.vSol) / 1e9 / (Number(R0.vToken) / 1e6);
function dec(id: number, mint: string, ts: number, risk: number, over: Partial<Decision> = {}): Decision {
  return { id, mint, ts, snap: mk(mint, ts, spot0), risk, bucket: bucketOf(risk, cfg.risk.buckets), swingPct: 0.12,
    delays: { entry: 3000, exit: 3000, panic: 4500 }, bufferPct: 0.05, ...over };
}
const noFail: Config = { ...cfg, latency: { ...cfg.latency, failRate: 0 }, exposure: { maxSol: 99 } };
function run(book: StrategyBook, mint: string, t0: number, xs: number[], dt = 1000, entry?: number) {
  const e = entry ?? book.open.get(mint)!.entryPrice; let t = t0;
  for (const x of xs) { t += dt; book.onSnapshot(mk(mint, t, e * x)); }
  return t;
}
function open(c: Config = noFail, id: StrategyBook['def']['id'] = 'presets', risk = 50, over: Partial<Decision> = {}) {
  const ev: BookEvent[] = []; const book = new StrategyBook(STRATEGY_DEFS[id], c, (e) => ev.push(e));
  book.decide(dec(1, 'm', 0, risk, over)); book.onSnapshot(mk('m', 0, spot0)); book.onSnapshot(mk('m', 5000, spot0));
  return { book, ev, o: book.open.get('m')! };
}

describe('preset ladder', () => {
  it('a run to 12x and back hits TP1, TP2, TP3 and trailing, in order, with the right amounts', () => {
    const pr = cfg.presets.medium;
    const p = newPresetPos(pr, 1, 1000, 0.06, 0, 0.2, tp1FractionFor(pr, 0.05));
    const out: { reason: string; tokens: number }[] = [];
    const prices = [1.2, 2.1, 3, 4.2, 6, 8.5, 12, 9, 7.7, 7.0];
    prices.forEach((px, i) => { const a = evaluatePreset(p, { ts: (i + 1) * 1000, price: px }, costs, cfg.exits); if (a) { p.tokens -= a.tokens; out.push({ reason: a.reason, tokens: a.tokens }); } });
    expect(out.map((o) => (o.reason.startsWith('TP') ? o.reason.split(' ')[0] : o.reason))).toEqual(['TP1', 'TP2', 'TP3', 'trailing stop']);
    const f = tp1FractionFor(pr, 0.05);
    expect(out[0].tokens).toBeCloseTo(1000 * f);
    const rem = 1000 * (1 - f);
    expect(out[1].tokens).toBeCloseTo(rem * 0.30); expect(out[2].tokens).toBeCloseTo(rem * 0.30);
    expect(out[3].tokens).toBeCloseTo(rem * 0.40);              // the last piece rides trailing only
    expect(p.tokens).toBeCloseTo(0);
  });
  it('stop loss before TP1 uses the swing stop', () => {
    const p = newPresetPos(cfg.presets.medium, 1, 100, 0.06, 0, 0.24, 0.62);
    expect(evaluatePreset(p, { ts: 1, price: 0.75 }, costs, cfg.exits)?.reason).toBe('stop loss');
    expect(evaluatePreset(newPresetPos(cfg.presets.medium, 1, 100, 0.06, 0, 0.24, 0.62), { ts: 1, price: 0.80 }, costs, cfg.exits)).toBeNull();
  });
  it('pre-TP1 time stop (never reached 1.3x) and no-new-high time stop (after 1.3x)', () => {
    const pr = cfg.presets.medium;
    const a = newPresetPos(pr, 1, 100, 0.06, 0, 0.2, 0.62);
    expect(evaluatePreset(a, { ts: 11 * 60_000, price: 1.1 }, costs, cfg.exits)).toBeNull();
    expect(evaluatePreset(a, { ts: 12 * 60_000, price: 1.1 }, costs, cfg.exits)?.reason).toContain('pre-TP1');
    const b = newPresetPos(pr, 1, 100, 0.06, 0, 0.2, 0.62);
    evaluatePreset(b, { ts: 60_000, price: 1.4 }, costs, cfg.exits);
    expect(evaluatePreset(b, { ts: 60_000 + 9 * 60_000, price: 1.35 }, costs, cfg.exits)).toBeNull();
    expect(evaluatePreset(b, { ts: 60_000 + 10 * 60_000, price: 1.35 }, costs, cfg.exits)?.reason).toContain('time stop');
  });
  it('panic exits stay on for presets', () => {
    const p = newPresetPos(cfg.presets.high, 1, 100, 0.03, 0, 0.2, 0.7);
    const a = evaluatePreset(p, { ts: 1, price: 1.0, devSold: true }, costs, cfg.exits);
    expect(a).toMatchObject({ panic: true }); expect(a!.tokens).toBe(100);
  });
});

describe('fee-covered break-even', () => {
  it('after TP1 the stop sits at entry x (1 + fees + buffer) and never moves down', () => {
    const pr = cfg.presets.medium;
    const p = newPresetPos(pr, 1, 1000, 0.06, 0, 0.2, 0.62);
    const a = evaluatePreset(p, { ts: 1000, price: 2.0 }, costs, cfg.exits)!;
    p.tokens -= a.tokens;
    const remValue = p.tokens * 1;
    const expected = 1 * (1 + 0.0125 + 0.0125 + costs.exitCostsSol / remValue + 0.05);
    expect(p.beStopPrice).toBeCloseTo(expected, 10);
    expect(p.stopPrice).toBeCloseTo(expected, 10);
    const seen: number[] = [p.stopPrice];
    for (const [i, px] of [1.9, 2.5, 2.2, 1.9, 2.6].entries()) { evaluatePreset(p, { ts: 2000 + i * 1000, price: px }, costs, cfg.exits); seen.push(p.stopPrice); }
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
  });
  it('trailing takes over once it is above break-even', () => {
    const p = newPresetPos(cfg.presets.medium, 1, 1000, 0.06, 0, 0.2, 0.62);
    p.tokens -= evaluatePreset(p, { ts: 1000, price: 2.0 }, costs, cfg.exits)!.tokens;
    const be = p.stopPrice;
    evaluatePreset(p, { ts: 2000, price: 5 }, costs, cfg.exits);
    expect(p.stopPrice).toBeCloseTo(5 * 0.65); expect(p.stopPrice).toBeGreaterThan(be);
  });
  it('buffer is clamped to 3%..15%', () => {
    expect(clampBuffer(0, cfg.beBuffer)).toBeCloseTo(0.03); expect(clampBuffer(7, cfg.beBuffer)).toBeCloseTo(0.07); expect(clampBuffer(40, cfg.beBuffer)).toBeCloseTo(0.15);
  });
  it('exit slippage buffer = p75 of real exit slippage, default before data, clamped', () => {
    const db = new Db(':memory:'); const now = 10 * 86400_000;
    expect(exitSlipBuffer(db, now, cfg.beBuffer).pct).toBeCloseTo(0.05);
    const ins = db.d.prepare('INSERT INTO exit_fills VALUES(?,?,?,?)');
    for (let i = 1; i <= 20; i++) ins.run(now - 1000, 'presets', 'm', i / 100);   // 1%..20%
    const r = exitSlipBuffer(db, now, cfg.beBuffer);
    expect(r.p75).toBeCloseTo(0.15); expect(r.pct).toBeCloseTo(0.15);
    ins.run(now - 1000, 'zero_delay', 'm', 0.9);                                   // zero-delay fills are not measured
    expect(exitSlipBuffer(db, now, cfg.beBuffer).n).toBe(20);
  });
});

describe('strategy book', () => {
  it('pump-then-dump: 2.1x then -80% (normal-delay pace) => TP1 fills, remainder exits on the stop above break-even, both legs and the trade are >= 0 after fees', () => {
    const { book, ev, o } = open();
    const entry = o.entryPrice;
    const xs = [1.2, 2.1]; for (let x = 2.09; x >= 0.42; x -= 0.01) xs.push(x);   // -1% of entry price per second
    const t = run(book, 'm', 5000, xs); run(book, 'm', t, [0.42, 0.42, 0.42, 0.42], 1000, entry);
    const legs = ev.filter((e) => e.type === 'leg') as Extract<BookEvent, { type: 'leg' }>[];
    expect(legs[0].reason).toContain('TP1');
    expect(legs[1].reason).toBe('trailing stop');   // 35% off the 2.1x peak (1.37x) is above break-even (~1.1x), so trailing has taken over
    const closed = ev.find((e) => e.type === 'closed') as Extract<BookEvent, { type: 'closed' }>;
    expect(closed).toBeTruthy();
    expect(book.open.size).toBe(0);
    // remainder leg: proceeds vs. its share of the cost basis (tokens left x entry price)
    const remTokens = o.pp!.tokensInit * (1 - o.pp!.tp1Fraction);
    expect(legs[1].sol).toBeGreaterThanOrEqual(remTokens * entry);
    expect(closed.net).toBeGreaterThanOrEqual(0);
    expect(entry).toBeGreaterThan(0);
  });
  it('a dump that starts AFTER the TP1 fill still leaves the whole trade >= 0 (TP1 banked more than the cost)', () => {
    const { book, ev, o } = open();
    run(book, 'm', 5000, [2.1, 2.1, 2.1, 2.1, 2.1, 0.42, 0.42, 0.42, 0.42, 0.42, 0.42, 0.42, 0.42], 1000, o.entryPrice);
    const closed = ev.find((e) => e.type === 'closed') as Extract<BookEvent, { type: 'closed' }>;
    expect(closed.net).toBeGreaterThanOrEqual(0);
  });
  it('honest fill model: if the price collapses WHILE the TP1 order is in flight, TP1 fills at the worst price seen', () => {
    const { book, ev, o } = open();
    run(book, 'm', 5000, [2.1, 0.42, 0.42, 0.42, 0.42, 0.42, 0.42, 0.42], 1000, o.entryPrice);
    const tp1 = ev.find((e) => e.type === 'leg') as Extract<BookEvent, { type: 'leg' }>;
    expect(tp1.sol / o.sizeSol).toBeLessThan(1);       // no magic: delay is paid for
  });
  it('risk >= 85 is skipped by presets (REJECTED: risk_too_high) but not by medium_for_all / baseline', () => {
    const ev: BookEvent[] = []; const mkB = (id: keyof typeof STRATEGY_DEFS) => new StrategyBook(STRATEGY_DEFS[id], noFail, (e) => ev.push(e));
    const a = mkB('presets'), b = mkB('medium_for_all'), c = mkB('baseline');
    for (const k of [a, b, c]) k.decide(dec(1, 'x', 0, 90));
    expect(ev.find((e) => e.type === 'reject')).toMatchObject({ strategy: 'presets', reason: 'REJECTED: risk_too_high' });
    expect(b.busy('x')).toBe(true); expect(c.busy('x')).toBe(true); expect(a.busy('x')).toBe(false);
  });
  it('size follows the bucket; baseline uses one flat size; medium_for_all uses the Medium size', () => {
    const size = (id: any, risk: number) => { const { o } = open(noFail, id, risk); return o.sizeSol; };
    expect(size('presets', 10)).toBeCloseTo(0.1 * 1.0); expect(size('presets', 50)).toBeCloseTo(0.06); expect(size('presets', 70)).toBeCloseTo(0.03);
    expect(size('baseline', 10)).toBeCloseTo(0.1); expect(size('medium_for_all', 90)).toBeCloseTo(0.06);
  });
  it('exposure cap: REJECTED: exposure_cap', () => {
    const c = { ...noFail, exposure: { maxSol: 0.1 } };
    const ev: BookEvent[] = []; const book = new StrategyBook(STRATEGY_DEFS.presets, c, (e) => ev.push(e));
    book.decide(dec(1, 'a', 0, 10)); book.decide(dec(2, 'b', 0, 10));      // 0.1 + 0.1 > 0.1
    expect(ev.filter((e) => e.type === 'reject' && e.reason === 'REJECTED: exposure_cap').length).toBe(1);
  });
  it('paper balance: spends cash, rejects when short, resets only when flat and too low', () => {
    const c = { ...noFail, exposure: { maxSol: 99 }, paper: { ...noFail.paper, startBalanceSol: 0.25 } };
    const ev: BookEvent[] = []; const book = new StrategyBook(STRATEGY_DEFS.presets, c, (e) => ev.push(e));
    book.decide(dec(1, 'a', 0, 10)); book.decide(dec(2, 'b', 0, 10));       // 0.1 + 0.1
    expect(book.balance).toBeCloseTo(0.05);
    book.decide(dec(3, 'c', 0, 10));                                          // needs 0.1, has 0.05, positions pending: no reset
    expect(ev.some((e) => e.type === 'reject' && e.reason === 'REJECTED: no_balance')).toBe(true);
    expect(ev.some((e) => e.type === 'reset')).toBe(false);
    const b2 = new StrategyBook(STRATEGY_DEFS.presets, c, (e) => ev.push(e)); b2.balance = 0.01;   // flat and below the smallest trade (0.03)
    b2.decide(dec(4, 'd', 0, 10));
    expect(ev.some((e) => e.type === 'reset')).toBe(true); expect(b2.balance).toBeCloseTo(0.25 - 0.1);
  });
  it('stop width follows swing: calm coin gets the min stop, wild coin the max', () => {
    expect(open(noFail, 'presets', 50, { swingPct: 0.01 }).o.pp!.stopDistance).toBeCloseTo(0.18);
    expect(open(noFail, 'presets', 50, { swingPct: 0.9 }).o.pp!.stopDistance).toBeCloseTo(0.40);
  });
  it('zero_delay strategy fills at the decision snapshot with no delay', () => {
    const ev: BookEvent[] = []; const book = new StrategyBook(STRATEGY_DEFS.zero_delay, noFail, (e) => ev.push(e));
    book.decide(dec(1, 'z', 0, 50));
    expect(book.open.has('z')).toBe(true);
  });
  it('bare-entry break-even shadow puts the stop at the raw entry price', () => {
    const ev: BookEvent[] = []; const book = new StrategyBook(STRATEGY_DEFS.presets, noFail, (e) => ev.push(e), { bareBreakEven: true });
    book.decide(dec(1, 'm', 0, 50)); book.onSnapshot(mk('m', 0, spot0)); book.onSnapshot(mk('m', 5000, spot0));
    const o = book.open.get('m')!; run(book, 'm', 5000, [2.1]);
    expect(o.pp!.beStopPrice).toBeCloseTo(o.entryPrice, 10);
  });
  it('open positions survive save / restore', () => {
    const { book, o } = open();
    const b2 = new StrategyBook(STRATEGY_DEFS.presets, noFail, () => {}); b2.restore(book.save());
    expect(b2.open.get('m')!.entryPrice).toBe(o.entryPrice); expect(b2.open.get('m')!.rawLeft).toBe(o.rawLeft);
  });
});

describe('replay equals live', () => {
  it('a stored day replays to exactly the same trades as the live path', () => {
    const db = new Db(':memory:');
    const closedLive: { strategy: string; mint: string; net: number; closeTs: number }[] = [];
    const eng = new Engine(cfg, db, (e) => { if (e.type === 'closed') closedLive.push({ strategy: e.strategy, mint: e.mint, net: e.net, closeTs: e.closeTs }); });
    let seed = 12345; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const mints = Array.from({ length: 12 }, (_, i) => `mint${i}`);
    const px = new Map(mints.map((m) => [m, spot0 * (1 + rnd())]));
    const decided = new Set<string>();
    const T0 = 1_700_000_000_000;
    for (let step = 0; step < 900; step++) {
      const ts = T0 + step * 2000;
      for (const [i, m] of mints.entries()) {
        const drift = i % 3 === 0 ? 1.004 : i % 3 === 1 ? 0.997 : 1.0;
        px.set(m, Math.max(spot0 * 0.05, px.get(m)! * drift * (1 + (rnd() - 0.5) * 0.03)));
        eng.snapshot({ mint: m, ts, ...atPrice(px.get(m)!), complete: step === 850 && i === 2 }, true);
        if (step === 20 + i * 15 && !decided.has(m)) {
          decided.add(m);
          const last = { mint: m, ts, ...atPrice(px.get(m)!), complete: false };
          const risk = (i * 9) % 100;
          const d = insertCandidate(db, { mint: m, ts, afterSnap: eng.lastSnapId, snap: last, risk, riskHand: risk, bucket: bucketOf(risk, cfg.risk.buckets), swing: 0.05 + rnd() * 0.2,
            buffer: 0.05, delays: { entry: 6900, exit: 6900, panic: 10350 }, score: 70, raw: {}, drivers: [], missing: [] });
          eng.decision(d);
        }
      }
    }
    expect(closedLive.length).toBeGreaterThan(10);
    expect(new Set(closedLive.map((c) => c.strategy)).size).toBe(4);      // all four strategies traded
    const data = loadReplayData(db, 0, Number.MAX_SAFE_INTEGER);
    const rep = replay(data, cfg);
    const key = (x: { strategy: string; mint: string; net: number; closeTs: number }) => `${x.strategy}|${x.mint}|${x.closeTs}|${x.net.toFixed(12)}`;
    expect(rep.map(key).sort()).toEqual(closedLive.map(key).sort());
  });
});

describe('optimizer plateau check', () => {
  it('search space is the one from the prompt and tp1 fraction never goes below 0.5', () => {
    const all = allParams();
    expect(all.length).toBe(3 * 3 * 5 * 5 * 4);
    expect(Math.min(...all.map((p) => p.tp1Fraction))).toBe(0.5);
  });
  it('rejects a lone spike, accepts a plateau', () => {
    const spike = allParams()[500];
    const spikeOnly = (q: ReturnType<typeof paramsOf>) => (keyOf(q) === keyOf(spike) ? 5 : -1);
    expect(plateauHolds(spike, spikeOnly)).toBe(false);
    expect(plateauHolds(spike, () => 0.3)).toBe(true);
    expect(neighbours(spike).length).toBeGreaterThanOrEqual(5);
    expect(neighbours(spike).every((n) => keyOf(n) !== keyOf(spike))).toBe(true);
  });
  it('the current presets are inside the grid', () => {
    for (const b of ['low', 'medium', 'high'] as const) expect(allParams().map(keyOf)).toContain(keyOf(paramsOf(cfg.presets[b])));
  });
});

describe('risk model (stage 2)', () => {
  it('AUC: perfect, random, ties', () => {
    expect(auc([1, 2, 3, 4], [0, 0, 1, 1])).toBe(1);
    expect(auc([4, 3, 2, 1], [0, 0, 1, 1])).toBe(0);
    expect(auc([1, 1, 1, 1], [0, 1, 0, 1])).toBe(0.5);
    expect(auc([1, 2], [0, 0])).toBeNaN();
  });
  it('logistic regression learns a clear signal and imputes missing values', () => {
    let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const rows = Array.from({ length: 400 }, () => { const top10 = rnd() * 50; const y = top10 + (rnd() - 0.5) * 10 > 25 ? 1 : 0; return { raw: { top10, dev: rnd() * 10, bundle: null } as Partial<RawFeatures>, y }; });
    const m = fit(rows.map((r) => vec(r.raw)), rows.map((r) => r.y), cfg.risk.model.l2);
    const p = rows.map((r) => predict(m, vec(r.raw)));
    expect(auc(p, rows.map((r) => r.y))).toBeGreaterThan(0.9);
    expect(predict(m, vec({ top10: 45 }))).toBeGreaterThan(predict(m, vec({ top10: 3 })));
  });
  it('dump label: -50% before 2x within 30 min', () => {
    const m = cfg.risk.model; const st = { price0: 1, ts0: 0 };
    expect(labelStep(st, 0.5, 1000, m)).toBe(1); expect(labelStep(st, 2, 1000, m)).toBe(0);
    expect(labelStep(st, 1.2, 31 * 60_000, m)).toBe(0); expect(labelStep(st, 1.2, 1000, m)).toBeNull();
    expect(labelFromPath(st, [{ ts: 1, price: 1.5 }, { ts: 2, price: 0.4 }, { ts: 3, price: 3 }], m)).toBe(1);
    expect(labelFromPath(st, [{ ts: 1, price: 2.5 }, { ts: 2, price: 0.4 }], m)).toBe(0);
  });
});

describe('reports', () => {
  it('per strategy and bucket breakdown', () => {
    const db = new Db(':memory:');
    const ins = db.d.prepare("INSERT INTO positions(mint,strategy,open_ts,close_ts,entry_price,tokens,cost_sol,pnl_sol,status,json) VALUES(?,?,?,?,?,?,?,?,'CLOSED',?)");
    ins.run('a', 'presets', 0, 10, 1, 0, 0.06, 0.05, JSON.stringify({ bucket: 'medium' }));
    ins.run('b', 'presets', 0, 10, 1, 0, 0.06, -0.02, JSON.stringify({ bucket: 'medium' }));
    ins.run('c', 'baseline', 0, 10, 1, 0, 0.1, -0.1, JSON.stringify({ bucket: 'flat' }));
    const rows = strategyBreakdown(db, 0);
    const med = rows.find((r) => r.strategy === 'presets' && r.bucket === 'medium')!;
    expect(med).toMatchObject({ trades: 2, wins: 1 }); expect(med.pnl).toBeCloseTo(0.03); expect(med.avgWin).toBeCloseTo(0.05); expect(med.avgLoss).toBeCloseTo(-0.02);
    expect(rows.length).toBe(2);
  });
});

import { chartShape } from '../src/risk/shape.js';
describe('chart shape (fake chart features)', () => {
  const ramp = Array.from({ length: 40 }, (_, i) => ({ ts: i * 3000, price: 1 + i * 0.01 }));
  const noisy = Array.from({ length: 40 }, (_, i) => ({ ts: i * 3000, price: 1 + 0.2 * Math.sin(i * 1.7) + (i % 3) * 0.05 }));
  it('a smooth one-way staircase scores efficiency 1, upShare 1, no dips', () => {
    const s = chartShape(ramp, []);
    expect(s.efficiency).toBeCloseTo(1); expect(s.upShare).toBeCloseTo(1); expect(s.drawdownRatio).toBeCloseTo(0);
  });
  it('a noisy chart has low efficiency and real dips', () => {
    const s = chartShape(noisy, []);
    expect(s.efficiency!).toBeLessThan(0.3); expect(s.upShare!).toBeLessThan(0.7);
  });
  it('one huge step dominates stepShare', () => {
    const p = ramp.map((x, i) => ({ ...x, price: x.price + (i >= 20 ? 1 : 0) }));
    expect(chartShape(p, []).stepShare!).toBeGreaterThan(0.6);
  });
  it('equal-size, evenly timed buys give gapCv and sizeCv of 0; too little data gives null', () => {
    const ev = Array.from({ length: 10 }, (_, i) => ({ ts: i * 1000, side: 'buy' as const, sol: 0.5, trader: '' }));
    const s = chartShape(ramp, ev); expect(s.sizeCv).toBeCloseTo(0); expect(s.gapCv).toBeCloseTo(0);
    expect(chartShape(ramp.slice(0, 5), []).efficiency).toBeNull();
  });
});

describe('migration close uses the last real curve price', () => {
  it('zeroed reserves after completion do not turn the sale into a total loss', () => {
    const { book, ev } = open(noFail, 'presets', 10); const t0 = 5000;
    book.onSnapshot(mk('m', t0 + 20_000, spot0));
    expect(book.open.has('m')).toBe(true);
    for (let i = 1; i <= 140; i++) book.onSnapshot({ mint: 'm', ts: t0 + 20_000 + i * 1000, vSol: 0n, vToken: 0n, complete: true });
    const closed = ev.find((e) => e.type === 'closed') as Extract<BookEvent, { type: 'closed' }>;
    expect(closed).toBeTruthy(); expect(closed.reason).toContain('migrated');
    expect(closed.net).toBeGreaterThan(-0.05);      // a small fee loss at most, not -100%
  });
});

import { poolAddress, decodePool, tokenAmount } from '../src/feed/pool.js';
describe('PumpSwap pool after migration', () => {
  const fx = JSON.parse(fs.readFileSync('tests/fixtures/pool_gw7rmn.json', 'utf8'));
  it('derives the real pool address and decodes the account (real migrated coin)', () => {
    expect(poolAddress(fx.mint)).toBe(fx.pool);
    const p = decodePool(Buffer.from(fx.data, 'base64'))!;
    expect(p.baseMint).toBe(fx.mint); expect(p.quoteMint).toBe('So11111111111111111111111111111111111111112');
    expect(p.virtualQuote < 0n && p.virtualQuote > -10_000_000_000n).toBe(true);      // negative on purpose: it is added to the vault balance (moves over time)
    const acct = Buffer.alloc(165); acct.writeBigUInt64LE(123456789n, 64);
    expect(tokenAmount(acct)).toBe(123456789n);
  });
  it('a held position survives the migration: curve zeroes, pool snapshots take over, no forced close', () => {
    const { book, ev } = open(noFail, 'presets', 10);
    for (let i = 1; i <= 5; i++) book.onSnapshot({ mint: 'm', ts: 30_000 + i * 1000, vSol: 0n, vToken: 0n, complete: true });
    expect(book.open.has('m')).toBe(true);                         // before: closed at once
    for (let i = 1; i <= 5; i++) book.onSnapshot({ ...mk('m', 40_000 + i * 1000, spot0 * 1.05), feeBps: 30 });
    expect(book.open.has('m')).toBe(true);
    expect(ev.some((e) => e.type === 'closed')).toBe(false);
  });
  it('pool fee tier is used on pool sells (30 bps pays less fee than the 125 bps curve fee)', () => {
    const run2 = (fee: number | undefined) => {
      const { book, ev } = open(noFail, 'presets', 10);
      const ts0 = 20_000; const e0 = book.open.get('m')!.entryPrice;
      book.onSnapshot({ ...mk('m', ts0, e0 * 3), ...(fee ? { feeBps: fee } : {}) });             // TP1 trigger
      for (let i = 1; i <= 6; i++) book.onSnapshot({ ...mk('m', ts0 + i * 1000, e0 * 3), ...(fee ? { feeBps: fee } : {}) });
      return (ev.find((e) => e.type === 'leg') as Extract<BookEvent, { type: 'leg' }>).sol;
    };
    expect(run2(30)).toBeGreaterThan(run2(undefined));
  });
  it('no pool price for 2 minutes after the curve completed: closed at the last real price', () => {
    const { book, ev } = open(noFail, 'presets', 10);
    for (let i = 1; i <= 130; i++) book.onSnapshot({ mint: 'm', ts: 5000 + i * 1000, vSol: 0n, vToken: 0n, complete: true });
    expect(ev.some((e) => e.type === 'closed' && e.reason.includes('no pool price'))).toBe(true);
  });
});
