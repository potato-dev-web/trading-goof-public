import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Copier } from '../src/copier.js';
import { PaperExecutor } from '../src/executor.js';
import { RiskEngine } from '../src/risk.js';
import { Store } from '../src/store.js';
import { config, FakeNotifier, FakePrices, FakeTokens, MINT, MINT2, swap, tempStore, W1 } from './helpers.js';

const COSTS = { slippagePercent: 1, platformFeePercent: 1, feePerTradeSol: 0.0005 };
const MIN = 60_000;

function bot(store: Store = tempStore()) {
  const cfg = config();
  const prices = new FakePrices();
  const tokens = new FakeTokens();
  const exec = new PaperExecutor(prices as any, COSTS, () => store.getPaperBalance());
  const risk = new RiskEngine(cfg, store, tokens as any, () => exec.balance(), prices as any);
  const copier = new Copier(store, risk, exec, new FakeNotifier() as any, cfg.notify, (w) => w.slice(0, 4), async () => 300);
  copier.reentryCooldown = { minutes: 30, lossMinutes: 180 };
  return { store, prices, risk, copier };
}
const reason = (d: { ok: boolean; reason?: string }) => (d.ok ? 'OK' : d.reason!);

/** Buy, move the price by `factor`, sell everything. */
async function roundTrip(b: ReturnType<typeof bot>, factor: number) {
  await b.copier.handle(swap());
  assert.ok(b.store.getPosition(MINT), 'position opened');
  b.prices.price *= factor;
  await b.copier.handle(swap({ side: 'sell', preTokenBalance: 1000, tokenAmount: 1000 }));
  assert.equal(b.store.getPosition(MINT), undefined, 'position closed');
}

test('after a losing close the token is on cooldown; other tokens are not', async () => {
  const b = bot();
  await roundTrip(b, 0.5);
  assert.match(reason(await b.risk.checkBuy(swap())), /re-entry cooldown for \d+ more min/);
  assert.equal((await b.risk.checkBuy(swap({ mint: MINT2 }))).ok, true);
});

test('the cooldown survives a restart (a second Store on the same file)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'goof-cd-')), 'cd.db');
  const first = new Store(file, 10);
  await roundTrip(bot(first), 0.5);
  first.close();
  const second = new Store(file, 10);
  const b = bot(second);
  assert.match(reason(await b.risk.checkBuy(swap())), /re-entry cooldown/);
});

test('adding to a position that is still open is not blocked', async () => {
  const b = bot();
  b.store.addToPosition(MINT, W1, 1000, 0.1);
  b.store.setCooldown(MINT, Date.now() + 60 * MIN, 'test');
  assert.equal((await b.risk.checkBuy(swap())).ok, true);
});

test('a win gets the short cooldown, a loss the long one', async () => {
  const win = bot();
  await roundTrip(win, 2);
  const w = win.store.cooldownUntil(MINT) - Date.now();
  assert.ok(w > 29 * MIN && w <= 30 * MIN, `win cooldown ${w / MIN} min`);

  const loss = bot();
  await roundTrip(loss, 0.5);
  const l = loss.store.cooldownUntil(MINT) - Date.now();
  assert.ok(l > 179 * MIN && l <= 180 * MIN, `loss cooldown ${l / MIN} min`);
});

test('setCooldown never shortens an existing cooldown, and 0 minutes sets none', async () => {
  const s = tempStore();
  const long = Date.now() + 180 * MIN;
  s.setCooldown(MINT, long, 'closed at a loss');
  s.setCooldown(MINT, Date.now() + 30 * MIN, 'closed');
  assert.equal(s.cooldownUntil(MINT), long);
  s.setCooldown(MINT, long + 5 * MIN, 'longer');
  assert.equal(s.cooldownUntil(MINT), long + 5 * MIN, 'a longer one does extend it');
  assert.equal(s.cooldownUntil(MINT2), 0);

  const off = bot();
  off.copier.reentryCooldown = { minutes: 0, lossMinutes: 0 };
  await roundTrip(off, 0.5);
  assert.equal(off.store.cooldownUntil(MINT), 0);
});

test('prune removes expired cooldowns only', () => {
  const s = tempStore();
  s.setCooldown(MINT, Date.now() - 1000, 'old');
  s.setCooldown(MINT2, Date.now() + 10 * MIN, 'live');
  s.prune(30);
  assert.equal(s.cooldownUntil(MINT), 0);
  assert.ok(s.cooldownUntil(MINT2) > 0);
});
