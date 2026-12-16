import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Copier } from '../src/copier.js';
import { PaperExecutor } from '../src/executor.js';
import { RiskEngine } from '../src/risk.js';
import { config, FakeNotifier, FakePrices, FakeTokens, MINT, swap, tempStore } from './helpers.js';

const COSTS = { slippagePercent: 1, platformFeePercent: 1, feePerTradeSol: 0.0005 };

/** A copier holding one ~0.098 SOL position (about 98k tokens at 1e-6 SOL). */
async function bot(minSellSol: number) {
  const cfg = config();
  const store = tempStore();
  const prices = new FakePrices();
  const exec = new PaperExecutor(prices as any, COSTS, () => store.getPaperBalance());
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, () => exec.balance(), prices as any);
  const copier = new Copier(store, risk, exec, new FakeNotifier() as any, cfg.notify, (w) => w.slice(0, 4), async () => 300);
  copier.minSellSol = minSellSol;
  await copier.handle(swap());
  const start = store.getPosition(MINT)!;
  const sells = () => (store.recentTrades(50) as any[]).filter((t) => t.side === 'sell' && t.status === 'filled');
  const targetSells = (pct: number) =>
    copier.handle(swap({ side: 'sell', preTokenBalance: 1000, tokenAmount: pct * 10 }));
  return { store, copier, start, sells, targetSells };
}

test('small mirrored sells are postponed and merged into one sale once they are worth the tx cost', async () => {
  const b = await bot(0.03); // a 10% slice is ~0.0098 SOL: too small
  for (let i = 0; i < 3; i++) await b.targetSells(10);
  assert.equal(b.sells().length, 0, 'three 10% sells: nothing sold yet');
  assert.equal(b.store.getPosition(MINT)!.token_amount, b.start.token_amount);
  const rejected = (b.store.recentTrades(10) as any[]).filter((t) => t.status === 'rejected');
  assert.equal(rejected.length, 3);
  assert.match(rejected[0].reason, /sell below minSellSol, deferred \(27% pending\)/);

  await b.targetSells(10); // combined 1 - 0.9^4 = 34.4%, about 0.0337 SOL
  const sells = b.sells();
  assert.equal(sells.length, 1, 'one merged trade');
  assert.equal(sells[0].status, 'filled');
  const expected = b.start.token_amount * (1 - 0.9 ** 4);
  assert.ok(Math.abs(sells[0].token_amount - expected) < 1e-6 * expected, `sold ${sells[0].token_amount}, expected ${expected}`);
  assert.ok(Math.abs(b.store.getPosition(MINT)!.token_amount - (b.start.token_amount - sells[0].token_amount)) < 1e-6);
});

test('a target sell of 100% always sells everything, however small', async () => {
  const b = await bot(10); // absurdly high minimum
  await b.targetSells(100);
  assert.equal(b.store.getPosition(MINT), undefined);
  assert.equal(b.sells().length, 1);
});

test('a partial sell that would leave less than minSellSol behind sells the whole position', async () => {
  const b = await bot(0.03);
  await b.targetSells(80); // sale is ~0.078 SOL, but the 20% left (~0.02) would be dust
  assert.equal(b.store.getPosition(MINT), undefined, 'closed, no dust left');
  assert.equal(b.sells().length, 1);
});

test('our own exits ignore the minimum, and closing a position clears postponed slices', async () => {
  const b = await bot(0.03);
  await b.targetSells(10); // postponed: 10% pending
  assert.equal(b.sells().length, 0);
  assert.equal(await b.copier.exit(MINT, 0.05, 'max hold'), true);
  assert.equal(b.sells().length, 1, 'a 5% exit sells although it is tiny');
  assert.equal(await b.copier.exit(MINT, 1, 'stop-loss'), true);
  assert.equal(b.store.getPosition(MINT), undefined);

  // Re-open: the old pending 10% must be gone, so three 10% slices are still not enough (needs four).
  await b.copier.handle(swap());
  const before = b.sells().length;
  for (let i = 0; i < 3; i++) await b.targetSells(10);
  assert.equal(b.sells().length, before, 'nothing sold after three slices');
});

test('minSellSol 0 keeps the old behaviour: every mirrored sell goes through', async () => {
  const b = await bot(0);
  await b.targetSells(10);
  await b.targetSells(10);
  assert.equal(b.sells().length, 2);
});

test('a target moving a small part of its tokens (mirror exit) is postponed like a small mirrored sell', async () => {
  const b = await bot(0.03); // position worth ~0.098 SOL; a 20% slice (~0.02) is below 0.03
  const value = 0.098;
  assert.equal(await b.copier.exit(MINT, 0.2, 'target moved/sold 20%', { mirror: true, valueSol: value }), true);
  assert.equal(b.sells().length, 0, '20% slice postponed, nothing sold');
  assert.equal(b.store.getPosition(MINT)!.token_amount, b.start.token_amount);

  // A second 20% move: combined 1 - 0.8^2 = 36%, ~0.035 SOL: worth selling now, as one trade.
  assert.equal(await b.copier.exit(MINT, 0.2, 'target moved/sold 20%', { mirror: true, valueSol: value }), true);
  const sells = b.sells();
  assert.equal(sells.length, 1, 'one merged sale');
  const expected = b.start.token_amount * (1 - 0.8 ** 2);
  assert.ok(Math.abs(sells[0].token_amount - expected) < 1e-6 * expected, `sold ${sells[0].token_amount}, expected ${expected}`);
});

test('mirror exits share the pending slices with mirrored sells, and never leave dust behind', async () => {
  const b = await bot(0.03);
  await b.targetSells(10); // mirrored sell, postponed: 10% pending
  assert.equal(b.sells().length, 0);
  // Target moves 85% more: combined 1 - 0.9*0.15 = 86.5%; the 13.5% left (~0.013 SOL) would be dust -> sell all.
  assert.equal(await b.copier.exit(MINT, 0.85, 'target moved/sold 85%', { mirror: true, valueSol: 0.098 }), true);
  assert.equal(b.store.getPosition(MINT), undefined, 'closed, no dust left');
  assert.equal(b.sells().length, 1);
});

test('a mirror exit without a known value falls back to the cost of the position', async () => {
  const b = await bot(0.03); // cost ~0.1 SOL
  assert.equal(await b.copier.exit(MINT, 0.1, 'target moved/sold 10%', { mirror: true }), true);
  assert.equal(b.sells().length, 0, '10% of ~0.1 SOL cost is below 0.03: postponed');
});

test('minSellSol 0 lets every mirror exit through', async () => {
  const b = await bot(0);
  assert.equal(await b.copier.exit(MINT, 0.05, 'target moved/sold 5%', { mirror: true, valueSol: 0.098 }), true);
  assert.equal(b.sells().length, 1);
});
