import { Connection, PublicKey, type ParsedTransactionWithMeta } from '@solana/web3.js';
import type { ChainReader } from './executor.js';
import type { WalletSell } from './manualClose.js';
import { fetchTx, walletChanges } from './parser.js';

/**
 * Lamports refunded to `wallet` in this transaction because its token account of `mint` was closed (the real
 * rent of that account, which depends on the token program: about 0.002 SOL, more for Token-2022 mints with extensions).
 */
export function closedAccountRentLamports(tx: ParsedTransactionWithMeta, wallet: string, mint: string): number {
  const meta = tx.meta;
  if (!meta || meta.err) return 0;
  const post = new Set((meta.postTokenBalances ?? []).filter((b) => b.owner === wallet && b.mint === mint).map((b) => b.accountIndex));
  const closed = new Set<number>();
  for (const b of meta.preTokenBalances ?? []) {
    if (b.owner !== wallet || b.mint !== mint || post.has(b.accountIndex)) continue;
    if ((meta.postBalances[b.accountIndex] ?? 0) === 0) closed.add(b.accountIndex);
  }
  let sum = 0;
  for (const i of closed) sum += meta.preBalances[i] ?? 0;
  return sum;
}

/** Reads our own wallet's balances and trade results from the chain (live mode). */
export class SolanaChainReader implements ChainReader {
  private owner: PublicKey;

  constructor(
    private conn: Connection,
    private wallet: string,
  ) {
    this.owner = new PublicKey(wallet);
  }

  async solBalance() {
    return (await this.conn.getBalance(this.owner, 'confirmed')) / 1e9;
  }

  async tokenBalance(mint: string) {
    const r = await this.conn.getParsedTokenAccountsByOwner(this.owner, { mint: new PublicKey(mint) }, 'confirmed');
    let raw = 0n;
    let decimals = 0;
    let lamports = 0;
    for (const a of r.value) {
      const amt = (a.account.data as { parsed?: { info?: { tokenAmount?: { amount: string; decimals: number } } } })
        .parsed?.info?.tokenAmount;
      if (!amt) continue;
      raw += BigInt(amt.amount);
      decimals = amt.decimals;
      lamports += a.account.lamports;
    }
    return { raw, decimals, lamports };
  }

  /** Our wallet's recent transactions in which its balance of `mint` went down (manual sells). Best effort. */
  async findSells(mint: string, sinceTs: number, skip: Set<string>): Promise<WalletSell[]> {
    const sigs = await this.conn.getSignaturesForAddress(this.owner, { limit: 100 }, 'confirmed');
    const out: WalletSell[] = [];
    for (const s of sigs) {
      if (s.err || skip.has(s.signature)) continue;
      if (s.blockTime && s.blockTime * 1000 < sinceTs - 60_000) break; // newest first: older than the position
      const tx = await fetchTx(this.conn, s.signature).catch(() => null);
      if (!tx) continue;
      const ch = walletChanges(tx, this.wallet);
      const t = ch?.tokens.get(mint);
      if (!ch || !t || t.post >= t.pre) continue;
      out.push({ signature: s.signature, sol: ch.solDelta, tokens: t.pre - t.post });
    }
    return out;
  }

  /**
   * Token-account rent that belongs to this position: refunded to our wallet since `sinceTs` when the mint's
   * account was closed (by hand, in another app), plus what is still locked in an empty account of the mint
   * (it comes back with `npm run sweep-accounts`). The rent was part of what the buy cost, so a manual close
   * has to count it back or its PnL is understated by that much. Best effort, SOL.
   */
  async rentBack(mint: string, sinceTs: number): Promise<number> {
    let lamports = 0;
    const sigs = await this.conn.getSignaturesForAddress(this.owner, { limit: 100 }, 'confirmed');
    for (const s of sigs) {
      if (s.err) continue;
      if (s.blockTime && s.blockTime * 1000 < sinceTs - 60_000) break;
      const tx = await fetchTx(this.conn, s.signature).catch(() => null);
      if (tx) lamports += closedAccountRentLamports(tx, this.wallet, mint);
    }
    const r = await this.conn.getParsedTokenAccountsByOwner(this.owner, { mint: new PublicKey(mint) }, 'confirmed');
    for (const a of r.value) lamports += a.account.lamports;
    return lamports / 1e9;
  }

  private decimals = new Map<string, number>();

  /** Decimals of a mint, read once from the mint account (SPL Token and Token-2022). */
  async mintDecimals(mint: string): Promise<number> {
    const hit = this.decimals.get(mint);
    if (hit !== undefined) return hit;
    const r = await this.conn.getParsedAccountInfo(new PublicKey(mint), 'confirmed');
    const d = (r.value?.data as { parsed?: { info?: { decimals?: number } } } | undefined)?.parsed?.info?.decimals;
    if (typeof d !== 'number') throw new Error(`no decimals for mint ${mint}`);
    if (this.decimals.size > 2000) this.decimals.clear();
    this.decimals.set(mint, d);
    return d;
  }

  async txDelta(signature: string, mint: string) {
    const tx = await fetchTx(this.conn, signature);
    const meta = tx.meta;
    if (!meta || meta.err) return null;
    const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
    const idx = keys.indexOf(this.wallet);
    if (idx < 0) return null;
    // Full SOL change of our wallet: network fee, priority fee, tip and rent all included.
    const lamports = (meta.postBalances[idx] ?? 0) - (meta.preBalances[idx] ?? 0);
    const sum = (list: typeof meta.preTokenBalances) =>
      (list ?? [])
        .filter((b) => b.owner === this.wallet && b.mint === mint)
        .reduce((s, b) => s + Number(b.uiTokenAmount.uiAmountString ?? 0), 0);
    return { lamports, tokens: sum(meta.postTokenBalances) - sum(meta.preTokenBalances) };
  }
}
