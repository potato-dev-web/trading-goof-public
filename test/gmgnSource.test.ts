import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gmgnCandidates, makersFromFeed } from '../src/gmgnSource.js';
import { WalletScout } from '../src/scout.js';
import { tempStore, W1, W2, W3 } from './helpers.js';

const NOW = Date.UTC(2026, 10, 13, 22);
const sec = (minAgo: number) => Math.floor((NOW - minAgo * 60_000) / 1000);

test('makersFromFeed: recent buys only, smart_degen first, then most buys; tiny and old trades ignored', () => {
  const list = [
    { maker: W1, side: 'buy', timestamp: sec(5), amount_usd: 300, maker_info: { tags: ['kol'] } },
    { maker: W1, side: 'buy', timestamp: sec(10), amount_usd: 300, maker_info: { tags: ['kol'] } },
    { maker: W2, side: 'buy', timestamp: sec(3), amount_usd: 500, maker_info: { tags: ['smart_degen'] } },
    { maker: W3, side: 'sell', timestamp: sec(1), amount_usd: 900 }, // sells don't make a lead
    { maker: 'old', side: 'buy', timestamp: sec(500), amount_usd: 900 }, // older than 2 h
    { maker: 'tiny', side: 'buy', timestamp: sec(1), amount_usd: 5 }, // dust
  ];
  assert.deepEqual(makersFromFeed(list, { now: NOW }), [W2, W1]);
});

test('gmgnCandidates: calls the right feed and accepts {list} or a bare array', async () => {
  const calls: string[][] = [];
  const item = { maker: W1, side: 'buy', timestamp: Math.floor(Date.now() / 1000), amount_usd: 100 };
  const runner = { run: async (a: string[]) => (calls.push(a), calls.length === 1 ? { list: [item] } : [item]) };
  assert.deepEqual(await gmgnCandidates(runner, 'smartmoney'), [W1]);
  assert.deepEqual(await gmgnCandidates(runner, 'kol'), [W1]);
  assert.deepEqual(calls[0], ['track', 'smartmoney', '--chain', 'sol', '--limit', '200']);
  assert.equal(calls[1]![1], 'kol');
});

test('scout: source leads come first, deduplicated, skip list respected, a failing source is skipped', async () => {
  const scout = new WalletScout({} as any, tempStore(), {
    scanTransactions: 10, historyTransactions: 10, pauseMs: 0, pumpfun: false,
    sources: [
      { name: 'smart', fetch: async () => [W1, W2] },
      { name: 'broken', fetch: async () => { throw new Error('401'); } },
      { name: 'kol', fetch: async () => [W2, W3] },
    ],
  });
  assert.deepEqual(await scout.candidates(new Set([W1])), [W2, W3]);
});
