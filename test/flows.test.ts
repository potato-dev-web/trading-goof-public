import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { Copier } from '../src/copier.js';
import { PaperExecutor } from '../src/executor.js';
import { PositionMonitor } from '../src/monitor.js';
import { buyOut, sellOut } from '../src/pricing.js';
import { RiskEngine } from '../src/risk.js';
import { config, FakeNotifier, FakePrices, FakeTokens, inTempCwd, MINT, swap, tempStore, W1, W2 } from './helpers.js';

const COSTS = { slippagePercent: 1, platformFeePercent: 1, feePerTradeSol: 0.0005 };

function bot(over: Parameters<typeof config>[0] = {}) {
  const cfg = config(over);
  const store = tempStore();
  const prices = new FakePrices();
  const tokens = new FakeTokens();
  const notifier = new FakeNotifier();
  const exec = new PaperExecutor(prices as any, COSTS, () => store.getPaperBalance());
  const risk = new RiskEngine(cfg, store, tokens as any, () => exec.balance(), prices as any);
  const copier = new Copier(store, risk, exec, notifier as any, cfg.notify, (w) => w.slice(0, 4), async () => 300);
  let chain = Promise.resolve();
  const enqueue = (t: () => Promise<void>) => {
    chain = chain.then(t);
  };
  let targetBalance = 1000;
  const conn: any = {
    getParsedTokenAccountsByOwner: async () => ({
      value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmountString: String(targetBalance) } } } } } }],
    }),
  };
  const monitor = new PositionMonitor(conn, store, prices as any, copier, cfg.limits, enqueue, COSTS);
  const tick = async (first = false) => {
    await (monitor as any).tick(first);
    await chain;
  };
  return {
    cfg, store, prices, tokens, notifier, copier, monitor, tick,
    setTargetBalance: (b: number) => (targetBalance = b),
    flush: () => chain,
  };
}

test('AMM math: impact grows with size, round trip at same price loses only fees', () => {
  const q = { priceSol: 1e-6, solReserve: 50, tokenReserve: 5e7, feePct: 1, source: 'curve' as const };
  const small = buyOut(0.01, q) / 0.01;
  const big = buyOut(5, q) / 5;
  assert.ok(big < small, 'bigger buys get a worse average price');
  const tokens = buyOut(1, q);
  const after = { ...q, solReserve: q.solReserve + 0.99, tokenReserve: q.tokenReserve - tokens };
  const back = sellOut(tokens, after);
  assert.ok(Math.abs(back - 0.99 * 0.99) < 1e-9, `got ${back}`);
});

test('buy -> partial sell -> full sell: balance, PnL and summary add up', async () => {
  const b = bot();
  await b.copier.handle(swap());
  const pos = b.store.getPosition(MINT)!;
  assert.ok(Math.abs(pos.cost_sol - 0.1005) < 1e-12);
  b.prices.price *= 2;
  await b.copier.handle(swap({ side: 'sell', preTokenBalance: 1000, tokenAmount: 500 }));
  assert.ok(Math.abs(b.store.getPosition(MINT)!.token_amount - pos.token_amount / 2) < 1e-6);
  // a partial sell carries the running recap of the whole position
  const partial = b.notifier.messages.filter((m) => m.includes('*SELL*')).at(-1)!;
  assert.match(partial, /Position so far: in .*out .*realized +.* SOL, 50% still open/);
  await b.copier.handle(swap({ side: 'sell', preTokenBalance: 500, tokenAmount: 500 }));
  assert.equal(b.store.getPosition(MINT), undefined);
  // the last sell closes the position: it gets the TRADE SUMMARY instead of the running line
  assert.ok(!b.notifier.messages.filter((m) => m.includes('*SELL*')).at(-1)!.includes('Position so far'));
  const [c] = b.store.recentClosed(1);
  assert.ok(c);
  assert.ok(Math.abs(c.cost_sol - 0.1005) < 1e-12);
  assert.ok(Math.abs(b.store.getPaperBalance() - (10 + c.pnl_sol)) < 1e-9, 'balance moved by exactly the PnL');
  assert.ok(c.pnl_sol > 0.07 && c.pnl_sol < 0.1, `2x price minus costs, got ${c.pnl_sol}`);
  assert.ok(b.notifier.messages.some((m) => m.includes('TRADE SUMMARY') && m.includes('PLN')));
});

test('risk check that throws becomes a recorded rejection, not a crash', async () => {
  const b = bot();
  b.tokens.fail = true;
  await b.copier.handle(swap());
  assert.equal(b.store.openPositionCount(), 0);
  const t = (b.store.recentTrades(1) as any[])[0];
  assert.equal(t.status, 'rejected');
  assert.match(t.reason, /risk check error: rpc down/);
});

test('sell with no price at all fails cleanly and keeps the position', async () => {
  const b = bot();
  await b.copier.handle(swap());
  b.prices.fail = 'null';
  assert.equal(await b.copier.exit(MINT, 1, 'test'), false);
  assert.equal(b.store.openPositionCount(), 1);
  b.prices.fail = 'throw';
  assert.equal(await b.copier.exit(MINT, 1, 'test'), false, 'own exits have no target price to fall back on');
  assert.equal(b.store.openPositionCount(), 1);
});

test('mirrored sell with dead price feed falls back to the target price', async () => {
  const b = bot();
  await b.copier.handle(swap());
  b.prices.fail = 'throw';
  await b.copier.handle(swap({ side: 'sell', preTokenBalance: 1000, tokenAmount: 500 }));
  assert.equal(b.store.openPositionCount(), 1, 'half sold at target price despite feed error');
  b.prices.fail = 'null';
  await b.copier.handle(swap({ side: 'sell', preTokenBalance: 500, tokenAmount: 500 }));
  assert.equal(b.store.openPositionCount(), 0, 'no quote: uses target fill price');
  const sells = (b.store.recentTrades(5) as any[]).filter((t) => t.side === 'sell');
  assert.ok(sells.every((t) => t.status === 'filled'), 'both mirrored sells filled');
});

test('monitor: stop-loss, take-profit, max hold, reconcile, transfer-out', async () => {
  const b = bot({ limits: { stopLossPercent: 50, takeProfitPercent: 100, maxHoldMinutes: 60 } });
  await b.copier.handle(swap());
  b.prices.price *= 0.4;
  await b.tick();
  assert.equal(b.store.openPositionCount(), 0, 'stop-loss');

  b.prices.price = 1e-6;
  await b.copier.handle(swap());
  b.prices.price *= 2.5;
  await b.tick();
  assert.equal(b.store.openPositionCount(), 0, 'take-profit');

  b.prices.price = 1e-6;
  await b.copier.handle(swap());
  await b.tick();
  assert.equal(b.store.openPositionCount(), 1, 'nothing to do at entry price');
  (b.store as any).db.prepare('UPDATE positions SET opened_ts = ?').run(Date.now() - 61 * 60_000);
  await b.tick();
  assert.equal(b.store.openPositionCount(), 0, 'max hold');

  await b.copier.handle(swap());
  b.setTargetBalance(0);
  await b.tick(true);
  assert.equal(b.store.openPositionCount(), 0, 'reconcile: target holds nothing');

  b.setTargetBalance(1000);
  await b.copier.handle(swap());
  const before = b.store.getPosition(MINT)!.token_amount;
  b.monitor.onTargetTokenDecrease(W2, MINT, 0.5);
  await b.flush();
  assert.equal(b.store.getPosition(MINT)!.token_amount, before, 'decrease by a different wallet ignored');
  b.monitor.onTargetTokenDecrease(W1, MINT, 0.5);
  await b.flush();
  assert.ok(Math.abs(b.store.getPosition(MINT)!.token_amount - before / 2) < 1e-6, 'source wallet moved 50%');
});

test('monitor: failing exits back off and raise one stuck alert', async () => {
  const b = bot({ limits: { maxHoldMinutes: 1 } });
  await b.copier.handle(swap());
  (b.store as any).db.prepare('UPDATE positions SET opened_ts = ?').run(Date.now() - 5 * 60_000);
  b.prices.fail = 'null';
  const stuck: string[] = [];
  b.monitor.onStuck = (m) => stuck.push(m);
  let attempts = 0;
  const realExit = b.copier.exit.bind(b.copier);
  b.copier.exit = async (...a) => {
    attempts++;
    return realExit(...a);
  };
  await b.tick();
  await b.tick();
  assert.equal(attempts, 1, 'second tick inside backoff window does not retry');
  for (let i = 0; i < 3; i++) {
    const f = (b.monitor as any).failures.get(MINT);
    f.nextTryAt = 0; // skip the wait
    await b.tick();
  }
  assert.equal(attempts, 4);
  assert.deepEqual(stuck, [MINT], 'alerted once, on the 3rd failure');
  b.prices.fail = 'none';
  (b.monitor as any).failures.get(MINT).nextTryAt = 0;
  await b.tick();
  assert.equal(b.store.openPositionCount(), 0, 'recovers when price returns');
});

test('monitor: STOP_ALL blocks safety exits, STOP does not', async () => {
  await inTempCwd(async () => {
    const b = bot({ limits: { stopLossPercent: 50 } });
    await b.copier.handle(swap());
    b.prices.price *= 0.3;
    fs.writeFileSync('STOP_ALL', '');
    await b.tick();
    assert.equal(b.store.openPositionCount(), 1);
    fs.rmSync('STOP_ALL');
    fs.writeFileSync('STOP', '');
    await b.tick();
    assert.equal(b.store.openPositionCount(), 0);
  });
});

test('monitor: overlapping ticks are skipped', async () => {
  const b = bot();
  await b.copier.handle(swap());
  let calls = 0;
  const slow = b.prices.quote.bind(b.prices);
  b.prices.quote = async (m: string) => {
    calls++;
    await new Promise((r) => setTimeout(r, 50));
    return slow(m);
  };
  await Promise.all([(b.monitor as any).tick(false), (b.monitor as any).tick(false)]);
  assert.equal(calls, 1);
});

test('unrealized PnL tracks live value after fees', async () => {
  const b = bot();
  await b.copier.handle(swap());
  await b.tick();
  const u = b.monitor.unrealizedPnl();
  assert.ok(u < 0 && u > -0.02, `entry price: small loss from fees/impact, got ${u}`);
  b.prices.price *= 3;
  await b.tick();
  assert.ok(b.monitor.unrealizedPnl() > 0.15);
});

test('repeated buys of one token stay within maxSolPerToken', async () => {
  const b = bot({ limits: { maxSolPerToken: 0.25 } });
  for (let i = 0; i < 5; i++) await b.copier.handle(swap());
  assert.ok(b.store.getPosition(MINT)!.cost_sol <= 0.25 + 0.0005 * 3 + 1e-9);
});

test('monitor: maxHoldRunner keeps a winner past max hold, sells a loser, and sells at the winner cap', async () => {
  const b = bot({ limits: { stopLossPercent: 0, takeProfitPercent: 0, maxHoldMinutes: 60 } });
  b.monitor.maxHoldRunner = { minPct: 20, maxMinutes: 120 };
  await b.copier.handle(swap());
  b.prices.price *= 2; // well up, net of costs
  await b.tick(); // records the value
  (b.store as any).db.prepare('UPDATE positions SET opened_ts = ?').run(Date.now() - 61 * 60_000);
  await b.tick();
  assert.equal(b.store.openPositionCount(), 1, 'winner runs past max hold');
  (b.store as any).db.prepare('UPDATE positions SET opened_ts = ?').run(Date.now() - 121 * 60_000);
  await b.tick();
  assert.equal(b.store.openPositionCount(), 0, 'sold at the winner cap');

  b.prices.price = 1e-6;
  await b.copier.handle(swap());
  await b.tick();
  (b.store as any).db.prepare('UPDATE positions SET opened_ts = ?').run(Date.now() - 61 * 60_000);
  await b.tick();
  assert.equal(b.store.openPositionCount(), 0, 'flat position sold at max hold');
});
