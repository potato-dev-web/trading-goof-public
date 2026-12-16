import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closedAccountRentLamports } from '../src/chain.js';
import { Copier } from '../src/copier.js';
import { PaperExecutor } from '../src/executor.js';
import { reconcileHoldings, type HoldingsReader, type WalletSell } from '../src/manualClose.js';
import { RiskEngine } from '../src/risk.js';
import { config, FakeNotifier, FakePrices, FakeTokens, MINT, MINT2, tempStore, W1 } from './helpers.js';

const COSTS = { slippagePercent: 1, platformFeePercent: 1, feePerTradeSol: 0.0005, tokenAccountRentSol: 0 };
const OLD = Date.now() - 60 * 60_000;

function setup() {
  const cfg = config();
  const store = tempStore();
  const prices = new FakePrices();
  const notifier = new FakeNotifier();
  const exec = new PaperExecutor(prices as any, COSTS, () => store.getPaperBalance());
  const risk = new RiskEngine(cfg, store, new FakeTokens() as any, () => exec.balance(), prices as any);
  const copier = new Copier(store, risk, exec, notifier as any, cfg.notify, (w) => w.slice(0, 4), async () => 300);
  return { store, copier, notifier };
}

/** Opens a position that looks an hour old. */
function open(store: ReturnType<typeof tempStore>, mint: string, tokens = 1000, cost = 0.1) {
  store.addToPosition(mint, W1, tokens, cost, 1e-4);
  (store as any).db.prepare(`UPDATE positions SET opened_ts = ? WHERE mint = ?`).run(OLD, mint);
}

function reader(held: Record<string, bigint>, sells: Record<string, WalletSell[]> = {}): HoldingsReader & { balanceReads: number } {
  return {
    balanceReads: 0,
    async tokenBalance(mint: string) {
      this.balanceReads++;
      return { raw: held[mint] ?? 0n, decimals: 6 };
    },
    async findSells(mint: string) {
      return sells[mint] ?? [];
    },
  };
}

const noSleep = async () => {};

test('position gone from the wallet is closed as a manual sell, with the real proceeds and a summary', async () => {
  const { store, copier, notifier } = setup();
  open(store, MINT);
  const r = reader({}, { [MINT]: [{ signature: 'SELLSIG1', sol: 0.15, tokens: 1000 }] });
  const closed = await reconcileHoldings(store, copier, r, { sleep: noSleep });
  assert.deepEqual(closed, [MINT]);
  assert.equal(store.getPosition(MINT), undefined);
  const trade = (store as any).db.prepare(`SELECT * FROM trades WHERE mint = ?`).get(MINT);
  assert.equal(trade.side, 'sell');
  assert.equal(trade.status, 'filled');
  assert.equal(trade.our_signature, 'SELLSIG1');
  assert.ok(Math.abs(trade.pnl_sol - 0.05) < 1e-9, `pnl ${trade.pnl_sol}`);
  assert.match(trade.reason, /closed manually: proceeds read from the wallet transaction/);
  const row = (store as any).db.prepare(`SELECT * FROM closed_positions WHERE mint = ?`).get(MINT);
  assert.ok(Math.abs(row.proceeds_sol - 0.15) < 1e-9);
  assert.equal(notifier.messages.length, 2);
  assert.match(notifier.messages[0]!, /SELL \(manual\)/);
  assert.match(notifier.messages[1]!, /TRADE SUMMARY/);
  assert.match(notifier.messages[1]!, /closed manually/);
  assert.match(notifier.messages[1]!, /PnL: \+0\.0500 SOL/);
});

test('manual close counts the token-account rent back: the buy cost included it, so leaving it out understates PnL', async () => {
  const { store, copier, notifier } = setup();
  open(store, MINT, 1000, 0.1);
  const r: HoldingsReader = {
    async tokenBalance() {
      return { raw: 0n, decimals: 6 };
    },
    async findSells() {
      return [{ signature: 'SELLSIG1', sol: 0.098, tokens: 1000 }];
    },
    async rentBack() {
      return 0.003;
    },
  };
  await reconcileHoldings(store, copier, r, { sleep: noSleep });
  const trade = (store as any).db.prepare(`SELECT * FROM trades WHERE mint = ?`).get(MINT);
  assert.ok(Math.abs(trade.sol_amount - 0.101) < 1e-9, `proceeds ${trade.sol_amount}`);
  assert.ok(Math.abs(trade.pnl_sol - 0.001) < 1e-9, `pnl ${trade.pnl_sol}`); // -0.002 without the rent
  assert.match(trade.reason, /includes 0\.00300 SOL of token-account rent/);
  assert.match(notifier.messages[1]!, /PnL: \+0\.0010 SOL/);
});

test('manual close: a failing rent read does not block the close or change the proceeds', async () => {
  const { store, copier } = setup();
  open(store, MINT, 1000, 0.1);
  const r: HoldingsReader = {
    async tokenBalance() {
      return { raw: 0n, decimals: 6 };
    },
    async findSells() {
      return [{ signature: 'SELLSIG1', sol: 0.098, tokens: 1000 }];
    },
    async rentBack() {
      throw new Error('rpc down');
    },
  };
  const closed = await reconcileHoldings(store, copier, r, { sleep: noSleep });
  assert.deepEqual(closed, [MINT]);
  const trade = (store as any).db.prepare(`SELECT * FROM trades WHERE mint = ?`).get(MINT);
  assert.ok(Math.abs(trade.sol_amount - 0.098) < 1e-9);
  assert.doesNotMatch(trade.reason, /rent/);
});

test('closedAccountRentLamports: counts the refund when the mint account was closed, not when it was opened or kept', () => {
  const W = 'WALLETWALLETWALLETWALLETWALLETWALLETWALLET00';
  const mk = (pre: any[], post: any[], preBal: number[], postBal: number[]) =>
    ({ meta: { err: null, preTokenBalances: pre, postTokenBalances: post, preBalances: preBal, postBalances: postBal }, transaction: {} }) as any;
  const tb = (accountIndex: number, mint = MINT) => ({ accountIndex, mint, owner: W, uiTokenAmount: { uiAmountString: '0' } });
  // account index 2 closed: 2_997_000 lamports went back to the wallet
  assert.equal(closedAccountRentLamports(mk([tb(2)], [], [5e9, 0, 2_997_000], [5e9, 0, 0]), W, MINT), 2_997_000);
  // account kept (still in post): nothing
  assert.equal(closedAccountRentLamports(mk([tb(2)], [tb(2)], [5e9, 0, 2_997_000], [5e9, 0, 2_997_000]), W, MINT), 0);
  // account opened in this tx (only in post): nothing
  assert.equal(closedAccountRentLamports(mk([], [tb(2)], [5e9, 0, 0], [5e9, 0, 2_039_280]), W, MINT), 0);
  // another mint's account closed: nothing
  assert.equal(closedAccountRentLamports(mk([tb(2, MINT2)], [], [5e9, 0, 2_039_280], [5e9, 0, 0]), W, MINT), 0);
});

test('sell tx not found: uses the last price the bot saw and says it is an estimate', async () => {
  const { store, copier, notifier } = setup();
  open(store, MINT);
  await reconcileHoldings(store, copier, reader({}), { sleep: noSleep, lastValue: () => 0.08 });
  assert.equal(store.getPosition(MINT), undefined);
  const trade = (store as any).db.prepare(`SELECT * FROM trades WHERE mint = ?`).get(MINT);
  assert.match(trade.reason, /ESTIMATED/);
  assert.ok(Math.abs(trade.sol_amount - 0.08) < 1e-9);
  assert.match(notifier.messages[1]!, /estimate/);
});

test('nothing to go on: proceeds are booked neutral (PnL 0) and flagged unknown', async () => {
  const { store, copier, notifier } = setup();
  open(store, MINT, 1000, 0.1);
  await reconcileHoldings(store, copier, reader({}), { sleep: noSleep });
  const trade = (store as any).db.prepare(`SELECT * FROM trades WHERE mint = ?`).get(MINT);
  assert.match(trade.reason, /UNKNOWN/);
  assert.equal(trade.pnl_sol, 0);
  assert.match(notifier.messages[1]!, /unknown/);
});

test('a position the wallet still holds is left alone', async () => {
  const { store, copier, notifier } = setup();
  open(store, MINT);
  const closed = await reconcileHoldings(store, copier, reader({ [MINT]: 1000n }), { sleep: noSleep });
  assert.deepEqual(closed, []);
  assert.ok(store.getPosition(MINT));
  assert.equal(notifier.messages.length, 0);
});

test('only the missing position is closed when several are open', async () => {
  const { store, copier } = setup();
  open(store, MINT);
  open(store, MINT2);
  const closed = await reconcileHoldings(store, copier, reader({ [MINT2]: 5n }), { sleep: noSleep });
  assert.deepEqual(closed, [MINT]);
  assert.ok(store.getPosition(MINT2));
});

test('a fresh position is never checked (a lagging RPC may not show a new buy yet)', async () => {
  const { store, copier } = setup();
  store.addToPosition(MINT, W1, 1000, 0.1, 1e-4); // opened just now
  const r = reader({});
  const closed = await reconcileHoldings(store, copier, r);
  assert.deepEqual(closed, []);
  assert.equal(r.balanceReads, 0);
  assert.ok(store.getPosition(MINT));
});

test('zero on the first read but not on the second: not closed', async () => {
  const { store, copier } = setup();
  open(store, MINT);
  let n = 0;
  const r: HoldingsReader = {
    async tokenBalance() {
      return { raw: n++ === 0 ? 0n : 1000n, decimals: 6 };
    },
    async findSells() {
      return [];
    },
  };
  const closed = await reconcileHoldings(store, copier, r, { sleep: noSleep });
  assert.deepEqual(closed, []);
  assert.ok(store.getPosition(MINT));
});

test('a failing balance read never closes anything', async () => {
  const { store, copier, notifier } = setup();
  open(store, MINT);
  const r: HoldingsReader = {
    async tokenBalance() {
      throw new Error('rpc down');
    },
    async findSells() {
      return [];
    },
  };
  const closed = await reconcileHoldings(store, copier, r, { sleep: noSleep });
  assert.deepEqual(closed, []);
  assert.ok(store.getPosition(MINT));
  assert.equal(notifier.messages.length, 0);
});

test('the bot\'s own sell signatures are skipped when searching for the manual sell', async () => {
  const { store, copier } = setup();
  open(store, MINT);
  store.recordTrade({ mode: 'live', targetSignature: 't', wallet: W1, mint: MINT, side: 'buy', status: 'filled', ourSignature: 'BOTBUY' });
  let skipped: Set<string> | null = null;
  const r: HoldingsReader = {
    async tokenBalance() {
      return { raw: 0n, decimals: 6 };
    },
    async findSells(_m, _since, skip) {
      skipped = skip;
      return [];
    },
  };
  await reconcileHoldings(store, copier, r, { sleep: noSleep });
  assert.ok(skipped!.has('BOTBUY'));
});
