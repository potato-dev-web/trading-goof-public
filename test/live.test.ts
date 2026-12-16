import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crossCheck } from '../src/config.js';
import { GmgnExecutor, SOL_MINT, type ChainReader, type LiveOptions } from '../src/executor.js';
import { GmgnError, unwrap, type GmgnRunner } from '../src/gmgn.js';
import { config, MINT, W1, W3 } from './helpers.js';

/** Scripted GMGN: first call is the swap, later calls are `order get`. Records every call. */
class FakeGmgn implements GmgnRunner {
  calls: string[][] = [];
  constructor(private replies: (unknown | Error)[]) {}
  async run(args: string[]) {
    this.calls.push(args);
    const r = this.replies.shift();
    if (r instanceof Error) throw r;
    if (r === undefined) throw new Error('unexpected extra call');
    return r;
  }
}

class FakeChain implements ChainReader {
  constructor(
    public tokenRaw = 0n,
    public delta: { lamports: number; tokens: number } | null = null,
  ) {}
  async solBalance() {
    return 0.12;
  }
  async tokenBalance() {
    return { raw: this.tokenRaw, decimals: 6 };
  }
  async txDelta() {
    return this.delta;
  }
}

const opts: LiveOptions = {
  wallet: W3, slippagePercent: 15, antiMev: true, confirmTimeoutMs: 1000, pollMs: 1,
};
const noSleep = async () => {};

test('live buy: sends lamports with slippage + anti-MEV, polls to confirmed, uses on-chain amounts', async () => {
  const g = new FakeGmgn([
    { order_id: 'o1', status: 'pending' },
    { status: 'processed' },
    { status: 'confirmed', hash: 'tx1' },
  ]);
  const chain = new FakeChain(0n, { lamports: -20_900_000, tokens: 1234.5 });
  const fill = await new GmgnExecutor(g, chain, opts, noSleep).buy(MINT, 0.02);
  const swap = g.calls[0]!;
  assert.deepEqual(swap.slice(0, 11), [
    'swap', '--chain', 'sol', '--from', W3, '--input-token', SOL_MINT, '--output-token', MINT, '--amount', '20000000',
  ]);
  assert.ok(swap.includes('--anti-mev'));
  assert.equal(swap[swap.indexOf('--slippage') + 1], '15');
  assert.equal(g.calls.length, 3);
  assert.equal(fill.signature, 'tx1');
  assert.equal(fill.solAmount, 0.0209); // full wallet cost incl. fees
  assert.equal(fill.tokenAmount, 1234.5);
});

test('live buy: falls back to GMGN report when the tx cannot be read', async () => {
  const g = new FakeGmgn([{
    order_id: 'o1', status: 'confirmed', hash: 'tx1',
    report: { input_amount: '20000000', input_token_decimals: 9, output_amount: '5000000', output_token_decimals: 6, gas_native: '0.0005' },
  }]);
  const fill = await new GmgnExecutor(g, new FakeChain(0n, null), opts, noSleep).buy(MINT, 0.02);
  assert.equal(fill.tokenAmount, 5);
  assert.ok(Math.abs(fill.solAmount - 0.0205) < 1e-12);
});

test('live: failed / expired orders throw and are never resubmitted', async () => {
  for (const status of ['failed', 'expired']) {
    const g = new FakeGmgn([{ order_id: 'o1', status, error_status: 'slippage exceeded' }]);
    await assert.rejects(new GmgnExecutor(g, new FakeChain(), opts, noSleep).buy(MINT, 0.02), new RegExp(status));
    assert.equal(g.calls.filter((c) => c[0] === 'swap').length, 1);
  }
});

test('live: timeout says the order may still land and was not recorded', async () => {
  const g = new FakeGmgn([{ order_id: 'o1', status: 'pending' }, ...Array(50).fill({ status: 'pending' })]);
  let now = 0;
  const realNow = Date.now;
  Date.now = () => (now += 200);
  try {
    await assert.rejects(
      new GmgnExecutor(g, new FakeChain(), opts, noSleep).buy(MINT, 0.02),
      /may still land.*NOT record/,
    );
  } finally {
    Date.now = realNow;
  }
  assert.equal(g.calls.filter((c) => c[0] === 'swap').length, 1);
});

test('live: polling survives a transient order-get error', async () => {
  const g = new FakeGmgn([{ order_id: 'o1', status: 'pending' }, new GmgnError('429', true), { status: 'confirmed', hash: 'tx' }]);
  const fill = await new GmgnExecutor(g, new FakeChain(0n, { lamports: -1e7, tokens: 10 }), opts, noSleep).buy(MINT, 0.01);
  assert.equal(fill.tokenAmount, 10);
});

test('live sell: whole position sells the exact on-chain balance and closes the position', async () => {
  const g = new FakeGmgn([{ order_id: 'o2', status: 'confirmed', hash: 'tx2' }]);
  const chain = new FakeChain(1_234_567_890n, { lamports: 30_000_000, tokens: -1234.56789 });
  const fill = await new GmgnExecutor(g, chain, opts, noSleep).sell(MINT, 1234.5);
  const a = g.calls[0]!;
  assert.equal(a[a.indexOf('--input-token') + 1], MINT);
  assert.equal(a[a.indexOf('--output-token') + 1], SOL_MINT);
  assert.equal(a[a.indexOf('--amount') + 1], '1234567890');
  assert.equal(fill.tokenAmount, 1234.5); // requested amount, so the position closes
  assert.equal(fill.solAmount, 0.03);
});

test('live sell: partial sell sends only that fraction', async () => {
  const g = new FakeGmgn([{ order_id: 'o3', status: 'confirmed', hash: 'tx3' }]);
  const chain = new FakeChain(1_000_000_000n, { lamports: 10_000_000, tokens: -500 });
  const fill = await new GmgnExecutor(g, chain, opts, noSleep).sell(MINT, 500);
  assert.equal(g.calls[0]![g.calls[0]!.indexOf('--amount') + 1], '500000000');
  assert.equal(fill.tokenAmount, 500);
});

test('live sell: nothing on-chain means no order is sent', async () => {
  const g = new FakeGmgn([]);
  await assert.rejects(new GmgnExecutor(g, new FakeChain(0n), opts, noSleep).sell(MINT, 10), /no tokens/);
  assert.equal(g.calls.length, 0);
});

test('gmgn unwrap: data envelope, bare object, error codes', () => {
  assert.deepEqual(unwrap({ code: 0, data: { order_id: 'x' } }), { order_id: 'x' });
  assert.deepEqual(unwrap({ order_id: 'y' }), { order_id: 'y' });
  assert.throws(() => unwrap({ code: 40003701, data: null, message: 'insufficient balance' }), /insufficient/);
});

test('config: live mode needs a wallet address that is not a target', () => {
  const c = config({ mode: 'live' });
  assert.ok(crossCheck(c).some((p) => p.includes('walletAddress is required')));
  c.live.walletAddress = W1;
  assert.ok(crossCheck(c).some((p) => p.includes('also a target')));
  c.live.walletAddress = W3;
  assert.deepEqual(crossCheck(c), []);
});
