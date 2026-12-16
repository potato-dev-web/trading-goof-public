import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClusterDetector } from '../src/cluster.js';
import { MINT, W1, W2, W3 } from './helpers.js';

const MIN = 60_000;

test('cluster fires when the 2nd different wallet buys inside the window, once per coin', () => {
  const d = new ClusterDetector(2, 10 * MIN);
  assert.equal(d.onBuy(MINT, W1, 0), null);
  assert.equal(d.onBuy(MINT, W1, MIN), null, 'same wallet buying again is not a cluster');
  assert.deepEqual(new Set(d.onBuy(MINT, W2, 5 * MIN)), new Set([W1, W2]));
  assert.equal(d.onBuy(MINT, W3, 6 * MIN), null, 'no repeat signal for the same coin');
});

test('cluster: buys outside the window do not count; 3-wallet minimum', () => {
  const d = new ClusterDetector(2, 10 * MIN);
  d.onBuy(MINT, W1, 0);
  assert.equal(d.onBuy(MINT, W2, 11 * MIN), null, 'W1 bought too long ago');
  const d3 = new ClusterDetector(3, 10 * MIN);
  d3.onBuy(MINT, W1, 0);
  assert.equal(d3.onBuy(MINT, W2, MIN), null);
  assert.equal(d3.onBuy(MINT, W3, 2 * MIN)?.length, 3);
});

test('cluster: same coin can signal again after the cooldown', () => {
  const d = new ClusterDetector(2, 10 * MIN, 60 * MIN);
  d.onBuy(MINT, W1, 0);
  assert.ok(d.onBuy(MINT, W2, MIN));
  d.onBuy(MINT, W1, 70 * MIN);
  assert.ok(d.onBuy(MINT, W3, 71 * MIN), 'after cooldown');
});
