/**
 * Rug check: who holds the coin. A few wallets holding most of the supply (or the dev still holding a big
 * bag) can dump on everyone else at once. Pure rules here; the numbers come from TokenInfoService.holders.
 */
export interface HolderStats {
  /** Share of supply held by the 10 biggest WALLETS (pools and the pump.fun curve excluded), percent. */
  top10Pct: number;
  /** Biggest single wallet, percent. */
  top1Pct: number;
  /** The coin creator's own share, percent. Null when the creator is unknown (not a pump.fun coin). */
  creatorPct: number | null;
  /**
   * Share held by top-20 wallets that received SOL from the creator in its recent transactions (the
   * "dev funds sniper wallets" pattern), percent. Null when the creator is unknown or its history unreadable.
   */
  creatorFundedPct?: number | null;
  /** How many of the top holders the creator funded. */
  creatorFundedWallets?: number;
}

export interface RugRules {
  /** 0 = rule off. */
  maxTop10Pct: number;
  maxTop1Pct: number;
  maxCreatorPct: number;
  /** Max share held by wallets the creator funded. 0 = rule off. */
  maxCreatorFundedPct?: number;
}

/** SOL transfers in parsed transactions: every wallet `from` sent SOL to (also new accounts it created and funded). */
export function solRecipients(txs: unknown[], from: string): Set<string> {
  const out = new Set<string>();
  const visit = (ix: any) => {
    if (ix?.program !== 'system' || !ix.parsed) return;
    const info = ix.parsed.info ?? {};
    const t = ix.parsed.type;
    if ((t === 'transfer' || t === 'transferWithSeed') && info.source === from && info.destination) out.add(info.destination);
    if ((t === 'createAccount' || t === 'createAccountWithSeed') && info.source === from && info.newAccount) out.add(info.newAccount);
  };
  for (const tx of txs as any[]) {
    if (!tx || tx.meta?.err) continue;
    for (const ix of tx.transaction?.message?.instructions ?? []) visit(ix);
    for (const inner of tx.meta?.innerInstructions ?? []) for (const ix of inner.instructions ?? []) visit(ix);
  }
  out.delete(from);
  return out;
}

/** Reasons this coin looks rug-prone; empty = fine. */
export function rugReasons(h: HolderStats, r: RugRules): string[] {
  const out: string[] = [];
  if (r.maxTop10Pct > 0 && h.top10Pct > r.maxTop10Pct) out.push(`top-10 wallets hold ${h.top10Pct.toFixed(1)}% (max ${r.maxTop10Pct}%)`);
  if (r.maxTop1Pct > 0 && h.top1Pct > r.maxTop1Pct) out.push(`one wallet holds ${h.top1Pct.toFixed(1)}% (max ${r.maxTop1Pct}%)`);
  if (r.maxCreatorPct > 0 && h.creatorPct != null && h.creatorPct > r.maxCreatorPct) {
    out.push(`creator holds ${h.creatorPct.toFixed(1)}% (max ${r.maxCreatorPct}%)`);
  }
  const fundedMax = r.maxCreatorFundedPct ?? 0;
  if (fundedMax > 0 && h.creatorFundedPct != null && h.creatorFundedPct > fundedMax) {
    out.push(`${h.creatorFundedWallets ?? '?'} wallet(s) funded by the creator hold ${h.creatorFundedPct.toFixed(1)}% (max ${fundedMax}%)`);
  }
  return out;
}

export function holderSummary(h: HolderStats): string {
  const creator = h.creatorPct == null ? '?' : `${h.creatorPct.toFixed(1)}%`;
  const funded = h.creatorFundedPct == null ? '?' : `${h.creatorFundedPct.toFixed(1)}% (${h.creatorFundedWallets ?? 0} wallets)`;
  return `top10 ${h.top10Pct.toFixed(1)}%, top1 ${h.top1Pct.toFixed(1)}%, creator ${creator}, creator-funded ${funded}`;
}
