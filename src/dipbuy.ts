import type { DipbuyConfig } from './config.js';
import { holderDump, type HolderSnap } from './momentum.js';
import type { DexPair } from './tokenInfo.js';

/**
 * Dip-buy rules: pure functions, no I/O. Prices in SOL (OHLCV is requested with currency=token on SOL pools).
 * Candle `t` is the candle START in ms.
 */
export const WSOL = 'So11111111111111111111111111111111111111112';
export const C5_MS = 300_000;

export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** One market reading of a coin's PumpSwap pair (DexScreener). */
export interface PairSnap {
  mint: string;
  pair: string;
  symbol: string;
  priceSol: number;
  priceUsd: number;
  mcUsd: number;
  liqUsd: number;
  vol24: number;
  vol1h: number;
  volM5: number;
  buysM5: number;
  sellsM5: number;
  h1: number;
  h6: number;
  /** Pair creation time (ms). For a PumpSwap pair that is the graduation. 0 when unknown. */
  createdMs: number;
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** DexScreener pair -> PairSnap. Null unless it is a SOL-quoted PumpSwap pair with a price. */
export function parsePair(p: DexPair): PairSnap | null {
  const mint = p.baseToken?.address;
  if (!mint || !p.pairAddress || p.quoteToken?.address !== WSOL) return null;
  if ((p.dexId ?? '').toLowerCase() !== 'pumpswap') return null;
  const priceSol = num(p.priceNative);
  const priceUsd = num(p.priceUsd);
  if (!(priceSol > 0)) return null;
  return {
    mint,
    pair: p.pairAddress,
    symbol: p.baseToken?.symbol?.trim() || mint.slice(0, 4),
    priceSol,
    priceUsd,
    // pump.fun coins all have a 1B supply: price x 1B is exact when DexScreener leaves the market cap out.
    mcUsd: num(p.marketCap ?? p.fdv) || priceUsd * 1e9,
    liqUsd: num(p.liquidity?.usd),
    vol24: num(p.volume?.h24),
    vol1h: num(p.volume?.h1),
    volM5: num(p.volume?.m5),
    buysM5: num(p.txns?.m5?.buys),
    sellsM5: num(p.txns?.m5?.sells),
    h1: num(p.priceChange?.h1),
    h6: num(p.priceChange?.h6),
    createdMs: num(p.pairCreatedAt),
  };
}

/** The deepest PumpSwap pair per mint from a DexScreener reply. */
export function bestPairs(pairs: DexPair[]): Map<string, PairSnap> {
  const out = new Map<string, PairSnap>();
  for (const p of pairs) {
    const s = parsePair(p);
    if (s && (!out.has(s.mint) || s.liqUsd > out.get(s.mint)!.liqUsd)) out.set(s.mint, s);
  }
  return out;
}

/** GeckoTerminal ohlcv_list ([[ts s, o, h, l, c, v], newest first]) -> ascending candles. */
export function parseOhlcv(list: unknown): Candle[] {
  if (!Array.isArray(list)) return [];
  const out: Candle[] = [];
  for (const r of list) {
    if (!Array.isArray(r) || r.length < 6) continue;
    const [ts, o, h, l, c, v] = r.map(Number) as [number, number, number, number, number, number];
    if (![ts, o, h, l, c].every(Number.isFinite) || !(h > 0) || !(l > 0)) continue;
    out.push({ t: ts * 1000, o, h, l, c, v: Number.isFinite(v) ? v : 0 });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Why a coin is not in the universe (null = it is). `ageMin` = minutes since graduation. */
export function universeReject(s: PairSnap, ageMin: number, c: DipbuyConfig): string | null {
  if (ageMin < c.minAgeSinceGradMin) return `only ${Math.round(ageMin)} min since graduation (min ${c.minAgeSinceGradMin})`;
  if (c.maxAgeSinceGradHours > 0 && ageMin > c.maxAgeSinceGradHours * 60) return `graduated more than ${c.maxAgeSinceGradHours} h ago`;
  if (s.mcUsd < c.minMcUsd) return `market cap ${Math.round(s.mcUsd)} below ${c.minMcUsd}`;
  if (s.liqUsd < c.minLiqUsd) return `liquidity ${Math.round(s.liqUsd)} below ${c.minLiqUsd}`;
  const pct = s.mcUsd > 0 ? (s.liqUsd / s.mcUsd) * 100 : 0;
  if (pct < c.minLiqPctOfMc) return `liquidity only ${pct.toFixed(1)}% of market cap (min ${c.minLiqPctOfMc}%)`;
  if (s.vol24 < c.minVol24hUsd) return `24 h volume ${Math.round(s.vol24)} below ${c.minVol24hUsd}`;
  if (s.vol1h < c.minVol1hUsd) return `1 h volume ${Math.round(s.vol1h)} below ${c.minVol1hUsd}`;
  return null;
}

export interface LiqSample {
  ts: number;
  liqUsd: number;
}

export interface EntryInput {
  now: number;
  /** Current price (SOL) and market numbers from the latest poll. */
  price: number;
  liqUsd: number;
  buysM5: number;
  sellsM5: number;
  volM5: number;
  /** 5-minute candles for the last 6 h and 1-minute candles for the last 30 min, ascending. */
  c5: Candle[];
  c1: Candle[];
  /** Our own liquidity samples (the OHLCV feed has none). */
  liq: LiqSample[];
}

export interface EntryFeatures {
  recentHigh: number;
  /** Middle of the candle that made the high (ms). Identifies the dip event. */
  highTs: number;
  dipPct: number;
  localLow: number;
  bouncePct: number;
  maxCandleDropPct: number;
  liqRetentionPct: number;
  buyShare: number;
  buySellRatio: number;
  liqUsd: number;
}

export type EntryEval = { ok: true; f: EntryFeatures } | { ok: false; stage: 'A' | 'B' | 'C' | 'D'; reason: string };

const rej = (stage: 'A' | 'B' | 'C' | 'D', reason: string): EntryEval => ({ ok: false, stage, reason });

/** Maximum distance between the high and the liquidity sample used for it (ms). */
export const LIQ_NEAR_MS = 20 * 60_000;

/** Conditions A-D of the entry signal. E (insiders) and F (score, confirmation, risk) need I/O and run after. */
export function evalEntry(i: EntryInput, c: DipbuyConfig): EntryEval {
  // A. a real dip of the right size, from a fresh high
  const c5 = i.c5.filter((x) => x.t >= i.now - 6 * 3_600_000);
  if (c5.length < 12) return rej('A', `only ${c5.length} five-minute candles`);
  let hi = c5[0]!;
  for (const x of c5) if (x.h >= hi.h) hi = x;
  const highTs = hi.t + C5_MS / 2;
  if (i.now - highTs > c.maxHighAgeMin * 60_000) return rej('A', `high is ${Math.round((i.now - highTs) / 60_000)} min old (max ${c.maxHighAgeMin})`);
  // Young highs: 144 signals 11-26..30, 60 min forward return -6.1% with the high < 120 min old vs +0.5% older (both halves).
  if (c.minHighAgeMin > 0 && i.now - highTs < c.minHighAgeMin * 60_000) {
    return rej('A', `high is only ${Math.round((i.now - highTs) / 60_000)} min old (min ${c.minHighAgeMin})`);
  }
  const dipPct = ((hi.h - i.price) / hi.h) * 100;
  if (dipPct < c.minDipPct) return rej('A', `dip ${dipPct.toFixed(1)}% below ${c.minDipPct}%`);
  if (dipPct > c.maxDipPct) return rej('A', `dip ${dipPct.toFixed(1)}% above ${c.maxDipPct}%: a dump, not a dip`);

  // B. no cliff: no single 5 min candle in the dip fell more than the limit
  let maxDrop = 0;
  for (const x of c5) {
    if (x.t < hi.t) continue;
    const drop = x.o > 0 ? ((x.o - x.c) / x.o) * 100 : 0;
    if (drop > maxDrop) maxDrop = drop;
  }
  if (maxDrop > c.maxSingleCandleDropPct) return rej('B', `one 5 min candle fell ${maxDrop.toFixed(1)}% (max ${c.maxSingleCandleDropPct}%)`);

  // C. liquidity has not been pulled
  let near: LiqSample | null = null;
  for (const s of i.liq) if (Math.abs(s.ts - highTs) <= LIQ_NEAR_MS && (!near || Math.abs(s.ts - highTs) < Math.abs(near.ts - highTs))) near = s;
  if (!near || !(near.liqUsd > 0)) return rej('C', 'no liquidity sample near the high (coin was not on the watchlist then)');
  const liqRet = (i.liqUsd / near.liqUsd) * 100;
  if (liqRet < c.minLiqRetentionPct) return rej('C', `liquidity ${liqRet.toFixed(0)}% of its level at the high (min ${c.minLiqRetentionPct}%)`);

  // D. the fall has stopped
  const n = c.stabilizeCandles;
  const c1 = i.c1.filter((x) => x.t + 60_000 > hi.t);
  if (c1.length < n + 1) return rej('D', `only ${c1.length} one-minute candles`);
  const last = c1.slice(-n);
  const firstT = c1[0]!.t;
  let lowBefore = Infinity;
  for (const x of c5) if (x.t >= hi.t && x.t + C5_MS <= firstT) lowBefore = Math.min(lowBefore, x.l);
  for (const x of c1.slice(0, -n)) lowBefore = Math.min(lowBefore, x.l);
  const lowLast = Math.min(...last.map((x) => x.l));
  if (lowLast < lowBefore) return rej('D', `new low in the last ${n} minutes (falling knife)`);
  const localLow = lowBefore;
  const bouncePct = (i.price / localLow - 1) * 100;
  if (bouncePct < c.minBounceFromLowPct) return rej('D', `only ${bouncePct.toFixed(1)}% above the low (min ${c.minBounceFromLowPct}%)`);
  if (bouncePct > c.maxBounceFromLowPct) return rej('D', `${bouncePct.toFixed(1)}% above the low (max ${c.maxBounceFromLowPct}%): chasing`);
  if (i.buysM5 < i.sellsM5) return rej('D', `5 min buys ${i.buysM5} below sells ${i.sellsM5}`);
  if (!(i.volM5 > 0)) return rej('D', 'no 5 min volume');

  const trades = i.buysM5 + i.sellsM5;
  return {
    ok: true,
    f: {
      recentHigh: hi.h,
      highTs,
      dipPct,
      localLow,
      bouncePct,
      maxCandleDropPct: maxDrop,
      liqRetentionPct: liqRet,
      buyShare: trades ? i.buysM5 / trades : 0,
      buySellRatio: i.sellsM5 > 0 ? i.buysM5 / i.sellsM5 : i.buysM5 > 0 ? 2 : 1,
      liqUsd: i.liqUsd,
    },
  };
}

/**
 * E. Did the creator or a top-N holder cut its bag by `maxInsiderSellPct` or more since the baseline taken before
 * the high? Reuses momentum's holderDump. Returns a reject reason or null.
 */
export function insiderReject(base: HolderSnap, now: HolderSnap, c: DipbuyConfig): string | null {
  const b: HolderSnap = { ...base, top: base.top.slice(0, c.insiderTopN) };
  const hit = holderDump(b, now, { devMinPct: c.insiderMinHolderPct, minHolderPct: c.insiderMinHolderPct, sellPct: c.maxInsiderSellPct });
  return hit ? `insider selling: ${hit.reason}` : null;
}

/**
 * F. Score 0-100. Each of A-E earns a base plus points for quality, plus a bonus for deep liquidity and a
 * healthy buy/sell ratio. Hard gates already ran, so a coin that passes them scores at least 55.
 *   A 10 + 10 (dip 25-38%)        B 10 + 5 (no candle over 10%)     C 10 + 5 (liquidity kept >= 95%)
 *   D 15 + 10 (bounce 4-7%)       E 10 + 5 (nobody sold at all)     bonus 5 (liquidity) + 5 (buys/sells)
 */
export function scoreEntry(f: EntryFeatures, insiderQuiet: boolean): { score: number; why: string } {
  let s = 55;
  const parts: string[] = [];
  const add = (pts: number, label: string) => {
    if (pts > 0) (s += pts), parts.push(`${label} +${pts}`);
  };
  add(f.dipPct >= 25 && f.dipPct <= 38 ? 10 : f.dipPct > 38 ? 4 : 5, `dip ${f.dipPct.toFixed(0)}%`);
  add(f.maxCandleDropPct < 10 ? 5 : 0, `max candle ${f.maxCandleDropPct.toFixed(0)}%`);
  add(f.liqRetentionPct >= 95 ? 5 : f.liqRetentionPct >= 88 ? 3 : 0, `liq kept ${f.liqRetentionPct.toFixed(0)}%`);
  add(f.bouncePct >= 4 && f.bouncePct <= 7 ? 10 : 5, `bounce ${f.bouncePct.toFixed(1)}%`);
  add(insiderQuiet ? 5 : 0, 'insiders quiet');
  add(f.liqUsd >= 200_000 ? 5 : f.liqUsd >= 120_000 ? 3 : 0, `liq $${Math.round(f.liqUsd / 1000)}K`);
  add(f.buySellRatio >= 1.3 ? 5 : f.buySellRatio >= 1.1 ? 3 : 0, `buys/sells ${f.buySellRatio.toFixed(1)}`);
  return { score: Math.min(100, s), why: parts.join(', ') };
}

/** Dip size bucket for reports. */
export function dipBucketOf(dipPct: number): string {
  if (dipPct < 25) return '20-25%';
  if (dipPct < 30) return '25-30%';
  if (dipPct < 35) return '30-35%';
  if (dipPct < 40) return '35-40%';
  return '40-45%+';
}
