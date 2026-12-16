import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { netSellSol } from '../src/executor.js';
import { rankWallets, simulateWallet, summarizeTrips, type ReplayOpts, type ReplaySwap } from '../src/replay.js';
import { Store } from '../src/store.js';
import { MINT, swap, W1 } from './helpers.js';

const FREE = { slippagePercent: 0, platformFeePercent: 0, feePerTradeSol: 0 };
const opts = (over: Partial<ReplayOpts> = {}): ReplayOpts => ({
  sizeSol: 0.1, driftPct: 0, minHoldSec: 0, costs: FREE, poolFeePct: 0, ...over,
});

let t0 = 1_000_000;
const buy = (mint: string, price: number | null, ts: number): ReplaySwap => ({ mint, side: 'buy', ts, priceSol: price, fractionSold: null });
const sell = (mint: string, price: number | null, ts: number, fraction: number | null = 1): ReplaySwap => ({ mint, side: 'sell', ts, priceSol: price, fractionSold: fraction });
/** One round trip of `mult` x the buy price, `holdSec` long. */
function trip(mint: string, mult: number, holdSec = 300): ReplaySwap[] {
  const start = (t0 += 1000_000);
  return [buy(mint, 1e-6, start), sell(mint, 1e-6 * mult, start + holdSec * 1000)];
}

test('a hand-made round trip returns the expected PnL (free costs)', () => {
  const r = simulateWallet(trip('A', 2), opts());
  assert.equal(r.trips.length, 1);
  assert.ok(Math.abs(r.trips[0]!.pnlSol - 0.1) < 1e-12, `0.1 SOL at 2x gains 0.1, got ${r.trips[0]!.pnlSol}`);
  assert.equal(r.trips[0]!.holdSec, 300);
  const loss = simulateWallet(trip('B', 0.5), opts());
  assert.ok(Math.abs(loss.trips[0]!.pnlSol - -0.05) < 1e-12);
});

test('the full cost model: fees, pool fee, slippage, drift, tx cost and rent are applied by hand-checkable arithmetic', () => {
  const costs = { slippagePercent: 1, platformFeePercent: 1, feePerTradeSol: 0.0005, tokenAccountRentSol: 0.002 };
  const o = opts({ costs, poolFeePct: 1, driftPct: 5 });
  const r = simulateWallet(trip('A', 2), o);
  // buy: 0.1 -> 0.099 after platform fee -> x0.99 pool fee, at 1.05e-6, x0.99 slippage
  const tokens = ((0.1 * 0.99 * 0.99) / 1.05e-6) * 0.99;
  const gross = tokens * 2e-6 * 0.95 * 0.99; // sells 5% under the wallet's price, pool fee
  const proceeds = netSellSol(gross, costs, true);
  const cost = 0.1 + 0.0005 + 0.002;
  assert.ok(Math.abs(r.trips[0]!.costSol - cost) < 1e-12);
  assert.ok(Math.abs(r.trips[0]!.pnlSol - (proceeds - cost)) < 1e-12, `got ${r.trips[0]!.pnlSol}, want ${proceeds - cost}`);
});

test('higher drift gives lower PnL', () => {
  const swaps = trip('A', 2);
  const pnl = (driftPct: number) => simulateWallet(swaps, opts({ driftPct })).trips[0]!.pnlSol;
  assert.ok(pnl(0) > pnl(5) && pnl(5) > pnl(15), `${pnl(0)} ${pnl(5)} ${pnl(15)}`);
});

test('partial sells sell the same share of our tokens; unpriced and short round trips are dropped', () => {
  const s = (t0 += 1000_000);
  const partial = [buy('A', 1e-6, s), sell('A', 2e-6, s + 60_000, 0.5), sell('A', 1e-6, s + 120_000, 1)];
  const r = simulateWallet(partial, opts());
  // 100k tokens: half at 2x = 0.1, the rest at 1x = 0.05, minus the 0.1 spent
  assert.ok(Math.abs(r.trips[0]!.pnlSol - 0.05) < 1e-12, `got ${r.trips[0]!.pnlSol}`);

  const unpriced = simulateWallet([buy('B', null, s), sell('B', 2e-6, s + 60_000)], opts());
  assert.equal(unpriced.eligible, 0);
  assert.equal(simulateWallet([buy('C', 1e-6, s), sell('C', null, s + 60_000)], opts()).eligible, 0);

  const short = simulateWallet(trip('D', 2, 20), opts({ minHoldSec: 60 }));
  assert.equal(short.trips.length, 0);
  assert.equal(short.skippedShort, 1);
  assert.equal(short.eligible, 1);

  // a sell of a token bought before the sample, and a second buy while already in, change nothing
  const noise = simulateWallet([sell('E', 2e-6, s), buy('F', 1e-6, s), buy('F', 3e-6, s + 1000), sell('F', 2e-6, s + 60_000)], opts());
  assert.equal(noise.trips.length, 1);
  assert.ok(Math.abs(noise.trips[0]!.pnlSol - 0.1) < 1e-12);
});

test('summary: win rate, profit factor, median hold, net without the best trade', () => {
  const swaps = [...trip('A', 2, 100), ...trip('B', 0.5, 200), ...trip('C', 1.5, 300)];
  const st = summarizeTrips(simulateWallet(swaps, opts()).trips);
  assert.equal(st.roundTrips, 3);
  assert.ok(Math.abs(st.winRate - 2 / 3) < 1e-12);
  assert.ok(Math.abs(st.profitFactor - 0.15 / 0.05) < 1e-9);
  assert.ok(Math.abs(st.netSol - 0.1) < 1e-12);
  assert.ok(Math.abs(st.netSolWithoutBest - 0) < 1e-12, 'without the +0.1 trade: +0.05 - 0.05');
  assert.equal(st.medianHoldSec, 200);
  assert.equal(summarizeTrips([]).roundTrips, 0);
});

test('a wallet that lives off one lucky trade ranks below a steady one, and thin wallets are left out', () => {
  const steady = Array.from({ length: 10 }, (_, i) => trip(`S${i}`, 1.2)).flat(); // +0.02 x 10
  const lucky = [...trip('L0', 6), ...Array.from({ length: 9 }, (_, i) => trip(`L${i + 1}`, 0.9)).flat()]; // +0.5, then -0.01 x 9
  const thin = Array.from({ length: 5 }, (_, i) => trip(`T${i}`, 3)).flat();
  const ranked = rankWallets(new Map([['lucky', lucky], ['steady', steady], ['thin', thin]]), opts());
  assert.deepEqual(ranked.map((r) => r.wallet), ['steady', 'lucky'], 'thin has under 10 round trips');
  const [s, l] = ranked;
  assert.ok(l!.netSol > s!.netSol, 'lucky has the bigger total...');
  assert.ok(l!.netSolWithoutBest < 0 && s!.netSolWithoutBest > 0, '...but loses money without its best trade');
});

test('the store records price and token amount of target swaps, and migrates an old database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goof-rp-'));
  const file = path.join(dir, 'old.db');
  // a database from before this change: target_swaps without the new columns, holding one old row
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE target_swaps (signature TEXT PRIMARY KEY, wallet TEXT NOT NULL, mint TEXT NOT NULL, side TEXT NOT NULL,
    sol_amount REAL NOT NULL, fraction_sold REAL, ts INTEGER NOT NULL);
    INSERT INTO target_swaps VALUES ('old', 'w', 'm', 'buy', 1, NULL, 1);`);
  old.close();

  const s = new Store(file, 10);
  s.recordTargetSwap(swap({ signature: 'new', wallet: W1, mint: MINT, priceSol: 2e-6, tokenAmount: 12345 }));
  s.close();
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = db.prepare(`SELECT signature, price_sol, token_amount FROM target_swaps ORDER BY signature`).all() as any[];
  db.close();
  assert.deepEqual(rows.map((r) => [r.signature, r.price_sol, r.token_amount]), [['new', 2e-6, 12345], ['old', null, null]]);
});
