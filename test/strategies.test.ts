import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trendFromPairs, trendScore, type TrendInput } from '../src/trend.js';
import { atr, backtest, ema, initState, step, type Candle, type PerpsParams } from '../src/perps.js';
import { config } from './helpers.js';

const rules = { maxPumpM5Pct: 80, maxDumpH1Pct: 30, maxTop10Pct: 50 };
const strong: TrendInput = { m5: 8, h1: 25, buysM5: 70, sellsM5: 40, volM5: 20_000, volH1: 100_000, top10Pct: 20 };

test('trend: strong healthy coin scores 100; weak one scores low', () => {
  assert.equal(trendScore(strong, rules).score, 100);
  assert.equal(trendScore(strong, rules).reject, null);
  const weak = trendScore({ m5: -3, h1: -5, buysM5: 10, sellsM5: 20, volM5: 1000, volH1: 60_000, top10Pct: 40 }, rules);
  assert.equal(weak.score, 10); // only 'alive' (30 trades in 5 min)
});

test('trend: hard rejects for pumped, dumping and concentrated coins', () => {
  assert.match(trendScore({ ...strong, m5: 120 }, rules).reject!, /already up 120%/);
  assert.match(trendScore({ ...strong, h1: -45 }, rules).reject!, /down 45% in 1 h/);
  assert.match(trendScore({ ...strong, top10Pct: 70 }, rules).reject!, /top-10 wallets hold 70%/);
});

test('trend: picks the most liquid pair; no pairs = no data', () => {
  const t = trendFromPairs(
    [
      { liquidity: { usd: 100 }, priceChange: { m5: 99 } },
      { liquidity: { usd: 50_000 }, priceChange: { m5: 5, h1: 10 }, txns: { m5: { buys: 3, sells: 1 } }, volume: { m5: 10, h1: 60 } },
    ],
    null,
  )!;
  assert.equal(t.m5, 5);
  assert.equal(t.buysM5, 3);
  assert.equal(trendFromPairs([], null), null);
});

const P = (): PerpsParams => ({
  ...config().strategy.perps, enabled: true, fastEma: 2, slowEma: 3, trendEma: 4, atrPeriod: 2,
  slippagePct: 0, openFeePct: 0, closeFeePct: 0, borrowPctPerHour: 0,
});
const H = 3_600_000;
const candle = (i: number, close: number, high = close, low = close, open = close): Candle => ({
  openTime: i * H, open, high, low, close, closeTime: (i + 1) * H - 1,
});

test('ema and atr basics', () => {
  assert.deepEqual(ema([1, 2, 3, 4], 2).map((v) => (Number.isNaN(v) ? null : v)), [null, 1.5, 2.5, 3.5]);
  const a = atr([candle(0, 10, 11, 9), candle(1, 10, 12, 10)], 2);
  assert.equal(a[1], 2);
});

test('perps: long pays size x move; short pays when price falls; fees come off', () => {
  const p = { ...P(), leverage: 2, collateralPct: 50, startingUsd: 100 };
  const st = initState(p);
  step(st, candle(0, 100), 'long', 5, p); // collateral 50, size 100, stop 90
  assert.equal(st.position?.sizeUsd, 100);
  const r = step(st, candle(1, 110), 'flat', 5, p);
  assert.ok(Math.abs(r.closed!.pnlUsd - 10) < 1e-9);
  assert.ok(Math.abs(st.balanceUsd - 110) < 1e-9);

  const f = { ...p, openFeePct: 0.1, closeFeePct: 0.1 };
  const s2 = initState(f);
  step(s2, candle(0, 100), 'short', 5, f);
  const r2 = step(s2, candle(1, 90), 'flat', 5, f);
  assert.ok(Math.abs(r2.closed!.pnlUsd - (10 - 0.2)) < 1e-9, `short pnl ${r2.closed!.pnlUsd}`);
});

test('perps: stop-loss hits on the candle low, fills at the open on a gap, then no same-side re-entry', () => {
  const p = { ...P(), stopAtr: 2 };
  const st = initState(p);
  step(st, candle(0, 100), 'long', 5, p); // stop 90
  const r = step(st, candle(1, 95, 101, 89, 99), 'long', 5, p);
  assert.equal(r.closed!.reason, 'stop-loss');
  assert.equal(r.closed!.exit, 90);
  assert.equal(st.position, null, 'blocked: not re-entered long right away');
  step(st, candle(2, 96), 'flat', 5, p);
  step(st, candle(3, 97), 'long', 5, p);
  assert.equal((st.position as { side: string } | null)?.side, 'long', 're-entered once the signal reset');
  const gap = step(st, candle(4, 80, 80, 78, 80), 'long', 5, p);
  assert.equal(gap.closed!.exit, 80, 'gap through the stop fills at the open');
});

test('perps: a loss never exceeds the collateral (liquidation)', () => {
  const p = { ...P(), leverage: 5, stopAtr: 100 };
  const st = initState(p);
  step(st, candle(0, 100), 'long', 5, p);
  const r = step(st, candle(1, 10, 100, 10, 100), 'long', 5, p);
  assert.equal(r.closed!.reason, 'liquidated');
  assert.ok(r.closed!.pnlUsd >= -st.trades[0]!.sizeUsd / 5 - 1e-9);
  assert.ok(st.balanceUsd >= 50 - 1e-9);
});

test('perps backtest: steady uptrend makes money long; result is consistent', () => {
  const c = Array.from({ length: 60 }, (_, i) => candle(i, 100 + i, 100 + i + 0.5, 100 + i - 0.5));
  const r = backtest(c, P());
  assert.ok(r.endUsd > r.startUsd, `end ${r.endUsd}`);
  assert.ok(r.trades.every((t) => t.side === 'long'));
});
