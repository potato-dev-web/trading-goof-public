import { Connection, PublicKey } from '@solana/web3.js';
import { dexPairs, type DexPair } from './tokenInfo.js';

/** Market numbers for one meme coin (DexScreener + top holders from chain). */
export interface TrendInput {
  /** Price change, percent. */
  m5: number;
  h1: number;
  buysM5: number;
  sellsM5: number;
  volM5: number;
  volH1: number;
  /** Share of supply held by the 10 biggest WALLETS (pools and curves excluded), percent. Null = unknown. */
  top10Pct: number | null;
}

export interface TrendRules {
  /** Already up more than this in 5 min: too late, don't chase. */
  maxPumpM5Pct: number;
  /** Down more than this in 1 h: dumping. */
  maxDumpH1Pct: number;
  /** Top-10 wallets hold more than this: rug risk. */
  maxTop10Pct: number;
}

export interface TrendResult {
  /** 0-100. Higher = stronger uptrend with healthy buying. */
  score: number;
  /** Hard "no" regardless of score. */
  reject: string | null;
  /** Short explanation for logs and Slack. */
  why: string;
}

/**
 * Score a coin's trend. Points:
 *   momentum      +20 price up over 5 min, +15 up over 1 h
 *   buy pressure  +20 buys >= 55% of 5-min trades (+10 at >= 50%)
 *   acceleration  +20 5-min volume >= 1.5x the 1-hour average pace (+10 at >= 1x)
 *   alive         +10 at least 30 trades in 5 min
 *   spread        +15 top-10 wallets hold <= 30% (unknown = +5)
 * Hard rejects: pumped too far in 5 min, dumping over 1 h, top-10 wallets hold too much.
 */
export function trendScore(t: TrendInput, r: TrendRules): TrendResult {
  const parts: string[] = [];
  let s = 0;
  const add = (pts: number, label: string) => {
    if (pts > 0) (s += pts), parts.push(`${label} +${pts}`);
  };
  add(t.m5 > 0 ? 20 : 0, `5m ${t.m5.toFixed(0)}%`);
  add(t.h1 > 0 ? 15 : 0, `1h ${t.h1.toFixed(0)}%`);
  const trades = t.buysM5 + t.sellsM5;
  const buyShare = trades ? t.buysM5 / trades : 0;
  add(buyShare >= 0.55 ? 20 : buyShare >= 0.5 ? 10 : 0, `buys ${(buyShare * 100).toFixed(0)}%`);
  const pace = t.volH1 > 0 ? (t.volM5 * 12) / t.volH1 : 0;
  add(pace >= 1.5 ? 20 : pace >= 1 ? 10 : 0, `vol pace ${pace.toFixed(1)}x`);
  add(trades >= 30 ? 10 : 0, `${trades} trades/5m`);
  add(t.top10Pct == null ? 5 : t.top10Pct <= 30 ? 15 : 0, t.top10Pct == null ? 'top10 ?' : `top10 ${t.top10Pct.toFixed(0)}%`);

  let reject: string | null = null;
  if (t.m5 > r.maxPumpM5Pct) reject = `already up ${t.m5.toFixed(0)}% in 5 min (max ${r.maxPumpM5Pct}%)`;
  else if (t.h1 < -r.maxDumpH1Pct) reject = `down ${(-t.h1).toFixed(0)}% in 1 h (dumping)`;
  else if (t.top10Pct != null && t.top10Pct > r.maxTop10Pct) reject = `top-10 wallets hold ${t.top10Pct.toFixed(0)}% (max ${r.maxTop10Pct}%)`;
  return { score: s, reject, why: parts.join(', ') || 'no positive signs' };
}

/** The pair with the most liquidity, turned into trend numbers. Null when DexScreener has none. */
export function trendFromPairs(pairs: DexPair[], top10Pct: number | null): TrendInput | null {
  const best = [...pairs].sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  if (!best) return null;
  return {
    m5: best.priceChange?.m5 ?? 0,
    h1: best.priceChange?.h1 ?? 0,
    buysM5: best.txns?.m5?.buys ?? 0,
    sellsM5: best.txns?.m5?.sells ?? 0,
    volM5: best.volume?.m5 ?? 0,
    volH1: best.volume?.h1 ?? 0,
    top10Pct,
  };
}

/** Scores coins from live data. Cached briefly so a burst of signals costs one lookup per coin. */
export class TrendService {
  private cache = new Map<string, { at: number; r: TrendResult | null }>();

  constructor(
    private conn: Connection,
    private rules: TrendRules,
    private ttlMs = 30_000,
  ) {}

  async score(mint: string): Promise<TrendResult | null> {
    const hit = this.cache.get(mint);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.r;
    const [pairs, top10] = await Promise.all([dexPairs(mint), this.top10Pct(mint).catch(() => null)]);
    const input = trendFromPairs(pairs, top10);
    const r = input ? trendScore(input, this.rules) : null;
    this.cache.set(mint, { at: Date.now(), r });
    if (this.cache.size > 500) for (const [k, v] of this.cache) if (Date.now() - v.at > this.ttlMs) this.cache.delete(k);
    return r;
  }

  /**
   * Top-10 holder share counting wallets only. Token accounts owned by a program address (pump.fun
   * curve, DEX pool vaults) are skipped: their owner is not on the ed25519 curve.
   */
  async top10Pct(mint: string): Promise<number | null> {
    const pk = new PublicKey(mint);
    const [largest, supply] = await Promise.all([this.conn.getTokenLargestAccounts(pk), this.conn.getTokenSupply(pk)]);
    const total = Number(supply.value.uiAmount ?? 0);
    if (!(total > 0)) return null;
    const infos = await this.conn.getMultipleParsedAccounts(largest.value.map((a) => a.address));
    let held = 0;
    let n = 0;
    infos.value.forEach((acc, i) => {
      if (n >= 10 || !acc) return;
      const owner = (acc.data as { parsed?: { info?: { owner?: string } } }).parsed?.info?.owner;
      if (!owner || !PublicKey.isOnCurve(new PublicKey(owner).toBytes())) return; // pool / curve
      held += Number(largest.value[i]!.uiAmount ?? 0);
      n++;
    });
    return (held / total) * 100;
  }
}
