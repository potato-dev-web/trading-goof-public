import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Copier } from '../src/copier.js';
import { buyOverheadSol, netSellSol, PaperExecutor, paperCosts, txCostSol, type PaperCosts } from '../src/executor.js';
import { buyOut, sellOut } from '../src/pricing.js';
import { RiskEngine } from '../src/risk.js';
import { config, FakeNotifier, FakePrices, FakeTokens, MINT, swap, tempStore } from './helpers.js';

const RENT = 0.00203928;
const FULL: PaperCosts = {
  slippagePercent: 1, platformFeePercent: 1, feePerTradeSol: 0.0005,
  networkFeeSol: 0.000005, tokenAccountRentSol: RENT, rentRefundedOnClose: false,
};
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);

test('fee helpers: tx cost, buy overhead, net sell with and without rent refund', () => {
  close(txCostSol(FULL), 0.000505);
  close(buyOverheadSol(FULL), 0.000505 + RENT);
  const gross = 0.03;
  const net = gross * 0.99 * 0.99 - 0.000505;
  close(netSellSol(gross, FULL, true), net); // refund off: rent is lost
  close(netSellSol(gross, { ...FULL, rentRefundedOnClose: true }, true), net + RENT);
  close(netSellSol(gross, { ...FULL, rentRefundedOnClose: true }, false), net); // partial sell: no refund
  close(netSellSol(0.0001, FULL, false), 0); // dust never goes negative
});

test('paperCosts maps every config fee', () => {
  const c = paperCosts(config().dryRun);
  assert.deepEqual(Object.keys(c).sort(), [
    'feePerTradeSol', 'networkFeeSol', 'platformFeePercent', 'rentRefundedOnClose', 'slippagePercent', 'tokenAccountRentSol',
  ]);
});

test('paper buy: rent charged only when opening a new token account; network fee every swap', async () => {
  const prices = new FakePrices();
  let held: number | null = null;
  const exec = new PaperExecutor(prices as any, FULL, () => 10, () => held);
  const q = (await prices.quote(MINT))!;

  const first = await exec.buy(MINT, 0.02, null);
  close(first.solAmount, 0.02 + 0.000505 + RENT);
  close(first.tokenAmount, buyOut(0.02 * 0.99, q) * 0.99);

  held = first.tokenAmount;
  const second = await exec.buy(MINT, 0.02, null);
  close(second.solAmount, 0.02 + 0.000505);
});

test('paper sell: rent refunded only on a full close, and only when enabled', async () => {
  const prices = new FakePrices();
  const q = (await prices.quote(MINT))!;
  const held = 1000;
  for (const refunded of [false, true]) {
    const exec = new PaperExecutor(prices as any, { ...FULL, rentRefundedOnClose: refunded }, () => 10, () => held);
    const all = await exec.sell(MINT, held, null);
    close(all.solAmount, netSellSol(sellOut(held, q), FULL, true) + (refunded ? RENT : 0));
    const half = await exec.sell(MINT, held / 2, null);
    close(half.solAmount, netSellSol(sellOut(held / 2, q), FULL, false));
  }
});

test('round trip at flat price loses exactly the modeled fees (rent not refunded)', async () => {
  const cfg = config({ sizing: { mode: 'fixed', value: 0.02 } });
  const store = tempStore();
  const prices = new FakePrices();
  const exec = new PaperExecutor(prices as any, FULL, () => store.getPaperBalance(),
    (m) => store.getPosition(m)?.token_amount ?? null);
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, () => exec.balance(), prices as any);
  const copier = new Copier(store, risk, exec, new FakeNotifier() as any, cfg.notify, (w) => w, async () => 300);

  await copier.handle(swap({ side: 'buy' }));
  const pos = store.getPosition(MINT)!;
  close(pos.cost_sol, 0.02 + 0.000505 + RENT); // rent and fees are in the cost basis
  await copier.exit(MINT, 1, 'test');
  assert.equal(store.getPosition(MINT), undefined);
  const spent = 10 - store.getPaperBalance();
  // Lost: rent + 2 tx costs + platform fee both ways + pool fee both ways + slippage + impact.
  assert.ok(spent > RENT + 2 * 0.000505, `spent ${spent}`);
  assert.ok(spent / 0.02 > 0.15, `round trip cost ${((spent / 0.02) * 100).toFixed(1)}% of a 0.02 SOL trade`);
});

test('risk sizing leaves room for tx fees and rent', async () => {
  const cfg = config({ sizing: { mode: 'fixed', value: 0.5 } });
  cfg.dryRun.tokenAccountRentSol = RENT;
  cfg.dryRun.networkFeeSol = 0.000005;
  const store = tempStore(0.02);
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, async () => 0.02, new FakePrices() as any);
  const d = await risk.checkBuy(swap({ side: 'buy' }));
  assert.ok(d.ok);
  if (d.ok) close(d.solAmount, 0.02 - 0.000505 - RENT);
});

test('daily counters: manual reset starts the window now, history kept', async () => {
  const { tempStore: ts } = await import('./helpers.js');
  const store = ts();
  const base = { mode: 'dry-run', targetSignature: 's', wallet: 'w', mint: 'm', status: 'filled' as const };
  store.recordTrade({ ...base, side: 'buy', solAmount: 1.9 });
  store.recordTrade({ ...base, side: 'sell', solAmount: 0.5, pnlSol: -0.3 });
  assert.ok(Math.abs(store.solSpentToday() - 1.9) < 1e-9);
  store.resetDailyCounters(Date.now() + 1);
  assert.equal(store.solSpentToday(), 0);
  assert.equal(store.realizedPnlToday(), 0);
  assert.equal(store.recentTrades(10).length, 2);
});
