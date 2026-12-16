import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import { SOL_MINT, type ChainReader } from '../src/executor.js';
import { JupiterExecutor, type AccountCloser, type JupExecute, type JupiterApi, type JupOrder } from '../src/jupiter.js';
import { TOKEN_PROGRAM, TokenAccountCloser, closeAccountIx } from '../src/closeAccounts.js';
import { MINT } from './helpers.js';

const kp = Keypair.generate();

test('closeAccountIx: SPL CloseAccount, rent back to the wallet, owner signs', () => {
  const acct = Keypair.generate().publicKey;
  const ix = closeAccountIx(acct, kp.publicKey, kp.publicKey, TOKEN_PROGRAM);
  assert.deepEqual([...ix.data], [9]);
  assert.equal(ix.programId.toBase58(), TOKEN_PROGRAM.toBase58());
  assert.deepEqual(ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [
    [acct.toBase58(), false, true],
    [kp.publicKey.toBase58(), false, true],
    [kp.publicKey.toBase58(), true, false],
  ]);
});

function parsedAcct(mint: string, amount: string, lamports: number, closeAuthority?: string) {
  return {
    pubkey: Keypair.generate().publicKey as PublicKey,
    account: { lamports, data: { parsed: { info: { mint, tokenAmount: { amount }, ...(closeAuthority ? { closeAuthority } : {}) } } } },
  };
}

test('listEmpty: only zero-balance accounts we may close, optionally one mint', async () => {
  const other = Keypair.generate().publicKey.toBase58();
  const conn = {
    getParsedTokenAccountsByOwner: async (_o: PublicKey, f: { programId: PublicKey }) => ({
      value: f.programId.equals(TOKEN_PROGRAM)
        ? [parsedAcct(MINT, '0', 2039280), parsedAcct(MINT, '5', 2039280), parsedAcct(other, '0', 2039280), parsedAcct(MINT, '0', 2039280, other)]
        : [],
    }),
  };
  const closer = new TokenAccountCloser(conn as never, kp);
  assert.equal((await closer.listEmpty()).length, 2, 'skips non-empty and foreign close authority');
  assert.equal((await closer.listEmpty(MINT)).length, 1);
});

test('closeEmpty: never throws, returns 0 on an RPC error', async () => {
  const conn = { getParsedTokenAccountsByOwner: async () => { throw new Error('rpc down'); } };
  assert.equal(await new TokenAccountCloser(conn as never, kp, 1000, undefined, 1).closeEmpty(MINT), 0);
});

class Api implements JupiterApi {
  async order(p: Record<string, string>): Promise<JupOrder> {
    const { MessageV0, SystemProgram, VersionedTransaction } = await import('@solana/web3.js');
    const msg = MessageV0.compile({
      payerKey: kp.publicKey,
      recentBlockhash: '11111111111111111111111111111111',
      instructions: [SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })],
    });
    return { transaction: Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64'), requestId: 'r', inputMint: p.inputMint, outputMint: p.outputMint, inAmount: p.amount };
  }
  async execute(): Promise<JupExecute> {
    return { status: 'Success', signature: 's', totalInputAmount: '1000000000', totalOutputAmount: '30000000' };
  }
}
const chain = (raw: bigint): ChainReader => ({ solBalance: async () => 0.1, tokenBalance: async () => ({ raw, decimals: 6 }), txDelta: async () => null });

test('sell: full sell closes the account and adds the rent to proceeds; partial sell does not', async () => {
  const calls: string[] = [];
  const closer: AccountCloser = { closeEmpty: async (m) => { calls.push(m); return 0.002; } };
  const ex = new JupiterExecutor(new Api(), chain(1_000_000_000n), kp, { slippagePercent: 15 }, closer);
  const full = await ex.sell(MINT, 1000);
  assert.equal(full.solAmount, 0.032);
  assert.deepEqual(calls, [MINT]);
  const part = await ex.sell(MINT, 400);
  assert.equal(part.solAmount, 0.03);
  assert.equal(calls.length, 1, 'no close on a partial sell');
  assert.equal(SOL_MINT.length > 0, true);
});

/** A wallet with one token account of MINT; `empty` and `exists` can change over time. */
function fakeWallet() {
  const st = { empty: false, exists: true, lamports: 2039280 };
  const conn = {
    getParsedTokenAccountsByOwner: async (_o: PublicKey, f: { programId?: PublicKey; mint?: PublicKey }) => {
      if (!st.exists) return { value: [] };
      if (f.programId && !f.programId.equals(TOKEN_PROGRAM)) return { value: [] };
      return { value: [parsedAcct(MINT, st.empty ? '0' : '5', st.lamports)] };
    },
  };
  return { st, conn };
}
const quietWarn = (out: string[]) => (m: string) => void out.push(m);

test('closeEmpty: a failed send (simulation) is retried and the close then counts', async () => {
  const { st, conn } = fakeWallet();
  st.empty = true;
  let sends = 0;
  const send = async () => {
    sends++;
    if (sends === 1) throw new Error('Simulation failed.');
    st.exists = false;
  };
  const warns: string[] = [];
  const got = await new TokenAccountCloser(conn as never, kp, 5000, quietWarn(warns), 1, 50, send).closeEmpty(MINT);
  assert.equal(sends, 2);
  assert.ok(Math.abs(got - (2039280 - 5000) / 1e9) < 1e-12);
  assert.deepEqual(warns, []);
});

test('closeEmpty: an account that never empties gives 0 and one warning', async () => {
  const { conn } = fakeWallet();
  const warns: string[] = [];
  const got = await new TokenAccountCloser(conn as never, kp, 5000, quietWarn(warns), 1, 50, async () => {}).closeEmpty(MINT);
  assert.equal(got, 0);
  assert.equal(warns.length, 1);
  assert.match(warns[0]!, /no empty token account/);
});

test('closeEmpty: a close that lands after the timeout is still counted once the account is gone', async () => {
  const { st, conn } = fakeWallet();
  st.empty = true;
  // The confirmation hangs past the timeout; the account disappears shortly after.
  const send = () => new Promise<void>((resolve) => setTimeout(() => { st.exists = false; resolve(); }, 60));
  const warns: string[] = [];
  const got = await new TokenAccountCloser(conn as never, kp, 20, quietWarn(warns), 1, 500, send).closeEmpty(MINT);
  assert.ok(Math.abs(got - (2039280 - 5000) / 1e9) < 1e-12);
  assert.match(warns.join(' '), /confirmed late/);
});

test('closeEmpty: a timed-out close that never lands gives 0', async () => {
  const { st, conn } = fakeWallet();
  st.empty = true;
  const send = () => new Promise<void>(() => {}); // never confirms, account stays
  const got = await new TokenAccountCloser(conn as never, kp, 20, () => {}, 1, 60, send).closeEmpty(MINT);
  assert.equal(got, 0);
});
