import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DexPair } from '../src/tokenInfo.js';
import { WhatIfTracker, pickPriceSol, whatIfCategory } from '../src/whatif.js';

const MINT = 'So11111111111111111111111111111111111111112';

test('category: numbers and bracketed detail are folded away', () => {
  assert.equal(whatIfCategory('rug check: 5 wallet(s) funded by the creator hold 7.3% (max 5%) [top10 18.0%, top1 2.8%]'), 'rug check: # wallet(s) funded by the creator hold #% (max #%)');
  assert.equal(whatIfCategory('too slow: 11234 ms after the signal'), 'too slow: # ms after the signal');
});

test('pickPriceSol takes the deepest pair where the mint is the base token', () => {
  const pairs = [
    { baseToken: { address: MINT }, priceNative: '0.5', liquidity: { usd: 0 } },
    { baseToken: { address: MINT }, priceNative: '2', liquidity: { usd: 50000 } },
    { baseToken: { address: 'other' }, priceNative: '9', liquidity: { usd: 900000 } },
  ] as unknown as DexPair[];
  assert.equal(pickPriceSol(pairs, MINT), 2);
  assert.equal(pickPriceSol([], MINT), null);
});

test('tracker logs 10 m and 30 m once each, de-duplicates and drops finished entries', async () => {
  let t = 1_000_000;
  const lines: string[] = [];
  let price = 1.2;
  const w = new WhatIfTracker({
    now: () => t,
    emit: (l) => lines.push(l),
    fetchPrices: async (m) => new Map(m.map((x) => [x, price])),
  });
  w.record(MINT, 'COIN', 'market cap 30000 below 50000', 1);
  w.record(MINT, 'COIN', 'market cap 31000 below 50000', 1); // same category within 15 min: ignored
  assert.equal(w.size(), 1);
  t += 5 * 60_000;
  await w.check();
  assert.equal(lines.length, 0);
  t += 5 * 60_000;
  await w.check();
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /\[market cap #{1} below #\] 10m: \+20\.0%/);
  price = 0.5;
  t += 20 * 60_000;
  await w.check();
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /30m: -50\.0%/);
  assert.equal(w.size(), 0);
});

test('unreadable price logs n/a', async () => {
  let t = 0;
  const lines: string[] = [];
  const w = new WhatIfTracker({ now: () => t, emit: (l) => lines.push(l), fetchPrices: async () => new Map() });
  w.record(MINT, 'COIN', 'rug check: x', 1);
  t += 31 * 60_000;
  await w.check();
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /10m: n\/a/);
});

test('report parses whatif lines and summarizes per reason', async () => {
  const { parseWhatIf, summarize } = await import('../src/tools/whatifReport.js');
  const text = [
    '2026-11-25T20:30:00.000Z INFO  whatif AbCd..pump COIN [mc floor, mid (30-50K)] 10m: +25.0% | x',
    '2026-11-25T20:31:00.000Z INFO  whatif EfGh..pump COIN2 [mc floor, mid (30-50K)] 10m: -40.0% | x',
    '2026-11-25T20:32:00.000Z INFO  whatif IjKl..pump COIN3 [too slow: # ms after the signal] 10m: n/a | x',
    'unrelated line',
  ].join('\n');
  const rows = parseWhatIf(text);
  assert.equal(rows.length, 3);
  const s = summarize(rows);
  const mc = s.find((x) => x.key.startsWith('mc floor'))!;
  assert.equal(mc.n, 2);
  assert.equal(mc.big, 1);
  assert.equal(mc.crash, 1);
  assert.equal(s.find((x) => x.key.startsWith('too slow'))!.read, 0);
});
