import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Copier } from '../src/copier.js';
import { PaperExecutor, type Executor, type SellOptions } from '../src/executor.js';
import { RiskEngine } from '../src/risk.js';
import type { Fill } from '../src/types.js';
import { config, FakeNotifier, FakePrices, FakeTokens, MINT, swap, tempStore } from './helpers.js';

const COSTS = { slippagePercent: 1, platformFeePercent: 1, feePerTradeSol: 0.0005 };

/**
 * A "live" executor on top of the paper one: sells fail with the given messages first, then succeed.
 * Records the extra slippage asked for on each sell attempt.
 */
async function bot(failures: string[], rentAdjust?: Promise<number>) {
  const cfg = config();
  const store = tempStore();
  const prices = new FakePrices();
  const paper = new PaperExecutor(prices as any, COSTS, () => store.getPaperBalance());
  const attempts: (number | undefined)[] = [];
  const exec: Executor = {
    mode: 'live',
    buy: (m, s, f) => paper.buy(m, s, f),
    balance: () => paper.balance(),
    async sell(m: string, t: number, f: number | null, o?: SellOptions): Promise<Fill> {
      attempts.push(o?.extraSlippagePercent);
      const msg = failures.shift();
      if (msg) throw new Error(msg);
      const fill = { ...(await paper.sell(m, t, f)), signature: `our-sell-${attempts.length}` };
      return rentAdjust ? { ...fill, rentAdjust } : fill;
    },
  };
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, () => exec.balance(), prices as any);
  const notifier = new FakeNotifier();
  const copier = new Copier(store, risk, exec, notifier as any, cfg.notify, (w) => w.slice(0, 4), async () => 300);
  const waits: number[] = [];
  copier.sleep = async (ms) => void waits.push(ms);
  await copier.handle(swap());
  assert.ok(store.getPosition(MINT), 'bought');
  const trades = (status: string) => (store.recentTrades(50) as any[]).filter((t) => t.side === 'sell' && t.status === status);
  return { store, copier, attempts, waits, trades, notifier };
}

const SLIPPAGE = 'Jupiter swap Failed (tx abc): Slippage tolerance exceeded';

test('a sell that failed on-chain is retried quickly with more slippage, and only the success is recorded', async () => {
  const b = await bot([SLIPPAGE, SLIPPAGE]);
  assert.equal(await b.copier.exit(MINT, 1, 'stop-loss'), true);
  assert.equal(b.store.getPosition(MINT), undefined, 'closed');
  assert.deepEqual(b.attempts, [undefined, 5, 10]);
  assert.deepEqual(b.waits, [800, 1200]);
  assert.equal(b.trades('filled').length, 1);
  assert.equal(b.trades('failed').length, 0, 'no failed rows for attempts that a retry fixed');
});

test('after 3 retries the sell gives up (the monitor backoff takes over) and records one failure', async () => {
  const b = await bot([SLIPPAGE, SLIPPAGE, SLIPPAGE, SLIPPAGE, SLIPPAGE]);
  assert.equal(await b.copier.exit(MINT, 1, 'stop-loss'), false);
  assert.ok(b.store.getPosition(MINT), 'still open');
  assert.deepEqual(b.attempts, [undefined, 5, 10, 15]);
  const failed = b.trades('failed');
  assert.equal(failed.length, 1);
  assert.match(failed[0].reason, /Slippage tolerance exceeded \(after 4 attempts\)/);
});

test('never retried: the sale may have landed, did land, or there is nothing to sell', async () => {
  for (const msg of [
    'Jupiter execute failed after sending (timeout). It may still land: check the wallet; the bot did NOT record it.',
    'swap landed (tx x) but amounts unreadable. Check the wallet; the bot did NOT record it.',
    'no tokens of this mint in the wallet on-chain',
  ]) {
    const b = await bot([msg]);
    assert.equal(await b.copier.exit(MINT, 1, 'stop-loss'), false, msg);
    assert.equal(b.attempts.length, 1, `one attempt only: ${msg}`);
    assert.equal(b.waits.length, 0);
  }
});

test('mirrored target sells get the same fast retry', async () => {
  const b = await bot([SLIPPAGE]);
  await b.copier.handle(swap({ side: 'sell', preTokenBalance: 1000, tokenAmount: 1000 }));
  assert.equal(b.store.getPosition(MINT), undefined);
  assert.deepEqual(b.attempts, [undefined, 5]);
});

test('paper mode never retries', async () => {
  const cfg = config();
  const store = tempStore();
  const prices = new FakePrices();
  const paper = new PaperExecutor(prices as any, COSTS, () => store.getPaperBalance());
  let calls = 0;
  const exec: Executor = {
    mode: 'dry-run',
    buy: (m, s, f) => paper.buy(m, s, f),
    balance: () => paper.balance(),
    async sell() {
      calls++;
      throw new Error(SLIPPAGE);
    },
  };
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, () => exec.balance(), prices as any);
  const copier = new Copier(store, risk, exec, new FakeNotifier() as any, cfg.notify, (w) => w, async () => 300);
  copier.sleep = async () => {};
  await copier.handle(swap());
  assert.equal(await copier.exit(MINT, 1, 'stop-loss'), false);
  assert.equal(calls, 1);
});

test('background close: a different rent than booked corrects the trade and the closed position', async () => {
  let settle!: (d: number) => void;
  const b = await bot([], new Promise<number>((r) => (settle = r)));
  assert.equal(await b.copier.exit(MINT, 1, 'max hold'), true);
  const before = (b.store.recentClosed(1) as any[])[0];
  const tradeBefore = b.trades('filled')[0];
  settle(-0.002); // the close failed: the booked rent did not come back
  await new Promise((r) => setImmediate(r));
  const after = (b.store.recentClosed(1) as any[])[0];
  assert.ok(Math.abs(after.proceeds_sol - (before.proceeds_sol - 0.002)) < 1e-12);
  assert.ok(Math.abs(after.pnl_sol - (before.pnl_sol - 0.002)) < 1e-12);
  assert.ok(Math.abs(after.pnl_pct - (after.pnl_sol / after.cost_sol) * 100) < 1e-9);
  const tradeAfter = b.trades('filled')[0];
  assert.ok(Math.abs(tradeAfter.sol_amount - (tradeBefore.sol_amount - 0.002)) < 1e-12);
  assert.ok(Math.abs(tradeAfter.pnl_sol - (tradeBefore.pnl_sol - 0.002)) < 1e-12);
});

test('background close: the usual case (rent as booked) changes nothing', async () => {
  const b = await bot([], Promise.resolve(0));
  await b.copier.exit(MINT, 1, 'max hold');
  const before = (b.store.recentClosed(1) as any[])[0];
  await new Promise((r) => setImmediate(r));
  assert.deepEqual((b.store.recentClosed(1) as any[])[0], before);
});

test('paper write-off: no sell quote for long enough = closed at 0, one Slack failure, then a write-off', async () => {
  const cfg = config();
  const store = tempStore();
  const prices = new FakePrices();
  const paper = new PaperExecutor(prices as any, COSTS, () => store.getPaperBalance());
  let reason = 'Jupiter /order HTTP 400: Failed to get quotes';
  const exec: Executor = {
    mode: 'dry-run',
    buy: (m, s, f) => paper.buy(m, s, f),
    balance: () => paper.balance(),
    async sell() {
      throw new Error(reason);
    },
  };
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, () => exec.balance(), prices as any);
  const notifier = new FakeNotifier();
  const copier = new Copier(store, risk, exec, notifier as any, cfg.notify, (w) => w, async () => 300);
  copier.writeOffNoQuoteMs = 50;
  await copier.handle(swap());
  const cost = store.getPosition(MINT)!.cost_sol;
  const fails = () => notifier.messages.filter((m) => m.includes('SELL') && m.includes('failed')).length;
  assert.equal(await copier.exit(MINT, 1, 'stop'), false);
  assert.equal(await copier.exit(MINT, 1, 'stop'), false, 'not old enough yet');
  assert.equal(fails(), 1, 'only the first no-quote failure is posted');
  reason = 'fetch failed'; // a network error resets the clock
  assert.equal(await copier.exit(MINT, 1, 'stop'), false);
  reason = 'Jupiter /order HTTP 400: Failed to get quotes';
  assert.equal(await copier.exit(MINT, 1, 'stop'), false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(await copier.exit(MINT, 1, 'stop'), true);
  assert.equal(store.getPosition(MINT), undefined);
  const closed = (store.recentClosed(1) as any[])[0];
  assert.equal(closed.proceeds_sol, 0);
  assert.ok(Math.abs(closed.pnl_sol + cost) < 1e-12);
  assert.ok(notifier.messages.some((m) => m.includes('WRITE-OFF')));
});

test('write-off is off by default and never in live mode', async () => {
  const b = await bot(Array(100).fill('Jupiter /order HTTP 400: Failed to get quotes'));
  b.copier.writeOffNoQuoteMs = 1;
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await b.copier.exit(MINT, 1, 'stop');
  }
  assert.ok(b.store.getPosition(MINT), 'live position is never written off');
});
