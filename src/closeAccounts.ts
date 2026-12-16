import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import type { AccountCloser } from './jupiter.js';

export const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const TOKEN_2022_PROGRAM = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
/** Base fee of a one-signature transaction. Close transactions carry no priority fee. */
const BASE_FEE_LAMPORTS = 5000;
/** Closes per transaction. Each close is small; 10 fits easily in one packet. */
const CLOSES_PER_TX = 10;

export interface EmptyAccount {
  address: PublicKey;
  mint: string;
  lamports: number;
  program: PublicKey;
}

/** SPL Token / Token-2022 CloseAccount (instruction 9): rent goes to `destination`. */
export function closeAccountIx(account: PublicKey, destination: PublicKey, owner: PublicKey, program: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: program,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([9]),
  });
}

/**
 * Closes the wallet's own EMPTY token accounts and gets the rent (about 0.00204 SOL each) back.
 * Only accounts with a zero balance are ever touched, and the rent always goes to the wallet itself.
 * A non-empty account makes the close fail on-chain, so tokens can't be destroyed this way.
 */
export class TokenAccountCloser implements AccountCloser {
  constructor(
    private conn: Connection,
    private kp: Keypair,
    private timeoutMs = 25_000,
    private warn?: (msg: string) => void,
    private retryMs = 1500,
    /** After a timeout: how long to keep checking whether the close landed late anyway. */
    private verifyMs = 20_000,
    /** Sends and confirms one transaction (injectable for tests; default sendAndConfirmTransaction). */
    private send?: (tx: Transaction) => Promise<unknown>,
  ) {}

  /** Whether the wallet still has any token account (empty or not) of this mint, in either token program. */
  async hasAccount(mint: string): Promise<boolean> {
    const r = await this.conn.getParsedTokenAccountsByOwner(this.kp.publicKey, { mint: new PublicKey(mint) }, 'confirmed');
    return r.value.length > 0;
  }

  /** Empty token accounts owned by the wallet, optionally only for one mint. */
  async listEmpty(mint?: string): Promise<EmptyAccount[]> {
    const out: EmptyAccount[] = [];
    for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
      const res = await this.conn.getParsedTokenAccountsByOwner(this.kp.publicKey, { programId: program });
      for (const { pubkey, account } of res.value) {
        const info = (account.data as { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string }; closeAuthority?: string } } }).parsed?.info;
        if (!info || info.tokenAmount?.amount !== '0') continue;
        if (mint && info.mint !== mint) continue;
        if (info.closeAuthority && info.closeAuthority !== this.kp.publicKey.toBase58()) continue; // not ours to close
        out.push({ address: pubkey, mint: info.mint ?? '', lamports: account.lamports, program });
      }
    }
    return out;
  }

  /** Closes the given accounts in batches. Returns the SOL gained, after transaction fees. */
  async close(accounts: EmptyAccount[]): Promise<{ closed: number; netSol: number }> {
    let closed = 0;
    let net = 0;
    for (let i = 0; i < accounts.length; i += CLOSES_PER_TX) {
      const batch = accounts.slice(i, i + CLOSES_PER_TX);
      const tx = new Transaction();
      for (const a of batch) tx.add(closeAccountIx(a.address, this.kp.publicKey, this.kp.publicKey, a.program));
      if (this.send) await this.send(tx);
      else await sendAndConfirmTransaction(this.conn, tx, [this.kp], { commitment: 'confirmed', maxRetries: 3 });
      closed += batch.length;
      net += batch.reduce((s, a) => s + a.lamports, 0) - BASE_FEE_LAMPORTS;
    }
    return { closed, netSol: net / 1e9 };
  }

  /** After a full sell: close that mint's empty account. Never throws; returns SOL gained (0 on any problem). */
  async closeEmpty(mint: string): Promise<number> {
    const tag = `${mint.slice(0, 4)}..${mint.slice(-4)}`;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    /** Net SOL the close would return, once an empty account was found (0 = none found yet). */
    let expected = 0;
    // Right after a sell the RPC can still show the old balance, and a close sent too early fails its simulation
    // ("account not empty" on a node that is behind). Look again / try again a few times before giving up.
    const work = (async (): Promise<number> => {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const accounts = await this.listEmpty(mint);
          if (accounts.length) {
            expected = (accounts.reduce((s, a) => s + a.lamports, 0) - BASE_FEE_LAMPORTS) / 1e9;
            return (await this.close(accounts)).netSol;
          }
        } catch (e) {
          lastErr = e;
        }
        if (attempt < 4) await sleep(this.retryMs);
      }
      this.warn?.(
        lastErr
          ? `closing token account failed: ${lastErr instanceof Error ? lastErr.message : lastErr} (sweep-accounts will catch it)`
          : `no empty token account found to close for ${tag} (sweep-accounts will catch it)`,
      );
      return 0;
    })();
    const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), this.timeoutMs).unref());
    const first = await Promise.race([work, timeout]).catch(() => 0 as const);
    if (first !== 'timeout') return first;
    // Timed out waiting for the confirmation. The close may still land: if the account is gone, the rent came back.
    if (expected <= 0) return 0;
    const deadline = Date.now() + this.verifyMs;
    while (Date.now() < deadline) {
      await sleep(Math.min(5000, Math.max(1, deadline - Date.now())));
      const gone = await this.hasAccount(mint).then((h) => !h, () => false);
      if (gone) {
        this.warn?.(`close ${tag} confirmed late (after the ${this.timeoutMs} ms timeout): account is gone, rent counted`);
        return expected;
      }
    }
    return 0;
  }
}
