import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionReport, formatDuration } from '../src/sessionReport.js';
import { MINT, MINT2, tempStore, W1, W2 } from './helpers.js';

const extras = { mode: 'dry-run', openPositions: 0, unrealizedPnl: 0, solPln: 500, label: (w: string) => (w === W1 ? 'alpha' : 'beta') };

test('sessions: start, stop, only one open at a time', () => {
  const store = tempStore();
  assert.equal(store.openSession(), undefined);
  const a = store.startSession('bot start', 1000);
  assert.equal(store.openSession()!.id, a.id);
  const b = store.startSession('kris', 2000); // closes a first
  assert.equal(store.openSession()!.id, b.id);
  const stopped = store.stopSession('kris', 3000)!;
  assert.equal(stopped.stopped_ts, 3000);
  assert.equal(store.openSession(), undefined);
  assert.equal(store.stopSession('kris'), undefined);
  assert.equal(store.lastSession()!.id, b.id);
});

test('session report counts only trades inside the window', async () => {
  const store = tempStore();
  const base = { mode: 'dry-run', targetSignature: 's', side: 'buy' as const };
  store.recordTrade({ ...base, wallet: W1, mint: MINT, status: 'filled', solAmount: 9 }); // before the session
  await new Promise((r) => setTimeout(r, 5));
  const s = store.startSession('kris');

  store.recordTrade({ ...base, wallet: W1, mint: MINT, status: 'filled', solAmount: 0.02 });
  store.recordTrade({ ...base, wallet: W2, mint: MINT2, status: 'filled', solAmount: 0.02 });
  store.recordTrade({ ...base, side: 'sell', wallet: W1, mint: MINT, status: 'filled', solAmount: 0.03, pnlSol: 0.01 });
  store.recordTrade({ ...base, side: 'sell', wallet: W2, mint: MINT2, status: 'filled', solAmount: 0.015, pnlSol: -0.005 });
  store.recordTrade({ ...base, wallet: W1, mint: MINT, status: 'rejected', reason: 'size 0.004 SOL below minSolPerTrade' });
  store.recordTrade({ ...base, wallet: W1, mint: MINT, status: 'rejected', reason: 'size 0.002 SOL below minSolPerTrade' });
  store.recordTrade({ ...base, wallet: W1, mint: MINT, status: 'failed', reason: 'order o1 expired' });
  const stopped = store.stopSession('kris')!;

  const r = sessionReport(store, stopped, { ...extras, openPositions: 1, unrealizedPnl: -0.002 });
  assert.match(r, /Session report #/);
  assert.match(r, /Buys: 2 · 0\.0400 SOL spent/); // the 9 SOL buy before the session is not counted
  assert.match(r, /Sells: 2 · 0\.0450 SOL received/);
  assert.match(r, /Realized PnL: \+0\.0050 SOL\* \(\+2\.50 PLN\)/);
  assert.match(r, /Still open: 1 .*-0\.0020 SOL.*total \+0\.0030 SOL/);
  assert.match(r, /Per wallet: alpha \+0\.0100 SOL \(1 sells\), beta -0\.0050 SOL \(1 sells\)/);
  assert.match(r, /Skipped: 2 \(2x size # SOL below minSolPerTrade\)/);
  assert.match(r, /Failed: 1/);
});

test('empty session says so; running session says still running', () => {
  const store = tempStore();
  const s = store.startSession('kris');
  const r = sessionReport(store, s, extras);
  assert.match(r, /still running/);
  assert.match(r, /No trades in this session/);
  assert.match(r, /Closed positions: none/);
});

test('duration formatting', () => {
  assert.equal(formatDuration(5 * 60_000), '5m');
  assert.equal(formatDuration(125 * 60_000), '2h 5m');
  assert.equal(formatDuration(26 * 3_600_000), '1d 2h');
});
