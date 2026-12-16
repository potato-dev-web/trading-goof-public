import {
  Connection,
  LAMPORTS_PER_SOL,
  type ParsedTransactionWithMeta,
} from '@solana/web3.js';
import type { TargetSwap } from './types.js';

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fetch a parsed transaction, retrying briefly while it is not yet indexed. */
export async function fetchTx(conn: Connection, signature: string): Promise<ParsedTransactionWithMeta> {
  let tx: ParsedTransactionWithMeta | null = null;
  for (let attempt = 0; attempt < 6 && !tx; attempt++) {
    tx = await conn.getParsedTransaction(signature, {
      maxSupportedTransactionVersion: 1,
      commitment: 'confirmed',
    });
    if (!tx) await sleep(400);
  }
  if (!tx) throw new Error(`transaction not found: ${signature}`);
  return tx;
}

/** Fetch a transaction and decode it as a SOL<->token swap by `wallet`. Returns null if not a swap. */
export async function fetchSwap(
  conn: Connection,
  signature: string,
  wallet: string,
): Promise<TargetSwap | null> {
  return parseSwap(await fetchTx(conn, signature), signature, wallet);
}

export interface WalletChanges {
  /** Net SOL change of the wallet (native + WSOL), excluding network fee and token-account rent. */
  solDelta: number;
  /** Per-mint token balance before/after, UI units, for token accounts owned by the wallet. */
  tokens: Map<string, { pre: number; post: number }>;
}

/**
 * Balance changes of `wallet` in a transaction.
 * Token-account rent is removed from the SOL change: opening an account costs ~0.002 SOL and
 * closing one refunds it. Neither is part of the trade, and on small trades it skews the price
 * and size by several percent.
 */
export function walletChanges(tx: ParsedTransactionWithMeta, wallet: string): WalletChanges | null {
  const meta = tx.meta;
  if (!meta || meta.err) return null;

  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
  const idx = keys.indexOf(wallet);
  if (idx < 0) return null;

  let lamportDelta = (meta.postBalances[idx] ?? 0) - (meta.preBalances[idx] ?? 0);
  if (idx === 0) lamportDelta += meta.fee; // network fee is not part of the trade

  const tokens = new Map<string, { pre: number; post: number }>();
  const entry = (mint: string) => {
    let e = tokens.get(mint);
    if (!e) tokens.set(mint, (e = { pre: 0, post: 0 }));
    return e;
  };
  const preAccounts = new Set<number>();
  const postAccounts = new Set<number>();
  for (const b of meta.preTokenBalances ?? []) {
    if (b.owner !== wallet) continue;
    entry(b.mint).pre += Number(b.uiTokenAmount.uiAmountString ?? 0);
    preAccounts.add(b.accountIndex);
  }
  for (const b of meta.postTokenBalances ?? []) {
    if (b.owner !== wallet) continue;
    entry(b.mint).post += Number(b.uiTokenAmount.uiAmountString ?? 0);
    postAccounts.add(b.accountIndex);
  }
  // Rent: account opened in this tx (paid by wallet) or closed (refunded to wallet).
  for (const i of postAccounts) {
    if (!preAccounts.has(i) && (meta.preBalances[i] ?? 0) === 0) lamportDelta += meta.postBalances[i] ?? 0;
  }
  for (const i of preAccounts) {
    if (!postAccounts.has(i) && (meta.postBalances[i] ?? 0) === 0) lamportDelta -= meta.preBalances[i] ?? 0;
  }

  let solDelta = lamportDelta / LAMPORTS_PER_SOL;
  const wsol = tokens.get(WSOL_MINT);
  if (wsol) {
    solDelta += wsol.post - wsol.pre;
    tokens.delete(WSOL_MINT);
  }
  return { solDelta, tokens };
}

/**
 * DEX-agnostic swap detection from balance changes of `wallet`:
 * SOL (native + WSOL) down and exactly one token up  = buy.
 * SOL up and exactly one token down                   = sell.
 * Anything else (transfers, token<->token, USDC pairs) is ignored here; see `tokenDecreases`.
 */
export function parseSwap(
  tx: ParsedTransactionWithMeta,
  signature: string,
  wallet: string,
): TargetSwap | null {
  const ch = walletChanges(tx, wallet);
  if (!ch) return null;
  const changed = [...ch.tokens.entries()].filter(([, v]) => v.post !== v.pre);
  if (changed.length !== 1) return null;
  const [mint, bal] = changed[0]!;
  const tokenDelta = bal.post - bal.pre;
  const solDelta = ch.solDelta;

  const base = { signature, wallet, mint, slot: tx.slot, blockTime: tx.blockTime ?? null };

  if (tokenDelta > 0 && solDelta < 0) {
    const solAmount = -solDelta;
    return {
      ...base,
      side: 'buy',
      solAmount,
      tokenAmount: tokenDelta,
      preTokenBalance: bal.pre,
      priceSol: solAmount / tokenDelta,
    };
  }
  if (tokenDelta < 0 && solDelta > 0) {
    const tokenAmount = -tokenDelta;
    return {
      ...base,
      side: 'sell',
      solAmount: solDelta,
      tokenAmount,
      preTokenBalance: bal.pre,
      priceSol: solDelta / tokenAmount,
    };
  }
  return null;
}

/**
 * Tokens whose balance in `wallet` went down in this tx, with the fraction removed.
 * Used to catch exits that are not plain SOL sells: selling to USDC, swapping into another
 * token, or moving tokens to another wallet.
 */
export function tokenDecreases(
  tx: ParsedTransactionWithMeta,
  wallet: string,
): { mint: string; fraction: number }[] {
  const ch = walletChanges(tx, wallet);
  if (!ch) return [];
  const out: { mint: string; fraction: number }[] = [];
  for (const [mint, b] of ch.tokens) {
    if (b.pre > 0 && b.post < b.pre) out.push({ mint, fraction: Math.min(1, (b.pre - b.post) / b.pre) });
  }
  return out;
}
