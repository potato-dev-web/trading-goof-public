import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, initState, isDip, step, type Bar, type SimpleParams } from '../src/simpleBot.js';

const p: SimpleParams = { ...DEFAULTS, slipPct: 0, feePct: 0 };
const T0 = Date.UTC(2026, 0, 1);
const bar = (i: number, o: number, h: number, l: number, c: number): Bar => ({ t: T0 + i * 60_000, o, h, l, c });

/** 60 flat candles at 100, then one closing at 94 (6% under the 60-min high). */
function dipHistory(): Bar[] {
  const bars: Bar[] = [];
  for (let i = 0; i < 60; i++) bars.push(bar(i, 100, 100, 100, 100));
  bars.push(bar(60, 100, 100, 94, 94));
  return bars;
}

test('isDip: 6% under the 60-min high is a dip, 4% is not', () => {
  const b = dipHistory();
  assert.equal(isDip(b, p), true);
  b[60] = bar(60, 100, 100, 96, 96);
  assert.equal(isDip(b, p), false);
});

test('isDip: a high older than the window does not count', () => {
  const bars: Bar[] = [bar(0, 120, 120, 120, 120)];
  for (let i = 1; i < 62; i++) bars.push(bar(i, 100, 100, 100, 100));
  bars.push(bar(62, 100, 100, 99, 99));
  assert.equal(isDip(bars, p), false);
});

test('buys at the forming candle open with 1/3 of the balance at 3x, sells at +5%', () => {
  const st = initState(p, T0);
  const closed = dipHistory();
  const forming = bar(61, 94, 94, 94, 94);
  const now = forming.t + 5_000;
  const ev = step(st, 'SOLUSDT', closed, forming, now, p);
  assert.equal(ev.opened.length, 1);
  const pos = ev.opened[0]!;
  assert.equal(pos.entry, 94);
  assert.ok(Math.abs(pos.margin - 100 / 3) < 1e-9);
  assert.ok(Math.abs(pos.qty * pos.entry - 100) < 1e-9); // 3x of $33.33
  assert.ok(Math.abs(pos.stop - 94 * 0.75) < 1e-9);
  // next candle reaches +5%
  const ev2 = step(st, 'SOLUSDT', [...closed, bar(61, 94, 99, 94, 98)], bar(62, 98, 98, 98, 98), now + 60_000, p);
  assert.equal(ev2.closed.length, 1);
  assert.equal(ev2.closed[0]!.reason, 'tp');
  assert.ok(Math.abs(ev2.closed[0]!.pnlUsd - 5) < 1e-9); // $100 position * 5%
  assert.ok(Math.abs(st.balance - 105) < 1e-9);
});

test('stop wins when stop and TP are in the same candle; no re-entry during the cooldown', () => {
  const st = initState(p, T0);
  const closed = dipHistory();
  step(st, 'SOLUSDT', closed, bar(61, 94, 94, 94, 94), bar(61, 0, 0, 0, 0).t + 5_000, p);
  const wild = bar(61, 94, 200, 50, 94);
  const ev = step(st, 'SOLUSDT', [...closed, wild], null, wild.t + 61_000, p);
  assert.equal(ev.closed[0]!.reason, 'stop');
  assert.ok(Math.abs(ev.closed[0]!.pnlUsd - -25) < 1e-9); // -25% price on a $100 position
  // still a dip on the next candle, but within the 60 min cooldown
  const later = bar(62, 70, 70, 70, 70);
  const ev2 = step(st, 'SOLUSDT', [...closed, wild, later], bar(63, 70, 70, 70, 70), later.t + 61_000, p);
  assert.equal(ev2.opened.length, 0);
});

test('time exit after the max hold; stale candles after a restart do not open positions', () => {
  const st = initState(p, T0);
  const closed = dipHistory();
  // processed 10 minutes late: no entry
  const ev = step(st, 'SOLUSDT', closed, bar(61, 94, 94, 94, 94), closed[60]!.t + 10 * 60_000, p);
  assert.equal(ev.opened.length, 0);

  const st2 = initState({ ...p, maxHoldH: 1 }, T0);
  const p2 = { ...p, maxHoldH: 1 };
  step(st2, 'SOLUSDT', closed, bar(61, 94, 94, 94, 94), bar(61, 0, 0, 0, 0).t + 5_000, p2);
  const flat: Bar[] = [];
  for (let i = 61; i < 121; i++) flat.push(bar(i, 95, 95, 95, 95));
  const ev2 = step(st2, 'SOLUSDT', [...closed, ...flat], null, flat[59]!.t + 61_000, p2);
  assert.equal(ev2.closed.length, 1);
  assert.equal(ev2.closed[0]!.reason, 'time');
});

test('per-coin override: memes use a 15-min window and +10% TP, majors keep 60 min / +5%', () => {
  const po: SimpleParams = { ...p, overrides: { PEPEUSDT: { windowMin: 15, tpPct: 10, cooldownMin: 15 } } };
  // high of 100 was 30 min ago, then flat 96, now 94: only 2% under the 15-min high, 6% under the 60-min high
  const bars: Bar[] = [];
  for (let i = 0; i < 30; i++) bars.push(bar(i, 100, 100, 100, 100));
  for (let i = 30; i < 60; i++) bars.push(bar(i, 96, 96, 96, 96));
  bars.push(bar(60, 96, 96, 94, 94));
  const now = bar(61, 0, 0, 0, 0).t + 5_000;
  const st = initState(po, T0);
  assert.equal(step(st, 'PEPEUSDT', bars, bar(61, 94, 94, 94, 94), now, po).opened.length, 0);
  assert.equal(step(st, 'SOLUSDT', bars, bar(61, 94, 94, 94, 94), now, po).opened.length, 1);
  assert.ok(Math.abs(st.positions.SOLUSDT!.tp - 94 * 1.05) < 1e-9);
  // a fast 6% drop inside 15 min triggers the meme rule, with a +10% target
  const fast = [...bars.slice(0, 60), bar(60, 96, 96, 90, 90)];
  const st2 = initState(po, T0);
  const ev = step(st2, 'PEPEUSDT', fast, bar(61, 90, 90, 90, 90), now, po);
  assert.equal(ev.opened.length, 1);
  assert.ok(Math.abs(ev.opened[0]!.tp - 99) < 1e-9);
});

test('margin is capped by free cash when other coins are open', () => {
  const st = initState(p, T0);
  for (const s of ['SOLUSDT', 'BTCUSDT', 'ETHUSDT']) step(st, s, dipHistory(), bar(61, 94, 94, 94, 94), bar(61, 0, 0, 0, 0).t + 5_000, p);
  assert.equal(Object.keys(st.positions).length, 3);
  const total = Object.values(st.positions).reduce((s, x) => s + x.margin, 0);
  assert.ok(total <= 100 + 1e-9);
});
