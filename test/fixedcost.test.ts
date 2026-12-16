import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RiskEngine } from '../src/risk.js';
import { config, FakePrices, FakeTokens, MINT, swap, tempStore, W1 } from './helpers.js';

// Fixed round-trip cost = 2 x 0.0005 tx fee + 0.00204 rent = 0.00304 SOL (rent only on a new position).
function setup(size: number, maxFixedCostPercent: number, rentRefundedOnClose = false) {
  const cfg = config({ sizing: { mode: 'fixed', value: size }, limits: { maxFixedCostPercent } });
  cfg.dryRun.tokenAccountRentSol = 0.00204;
  cfg.dryRun.rentRefundedOnClose = rentRefundedOnClose;
  const store = tempStore();
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, async () => store.getPaperBalance(), new FakePrices() as any);
  return { store, risk };
}
const reason = (d: { ok: boolean; reason?: string }) => (d.ok ? 'OK' : d.reason!);

test('a small buy is rejected when fixed costs are too large a share of it; a bigger one passes', async () => {
  const small = setup(0.02, 5);
  assert.match(reason(await small.risk.checkBuy(swap())), /^fixed costs 15\.2% of a 0\.0200 SOL trade \(max 5%\)$/);
  const big = setup(0.1, 5);
  assert.equal((await big.risk.checkBuy(swap())).ok, true, '3.0% is under the 5% limit');
});

test('adding to an open position pays no rent, so only the tx fees count', async () => {
  const fresh = setup(0.03, 5);
  assert.match(reason(await fresh.risk.checkBuy(swap())), /fixed costs 10\.1%/);
  const adding = setup(0.03, 5);
  adding.store.addToPosition(MINT, W1, 1000, 0.05);
  assert.equal((await adding.risk.checkBuy(swap())).ok, true, '2 x 0.0005 / 0.03 = 3.3%');
});

test('rent that is refunded on close does not count', async () => {
  const r = setup(0.03, 5, true);
  assert.equal((await r.risk.checkBuy(swap())).ok, true);
});

test('0 switches the check off', async () => {
  const r = setup(0.02, 0);
  assert.equal((await r.risk.checkBuy(swap())).ok, true);
});
