import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Copier } from '../src/copier.js';
import { PaperExecutor } from '../src/executor.js';
import { PositionMonitor } from '../src/monitor.js';
import { RiskEngine } from '../src/risk.js';
import { log } from '../src/logger.js';
import { config, FakeNotifier, FakePrices, FakeTokens, MINT, MINT2, swap, tempStore, W1 } from './helpers.js';

// Real-looking fixed costs: rent and a tx fee on every buy, so the position starts "down" on a net-value basis.
const COSTS = { slippagePercent: 1, platformFeePercent: 1, feePerTradeSol: 0.0005, tokenAccountRentSol: 0.00204 };

function bot(stopLossPercent = 10) {
  const cfg = config({ sizing: { mode: 'fixed', value: 0.04 }, limits: { stopLossPercent } });
  const store = tempStore();
  const prices = new FakePrices();
  const exec = new PaperExecutor(prices as any, COSTS, () => store.getPaperBalance());
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, () => exec.balance(), prices as any);
  const copier = new Copier(store, risk, exec, new FakeNotifier() as any, cfg.notify, (w) => w.slice(0, 4), async () => 300);
  let chain = Promise.resolve();
  const enqueue = (t: () => Promise<void>) => {
    chain = chain.then(t);
  };
  const monitor = new PositionMonitor({} as any, store, prices as any, copier, cfg.limits, enqueue, COSTS);
  const tick = async () => {
    await (monitor as any).tick(false);
    await chain;
  };
  return { store, prices, exec, copier, monitor, tick };
}
const lastReason = (store: ReturnType<typeof tempStore>) => (store.recentTrades(1) as any[])[0].reason as string;

test('a position is not stopped out by its own fixed costs, but is stopped by a real price fall', async () => {
  const b = bot(10);
  await b.copier.handle(swap());
  const pos = b.store.getPosition(MINT)!;
  assert.ok(pos.entry_price_sol && pos.entry_price_sol > 0, 'entry price recorded');

  await b.tick();
  // The old measure (net exit value / cost) is already below -10% at an unchanged price...
  const netPct = (b.monitor.values.get(MINT)! / pos.cost_sol - 1) * 100;
  assert.ok(netPct < -10, `net value is ${netPct.toFixed(1)}% at an unchanged price`);
  // ...but the stop now looks at price, so the position stays open.
  assert.ok(b.store.getPosition(MINT), 'not stopped at an unchanged price');

  b.prices.price *= 0.95;
  await b.tick();
  assert.ok(b.store.getPosition(MINT), 'a 5% dip is noise');

  b.prices.price = 1e-6 * 0.89; // 11% under the quote at entry, more than that under the paid price
  await b.tick();
  assert.equal(b.store.getPosition(MINT), undefined, 'stopped');
  assert.match(lastReason(b.store), /^stop-loss \(price -\d+%\)$/);
});

test('rows with no entry price (opened before this change) still stop out on the old net-value formula', async () => {
  const b = bot(10);
  b.store.addToPosition(MINT, W1, 100_000, 0.12); // no price: entry_price_sol stays NULL
  assert.equal(b.store.getPosition(MINT)!.entry_price_sol, null);
  await b.tick(); // value ~0.095 vs cost 0.12 = about -20%
  assert.equal(b.store.getPosition(MINT), undefined);
  assert.match(lastReason(b.store), /^stop-loss \(-\d+%\)$/);
});

test('a paper buy reports the price it paid, without fixed costs', async () => {
  const b = bot();
  b.prices.price = 1e-6;
  const fill = await b.exec.buy(MINT, 0.04, null);
  assert.ok(fill.priceSol! > 0);
  assert.ok(Math.abs(fill.priceSol! - 0.04 / fill.tokenAmount) < 1e-15);
  assert.ok(fill.solAmount / fill.tokenAmount > fill.priceSol!, 'cost per token includes rent and tx cost');
});

test('entry price is the token-weighted average over several buys (upsert sees the OLD token amount)', () => {
  const s = tempStore();
  s.addToPosition(MINT, W1, 100, 0.2, 2e-6);
  s.addToPosition(MINT, W1, 300, 1.2, 4e-6);
  const p = s.getPosition(MINT)!;
  assert.equal(p.token_amount, 400);
  // (2e-6 * 100 + 4e-6 * 300) / 400 = 3.5e-6. Using the already-updated token_amount (400) would give a different number.
  assert.ok(Math.abs(p.entry_price_sol! - 3.5e-6) < 1e-15, `got ${p.entry_price_sol}`);

  s.addToPosition(MINT2, W1, 100, 0.1); // old-style row, no price
  assert.equal(s.getPosition(MINT2)!.entry_price_sol, null);
  s.addToPosition(MINT2, W1, 100, 0.1, 5e-6);
  assert.equal(s.getPosition(MINT2)!.entry_price_sol, 5e-6, 'a later priced buy fills in a missing price');
  s.addToPosition(MINT2, W1, 100, 0.1); // unpriced buy keeps what we know
  assert.equal(s.getPosition(MINT2)!.entry_price_sol, 5e-6);
});

test('stop-loss confirmation is a fresh read: a bad first quote is not "confirmed" by the same cached numbers', async () => {
  const b = bot(10);
  b.monitor.stopConfirmMs = 5;
  await b.copier.handle(swap());
  const entry = b.store.getPosition(MINT)!.entry_price_sol!;

  // First read says -60% (say, a glitched quote-token price), the independent re-read says the price is fine.
  b.prices.price = entry * 0.4;
  b.prices.freshPrice = entry;
  await b.tick();
  assert.equal(b.prices.freshCalls, 1, 'the confirmation asked for a fresh quote');
  assert.ok(b.store.getPosition(MINT), 'not stopped: the fresh read disagrees');

  // Both reads agree the price fell through the stop: sell.
  b.prices.freshPrice = entry * 0.4;
  await b.tick();
  assert.equal(b.store.getPosition(MINT), undefined, 'stopped');
  assert.match(lastReason(b.store), /^stop-loss \(price -\d+%\)$/);
});

test('stop-loss on a curve priced in another token is judged on the SOL value, and says which quote token it used', async () => {
  const b = bot(10);
  b.monitor.stopConfirmMs = 5;
  await b.copier.handle(swap());
  const entry = b.store.getPosition(MINT)!.entry_price_sol!;
  const lines: string[] = [];
  const origInfo = log.info;
  log.info = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    // The curve's price in its own quote token may not have moved at all; what the position is worth in SOL has
    // (the quote token lost 60% against SOL). priceSol is the SOL-valued number, so the stop must see it.
    b.prices.quoteAsset = { mint: 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn', solPerUnit: 0.0000361 };
    b.prices.price = entry * 0.4;
    await b.tick();
  } finally {
    log.info = origInfo;
  }
  assert.equal(b.store.getPosition(MINT), undefined, 'stopped on the SOL-valued price');
  assert.ok(lines.some((l) => /curve priced in pump\.\.9Dfn, valued at 0\.00003610 SOL per unit/.test(l)), lines.join('\n'));
});

test('no price for a position is reported loudly instead of silently disabling the stop-loss', async () => {
  const b = bot(10);
  await b.copier.handle(swap());
  const warns: string[] = [];
  const origWarn = log.warn;
  log.warn = (...a: unknown[]) => void warns.push(a.join(' '));
  try {
    b.prices.fail = 'null';
    await b.tick();
    await b.tick();
    assert.equal(warns.length, 0, 'two misses are tolerated');
    await b.tick();
    assert.equal(warns.length, 1);
    assert.match(warns[0]!, /NOT protecting this position/);
    await b.tick();
    assert.equal(warns.length, 1, 'not repeated every tick');
    b.prices.fail = 'none';
    await b.tick();
    b.prices.fail = 'null';
    await b.tick();
    await b.tick();
    assert.equal(warns.length, 1, 'the counter resets once a price comes back');
    assert.ok(b.store.getPosition(MINT), 'position untouched');
  } finally {
    log.warn = origWarn;
  }
});

test('stop-loss needs the chain to agree: a feed that is behind cannot confirm itself (the A9H9 case)', async () => {
  const b = bot(10);
  b.monitor.stopConfirmMs = 5;
  await b.copier.handle(swap());
  const entry = b.store.getPosition(MINT)!.entry_price_sol!;

  // Both reads of the feed say -60%, but the pool vaults say -6%: the feed is lagging, hold.
  b.prices.price = entry * 0.4;
  b.prices.chainPrice = entry * 0.94;
  await b.tick();
  assert.equal(b.prices.chainCalls, 1, 'the chain was asked');
  assert.ok(b.store.getPosition(MINT), 'held');

  // The pool agrees the price is through the stop: sell.
  b.prices.chainPrice = entry * 0.4;
  await b.tick();
  assert.equal(b.store.getPosition(MINT), undefined, 'stopped');
  assert.match(lastReason(b.store), /^stop-loss \(price -\d+%\)$/);
});

test('stop-loss still works when there is no readable pool (curve tokens, other DEXes)', async () => {
  const b = bot(10);
  b.monitor.stopConfirmMs = 5;
  await b.copier.handle(swap());
  const entry = b.store.getPosition(MINT)!.entry_price_sol!;
  b.prices.price = entry * 0.4;
  b.prices.chainPrice = null; // nothing to cross-check against
  await b.tick();
  assert.equal(b.prices.chainCalls, 1);
  assert.equal(b.store.getPosition(MINT), undefined, 'stopped on the feed alone, as before');
});

test('stop-loss survives a chain read that throws', async () => {
  const b = bot(10);
  b.monitor.stopConfirmMs = 5;
  await b.copier.handle(swap());
  const entry = b.store.getPosition(MINT)!.entry_price_sol!;
  b.prices.price = entry * 0.4;
  b.prices.chainQuote = async () => {
    throw new Error('rpc down');
  };
  await b.tick();
  assert.equal(b.store.getPosition(MINT), undefined, 'a broken cross-check never blocks the stop');
});

test('stop-loss does not wait on a hung chain read', async () => {
  const b = bot(10);
  b.monitor.stopConfirmMs = 5;
  b.monitor.chainCheckMs = 30;
  await b.copier.handle(swap());
  const entry = b.store.getPosition(MINT)!.entry_price_sol!;
  b.prices.price = entry * 0.4;
  b.prices.chainQuote = () => new Promise(() => {}); // never answers
  const t0 = Date.now();
  await b.tick();
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
  assert.equal(b.store.getPosition(MINT), undefined, 'stopped on the feed once the cross-check timed out');
});

test('the monitor logs the worst and best price seen once a position is gone (drawdown line, log only)', async () => {
  const b = bot(50);
  b.monitor.stopConfirmMs = 0;
  await b.copier.handle(swap());
  const entry = b.store.getPosition(MINT)!.entry_price_sol!;
  const lines: string[] = [];
  const orig = log.info;
  log.info = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    b.prices.price = entry * 0.8;
    await b.tick();
    b.prices.price = entry * 1.3;
    await b.tick();
    b.prices.price = entry * 1.1;
    await b.tick();
    assert.equal(b.monitor.extremes.get(MINT)?.ticks, 3);
    assert.ok(!lines.some((l) => l.startsWith('drawdown')), 'nothing logged while open');
    await b.copier.exit(MINT, 1, 'test close');
    await b.tick();
  } finally {
    log.info = orig;
  }
  const dd = lines.filter((l) => l.startsWith('drawdown'));
  assert.equal(dd.length, 1);
  assert.match(dd[0]!, /^drawdown \S+: worst -20\.0% at [\d.]+ min, best \+30\.0% at [\d.]+ min, last \+10\.0%, ticks 3$/);
  assert.equal(b.monitor.extremes.size, 0);
});
