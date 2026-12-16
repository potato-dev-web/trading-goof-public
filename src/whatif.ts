import { log, short } from './logger.js';
import type { DexPair } from './tokenInfo.js';

/**
 * What-if log: for every buy the momentum book REFUSED (a filter said no), remember the price and
 * read it again 10 and 30 minutes later, then log how the coin did. After a day or two the report
 * (`npm run whatif`) shows per filter whether it blocked losers (good) or winners (too strict).
 * Log only; it never trades. Prices are DexScreener `priceNative` (SOL per token), the same unit
 * the momentum signals carry.
 */

export const HORIZONS_MIN = [10, 30] as const;

/** Reason text -> a stable category: numbers become #, bracketed detail and long tails are cut. */
export function whatIfCategory(reason: string): string {
  return reason
    .replace(/\s*\[.*$/, '')
    .replace(/[\d.,]+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/** SOL price of `mint` from a DexScreener pair list: the deepest pair where it is the base token. */
export function pickPriceSol(pairs: DexPair[], mint: string): number | null {
  let best: DexPair | null = null;
  for (const p of pairs) {
    if (p.baseToken?.address !== mint) continue;
    const price = Number((p as { priceNative?: string | number }).priceNative);
    if (!(price > 0)) continue;
    if (!best || (p.liquidity?.usd ?? 0) > (best.liquidity?.usd ?? 0)) best = p;
  }
  const price = best ? Number((best as { priceNative?: string | number }).priceNative) : NaN;
  return price > 0 ? price : null;
}

interface Pending {
  mint: string;
  symbol: string;
  category: string;
  note: string;
  priceSol: number;
  at: number;
  done: number; // how many horizons are logged
}

export interface WhatIfDeps {
  /** SOL price per mint (null / missing = unreadable). */
  fetchPrices: (mints: string[]) => Promise<Map<string, number | null>>;
  now?: () => number;
  emit?: (line: string) => void;
}

export class WhatIfTracker {
  private pending: Pending[] = [];
  private lastSeen = new Map<string, number>();
  private now: () => number;
  private emit: (line: string) => void;

  constructor(private d: WhatIfDeps) {
    this.now = d.now ?? Date.now;
    this.emit = d.emit ?? ((l) => log.info(l));
  }

  size() {
    return this.pending.length;
  }

  /** Remember a refusal. The same coin and reason is only recorded once per 15 minutes. */
  record(mint: string, symbol: string, reason: string, priceSol: number) {
    if (!(priceSol > 0)) return;
    const category = whatIfCategory(reason);
    const key = `${mint}|${category}`;
    const t = this.now();
    if (t - (this.lastSeen.get(key) ?? -Infinity) < 15 * 60_000) return;
    this.lastSeen.set(key, t);
    if (this.lastSeen.size > 2000) for (const [k, v] of this.lastSeen) if (t - v > 30 * 60_000) this.lastSeen.delete(k);
    if (this.pending.length >= 300) return;
    this.pending.push({ mint, symbol: symbol || short(mint), category, note: reason.slice(0, 120), priceSol, at: t, done: 0 });
  }

  /** Log every horizon that has come due, then drop finished entries. Call about once a minute. */
  async check() {
    const t = this.now();
    const due = this.pending.filter((p) => p.done < HORIZONS_MIN.length && t - p.at >= HORIZONS_MIN[p.done]! * 60_000);
    if (due.length) {
      const prices = new Map<string, number | null>();
      const mints = [...new Set(due.map((p) => p.mint))];
      for (let i = 0; i < mints.length; i += 30) {
        const part = await this.d.fetchPrices(mints.slice(i, i + 30)).catch(() => new Map<string, number | null>());
        for (const [m, v] of part) prices.set(m, v);
      }
      for (const p of due) {
        // Catch up: a late check logs every horizon that has passed with the same reading.
        while (p.done < HORIZONS_MIN.length && t - p.at >= HORIZONS_MIN[p.done]! * 60_000) {
          const min = HORIZONS_MIN[p.done]!;
          const now = prices.get(p.mint) ?? null;
          const chg = now == null ? 'n/a' : `${now >= p.priceSol ? '+' : ''}${(((now - p.priceSol) / p.priceSol) * 100).toFixed(1)}%`;
          this.emit(`whatif ${short(p.mint)} ${p.symbol} [${p.category}] ${min}m: ${chg} | ${p.note}`);
          p.done++;
        }
      }
    }
    this.pending = this.pending.filter((p) => p.done < HORIZONS_MIN.length);
  }
}

/** DexScreener batch read (up to 30 mints per call). */
export async function fetchDexPricesSol(mints: string[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  if (!mints.length) return out;
  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mints.join(',')}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return out;
    const body = (await res.json()) as { pairs?: DexPair[] | null };
    const pairs = body.pairs ?? [];
    for (const m of mints) out.set(m, pickPriceSol(pairs, m));
  } catch {
    /* unreadable: the caller logs n/a */
  }
  return out;
}
