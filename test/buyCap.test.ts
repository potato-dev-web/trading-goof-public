import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, MessageV0, PublicKey, SystemProgram, VersionedTransaction } from '@solana/web3.js';
import { Copier } from '../src/copier.js';
import { OrderAboveCapError, type ChainReader, type Executor } from '../src/executor.js';
import { capSlippagePercent, JupiterExecutor, orderDriftPercent, type JupExecute, type JupiterApi, type JupOrder } from '../src/jupiter.js';
import { log } from '../src/logger.js';
import { RiskEngine } from '../src/risk.js';
import { config, FakeNotifier, FakePrices, FakeTokens, MINT, swap, tempStore } from './helpers.js';

const kp = Keypair.generate();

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
  executed = 0;
  constructor(private outAmount: string) {}
  async order(p: Record<string, string>): Promise<JupOrder> {
    this.orders.push(p);
    return {
      transaction: unsignedTx(kp.publicKey), requestId: 'r1', inputMint: p.inputMint, outputMint: p.outputMint,
      inAmount: p.amount, outAmount: this.outAmount,
    };
  }
  async execute(): Promise<JupExecute> {
    this.executed++;
    return { status: 'Success', signature: 'sig1', code: 0 };
  }
}

class FakeChain implements ChainReader {
  decimalsCalls = 0;
  constructor(private dec: number | null = 6) {}
  async solBalance() {
    return 0.1;
  }
  async tokenBalance() {
    return { raw: 0n, decimals: 6 };
  }
  async txDelta() {
    return { lamports: -20_000_000, tokens: 1000 };
  }
  async mintDecimals() {
    this.decimalsCalls++;
    if (this.dec === null) throw new Error('rpc down');
    return this.dec;
  }
}

const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const orig = log.info;
  log.info = () => {};
  try {
    return await f();
  } finally {
    log.info = orig;
  }
};

// Target paid 0.00002 SOL per token. We spend 0.02 SOL; 1000 tokens (6 decimals) = exactly the target's price.
const TARGET = 0.00002;
const tokensRaw = (n: number) => String(Math.round(n * 1e6));

test('cap slippage: room between the check drift and the cap, clamped to [1%, configured]', () => {
  assert.ok(Math.abs(capSlippagePercent(0, 8, 15) - (1 - 1 / 1.08) * 100) < 1e-9); // ~7.4
  assert.ok(Math.abs(capSlippagePercent(3, 8, 15) - (1 - 1.03 / 1.08) * 100) < 1e-9); // ~4.6
  assert.ok(Math.abs(capSlippagePercent(6, 8, 15) - (1 - 1.06 / 1.08) * 100) < 1e-9); // ~1.9
  assert.equal(capSlippagePercent(7.9, 8, 15), 1, 'floor 1%');
  assert.equal(capSlippagePercent(0, 50, 15), 15, 'never above the configured slippage');
  assert.equal(capSlippagePercent(null, 8, 15), capSlippagePercent(0, 8, 15), 'unknown drift counts as 0');
  assert.equal(capSlippagePercent(-5, 8, 15), capSlippagePercent(0, 8, 15), 'a negative drift gives no extra room');
});

test('order drift: SOL in per quoted token vs the target price', () => {
  assert.ok(Math.abs(orderDriftPercent(0.02, 1_000_000_000n, 6, TARGET)) < 1e-9);
  assert.ok(Math.abs(orderDriftPercent(0.02, BigInt(tokensRaw(1000 / 1.1)), 6, TARGET) - 10) < 1e-3);
});

test('capped buy: an order within the cap is signed with the tightened slippage', async () => {
  const api = new FakeJup(tokensRaw(1000 / 1.05)); // order 5% above target
  const chain = new FakeChain();
  const fill = await quiet(() =>
    new JupiterExecutor(api, chain, kp, { slippagePercent: 15 }).buy(MINT, 0.02, TARGET, {
      cap: { targetPriceSol: TARGET, checkDriftPercent: 3, maxFillDriftPercent: 8 },
    }),
  );
  assert.equal(api.executed, 1);
  assert.equal(api.orders[0]!.slippageBps, String(Math.round((1 - 1.03 / 1.08) * 10000)));
  assert.equal(chain.decimalsCalls, 1);
  assert.equal(fill.signature, 'sig1');
});

test('capped buy: an order above the cap is NOT signed or sent', async () => {
  const api = new FakeJup(tokensRaw(1000 / 1.2)); // order 20% above target
  await assert.rejects(
    quiet(() =>
      new JupiterExecutor(api, new FakeChain(), kp, { slippagePercent: 15 }).buy(MINT, 0.02, TARGET, {
        cap: { targetPriceSol: TARGET, checkDriftPercent: 2, maxFillDriftPercent: 8 },
      }),
    ),
    (e: unknown) => e instanceof OrderAboveCapError && /order price \+20\.0% above target's fill \(max 8%\), not sent/.test(e.message),
  );
  assert.equal(api.executed, 0);
});

test('capped buy: without decimals the order is sent unchecked but slippage stays tight', async () => {
  const api = new FakeJup(tokensRaw(1000 / 1.2));
  await quiet(() =>
    new JupiterExecutor(api, new FakeChain(null), kp, { slippagePercent: 15 }).buy(MINT, 0.02, TARGET, {
      cap: { targetPriceSol: TARGET, checkDriftPercent: 0, maxFillDriftPercent: 8 },
    }),
  );
  assert.equal(api.executed, 1);
  assert.equal(api.orders[0]!.slippageBps, String(Math.round((1 - 1 / 1.08) * 10000)));
});

test('no cap: buy and sell keep the configured slippage and never read decimals', async () => {
  const api = new FakeJup(tokensRaw(1000 / 1.2));
  const chain = new FakeChain();
  await new JupiterExecutor(api, chain, kp, { slippagePercent: 15 }).buy(MINT, 0.02);
  await new JupiterExecutor(api, chain, kp, { slippagePercent: 15 }).buy(MINT, 0.02, TARGET, {
    cap: { targetPriceSol: TARGET, checkDriftPercent: 0, maxFillDriftPercent: 0 },
  });
  assert.deepEqual(api.orders.map((o) => o.slippageBps), ['1500', '1500']);
  assert.equal(chain.decimalsCalls, 0);
});

function riskBot(maxFillDriftPercent: number) {
  const cfg = config({ sizing: { mode: 'fixed', value: 0.04 }, limits: { maxFillDriftPercent, maxPriceDriftPercent: 6 } });
  const store = tempStore();
  const prices = new FakePrices();
  return { cfg, store, prices, risk: new RiskEngine(cfg, store, new FakeTokens() as any, async () => 1, prices as any) };
}

test('risk: hands the cap (target price, measured drift, max) to the executor only when the limit is on', async () => {
  const on = riskBot(8);
  const s = swap();
  on.prices.price = s.priceSol * 1.03;
  const d = await on.risk.checkBuy(s);
  assert.ok(d.ok);
  assert.ok(d.ok && d.cap);
  if (d.ok && d.cap) {
    assert.equal(d.cap.targetPriceSol, s.priceSol);
    assert.equal(d.cap.maxFillDriftPercent, 8);
    assert.ok(Math.abs(d.cap.checkDriftPercent! - 3) < 1e-6);
  }
  const off = riskBot(0);
  off.prices.price = s.priceSol;
  const d2 = await off.risk.checkBuy(swap());
  assert.ok(d2.ok && d2.cap === undefined);
});

test('copier: an order refused by the cap is recorded as a skip, not a failure, and opens nothing', async () => {
  const { cfg, store, prices, risk } = riskBot(8);
  const s = swap();
  prices.price = s.priceSol;
  const calls: unknown[][] = [];
  const exec: Executor = {
    mode: 'live',
    async buy(...a: unknown[]) {
      calls.push(a);
      throw new OrderAboveCapError("order price +12.0% above target's fill (max 8%), not sent");
    },
    async sell() {
      throw new Error('unused');
    },
    async balance() {
      return 1;
    },
  };
  const notifier = new FakeNotifier();
  const copier = new Copier(store, risk, exec, notifier as any, cfg.notify, (w) => w.slice(0, 4), async () => 300);
  const orig = log.skip;
  log.skip = () => {};
  try {
    await copier.handle(s);
  } finally {
    log.skip = orig;
  }
  assert.equal(calls.length, 1);
  assert.deepEqual((calls[0]![3] as { cap: { maxFillDriftPercent: number } }).cap.maxFillDriftPercent, 8);
  assert.equal(store.getPosition(MINT), undefined);
  const row = (store.recentTrades(1) as { status: string; reason: string }[])[0]!;
  assert.equal(row.status, 'rejected');
  assert.match(row.reason, /above target's fill/);
});
