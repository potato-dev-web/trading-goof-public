import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { RiskEngine } from '../src/risk.js';
import type { Config } from '../src/config.js';
import { config, FakePrices, FakeTokens, inTempCwd, MINT, swap, tempStore, W1, W2, W3 } from './helpers.js';

function setup(over: Parameters<typeof config>[0] = {}, balance = 10) {
  const cfg = config(over);
  const store = tempStore(balance);
  const tokens = new FakeTokens();
  const prices = new FakePrices();
  const risk = new RiskEngine(cfg, store, tokens as any, async () => store.getPaperBalance(), prices as any);
  return { cfg, store, tokens, prices, risk };
}
const reason = (d: { ok: boolean; reason?: string }) => (d.ok ? 'OK' : d.reason!);

test('happy path: fixed size', async () => {
  const { risk } = setup();
  assert.deepEqual(await risk.checkBuy(swap()), { ok: true, solAmount: 0.1 });
});

test('sizing modes and clamps', async () => {
  let r = setup({ sizing: { mode: 'percent_of_target', value: 50 } });
  assert.equal(((await r.risk.checkBuy(swap({ solAmount: 0.6 }))) as any).solAmount, 0.3);
  r = setup({ sizing: { mode: 'percent_of_balance', value: 10 } }, 2);
  assert.equal(((await r.risk.checkBuy(swap())) as any).solAmount, 0.2);
  r = setup({ sizing: { mode: 'fixed', value: 5 } });
  assert.equal(((await r.risk.checkBuy(swap())) as any).solAmount, 0.5, 'clamped to maxSolPerTrade');
  r = setup({ sizing: { mode: 'fixed', value: 0.5 } }, 0.2);
  assert.equal(((await r.risk.checkBuy(swap())) as any).solAmount, 0.2 - 0.0005, 'leaves room for tx fee');
  r = setup({}, 0.005);
  assert.match(reason(await r.risk.checkBuy(swap())), /below minSolPerTrade/);
});

test('budgets: per day and per token', async () => {
  const { risk, store } = setup({ limits: { maxSolPerDay: 0.15, maxSolPerToken: 0.12 } });
  store.recordTrade({ mode: 'dry-run', targetSignature: 'a', wallet: W1, mint: 'X', side: 'buy', status: 'filled', solAmount: 0.1 });
  assert.equal(((await risk.checkBuy(swap())) as any).solAmount.toFixed(4), '0.0500', 'day budget left');
  store.addToPosition(MINT, W1, 1000, 0.1);
  assert.equal(((await risk.checkBuy(swap())) as any).solAmount.toFixed(4), '0.0200', 'token budget left');
  store.addToPosition(MINT, W1, 1000, 0.015);
  assert.match(reason(await risk.checkBuy(swap())), /below minSolPerTrade/, 'token budget 0.005 < min 0.01');
});

test('filters: blocklist, allowlist, min target size, max positions', async () => {
  let r = setup({ limits: { blocklist: [MINT] } });
  assert.match(reason(await r.risk.checkBuy(swap())), /blocklist/);
  r = setup({ limits: { allowlist: [W3] } });
  assert.match(reason(await r.risk.checkBuy(swap())), /allowlist/);
  r = setup();
  assert.match(reason(await r.risk.checkBuy(swap({ solAmount: 0.01 }))), /minTargetBuySol/);
  r = setup({ limits: { maxOpenPositions: 1 } });
  r.store.addToPosition(W3, W1, 1, 0.1);
  assert.match(reason(await r.risk.checkBuy(swap())), /maxOpenPositions/);
  r.store.addToPosition(MINT, W1, 1, 0.1);
  assert.equal((await r.risk.checkBuy(swap())).ok, true, 'adding to an existing position is allowed');
});

test('unknown or disabled wallet never buys', async () => {
  const r = setup({ wallets: [{ address: W1, enabled: false }] });
  assert.match(reason(await r.risk.checkBuy(swap())), /disabled/);
  assert.match(reason(await r.risk.checkBuy(swap({ wallet: W3 }))), /disabled/);
});

test('token safety: authorities, liquidity (dex and curve), market cap', async () => {
  const r = setup({ limits: { minLiquidityUsd: 10000, minCurveLiquidityUsd: 3000, minMarketCapUsd: 5000, maxMarketCapUsd: 1e7 } });
  r.tokens.info = { ...r.tokens.info, mintAuthority: 'X' };
  assert.match(reason(await r.risk.checkBuy(swap())), /mint authority/);
  r.tokens.info = { ...r.tokens.info, mintAuthority: null, freezeAuthority: 'X' };
  assert.match(reason(await r.risk.checkBuy(swap())), /freeze authority/);
  r.tokens.info = { ...r.tokens.info, freezeAuthority: null, liquidityUsd: null };
  assert.match(reason(await r.risk.checkBuy(swap())), /liquidity unknown/);
  const curve = { quoteMint: 'So11111111111111111111111111111111111111112', quoteIsSol: true, realQuote: 25, priceQuote: 1e-6, supply: 1e9, progressPct: 30, complete: false, virtualQuote: 55, virtualTokens: 5e8 };
  r.tokens.info = { ...r.tokens.info, liquidityUsd: 4000, onCurve: true, curve };
  assert.equal((await r.risk.checkBuy(swap())).ok, true, 'curve token uses the lower curve minimum');
  r.tokens.info = { ...r.tokens.info, liquidityUsd: 2000 };
  assert.match(reason(await r.risk.checkBuy(swap())), /curve 30%/);
  r.tokens.info = { ...r.tokens.info, onCurve: false, curve: null, liquidityUsd: 1e6, marketCapUsd: 1000 };
  assert.match(reason(await r.risk.checkBuy(swap())), /market cap .* below/);
  r.tokens.info = { ...r.tokens.info, marketCapUsd: 1e8 };
  assert.match(reason(await r.risk.checkBuy(swap())), /market cap .* above/);
  const r2 = setup({ limits: { allowBondingCurve: false } });
  r2.tokens.info = { ...r2.tokens.info, onCurve: true, curve };
  assert.match(reason(await r2.risk.checkBuy(swap())), /allowBondingCurve off/);
});

test('Mayhem-mode coins are rejected unless rejectMayhem is off', async () => {
  const r = setup();
  r.tokens.info = { ...r.tokens.info, mayhem: true };
  assert.match(reason(await r.risk.checkBuy(swap())), /Mayhem/);
  r.tokens.info = { ...r.tokens.info, mayhem: false };
  assert.equal((await r.risk.checkBuy(swap())).ok, true);
  const r2 = setup({ limits: { rejectMayhem: false } });
  r2.tokens.info = { ...r2.tokens.info, mayhem: true };
  assert.equal((await r2.risk.checkBuy(swap())).ok, true);
});

test('price guard: drift, missing price fails closed, invalid target price', async () => {
  const r = setup();
  assert.match(reason(await r.risk.checkBuy(swap({ priceSol: 1e-6 / 1.3 }))), /above target's fill/);
  assert.equal((await r.risk.checkBuy(swap({ priceSol: 1e-6 / 1.1 }))).ok, true);
  r.prices.fail = 'null';
  assert.match(reason(await r.risk.checkBuy(swap())), /no live price/);
  const r2 = setup({ limits: { requireLivePrice: false } });
  r2.prices.fail = 'null';
  assert.equal((await r2.risk.checkBuy(swap())).ok, true, 'allowed when requireLivePrice is off');
  assert.match(reason(await r.risk.checkBuy({ ...swap(), priceSol: Infinity })), /no live price|invalid/);
  r.prices.fail = 'none';
  assert.match(reason(await r.risk.checkBuy({ ...swap(), priceSol: 0 })), /invalid/);
});

test('daily loss limit counts realized and open losses, not open gains', async () => {
  const r = setup({ limits: { maxDailyLossSol: 0.5 } });
  r.store.recordTrade({ mode: 'dry-run', targetSignature: 'a', wallet: W1, mint: 'X', side: 'sell', status: 'filled', pnlSol: -0.3 });
  assert.equal((await r.risk.checkBuy(swap())).ok, true);
  r.risk.unrealizedPnl = () => -0.25;
  assert.match(reason(await r.risk.checkBuy(swap())), /daily loss limit/);
  r.risk.unrealizedPnl = () => 10;
  assert.equal((await r.risk.checkBuy(swap())).ok, true);
});

test('hold-time filter and auto-pause', async () => {
  const r = setup({ limits: { minTargetMedianHoldSec: 120 } });
  for (let i = 0; i < 5; i++) {
    r.store.recordTargetSwap(swap({ mint: `M${i}`, blockTime: 1000 + i * 100 }));
    r.store.recordTargetSwap(swap({ mint: `M${i}`, side: 'sell', blockTime: 1010 + i * 100, preTokenBalance: 1, tokenAmount: 1 }));
  }
  assert.match(reason(await r.risk.checkBuy(swap())), /median hold 10s/);

  const p = setup();
  const pauses: string[] = [];
  p.risk.onPause = (w) => pauses.push(w);
  const db = (p.store as any).db;
  const close = (pnl: number) => db.prepare(`INSERT INTO closed_positions (mode,mint,source_wallet,opened_ts,closed_ts,cost_sol,proceeds_sol,pnl_sol,pnl_pct) VALUES ('d','M',?,?,?,0.1,0,?,0)`).run(W2, Date.now(), Date.now(), pnl);
  for (let i = 0; i < 4; i++) close(-0.01);
  assert.match(reason(await p.risk.checkBuy(swap({ wallet: W2 }))), /4 losing copies in a row/);
  await p.risk.checkBuy(swap({ wallet: W2 }));
  assert.deepEqual(pauses, [W2], 'alert once');
  assert.equal((await p.risk.checkBuy(swap({ wallet: W1 }))).ok, true, 'other wallets unaffected');
});

test('auto-pause: loss floor and ignore-before reset', async () => {
  const mk = (limits: Record<string, unknown>) => {
    const p = setup({ limits: { autoPauseMinTrades: 5, autoPauseMaxConsecutiveLosses: 0, ...limits } });
    const db = (p.store as any).db;
    const close = (pnl: number, ts: number) => db.prepare(`INSERT INTO closed_positions (mode,mint,source_wallet,opened_ts,closed_ts,cost_sol,proceeds_sol,pnl_sol,pnl_pct) VALUES ('d','M',?,?,?,0.1,0,?,0)`).run(W2, ts, ts, pnl);
    return { p, close };
  };
  // Mixed results, net -0.004 SOL over 5 trades: paused with no floor.
  const a = mk({});
  [-0.01, 0.01, -0.01, 0.01, -0.004].forEach((x, i) => a.close(x, Date.now() - (5 - i) * 60_000));
  assert.match(reason(await a.p.risk.checkBuy(swap({ wallet: W2 }))), /copied PnL/);
  // The same record with a 0.01 SOL floor is not paused; a deeper loss is.
  const b = mk({ autoPauseMinLossSol: 0.01 });
  [-0.01, 0.01, -0.01, 0.01, -0.004].forEach((x, i) => b.close(x, Date.now() - (5 - i) * 60_000));
  assert.equal((await b.p.risk.checkBuy(swap({ wallet: W2 }))).ok, true);
  b.close(-0.02, Date.now());
  assert.match(reason(await b.p.risk.checkBuy(swap({ wallet: W2 }))), /copied PnL/);
  // autoPauseIgnoreBefore: results closed before it do not count, so every pause is reset.
  const c = mk({ autoPauseIgnoreBefore: new Date(Date.now() + 60_000).toISOString() });
  [-0.01, -0.01, -0.01, -0.01, -0.01].forEach((x, i) => c.close(x, Date.now() - (5 - i) * 60_000));
  assert.equal((await c.p.risk.checkBuy(swap({ wallet: W2 }))).ok, true);
});

test('kill switches: STOP blocks buys only, STOP_ALL blocks sells too', async () => {
  await inTempCwd(async () => {
    const r = setup();
    const pos = { mint: MINT, source_wallet: W1, token_amount: 100, cost_sol: 0.1, opened_ts: 0, total_cost_sol: 0.1, proceeds_sol: 0, entry_price_sol: null };
    const sell = swap({ side: 'sell', preTokenBalance: 100, tokenAmount: 50 });
    fs.writeFileSync('STOP', '');
    assert.match(reason(await r.risk.checkBuy(swap())), /kill switch/);
    assert.equal(r.risk.checkSell(sell, pos).ok, true, 'STOP still lets us sell');
    fs.writeFileSync('STOP_ALL', '');
    assert.match(reason(r.risk.checkSell(sell, pos)), /hard stop/);
  });
});

test('sell mirroring: fraction, full exit rounding, other wallet, disabled wallet still exits', () => {
  const r = setup({ wallets: [{ address: W1, enabled: false }, { address: W2, enabled: true }] });
  const pos = { mint: MINT, source_wallet: W1, token_amount: 200, cost_sol: 0.1, opened_ts: 0, total_cost_sol: 0.1, proceeds_sol: 0, entry_price_sol: null };
  const d = r.risk.checkSell(swap({ side: 'sell', preTokenBalance: 1000, tokenAmount: 250 }), pos);
  assert.deepEqual(d, { ok: true, tokenAmount: 50 }, 'disabled wallet: sells still mirrored');
  assert.deepEqual(r.risk.checkSell(swap({ side: 'sell', preTokenBalance: 1000, tokenAmount: 990 }), pos), { ok: true, tokenAmount: 200 });
  assert.match(reason(r.risk.checkSell(swap({ wallet: W2, side: 'sell', preTokenBalance: 10, tokenAmount: 10 }), pos)), /another wallet/);
});

test('config type is complete (compile-time guard)', () => {
  const c: Config = config();
  assert.ok(c.limits.requireLivePrice);
});
