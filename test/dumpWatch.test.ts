import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dumpSignal, type DumpCfg, type Tick } from '../src/dumpWatch.js';

const cfg: DumpCfg = {
  minProfitPct: 5, dropPct: 5, blowoffPct: 15, blowoffReversalPct: 2.5, buyShareDropPts: 15, noiseMult: 2.5, confirmSeconds: 10, breakBufferPct: 1, liquidityDropPct: 50,
  smallTrails: [{ activatePct: 5, trailPct: 2.5 }, { activatePct: 10, trailPct: 4 }],
};
const ENTRY = 1;
/** Tape from prices, one sample every `step` seconds, ending at t = 1_000_000. */
function tape(prices: number[], step = 5, buys = 60, sells = 40): Tick[] {
  const end = 1_000_000;
  return prices.map((price, i) => ({ t: end - (prices.length - 1 - i) * step * 1000, price, buys, sells }));
}
const peakOf = (t: Tick[]) => Math.max(ENTRY, ...t.map((x) => x.price));
const sig = (t: Tick[]) => dumpSignal(t, ENTRY, peakOf(t), cfg);
/** Same, with the small-profit trail off, to isolate the other rules. */
const sigNT = (t: Tick[]) => dumpSignal(t, ENTRY, peakOf(t), { ...cfg, smallTrails: [] });

test('dumpWatch: steady climb and a flat hold give no signal', () => {
  assert.equal(sig(tape([1, 1.01, 1.02, 1.03, 1.04, 1.05, 1.06, 1.07, 1.08, 1.09])), null);
  assert.equal(sig(tape([1, 1, 1.001, 1, 0.999, 1, 1, 1.001, 1, 1])), null);
});

test('dumpWatch: small-profit trail arms at +5% and sells 2.5% off the peak; the +10% tier trails 4%', () => {
  const small = tape([1, 1.03, 1.06, 1.08, 1.085, 1.056]); // peak +8.5%, 2.7% off the peak
  assert.match(sig(small)!, /small-profit trail: 2\.7% off the peak/);
  const held = tape([1, 1.03, 1.06, 1.08, 1.085, 1.07]); // 1.4% off: keep holding
  assert.equal(sig(held), null);
  const big = tape([1, 1.05, 1.1, 1.15, 1.2, 1.16], 15); // peak +20%, tier 2 trail 4%: 3.3% off, keep
  assert.equal(sig(big), null);
  const big2 = tape([1, 1.05, 1.1, 1.15, 1.2, 1.15], 15); // 4.2% off
  assert.match(sig(big2)!, /small-profit trail/);
});

/** 5 minutes of 5 s samples; `priceAt(ageSec)` gives the price at that age (0 = now). */
function longTape(priceAt: (age: number) => number): Tick[] {
  const out: Tick[] = [];
  for (let age = 295; age >= 0; age -= 5) out.push({ t: 1_000_000 - age * 1000, price: priceAt(age), buys: 60, sells: 40 });
  return out;
}

test('dumpWatch: a dump candle needs to hold for confirmSeconds; a one-sample wick is ignored, a crash is not', () => {
  const flat = (low: (age: number) => number) => longTape((age) => (age <= 15 ? low(age) : 1.17));
  assert.equal(sigNT(flat((age) => (age === 0 ? 1.10 : 1.17))), null, 'one low sample is a wick');
  assert.match(sigNT(flat(() => 1.10))!, /dump candle: .* for 10s/, 'held 15 s under the floor');
  // 14% off the high (2x-3x the 5% floor): one sample is not enough, two in a row are
  assert.equal(sigNT(flat((age) => (age === 0 ? 1.0 : 1.17))), null, 'one 14% sample could be a bad print');
  assert.match(sigNT(flat((age) => (age <= 5 ? 1.0 : 1.17)))!, /crash, confirmed/, 'two in a row confirm it');
  // a second sample that bounces back is not confirmation
  const bounce = flat((age) => (age === 0 ? 1.05 : age === 5 ? 1.0 : 1.17));
  assert.equal(sigNT(bounce), null, 'bouncing: wait');
  // 3x the floor (>= 15%) is sold at once
  assert.match(sigNT(flat((age) => (age === 0 ? 0.95 : 1.17)))!, /crash\)/, 'a 19% single sample does not wait');
});

test('dumpWatch: a choppy coin needs a bigger drop than a calm one to count as a dump candle', () => {
  const wob = (age: number) => 1.17 * (1 + 0.04 * Math.sin(age)); // roughly +-4% wobble all the time
  const calm = longTape((age) => (age <= 15 ? 1.10 : 1.17));
  assert.match(sigNT(calm)!, /dump candle/);
  const choppy = longTape((age) => (age <= 15 ? 1.10 : wob(age)));
  assert.equal(sigNT(choppy), null, 'a 6% dip is inside the normal range of this coin');
});

// Staircase like the JENSEN chart: each minute a box 4% higher than the last, small wobble inside the box.
const stair = (last: number | null) =>
  longTape((age) => {
    if (age === 0 && last !== null) return last;
    const box = 1.16 - 0.04 * Math.floor(age / 60);
    return box * (1 + 0.012 * Math.sin(age));
  });

test('dumpWatch: in a staircase uptrend, a pullback that holds above the last higher low is not a dump', () => {
  const tapeIn = stair(null);
  assert.equal(sigNT(tapeIn), null, 'wobble inside the box');
  const dip = stair(null);
  for (const x of dip.slice(-3)) x.price = 1.115; // ~5% under the 30 s high, still above the last box low (~1.107)
  assert.equal(sigNT(dip), null, 'the dip that used to trigger a sale');
  // and the same dip with no staircase behind it is sold
  const noStairs = longTape((age) => (age <= 15 ? 1.10 : 1.17)); // 6% under the high, held 15 s
  assert.match(sigNT(noStairs)!, /dump candle/);
});

test('dumpWatch: the staircase breaking below the last higher low is the exit', () => {
  const broke = stair(null);
  for (const x of broke.slice(-2)) x.price = 1.09;
  const r = sig(broke);
  assert.match(r!, /uptrend broken/);
});

test('dumpWatch: blow-off top, then the first step back', () => {
  // +18% inside a minute from a low of 1.0, then price steps 3% back off the 1.18 high
  const t = tape([1.0, 1.02, 1.06, 1.11, 1.15, 1.18, 1.145]);
  // trail would fire first (peak +18%, 3% off the peak < 4% tier): use a looser trail to isolate the pattern
  const noTrail = dumpSignal(t, ENTRY, peakOf(t), { ...cfg, smallTrails: [] });
  assert.match(noTrail!, /blow-off top/);
  const still = tape([1.0, 1.02, 1.06, 1.11, 1.15, 1.18, 1.175]);
  assert.equal(dumpSignal(still, ENTRY, peakOf(still), { ...cfg, smallTrails: [] }), null, 'not yet a step back');
});

test('dumpWatch: lower highs that break the previous low sell a position in profit', () => {
  // 15 s buckets, 3 samples each: tops 1.12 > 1.10 > 1.09 > 1.08, last price under the previous bucket's low
  const prices = [1.1, 1.12, 1.1, 1.09, 1.1, 1.08, 1.07, 1.09, 1.06, 1.06, 1.08, 1.055];
  const t = tape(prices, 5);
  const r = dumpSignal(t, ENTRY, peakOf(t), { ...cfg, smallTrails: [], dropPct: 50 });
  assert.match(r!, /lower highs/);
  // same shape but not in profit enough: no pattern exit
  const low = tape(prices.map((p) => p - 0.08), 5);
  assert.equal(dumpSignal(low, ENTRY, peakOf(low), { ...cfg, smallTrails: [], dropPct: 50 }), null);
});

test('dumpWatch: buyers leaving while price slips', () => {
  const t = tape([1.10, 1.10, 1.10, 1.10, 1.10, 1.10, 1.10, 1.10, 1.10, 1.10, 1.095, 1.09, 1.085]);
  for (let i = 0; i < t.length; i++) Object.assign(t[i]!, i < 3 ? { buys: 70, sells: 30 } : { buys: 40, sells: 60 });
  const r = dumpSignal(t, ENTRY, peakOf(t), { ...cfg, smallTrails: [], dropPct: 50 });
  assert.match(r!, /buyers leaving/);
});

test('dumpWatch: too little data gives no signal', () => {
  assert.equal(sig(tape([1, 1.2])), null);
});
