import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, MessageV0, PublicKey, SystemProgram, VersionedTransaction } from '@solana/web3.js';
import { SOL_MINT, type ChainReader } from '../src/executor.js';
import { JupiterExecutor, loadKeypair, type JupExecute, type JupiterApi, type JupOrder } from '../src/jupiter.js';
import { log } from '../src/logger.js';
import { MINT } from './helpers.js';

const kp = Keypair.generate();
const me = kp.publicKey.toBase58();

/** An unsigned transaction with `payer` as fee payer, base64, like Jupiter's /order returns. */
function unsignedTx(payer: PublicKey): string {
  const msg = MessageV0.compile({
    payerKey: payer,
    recentBlockhash: '11111111111111111111111111111111',
    instructions: [SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1 })],
  });
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64');
}

class FakeJup implements JupiterApi {
  orders: Record<string, string>[] = [];
  executed: { signedTransaction: string; requestId: string }[] = [];
  constructor(
    private orderReply: (p: Record<string, string>) => JupOrder,
    private execReply: () => JupExecute | Error = () => ({ status: 'Success', signature: 'sig1', code: 0 }),
  ) {}
  async order(p: Record<string, string>) {
    this.orders.push(p);
    return this.orderReply(p);
  }
  async execute(b: { signedTransaction: string; requestId: string }) {
    this.executed.push(b);
    const r = this.execReply();
    if (r instanceof Error) throw r;
    return r;
  }
}

class FakeChain implements ChainReader {
  constructor(public tokenRaw = 0n, public delta: { lamports: number; tokens: number } | null = null) {}
  async solBalance() {
    return 0.1;
  }
  async tokenBalance() {
    return { raw: this.tokenRaw, decimals: 6 };
  }
  async txDelta() {
    return this.delta;
  }
}

const goodOrder = (p: Record<string, string>): JupOrder => ({
  transaction: unsignedTx(kp.publicKey), requestId: 'r1', inputMint: p.inputMint, outputMint: p.outputMint, inAmount: p.amount,
});

test('jupiter buy: asks for the right swap, signs it with our key, uses on-chain amounts', async () => {
  const api = new FakeJup(goodOrder);
  const fill = await new JupiterExecutor(api, new FakeChain(0n, { lamports: -20_600_000, tokens: 500 }), kp, { slippagePercent: 15 })
    .buy(MINT, 0.02);
  assert.deepEqual(api.orders[0], { inputMint: SOL_MINT, outputMint: MINT, amount: '20000000', taker: me, slippageBps: '1500' });
  const signed = VersionedTransaction.deserialize(Buffer.from(api.executed[0]!.signedTransaction, 'base64'));
  assert.ok(signed.signatures[0]!.some((b) => b !== 0), 'transaction is signed');
  assert.equal(api.executed[0]!.requestId, 'r1');
  assert.deepEqual(fill, { signature: 'sig1', solAmount: 0.0206, tokenAmount: 500, priceSol: 0.0206 / 500 });
});

test('jupiter: refuses to sign a transaction for another wallet, wrong token or bigger amount', async () => {
  const chain = new FakeChain();
  const cases: [string, (p: Record<string, string>) => JupOrder, RegExp][] = [
    ['other payer', (p) => ({ ...goodOrder(p), transaction: unsignedTx(Keypair.generate().publicKey) }), /not for our wallet/],
    ['wrong token', (p) => ({ ...goodOrder(p), outputMint: SOL_MINT }), /wrong output token/],
    ['more spent', (p) => ({ ...goodOrder(p), inAmount: '99999999999' }), /more than asked/],
    ['no route', () => ({ transaction: '', errorMessage: 'no route found' }), /no route found/],
  ];
  for (const [name, reply, err] of cases) {
    const api = new FakeJup(reply);
    await assert.rejects(new JupiterExecutor(api, chain, kp, { slippagePercent: 15 }).buy(MINT, 0.02), err, name);
    assert.equal(api.executed.length, 0, `${name}: nothing sent`);
  }
});

test('jupiter: execute error after sending says it may still land; failed status throws; no retry', async () => {
  const timeout = new FakeJup(goodOrder, () => new Error('timeout'));
  await assert.rejects(new JupiterExecutor(timeout, new FakeChain(), kp, { slippagePercent: 15 }).buy(MINT, 0.02), /may still land.*NOT record/);
  assert.equal(timeout.executed.length, 1);
  const failed = new FakeJup(goodOrder, () => ({ status: 'Failed', code: -1, error: 'slippage exceeded' }));
  await assert.rejects(new JupiterExecutor(failed, new FakeChain(), kp, { slippagePercent: 15 }).buy(MINT, 0.02), /Failed.*slippage/);
  assert.equal(failed.executed.length, 1);
});

test('jupiter sell: sells the exact on-chain balance when selling (almost) all; falls back to API amounts', async () => {
  const api = new FakeJup(goodOrder, () => ({ status: 'Success', signature: 's2', totalInputAmount: '1000000000', totalOutputAmount: '30000000' }));
  const fill = await new JupiterExecutor(api, new FakeChain(1_000_000_000n, null), kp, { slippagePercent: 15 }).sell(MINT, 999.5);
  assert.equal(api.orders[0]!.amount, '1000000000');
  assert.equal(api.orders[0]!.outputMint, SOL_MINT);
  assert.deepEqual(fill, { signature: 's2', solAmount: 0.03, tokenAmount: 999.5 });
});

class RentChain extends FakeChain {
  constructor(tokenRaw: bigint, private lamports?: number) {
    super(tokenRaw, null);
  }
  override async tokenBalance() {
    return { raw: this.tokenRaw, decimals: 6, ...(this.lamports !== undefined ? { lamports: this.lamports } : {}) };
  }
}

const sellOk = () => ({ status: 'Success', signature: 's9', totalInputAmount: '1000000000', totalOutputAmount: '30000000' });

test('jupiter full sell: rent is booked at once and the account close runs in the background', async () => {
  let release!: (sol: number) => void;
  let closes = 0;
  const closer = { closeEmpty: () => (closes++, new Promise<number>((r) => (release = r))) };
  const ex = new JupiterExecutor(new FakeJup(goodOrder, sellOk), new RentChain(1_000_000_000n, 2_039_280), kp, { slippagePercent: 15 }, closer);
  const fill = await ex.sell(MINT, 1000); // returns while the close is still pending
  assert.equal(closes, 1);
  const booked = (2_039_280 - 5000) / 1e9;
  assert.ok(Math.abs(fill.solAmount - (0.03 + booked)) < 1e-12);
  assert.ok(fill.rentAdjust);
  release(booked);
  assert.equal(await fill.rentAdjust, 0);

  // Close got nothing back (failed / not found): the adjustment takes the booked rent out again.
  const ex2 = new JupiterExecutor(new FakeJup(goodOrder, sellOk), new RentChain(1_000_000_000n, 2_039_280), kp, { slippagePercent: 15 },
    { closeEmpty: async () => 0 });
  assert.ok(Math.abs((await (await ex2.sell(MINT, 1000)).rentAdjust!) + booked) < 1e-12);
});

test('jupiter full sell: rent unknown from the balance read -> old behaviour, waits for the close', async () => {
  const ex = new JupiterExecutor(new FakeJup(goodOrder, sellOk), new RentChain(1_000_000_000n), kp, { slippagePercent: 15 },
    { closeEmpty: async () => 0.002 });
  const fill = await ex.sell(MINT, 1000);
  assert.equal(fill.rentAdjust, undefined);
  assert.ok(Math.abs(fill.solAmount - 0.032) < 1e-12);
});

test('jupiter partial sell: no close, no rent', async () => {
  let closes = 0;
  const ex = new JupiterExecutor(new FakeJup(goodOrder, sellOk), new RentChain(1_000_000_000n, 2_039_280), kp, { slippagePercent: 15 },
    { closeEmpty: async () => (closes++, 0.002) });
  const fill = await ex.sell(MINT, 500);
  assert.equal(closes, 0);
  assert.equal(fill.rentAdjust, undefined);
});

test('jupiter sell retry: extra slippage is added to the order, capped at 30%', async () => {
  const api = new FakeJup(goodOrder, sellOk);
  const ex = new JupiterExecutor(api, new FakeChain(1_000_000_000n, null), kp, { slippagePercent: 15 });
  await ex.sell(MINT, 1000, null, { extraSlippagePercent: 5 });
  await ex.sell(MINT, 1000, null, { extraSlippagePercent: 50 });
  await ex.sell(MINT, 1000);
  assert.deepEqual(api.orders.map((o) => o.slippageBps), ['2000', '3000', '1500']);
});

test('loadKeypair: base58 (Phantom export) and JSON array; rejects junk', async () => {
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const b of kp.secretKey) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) (s = B58[Number(n % 58n)] + s), (n /= 58n);
  for (const b of kp.secretKey) if (b === 0) s = '1' + s; else break;
  assert.equal(loadKeypair(s).publicKey.toBase58(), me);
  assert.equal(loadKeypair(`"${s}"`).publicKey.toBase58(), me);
  assert.equal(loadKeypair(JSON.stringify([...kp.secretKey])).publicKey.toBase58(), me);
  assert.throws(() => loadKeypair('not-a-key!'), /not a base58/);
  assert.throws(() => loadKeypair('[1,2,3]'), /expected 64/);
});

test('jupiter buy: entry price is the swap SOL per token, without rent and fees', async () => {
  const api = new FakeJup(goodOrder, () => ({ status: 'Success', signature: 's3', totalInputAmount: '20000000', totalOutputAmount: '500000000' }));
  const fill = await new JupiterExecutor(api, new FakeChain(0n, { lamports: -22_000_000, tokens: 500 }), kp, { slippagePercent: 15 }).buy(MINT, 0.02);
  assert.equal(fill.solAmount, 0.022);
  assert.equal(fill.priceSol, 0.02 / 500);
});

test('jupiter: every trade logs where the SOL went (swap, rent, fees) so the real fixed cost can be read off the logs', async () => {
  const lines: string[] = [];
  const orig = log.info;
  log.info = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    // Buy: the swap took 0.02 SOL, the wallet paid 0.0222. The 0.0002 over a token account's rent is fees.
    const buyApi = new FakeJup(goodOrder, () => ({ status: 'Success', signature: 'b1', totalInputAmount: '20000000', totalOutputAmount: '500000000' }));
    await new JupiterExecutor(buyApi, new FakeChain(0n, { lamports: -22_239_280, tokens: 500 }), kp, { slippagePercent: 15 }).buy(MINT, 0.02);
    // Sell everything: the swap returned 0.03 SOL, the wallet received 0.0299 (0.0001 in fees).
    const sellApi = new FakeJup(goodOrder, () => ({ status: 'Success', signature: 's1', totalInputAmount: '1000000000', totalOutputAmount: '30000000' }));
    await new JupiterExecutor(sellApi, new FakeChain(1_000_000_000n, { lamports: 29_900_000, tokens: -1000 }), kp, { slippagePercent: 15 }).sell(MINT, 1000);
  } finally {
    log.info = orig;
  }
  const buy = lines.find((l) => /buy: swap/.test(l))!;
  assert.match(buy, /swap 0\.02000 SOL, wallet paid 0\.02224 SOL, extra 0\.00224 SOL/);
  assert.match(buy, /plus the rent of a new token account/);
  const sell = lines.find((l) => /sell: swap returned/.test(l))!;
  assert.match(sell, /swap returned 0\.03000 SOL, wallet received 0\.02990 SOL \(network and priority fees 0\.00010 SOL\)/);

  // No swap totals in the reply: nothing to compare, nothing logged (and nothing breaks)
  lines.length = 0;
  log.info = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    const api = new FakeJup(goodOrder, () => ({ status: 'Success', signature: 'b2' }));
    await new JupiterExecutor(api, new FakeChain(0n, { lamports: -22_000_000, tokens: 500 }), kp, { slippagePercent: 15 }).buy(MINT, 0.02);
  } finally {
    log.info = orig;
  }
  assert.equal(lines.filter((l) => /^cost /.test(l)).length, 0);
});
