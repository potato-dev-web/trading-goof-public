import { PublicKey, type Connection } from '@solana/web3.js';
import { log, short } from './logger.js';
import { parseDexPair, type MarketCoin } from './momentum.js';
import type { DexPair } from './tokenInfo.js';

/** pump.fun's migration account: every coin that completes its bonding curve moves to PumpSwap in a tx it signs. */
export const PUMP_MIGRATION_ACCOUNT = '39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg';
const WSOL = 'So11111111111111111111111111111111111111112';

/** Mints moved by a parsed migration transaction (every token in its balances except wrapped SOL). */
export function migratedMints(tx: unknown): string[] {
  const t = tx as { meta?: { postTokenBalances?: { mint?: string }[] | null } | null } | null;
  const out = new Set<string>();
  for (const b of t?.meta?.postTokenBalances ?? []) if (b.mint && b.mint !== WSOL) out.add(b.mint);
  return [...out];
}

/**
 * Coins that just graduated from the pump.fun curve. Each refresh reads the migration account's newest
 * signatures (1 RPC call) and the new transactions among them (1 call each, at most `maxTxPerPoll`);
 * market numbers come from DexScreener (free, 30 coins per request).
 */
export class GraduationFeed {
  private seen = new Set<string>();
  private grads = new Map<string, number>(); // mint -> first seen (ms)
  private busy = false;

  constructor(
    private conn: Connection,
    private keepMinutes: number,
    private maxTxPerPoll: number,
    private fetchJson: (url: string) => Promise<unknown> = async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      return res.ok ? res.json() : null;
    },
    private now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  private startedAt: number;

  /** Mints that graduated within keepMinutes, newest first. */
  mints(): string[] {
    const cutoff = this.now() - this.keepMinutes * 60_000;
    for (const [m, t] of this.grads) if (t < cutoff) this.grads.delete(m);
    return [...this.grads].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  }

  /**
   * Graduations seen in the last `minutes` (market heat). Null until the feed has run that long: right after a
   * restart the list only holds what it has seen since, which would read as a quiet market.
   */
  countSince(minutes: number): number | null {
    if (this.now() - this.startedAt < minutes * 60_000) return null;
    const cutoff = this.now() - minutes * 60_000;
    let n = 0;
    for (const t of this.grads.values()) if (t >= cutoff) n++;
    return n;
  }

  /** Minutes since we saw the coin graduate, or null when it is not on the list. */
  graduatedMinAgo(mint: string): number | null {
    const t = this.grads.get(mint);
    return t === undefined ? null : (this.now() - t) / 60_000;
  }

  /** Read new migrations from the chain. */
  async refresh(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const sigs = await this.conn.getSignaturesForAddress(new PublicKey(PUMP_MIGRATION_ACCOUNT), { limit: 25 });
      const fresh = sigs.filter((s) => !s.err && !this.seen.has(s.signature)).slice(0, this.maxTxPerPoll);
      for (const s of sigs) this.seen.add(s.signature);
      if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-1000));
      let added = 0;
      for (const s of fresh) {
        const tx = await this.conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 }).catch(() => null);
        for (const m of migratedMints(tx)) {
          if (!this.grads.has(m)) {
            this.grads.set(m, this.now());
            added++;
            log.info(`graduations: ${short(m)} graduated from the pump.fun curve`);
          }
        }
      }
      if (added) log.info(`graduations: +${added}, ${this.mints().length} on the list (${this.keepMinutes} min)`);
    } catch (e) {
      log.warn('graduations: read failed:', e instanceof Error ? e.message : e);
    } finally {
      this.busy = false;
    }
  }

  /** Market numbers for the graduated coins (deepest SOL pair per coin). */
  async coins(): Promise<MarketCoin[]> {
    const list = this.mints().slice(0, 90);
    const best = new Map<string, MarketCoin>();
    for (let i = 0; i < list.length; i += 30) {
      const j = await this.fetchJson(`https://api.dexscreener.com/tokens/v1/solana/${list.slice(i, i + 30).join(',')}`).catch(() => null);
      if (!Array.isArray(j)) continue;
      for (const p of j as DexPair[]) {
        const c = parseDexPair(p);
        if (c && (!best.has(c.mint) || c.liqUsd > best.get(c.mint)!.liqUsd)) best.set(c.mint, c);
      }
    }
    return [...best.values()];
  }
}
