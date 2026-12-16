import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ModeSwitch } from '../src/mode.js';
import { RiskEngine } from '../src/risk.js';
import { Store, startOfUtcDay } from '../src/store.js';
import { config, FakePrices, FakeTokens, swap, tempStore, W1 } from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reason = (d: { ok: boolean; reason?: string }) => (d.ok ? 'OK' : d.reason!);
const loss = (store: Store, pnl: number) =>
  store.recordTrade({ mode: 'dry-run', targetSignature: 's', wallet: W1, mint: 'X', side: 'sell', status: 'filled', pnlSol: pnl });
const hasResetKey = (store: Store) => (store as any).db.prepare(`SELECT 1 FROM kv WHERE key = 'daily_reset_ts'`).get() !== undefined;

test('starting or stopping a session, switching mode and reopening the store never reset the daily window', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'goof-dl-')), 'dl.db');
  let store = new Store(file, 10);
  loss(store, -0.2);
  assert.equal(store.dayStart(), startOfUtcDay());
  store.startSession('bot start');
  store.stopSession('kris');
  store.startSession('kris');
  const modes = new ModeSwitch('copy', path.join(path.dirname(file), 'mode.txt'));
  modes.set('analytic');
  modes.set('copy');
  store.close();
  store = new Store(file, 10); // a restart
  assert.equal(store.dayStart(), startOfUtcDay());
  assert.equal(hasResetKey(store), false, 'no daily_reset_ts was ever written');
  assert.ok(Math.abs(store.realizedPnlToday() - -0.2) < 1e-12, 'today\'s loss still counts');
});

test('after a manual reset buys resume, but stop again at twice the limit however often it is reset', async () => {
  const cfg = config({ limits: { maxDailyLossSol: 0.5 } });
  const store = tempStore();
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, async () => store.getPaperBalance(), new FakePrices() as any);

  loss(store, -0.6);
  assert.match(reason(await risk.checkBuy(swap())), /^daily loss limit hit/);

  await sleep(5);
  const r = store.resetDailyCounters();
  assert.ok(Math.abs(r.realizedToday - -0.6) < 1e-12, 'reports what was realized before the reset');
  assert.equal((await risk.checkBuy(swap())).ok, true, 'buys resume after the manual reset');

  await sleep(5);
  loss(store, -0.3); // -0.9 since midnight, -0.3 since the reset
  assert.equal((await risk.checkBuy(swap())).ok, true);

  await sleep(5);
  loss(store, -0.2); // -1.1 since midnight = past twice the limit
  assert.match(reason(await risk.checkBuy(swap())), /^hard daily loss cap hit/);

  await sleep(5);
  store.resetDailyCounters(); // resetting again does not help
  assert.match(reason(await risk.checkBuy(swap())), /^hard daily loss cap hit/);
});

test('maxDailyLossPercent stops buys at that share of the day\'s starting equity', async () => {
  const cfg = config({ limits: { maxDailyLossPercent: 25 } });
  const store = tempStore();
  // Cash after losses; start-of-day equity is cash + open cost - realized.
  let cash = 10;
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, async () => cash, new FakePrices() as any);

  loss(store, -2); cash = 8; // start equity 10, limit 2.5
  assert.equal((await risk.checkBuy(swap())).ok, true, '-2 is inside a 2.5 limit');

  loss(store, -0.6); cash = 7.4; // -2.6 realized, start equity still 10
  assert.match(reason(await risk.checkBuy(swap())), /^daily loss limit hit/);
});

test('losses from before midnight UTC do not count toward the hard cap', async () => {
  const cfg = config({ limits: { maxDailyLossSol: 0.5 } });
  const store = tempStore();
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, async () => store.getPaperBalance(), new FakePrices() as any);
  store.recordTrade({ mode: 'dry-run', targetSignature: 's', wallet: W1, mint: 'X', side: 'sell', status: 'filled', pnlSol: -5 });
  (store as any).db.prepare(`UPDATE trades SET ts = ?`).run(startOfUtcDay() - 3_600_000); // yesterday
  assert.equal((await risk.checkBuy(swap())).ok, true);
});
