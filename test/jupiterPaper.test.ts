import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SOL_MINT, type PaperCosts } from '../src/executor.js';
import type { JupExecute, JupiterApi, JupOrder } from '../src/jupiter.js';
import { JupiterPaperExecutor } from '../src/jupiterPaper.js';
import { MINT } from './helpers.js';

const costs: PaperCosts = { slippagePercent: 1, platformFeePercent: 1, feePerTradeSol: 0.0005, networkFeeSol: 0.000005, tokenAccountRentSol: 0.002 };

class FakeJup implements JupiterApi {
  orders: Record<string, string>[] = [];
  constructor(private reply: (p: Record<string, string>) => JupOrder | Error) {}
  async order(p: Record<string, string>) {
    this.orders.push(p);
    const r = this.reply(p);
    if (r instanceof Error) throw r;
    return r;
  }
  async execute(): Promise<JupExecute> {
    throw new Error('paper executor must never call execute');
  }
}

const make = (api: JupiterApi, held: number | null = null) =>
  new JupiterPaperExecutor(api, async () => 6, costs, 15, () => 1, () => held);

test('jupiter paper buy: books the real quote plus fixed costs, no model fees, no taker, no execute', async () => {
  const api = new FakeJup((p) => ({ outAmount: '500000000', inAmount: p.amount, outputMint: p.outputMint })); // 500 tokens
  const fill = await make(api).buy(MINT, 0.05);
  assert.equal(api.orders.length, 1);
  assert.equal(api.orders[0]!.inputMint, SOL_MINT);
  assert.equal(api.orders[0]!.outputMint, MINT);
  assert.equal(api.orders[0]!.amount, '50000000');
  assert.equal(api.orders[0]!.slippageBps, '1500');
  assert.equal(api.orders[0]!.taker, undefined);
  assert.equal(fill.tokenAmount, 500);
  assert.equal(fill.priceSource, 'jupiter');
  assert.equal(fill.signature, null);
  assert.ok(Math.abs(fill.solAmount - (0.05 + 0.000505 + 0.002)) < 1e-9); // size + tx cost + rent
});

test('jupiter paper buy: no rent when the token account already exists', async () => {
  const api = new FakeJup(() => ({ outAmount: '1000000' }));
  const fill = await make(api, 10).buy(MINT, 0.05);
  assert.ok(Math.abs(fill.solAmount - 0.050505) < 1e-9);
});

test('jupiter paper sell: books quoted SOL minus tx cost, quote asked in raw token units', async () => {
  const api = new FakeJup(() => ({ outAmount: '60000000' })); // 0.06 SOL
  const fill = await make(api, 100).sell(MINT, 25);
  assert.equal(api.orders[0]!.inputMint, MINT);
  assert.equal(api.orders[0]!.outputMint, SOL_MINT);
  assert.equal(api.orders[0]!.amount, '25000000'); // 25 tokens at 6 decimals
  assert.ok(Math.abs(fill.solAmount - (0.06 - 0.000505)) < 1e-9);
  assert.equal(fill.tokenAmount, 25);
});

test('jupiter paper: no route or API error fails the trade, no fallback price', async () => {
  await assert.rejects(make(new FakeJup(() => ({ errorMessage: 'no route' }))).buy(MINT, 0.05), /no quote: no route/);
  await assert.rejects(make(new FakeJup(() => new Error('HTTP 429'))).buy(MINT, 0.05), /429/);
});

test('jupiter paper: refuses a quote for the wrong token or one that spends more than asked', async () => {
  await assert.rejects(make(new FakeJup(() => ({ outAmount: '1', outputMint: 'Other' }))).buy(MINT, 0.05), /wrong output/);
  await assert.rejects(make(new FakeJup(() => ({ outAmount: '1', inAmount: '999999999999' }))).buy(MINT, 0.05), /more than asked/);
});

test('jupiter paper: simulated delay holds the quote back for buys and sells, and 0 does not wait', async () => {
  const stamps: number[] = [];
  const api = new FakeJup(() => {
    stamps.push(Date.now());
    return { outAmount: '1000000' };
  });
  const slow = new JupiterPaperExecutor(api, async () => 6, costs, 15, () => 1, () => 10, 120);
  const t0 = Date.now();
  await slow.buy(MINT, 0.05);
  assert.ok(stamps[0]! - t0 >= 100, 'buy quote was not delayed');
  const t1 = Date.now();
  await slow.sell(MINT, 5);
  assert.ok(stamps[1]! - t1 >= 100, 'sell quote was not delayed');
  const t2 = Date.now();
  await make(api, 10).buy(MINT, 0.05);
  assert.ok(stamps[2]! - t2 < 50, 'no delay expected when delayMs is 0');
});
