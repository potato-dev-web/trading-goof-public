import { dexPairs, type DexPair } from './tokenInfo.js';
import { log, short } from './logger.js';
import { dumpSignal, type DumpCfg, type Tick } from './dumpWatch.js';
import type { TargetSwap } from './types.js';

/**
 * Wallet-free strategy: buys coins whose market numbers say "healthy uptrend with real volume"
 * (market cap, liquidity, volume, buy pressure, price change over several windows) and sells when
 * the move breaks. No target wallets involved. Paper only, own book.
 */

/** Market numbers for one SOL-quoted coin (GeckoTerminal trending pools). */
export interface MarketCoin {
  mint: string;
  /** GeckoTerminal pool address (used to re-read young coins as they age). */
  pool?: string;
  /** Where the pool trades (GeckoTerminal / DexScreener dex id, e.g. pump-fun, pumpswap, meteora). */
  dex?: string;
  symbol: string;
  priceSol: number;
  mcUsd: number;
  liqUsd: number;
  ageMin: number;
  /** Price change, percent. */
  m5: number;
  m15: number;
  h1: number;
  h6: number;
  volM5: number;
  volH1: number;
  buysM5: number;
  sellsM5: number;
  buyersM5: number;
  sellersM5: number;
  // Free DexScreener extras (record only, 2026-11-30): absent for GeckoTerminal-sourced coins until enriched.
  /** Social links / website links on the token profile, active paid boosts, 1 if it has a profile image. */
  socials?: number;
  websites?: number;
  boosts?: number;
  hasImage?: number;
  /** Buy / sell transaction counts over 1 h and 6 h. */
  buysH1?: number;
  sellsH1?: number;
  buysH6?: number;
  sellsH6?: number;
}

/** DexScreener pair fields beyond what tokenInfo's DexPair type declares. */
type DexPairX = DexPair & {
  info?: { imageUrl?: string; websites?: unknown[]; socials?: unknown[] };
  boosts?: { active?: number };
};

/** The record-only extras of one DexScreener pair. */
export function dexExtras(p: DexPair): Pick<MarketCoin, 'socials' | 'websites' | 'boosts' | 'hasImage' | 'buysH1' | 'sellsH1' | 'buysH6' | 'sellsH6'> {
  const x = p as DexPairX;
  return {
    socials: Array.isArray(x.info?.socials) ? x.info!.socials!.length : 0,
    websites: Array.isArray(x.info?.websites) ? x.info!.websites!.length : 0,
    boosts: num(x.boosts?.active),
    hasImage: x.info?.imageUrl ? 1 : 0,
    buysH1: num(p.txns?.h1?.buys),
    sellsH1: num(p.txns?.h1?.sells),
    buysH6: num(p.txns?.h6?.buys),
    sellsH6: num(p.txns?.h6?.sells),
  };
}

/** Extras for coins that came without them (GeckoTerminal): deepest SOL pair per mint, 30 mints per free request. */
export async function fetchDexExtras(
  mints: string[],
  get: (url: string) => Promise<unknown> = dexJson,
): Promise<Map<string, Partial<ReturnType<typeof dexExtras>>>> {
  const out = new Map<string, { liq: number; x: ReturnType<typeof dexExtras> }>();
  for (let i = 0; i < mints.length; i += 30) {
    const j = await get(`${DEX_API}/tokens/v1/solana/${mints.slice(i, i + 30).join(',')}`);
    if (!Array.isArray(j)) continue;
    for (const p of j as DexPair[]) {
      const m = p.baseToken?.address;
      if (!m || p.quoteToken?.address !== WSOL) continue;
      const liq = num(p.liquidity?.usd);
      if (!out.has(m) || liq > out.get(m)!.liq) out.set(m, { liq, x: dexExtras(p) });
    }
  }
  // tokens/v1 can return only a dead launchpad pair (no liquidity, ~0 trades) for a coin that trades elsewhere
  // (INFINITE, 2026-11-30): keep the token-level fields from it, never its trade counts.
  return new Map(
    [...out].map(([m, v]) => [
      m,
      v.liq > 0 ? v.x : { ...v.x, buysH1: undefined, sellsH1: undefined, buysH6: undefined, sellsH6: undefined },
    ]),
  );
}

/** Short text of the extras for the signal log line ('' when the coin has none). */
export function extrasText(c: MarketCoin): string {
  if (c.socials === undefined) return '';
  return `; dx soc ${c.socials} web ${c.websites} boost ${c.boosts} img ${c.hasImage} h1 b/s ${c.buysH1}/${c.sellsH1} h6 b/s ${c.buysH6}/${c.sellsH6}`;
}

export interface MomentumRules {
  minMarketCapUsd: number;
  maxMarketCapUsd: number;
  minLiquidityUsd: number;
  /** Liquidity as % of market cap: thin liquidity under a big cap is a rug / price-impact trap. */
  minLiquidityPctOfMc: number;
  /** Coins with at least this much liquidity only need `bigLiqMinPctOfMc` (big pools are deep enough). 0/absent = off. */
  bigLiqUsd?: number;
  bigLiqMinPctOfMc?: number;
  minAgeMinutes: number;
  maxAgeHours: number;
  /** 1 h change must be inside [minH1Pct, maxH1Pct]: trending up, but not already vertical. */
  minH1Pct: number;
  maxH1Pct: number;
  /** Never chase a 5 min candle bigger than this. */
  maxM5Pct: number;
  minTradesM5: number;
  minVolumeH1Usd: number;
  /** Entry confirmation: the coin must be rising right now (5 min change at least this), not just trending. */
  minM5Pct: number;
  /** Buys as a share of 5 min trades, and unique buyers / sellers: buyers must be clearly ahead. */
  minBuyShare: number;
  minBuyerRatio: number;
  /** Reject a coin whose 15 min change is negative (momentum already fading). */
  requireM15Up: boolean;
}

export interface MomentumResult {
  /** 0-100. */
  score: number;
  /** Hard "no" regardless of score. */
  reject: string | null;
  why: string;
}

/**
 * Hard filters first (size, liquidity, age, activity, not-too-late), then a 0-100 score:
 *   alignment   +30  5 min, 15 min and 6 h price all up (10 each)
 *   buy share   +20  buys >= 58% of 5-min trades (+10 at >= 52%)
 *   buyers      +15  unique buyers / unique sellers >= 1.3 (+8 at >= 1.1): broad buying, not one whale
 *   acceleration +25 5-min volume pace vs the hourly average >= 1.6x (+12 at >= 1.15x)
 *   turnover    +10  hourly volume 0.5-20x the liquidity: active but not wash-trading
 */
export function momentumScore(c: MarketCoin, r: MomentumRules): MomentumResult {
  const no = (reject: string): MomentumResult => ({ score: 0, reject, why: reject });
  if (c.mcUsd < r.minMarketCapUsd) return no(`market cap ${Math.round(c.mcUsd)} below ${r.minMarketCapUsd}`);
  if (r.maxMarketCapUsd > 0 && c.mcUsd > r.maxMarketCapUsd) return no(`market cap ${Math.round(c.mcUsd)} above ${r.maxMarketCapUsd}`);
  if (c.liqUsd < r.minLiquidityUsd) return no(`liquidity ${Math.round(c.liqUsd)} below ${r.minLiquidityUsd}`);
  const liqPct = c.mcUsd > 0 ? (c.liqUsd / c.mcUsd) * 100 : 0;
  const minPct = (r.bigLiqUsd ?? 0) > 0 && c.liqUsd >= r.bigLiqUsd! ? (r.bigLiqMinPctOfMc ?? r.minLiquidityPctOfMc) : r.minLiquidityPctOfMc;
  if (liqPct < minPct) return no(`liquidity only ${liqPct.toFixed(1)}% of market cap (min ${minPct}%)`);
  if (c.ageMin < r.minAgeMinutes) return no(`only ${Math.round(c.ageMin)} min old (min ${r.minAgeMinutes})`);
  if (r.maxAgeHours > 0 && c.ageMin > r.maxAgeHours * 60) return no(`older than ${r.maxAgeHours} h`);
  const trades = c.buysM5 + c.sellsM5;
  if (trades < r.minTradesM5) return no(`${trades} trades in 5 min (min ${r.minTradesM5})`);
  if (c.volH1 < r.minVolumeH1Usd) return no(`1 h volume ${Math.round(c.volH1)} below ${r.minVolumeH1Usd}`);
  if (c.h1 < r.minH1Pct) return no(`1 h change ${c.h1.toFixed(0)}% (min ${r.minH1Pct}%): not trending up`);
  if (c.h1 > r.maxH1Pct) return no(`already up ${c.h1.toFixed(0)}% in 1 h (max ${r.maxH1Pct}%)`);
  if (c.m5 > r.maxM5Pct) return no(`already up ${c.m5.toFixed(0)}% in 5 min (max ${r.maxM5Pct}%)`);
  if (c.m5 < -3) return no(`falling: ${c.m5.toFixed(0)}% in 5 min`);
  if (c.m5 < r.minM5Pct) return no(`5 min ${c.m5.toFixed(1)}% (min ${r.minM5Pct}%): not rising now`);
  if (r.requireM15Up && c.m15 < 0) return no(`fading: 15 min ${c.m15.toFixed(0)}%`);
  const buyShare = trades ? c.buysM5 / trades : 0;
  if (buyShare < r.minBuyShare) return no(`buys only ${(buyShare * 100).toFixed(0)}% of trades (min ${(r.minBuyShare * 100).toFixed(0)}%)`);
  const buyerRatio = c.sellersM5 > 0 ? c.buyersM5 / c.sellersM5 : c.buyersM5 > 0 ? 2 : 0;
  if (buyerRatio < r.minBuyerRatio) return no(`buyers/sellers ${buyerRatio.toFixed(1)} (min ${r.minBuyerRatio})`);

  const parts: string[] = [];
  let s = 0;
  const add = (pts: number, label: string) => {
    if (pts > 0) (s += pts), parts.push(`${label} +${pts}`);
  };
  add(c.m5 > 0 ? 10 : 0, `5m ${c.m5.toFixed(0)}%`);
  add(c.m15 > 0 ? 10 : 0, `15m ${c.m15.toFixed(0)}%`);
  add(c.h6 > 0 ? 10 : 0, `6h ${c.h6.toFixed(0)}%`);
  const share = trades ? c.buysM5 / trades : 0;
  add(share >= 0.58 ? 20 : share >= 0.52 ? 10 : 0, `buys ${(share * 100).toFixed(0)}%`);
  const ratio = c.sellersM5 > 0 ? c.buyersM5 / c.sellersM5 : c.buyersM5 > 0 ? 2 : 0;
  add(ratio >= 1.3 ? 15 : ratio >= 1.1 ? 8 : 0, `buyers/sellers ${ratio.toFixed(1)}`);
  const pace = c.volH1 > 0 ? (c.volM5 * 12) / c.volH1 : 0;
  add(pace >= 1.6 ? 25 : pace >= 1.15 ? 12 : 0, `vol pace ${pace.toFixed(1)}x`);
  const turnover = c.liqUsd > 0 ? c.volH1 / c.liqUsd : 0;
  add(turnover >= 0.5 && turnover <= 20 ? 10 : 0, `turnover ${turnover.toFixed(1)}x`);
  return { score: s, reject: null, why: parts.join(', ') || 'no positive signs' };
}

/** Trailing stop: once the position was up `activatePct`, sell when it falls `trailPct` from its peak. */
export function trailingStop(peak: number, value: number, cost: number, activatePct: number, trailPct: number): string | null {
  if (!(cost > 0) || trailPct <= 0) return null;
  if (peak < cost * (1 + activatePct / 100)) return null;
  if (value <= peak * (1 - trailPct / 100)) {
    return `trailing stop: ${((value / peak - 1) * 100).toFixed(0)}% from peak (peak ${((peak / cost - 1) * 100).toFixed(0)}% up)`;
  }
  return null;
}

/** Fast entry for fresh, busy coins: young pools with a burst of broad buying right now. */
export interface BurstRules {
  enabled: boolean;
  minAgeMinutes: number;
  maxAgeMinutes: number;
  minMarketCapUsd: number;
  minLiquidityUsd: number;
  minTradesM5: number;
  /** Unique buyers in 5 min: many different wallets, not one whale. */
  minBuyersM5: number;
  /** Buys as a share of 5-min trades. */
  minBuyShare: number;
  minM5Pct: number;
  maxM5Pct: number;
  minH1Pct: number;
  maxH1Pct: number;
  minScore: number;
}

/** Burst entry settings and its own (tighter, shorter) exits. */
export interface BurstCfg extends BurstRules {
  sizeSol: number;
  maxOpenPositions: number;
  stopLossPercent: number;
  trailActivatePct: number;
  trailPct: number;
  maxHoldMinutes: number;
}

/**
 * Hard filters (age window, size, activity, direction), then a 0-100 score:
 *   buy share +30 at >= 65% of 5-min trades (+20 at the minimum)
 *   buyers    +25 unique buyers >= 1.5x unique sellers (+10 at >= 1.1x)
 *   pace      +30 5-min volume pace >= 2x the hourly average (+20 at >= 1.3x)
 *   activity  +15 at least 100 trades in 5 min (+5 otherwise)
 */
export function burstScore(c: MarketCoin, r: BurstRules): MomentumResult {
  const no = (reject: string): MomentumResult => ({ score: 0, reject, why: reject });
  if (c.ageMin < r.minAgeMinutes) return no(`burst: only ${Math.round(c.ageMin)} min old (min ${r.minAgeMinutes})`);
  if (c.ageMin > r.maxAgeMinutes) return no(`burst: older than ${r.maxAgeMinutes} min`);
  if (c.mcUsd < r.minMarketCapUsd) return no(`burst: market cap ${Math.round(c.mcUsd)} below ${r.minMarketCapUsd}`);
  if (c.liqUsd < r.minLiquidityUsd) return no(`burst: liquidity ${Math.round(c.liqUsd)} below ${r.minLiquidityUsd}`);
  const trades = c.buysM5 + c.sellsM5;
  if (trades < r.minTradesM5) return no(`burst: ${trades} trades in 5 min (min ${r.minTradesM5})`);
  if (c.buyersM5 < r.minBuyersM5) return no(`burst: ${c.buyersM5} buyers in 5 min (min ${r.minBuyersM5})`);
  const share = trades ? c.buysM5 / trades : 0;
  if (share < r.minBuyShare) return no(`burst: buys ${(share * 100).toFixed(0)}% (min ${(r.minBuyShare * 100).toFixed(0)}%)`);
  if (c.m5 < r.minM5Pct) return no(`burst: 5 min ${c.m5.toFixed(0)}% (min ${r.minM5Pct}%)`);
  if (c.m5 > r.maxM5Pct) return no(`burst: already up ${c.m5.toFixed(0)}% in 5 min (max ${r.maxM5Pct}%)`);
  if (c.h1 < r.minH1Pct) return no(`burst: 1 h ${c.h1.toFixed(0)}% (min ${r.minH1Pct}%)`);
  if (c.h1 > r.maxH1Pct) return no(`burst: already up ${c.h1.toFixed(0)}% in 1 h (max ${r.maxH1Pct}%)`);
  if (c.m15 < 0) return no(`burst: fading, 15 min ${c.m15.toFixed(0)}%`);

  const parts: string[] = [];
  let s = 0;
  const add = (pts: number, label: string) => {
    s += pts;
    parts.push(`${label} +${pts}`);
  };
  add(share >= 0.65 ? 30 : 20, `buys ${(share * 100).toFixed(0)}%`);
  const ratio = c.sellersM5 > 0 ? c.buyersM5 / c.sellersM5 : 2;
  add(ratio >= 1.5 ? 25 : ratio >= 1.1 ? 10 : 0, `buyers/sellers ${ratio.toFixed(1)}`);
  const pace = c.volH1 > 0 ? (c.volM5 * 12) / c.volH1 : 0;
  add(pace >= 2 ? 30 : pace >= 1.3 ? 20 : 0, `vol pace ${pace.toFixed(1)}x`);
  add(trades >= 100 ? 15 : 5, `${trades} trades/5m`);
  return { score: s, reject: null, why: `burst: ${parts.join(', ')}` };
}

/** Live 5-minute reading of an open position, for the "momentum broke" exit. */
export interface LiveSignal {
  m5: number;
  buys: number;
  sells: number;
}

/** Momentum broke: price falling over 5 min while sellers outnumber buyers. */
export function exitSignal(l: LiveSignal, breakM5Pct: number): string | null {
  const trades = l.buys + l.sells;
  if (trades < 10) return null; // too thin to judge
  const share = l.buys / trades;
  if (l.m5 <= -breakM5Pct && share < 0.45) {
    return `momentum broke: ${l.m5.toFixed(0)}% in 5 min, buys ${(share * 100).toFixed(0)}%`;
  }
  return null;
}

const WSOL = 'So11111111111111111111111111111111111111112';

/**
 * Looks like a pump.fun coin from market data alone (pump dex or the usual "pump" mint suffix). Only a
 * pre-filter: anyone can open a PumpSwap pool for any token, so the real test is the chain check
 * (`MomentumDeps.isPumpLaunch`: the coin has a pump.fun bonding-curve account).
 */
export function isPumpCoin(c: MarketCoin): boolean {
  return (c.dex ?? '').startsWith('pump') || c.mint.endsWith('pump');
}

/** A non-pump coin big and old enough to buy under pumpOnly. No floors configured = never. */
export function nonPumpOk(c: MarketCoin, f: MomentumCfg['nonPump']): boolean {
  if (!f) return false;
  return c.mcUsd >= f.minMarketCapUsd && c.liqUsd >= f.minLiquidityUsd && c.ageMin >= f.minAgeMinutes;
}

/** Rug template: a small coin whose "liquidity" is bigger than its whole market cap. */
export function liqAboveMc(c: MarketCoin, underUsd: number | undefined): boolean {
  return (underUsd ?? 0) > 0 && c.mcUsd > 0 && c.mcUsd < underUsd! && c.liqUsd > c.mcUsd;
}
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** One GeckoTerminal pool object -> MarketCoin. Null unless it is a SOL-quoted pool. */
export function parseGeckoPool(p: any, now = Date.now()): MarketCoin | null {
  const a = p?.attributes;
  const base = String(p?.relationships?.base_token?.data?.id ?? '');
  const quote = String(p?.relationships?.quote_token?.data?.id ?? '');
  if (!a || !base.startsWith('solana_') || quote !== `solana_${WSOL}`) return null;
  const priceSol = num(a.base_token_price_native_currency);
  if (!(priceSol > 0)) return null;
  const tx = (w: string) => a.transactions?.[w] ?? {};
  const created = Date.parse(a.pool_created_at ?? '');
  return {
    mint: base.slice('solana_'.length),
    pool: a.address ? String(a.address) : undefined,
    dex: String(p?.relationships?.dex?.data?.id ?? '').toLowerCase() || undefined,
    symbol: String(a.name ?? '').split('/')[0]!.trim() || short(base),
    priceSol,
    // New pools report no market cap or FDV. pump.fun coins all have a 1B supply, so price x 1B is exact.
    mcUsd:
      num(a.market_cap_usd ?? a.fdv_usd) ||
      (String(p?.relationships?.dex?.data?.id ?? '').startsWith('pump') ? num(a.base_token_price_usd) * 1e9 : 0),
    liqUsd: num(a.reserve_in_usd),
    ageMin: Number.isFinite(created) ? (now - created) / 60_000 : 0,
    m5: num(a.price_change_percentage?.m5),
    m15: num(a.price_change_percentage?.m15),
    h1: num(a.price_change_percentage?.h1),
    h6: num(a.price_change_percentage?.h6),
    volM5: num(a.volume_usd?.m5),
    volH1: num(a.volume_usd?.h1),
    buysM5: num(tx('m5').buys),
    sellsM5: num(tx('m5').sells),
    buyersM5: num(tx('m5').buyers),
    sellersM5: num(tx('m5').sellers),
  };
}

/**
 * DexScreener leaves market cap out for launchpad pools (pump.fun, Meteora bonding curves, Bonk). Those
 * launchpads mint a fixed 1B supply, so price x 1B is the market cap. Any other dex stays 0 (unknown).
 */
function launchpadMarketCap(p: DexPair): number {
  const dex = (p.dexId ?? '').toLowerCase();
  if (!(dex.startsWith('pump') || dex === 'meteoradbc' || dex.includes('bonk'))) return 0;
  return num(p.priceUsd) * 1e9;
}

/**
 * One DexScreener pair -> MarketCoin. Null unless it is a SOL-quoted pair with a price.
 * DexScreener has no 15 min change and no unique buyer/seller counts, so: m15 = m5 (no extra
 * "alignment" points, but a falling coin still fails the burst "fading" check), and buyers /
 * sellers are the buy / sell transaction counts (a looser proxy than GeckoTerminal's unique wallets).
 */
export function parseDexPair(p: DexPair, now = Date.now()): MarketCoin | null {
  const base = p.baseToken?.address;
  if (!base || p.quoteToken?.address !== WSOL) return null;
  const priceSol = num(p.priceNative);
  if (!(priceSol > 0)) return null;
  const buys = num(p.txns?.m5?.buys);
  const sells = num(p.txns?.m5?.sells);
  const m5 = num(p.priceChange?.m5);
  return {
    mint: base,
    dex: (p.dexId ?? '').toLowerCase() || undefined,
    symbol: p.baseToken?.symbol?.trim() || short(base),
    priceSol,
    mcUsd: num(p.marketCap ?? p.fdv) || launchpadMarketCap(p),
    liqUsd: num(p.liquidity?.usd),
    ageMin: p.pairCreatedAt ? Math.max(0, (now - p.pairCreatedAt) / 60_000) : 0,
    m5,
    m15: m5,
    h1: num(p.priceChange?.h1),
    h6: num(p.priceChange?.h6),
    volM5: num(p.volume?.m5),
    volH1: num(p.volume?.h1),
    buysM5: buys,
    sellsM5: sells,
    buyersM5: buys,
    sellersM5: sells,
    ...dexExtras(p),
  };
}

const DEX_API = 'https://api.dexscreener.com';
/** Coins people are paying to promote or have just listed: busy by construction, but also where shills live. */
const DEX_LISTS = ['/token-boosts/latest/v1', '/token-boosts/top/v1', '/token-profiles/latest/v1'];
let dexCache: { at: number; coins: MarketCoin[] } = { at: 0, coins: [] };

async function dexJson(url: string): Promise<unknown> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) {
      log.warn(`momentum: DexScreener ${url.slice(DEX_API.length, DEX_API.length + 40)} HTTP ${res.status}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    log.warn(`momentum: DexScreener request failed: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/**
 * Solana coins from DexScreener's boosted / newly listed lists, with full pair numbers (free, no key).
 * Cached 60 s; on failure the last result is kept and the next try comes after 30 s.
 */
export async function fetchDexCoins(): Promise<MarketCoin[]> {
  if (Date.now() - dexCache.at < 60_000) return dexCache.coins;
  const mints = new Set<string>();
  for (const path of DEX_LISTS) {
    const j = await dexJson(DEX_API + path);
    if (Array.isArray(j)) {
      for (const t of j) if (t?.chainId === 'solana' && typeof t.tokenAddress === 'string') mints.add(t.tokenAddress);
    }
  }
  if (mints.size === 0) {
    dexCache = { at: Date.now() - 30_000, coins: dexCache.coins };
    return dexCache.coins;
  }
  const list = [...mints].slice(0, 90);
  const best = new Map<string, MarketCoin>();
  for (let i = 0; i < list.length; i += 30) {
    const j = await dexJson(`${DEX_API}/tokens/v1/solana/${list.slice(i, i + 30).join(',')}`);
    if (!Array.isArray(j)) continue;
    for (const p of j as DexPair[]) {
      const c = parseDexPair(p);
      if (c && (!best.has(c.mint) || c.liqUsd > best.get(c.mint)!.liqUsd)) best.set(c.mint, c);
    }
  }
  dexCache = { at: Date.now(), coins: [...best.values()] };
  return dexCache.coins;
}

const GECKO = 'https://api.geckoterminal.com/api/v2/networks/solana';
/** Where candidates come from: 1 h trending, the busiest pools of the day, and the newest pools. */
const GECKO_LISTS = [
  `${GECKO}/trending_pools?duration=1h&page=1`,
  `${GECKO}/pools?sort=h24_volume_usd_desc&page=1`,
  `${GECKO}/new_pools?page=1`,
];
const lists = new Map<string, { at: number; coins: MarketCoin[] }>();
/**
 * The busiest PumpSwap / pump.fun pools. These lists come back with liquidity and 1 h volume blanked, so they
 * only supply pool addresses (refreshed every 5 min); the pools are then read in full via /pools/multi.
 */
const GECKO_PUMP_LISTS = [
  `${GECKO}/dexes/pumpswap/pools?sort=h24_tx_count_desc&page=1`,
  `${GECKO}/dexes/pumpswap/pools?sort=h24_volume_usd_desc&page=1`,
  `${GECKO}/dexes/pump-fun/pools?sort=h24_tx_count_desc&page=1`,
];
let pumpPools: { at: number; pools: string[] } = { at: 0, pools: [] };
/** Addresses per pump list; one list is re-read per refresh (rotating), to stay under the public rate limit. */
const pumpByList = new Map<string, string[]>();
let pumpListIdx = 0;
let blockedUntil = 0;
/** Consecutive GeckoTerminal 429s (reset by any good answer). */
let geckoStrikes = 0;
/** A list read less than this long ago is not read again (the polls come every ~90 s; lists change slowly). */
const LIST_MIN_AGE_MS = 180_000;
/**
 * Young coins stay on a watch list so they are still read when they reach the burst age window:
 * the "new pools" list only shows the last few minutes, but a burst often comes 10-60 min later.
 */
const watch = new Map<string, { pool: string; seenAt: number }>();
const WATCH_MAX = 30;
const WATCH_KEEP_MS = 6 * 3_600_000;

/**
 * GeckoTerminal pacing. Its free limit trips on short bursts: the 3 trending lists (every ~200 s) and a pump list
 * (every ~150 s) coincided once per 600 s, 5 requests in ~6 s, and the 5th got a 429 every time (2026-11-27:
 * 51 pauses in 8.5 h, all at the same second of the 10-minute cycle). So: at most `perPoll` requests per poll
 * (the stalest list first, the rest wait for the next poll) and at least `gapMs` between two requests.
 * Mutable only for tests.
 */
export const geckoPacing = { perPoll: 3, gapMs: 2500 };
let lastGeckoAt = 0;

/** One GeckoTerminal request. Null on failure; a 429 pauses all requests for 2 minutes. */
async function geckoData(url: string, name: string): Promise<unknown[] | null> {
  const wait = lastGeckoAt + geckoPacing.gapMs - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGeckoAt = Date.now();
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json;version=20230302' },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 429) {
      // Back off harder while it keeps refusing: 2, 4, 8, then 10 min (a flat 2 min kept hitting the limit again).
      geckoStrikes++;
      const pauseMs = Math.min(120_000 * 2 ** (geckoStrikes - 1), 600_000);
      blockedUntil = Date.now() + pauseMs;
      log.warn(`momentum: GeckoTerminal rate limit (429) on ${name}; pausing ${Math.round(pauseMs / 60_000)} min, using the last data`);
      return null;
    }
    if (!res.ok) {
      log.warn(`momentum: GeckoTerminal ${name} HTTP ${res.status}`);
      return null;
    }
    geckoStrikes = 0;
    return ((await res.json()) as { data?: unknown[] }).data ?? [];
  } catch (e) {
    log.warn(`momentum: GeckoTerminal ${name} failed: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}
const parseAll = (data: unknown[]) => data.map((p) => parseGeckoPool(p)).filter((c): c is MarketCoin => c !== null);

/**
 * SOL-quoted pools from GeckoTerminal (free, no key; the public limit is low and shared by IP).
 * A list that fails or is rate-limited keeps its last result for 5 minutes. Young coins seen on any
 * list (age up to `watchMaxAgeMin`) are re-read together in one request on every poll.
 */
export async function fetchTrendingCoins(watchMaxAgeMin = 360, pumpLists = false): Promise<MarketCoin[]> {
  // Request budget for this poll (geckoPacing): one is kept for the watch list when it has coins.
  let used = 0;
  const budget = geckoPacing.perPoll - (watch.size ? 1 : 0);
  if (Date.now() >= blockedUntil) {
    // Lists due for a refresh (trending lists after 3 min, the next pump list after 2 min), stalest first.
    const due: { at: number; run: () => Promise<void> }[] = [];
    for (const url of GECKO_LISTS) {
      const at = lists.get(url)?.at ?? 0;
      if (Date.now() - at < LIST_MIN_AGE_MS) continue; // fresh enough: saves requests against the 429 limit
      due.push({
        at,
        run: async () => {
          const data = await geckoData(url, url.slice(GECKO.length + 1).split('&')[0]!);
          if (data) lists.set(url, { at: Date.now(), coins: parseAll(data) });
        },
      });
    }
    // The busiest pump.fun / PumpSwap pools (pumpLists): GeckoTerminal gives the pool addresses. ONE of the pump
    // lists per refresh (rotating), so each list is fresh every ~6-8 min.
    if (pumpLists && Date.now() - pumpPools.at > 120_000) {
      due.push({
        at: pumpPools.at,
        run: async () => {
          const i = pumpListIdx++ % GECKO_PUMP_LISTS.length;
          const url = GECKO_PUMP_LISTS[i]!;
          const data = await geckoData(url, `pump list ${i + 1}`);
          if (data) pumpByList.set(url, (data as any[]).map((p) => String(p?.attributes?.address ?? '')).filter(Boolean));
          pumpPools = { at: Date.now(), pools: [...new Set([...pumpByList.values()].flat())].slice(0, 60) };
        },
      });
    }
    due.sort((a, b) => a.at - b.at);
    for (const d of due) {
      if (used >= budget || Date.now() < blockedUntil) break;
      used++;
      await d.run();
    }
  }
  const out = new Map<string, MarketCoin>();
  for (const [url, l] of lists) {
    if (Date.now() - l.at > 300_000) lists.delete(url);
    else for (const c of l.coins) if (!out.has(c.mint)) out.set(c.mint, c);
  }
  // Remember young coins, forget old or stale ones.
  for (const c of out.values()) {
    if (c.pool && c.ageMin > 0 && c.ageMin <= watchMaxAgeMin) watch.set(c.mint, { pool: c.pool, seenAt: Date.now() });
  }
  for (const [m, w] of watch) if (Date.now() - w.seenAt > WATCH_KEEP_MS) watch.delete(m);
  while (watch.size > WATCH_MAX) watch.delete(watch.keys().next().value!);
  // Fresh numbers for everything on the watch list in one request (up to 30 pools).
  if (watch.size && used < geckoPacing.perPoll && Date.now() >= blockedUntil) {
    used++;
    const pools = [...watch.values()].map((w) => w.pool).join(',');
    const data = await geckoData(`${GECKO}/pools/multi/${pools}`, 'watch list');
    if (data) {
      for (const c of parseAll(data)) {
        out.set(c.mint, c);
        if (c.ageMin > watchMaxAgeMin) watch.delete(c.mint);
      }
    }
  }
  // Full numbers for those pools from DexScreener (much higher rate limit than GeckoTerminal), 30 pairs per request.
  if (pumpLists) {
    for (let i = 0; i < pumpPools.pools.length; i += 30) {
      const j = (await dexJson(`${DEX_API}/latest/dex/pairs/solana/${pumpPools.pools.slice(i, i + 30).join(',')}`)) as { pairs?: DexPair[] | null } | null;
      for (const p of j?.pairs ?? []) {
        const c = parseDexPair(p);
        if (c && !out.has(c.mint)) out.set(c.mint, c);
      }
    }
  }
  // DexScreener adds boosted / newly listed coins; GeckoTerminal's numbers win when both have a coin.
  for (const c of await fetchDexCoins()) if (!out.has(c.mint)) out.set(c.mint, c);
  return [...out.values()];
}

/** Live 5-minute numbers for a coin from the deepest DexScreener pair. */
export async function liveSignal(mint: string): Promise<LiveSignal | null> {
  const pairs = (await dexPairs(mint)).filter((p: DexPair) => p.baseToken?.address === mint);
  const best = [...pairs].sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  if (!best) return null;
  return { m5: best.priceChange?.m5 ?? 0, buys: best.txns?.m5?.buys ?? 0, sells: best.txns?.m5?.sells ?? 0 };
}

export interface MomentumCfg extends MomentumRules {
  minScore: number;
  /** Only coins launched on pump.fun, plus non-pump coins above the `nonPump` floors (absent = any coin). */
  pumpOnly?: boolean;
  nonPump?: { minMarketCapUsd: number; minLiquidityUsd: number; minAgeMinutes: number };
  /** Skip coins under this market cap whose liquidity exceeds the market cap. 0/absent = off. */
  liqAboveMcUnderUsd?: number;
  /** Hard stop for the main (non-burst) entries, percent below the entry price. 0 = off. */
  stopLossPercent: number;
  /** A coin must qualify on this many polls in a row before we buy (kills one-snapshot noise). */
  confirmations: number;
  maxBuysPerPoll: number;
  maxOpenPositions: number;
  trailActivatePct: number;
  trailPct: number;
  breakM5Pct: number;
  /** Sell a (non-burst) position that is not up at least `staleMinGainPct` after this many minutes. 0 = off. */
  staleMinutes: number;
  staleMinGainPct: number;
  /** After an attempt on a coin, leave it alone this long. */
  cooldownMinutes: number;
  /** Max hold is skipped while up at least this much (net), until runWinnersMaxMinutes. 0/absent = off. */
  runWinnersPct?: number;
  runWinnersMaxMinutes?: number;
  /** Sell `fraction` once the price is `pct` above entry; the rest rides the trails. Absent / pct 0 = off. */
  partialTakeProfit?: { pct: number; fraction: number };
  /** Sell everything when the dev or a top wallet dumps its bag while we hold. */
  holderWatch?: { enabled: boolean; everySeconds: number; devMinPct: number; minHolderPct: number; sellPct: number };
  /** Size of a main entry (SOL), used to tell a position that already sold its partial take-profit. */
  sizeSol?: number;
  burst: BurstCfg;
  /** Fast price tape and dump-pattern exits for open positions. */
  dump: DumpCfg & { enabled: boolean; sampleSeconds: number };
}

/** Lower end of the what-if market-cap shadow band: the market-cap floor the book used before 2026-11-25. */
const WHATIF_MC_FROM = 15_000;

export interface MomentumDeps {
  cfg: MomentumCfg;
  coins: () => Promise<MarketCoin[]>;
  live: (mint: string) => Promise<LiveSignal | null>;
  positions: () => {
    mint: string;
    cost_sol: number;
    source_wallet: string;
    opened_ts: number;
    token_amount?: number;
    /** Average price paid, SOL per token (null/absent on old rows). */
    entry_price_sol?: number | null;
  }[];
  /** Exit value of each open position (SOL, after fees), from the position monitor. */
  values: () => Map<string, number>;
  /** Queue a buy (goes through the bot's single queue and the risk checks). */
  buy: (swap: TargetSwap, why: string) => void;
  /** Sell `fraction` (default 1 = all) of a position. */
  exit: (mint: string, reason: string, fraction?: number) => void;
  /** Why this coin's creator is blacklisted (it rugged us before), or null. */
  devBlocked?: (mint: string) => Promise<string | null>;
  /** Dev and top-wallet holdings of a coin we hold (holderWatch). Percent of supply. */
  holderSnapshot?: (mint: string) => Promise<HolderSnap | null>;
  /** The dev dumped on us: blacklist it. */
  onDevDump?: (mint: string, creator: string, reason: string) => void;
  /** What-if log: a coin a filter refused (reason), so its price can be read again 10 and 30 minutes later. */
  whatIf?: (coin: MarketCoin, reason: string) => void;
  /** Candidate recorder: every coin the poll saw, before the pre-filters (record only). */
  observe?: (coins: MarketCoin[]) => void;
  /** Hand the coin's own market numbers to the safety check (used when DexScreener has none). */
  hint?: (coin: MarketCoin) => void;
  /** True when the coin was launched on pump.fun (its bonding-curve account exists). Used by pumpOnly. */
  isPumpLaunch?: (mint: string) => Promise<boolean>;
  /** False = no new entries (copy mode). Exits and the fast tape keep running. */
  entriesEnabled?: () => boolean;
  /** Latest price and 5 min buy / sell counts for these mints, in one request (fast tape). */
  quotes?: (mints: string[]) => Promise<Map<string, Tick>>;
  now?: () => number;
}

export interface HolderSnap {
  creator: string | null;
  creatorPct: number | null;
  /** Biggest wallets (pools / curve vaults excluded), percent of supply. */
  top: { owner: string; pct: number }[];
}

/**
 * Did the dev or a big wallet dump since our entry snapshot? Dev: held >= devMinPct at entry and now holds
 * sellPct% less. Top wallet: one of the entry top-5 holding >= minHolderPct now holds sellPct% less (a wallet
 * that fell out of the top-20 list counts as 0). Returns the reason, or null.
 */
export function holderDump(
  base: HolderSnap,
  now: HolderSnap,
  r: { devMinPct: number; minHolderPct: number; sellPct: number },
): { reason: string; dev: boolean } | null {
  const keep = 1 - r.sellPct / 100;
  if (base.creatorPct !== null && now.creatorPct !== null && base.creatorPct >= r.devMinPct && now.creatorPct <= base.creatorPct * keep) {
    return { reason: `dev sold: creator ${base.creatorPct.toFixed(1)}% -> ${now.creatorPct.toFixed(1)}%`, dev: true };
  }
  const cur = new Map(now.top.map((x) => [x.owner, x.pct]));
  for (const h of base.top.slice(0, 5)) {
    if (h.pct < r.minHolderPct || h.owner === base.creator) continue;
    const p = cur.get(h.owner) ?? 0;
    if (p <= h.pct * keep) return { reason: `top holder ${short(h.owner)} sold: ${h.pct.toFixed(1)}% -> ${p.toFixed(1)}%`, dev: false };
  }
  return null;
}

/** The pseudo wallet that opens momentum positions. */
export const MOMENTUM_WALLET = 'momentum';
/** Pseudo wallet for fast burst entries: tells the manager which exit rules a position follows. */
export const BURST_WALLET = 'momentum-burst';

export class MomentumStrategy {
  private streak = new Map<string, number>();
  private cooldown = new Map<string, number>();
  private peaks = new Map<string, number>();
  private exiting = new Map<string, number>();
  private polling = false;
  private managing = false;
  private sampling = false;
  /** Consecutive fast-tape samples under the stop-loss, per mint. */
  private stopHits = new Map<string, number>();
  /** Per mint: tape price used as the reference when the tape and the fill disagree by > 30% (0 = use the fill). */
  private tapeRef = new Map<string, number>();
  private tape = new Map<string, Tick[]>();
  private tapePeak = new Map<string, number>();
  /** Positions that already sold their partial take-profit (ms when). */
  private partialAt = new Map<string, number>();
  private holderBase = new Map<string, HolderSnap>();
  private watchingHolders = false;

  constructor(private d: MomentumDeps) {}

  private now() {
    return this.d.now ? this.d.now() : Date.now();
  }

  /** pumpOnly: a pump.fun launch (checked on the chain), or a non-pump coin above the floors. */
  private async launchOk(coin: MarketCoin): Promise<boolean> {
    const c = this.d.cfg;
    if (this.d.devBlocked) {
      const why = await this.d.devBlocked(coin.mint).catch(() => null);
      if (why) {
        log.info(`momentum: skip ${short(coin.mint)} ${coin.symbol}: ${why}`);
        this.d.whatIf?.(coin, 'dev blacklisted');
        return false;
      }
    }
    if (!c.pumpOnly || nonPumpOk(coin, c.nonPump)) return true;
    if (!this.d.isPumpLaunch) return isPumpCoin(coin);
    const ok = await this.d.isPumpLaunch(coin.mint).catch(() => false);
    if (!ok) {
      log.info(`momentum: skip ${short(coin.mint)} ${coin.symbol}: not a pump.fun launch (no bonding curve) and under the non-pump floors`);
      this.d.whatIf?.(coin, 'not a pump.fun launch');
    }
    return ok;
  }

  /** Look at the trending list, buy the best coins that qualified on enough polls in a row. */
  async poll(): Promise<void> {
    if (this.polling) return;
    if (this.d.entriesEnabled && !this.d.entriesEnabled()) return; // copy mode: don't even read the market
    this.polling = true;
    try {
      const c = this.d.cfg;
      const all = await this.d.coins();
      try {
        this.d.observe?.(all);
      } catch (e) {
        log.warn('momentum: recorder failed:', e instanceof Error ? e.message : e);
      }
      const template = all.filter((x) => liqAboveMc(x, c.liqAboveMcUnderUsd));
      const kept = all.filter((x) => !liqAboveMc(x, c.liqAboveMcUnderUsd));
      const coins = c.pumpOnly ? kept.filter((x) => isPumpCoin(x) || nonPumpOk(x, c.nonPump)) : kept;
      if (template.length || coins.length < kept.length) {
        log.info(
          `momentum: skipped ${template.length} with liquidity > market cap (< ${c.liqAboveMcUnderUsd}), ` +
            `${kept.length - coins.length} not pump.fun and under the non-pump floors, of ${all.length}`,
        );
      }
      const seen = new Set<string>();
      const ready: { coin: MarketCoin; r: MomentumResult }[] = [];
      // Heartbeat: what this poll saw, so "no trades" is explainable from the log.
      const rejects = new Map<string, number>();
      let best: { coin: MarketCoin; r: MomentumResult } | null = null;
      for (const coin of coins) {
        const r = momentumScore(coin, c);
        if (r.reject) {
          const k = r.reject.replace(/[\d.,]+/g, '#');
          rejects.set(k, (rejects.get(k) ?? 0) + 1);
        } else if (!best || r.score > best.r.score) best = { coin, r };
        if (r.reject || r.score < c.minScore) continue;
        seen.add(coin.mint);
        const n = (this.streak.get(coin.mint) ?? 0) + 1;
        this.streak.set(coin.mint, n);
        if (n >= c.confirmations) ready.push({ coin, r });
      }
      for (const m of [...this.streak.keys()]) if (!seen.has(m)) this.streak.delete(m);
      const top = [...rejects.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${n}x ${k}`).join('; ');
      log.info(
        `momentum: ${coins.length} coins, ${coins.length - [...rejects.values()].reduce((a, b) => a + b, 0)} pass the filters, ` +
          (best ? `best ${best.coin.symbol} score ${best.r.score}/${c.minScore} (${best.r.why}); ` : 'none scored; ') +
          `top rejects: ${top || 'none'}`,
      );

      // What-if: coins that would have signalled under the old $15K market-cap floor but sit below the current one.
      if (this.d.whatIf && c.minMarketCapUsd > WHATIF_MC_FROM) {
        for (const coin of coins) {
          if (coin.mcUsd >= c.minMarketCapUsd || coin.mcUsd < WHATIF_MC_FROM) continue;
          const r = momentumScore(coin, { ...c, minMarketCapUsd: 0 });
          if (!r.reject && r.score >= c.minScore) this.d.whatIf(coin, coin.mcUsd < 30_000 ? 'mc floor, small (15-30K)' : 'mc floor, mid (30-50K)');
        }
      }

      // Coins that clear the size floors but fail a later rule: the real near-misses, busiest first.
      const near = coins
        .filter((x) => x.mcUsd >= c.minMarketCapUsd && x.liqUsd >= c.minLiquidityUsd)
        .map((x) => ({ x, r: momentumScore(x, c) }))
        .filter((y) => y.r.reject)
        .sort((a, b) => b.x.buysM5 + b.x.sellsM5 - (a.x.buysM5 + a.x.sellsM5))
        .slice(0, 5);
      if (near.length) {
        log.info(`momentum: big enough but blocked: ${near.map((y) => `${y.x.symbol} (${y.r.reject})`).join('; ')}`);
      }

      const open = this.d.positions();
      const held = new Set(open.map((p) => p.mint));
      const now = this.now();
      const signal = (coin: MarketCoin, why: string, wallet: string) => {
        log.info(`momentum: signal ${short(coin.mint)} ${why}`);
        this.d.hint?.(coin);
        this.d.buy(
          {
            signature: `signal:${wallet}:${coin.mint}:${now}`,
            wallet,
            mint: coin.mint,
            side: 'buy',
            solAmount: 1,
            tokenAmount: 0,
            preTokenBalance: 0,
            priceSol: coin.priceSol,
            slot: 0,
            blockTime: Math.floor(now / 1000),
          },
          why,
        );
      };
      let bought = 0;
      const mainOpen = open.filter((p) => p.source_wallet !== BURST_WALLET).length;
      ready.sort((a, b) => b.r.score - a.r.score);
      for (const { coin, r } of ready) {
        if (bought >= c.maxBuysPerPoll) break;
        if (held.has(coin.mint) || mainOpen + bought >= c.maxOpenPositions) continue;
        if ((this.cooldown.get(coin.mint) ?? 0) > now) continue;
        this.cooldown.set(coin.mint, now + c.cooldownMinutes * 60_000);
        if (!(await this.launchOk(coin))) continue;
        bought++;
        signal(coin, `${coin.symbol} score ${r.score}: ${r.why}; mc $${Math.round(coin.mcUsd)}, liq $${Math.round(coin.liqUsd)}${extrasText(coin)}`, MOMENTUM_WALLET);
      }

      // Fast burst entries: fresh coins with a surge of broad buying. One per poll, own cap and exits.
      const b = c.burst;
      if (b.enabled) {
        const burstOpen = open.length - mainOpen;
        const hits = coins
          .filter((coin) => !held.has(coin.mint) && (this.cooldown.get(coin.mint) ?? 0) <= now)
          .map((coin) => ({ coin, r: burstScore(coin, b) }))
          .filter((x) => !x.r.reject && x.r.score >= b.minScore)
          .sort((x, y) => y.r.score - x.r.score);
        const bestBurst = coins.map((coin) => ({ coin, r: burstScore(coin, b) })).filter((x) => !x.r.reject).sort((x, y) => y.r.score - x.r.score)[0];
        log.info(
          `momentum burst: ${hits.length} signal(s)` +
            (bestBurst ? `, best ${bestBurst.coin.symbol} ${bestBurst.r.score}/${b.minScore}` : ', none inside the burst filters'),
        );
        let hit: (typeof hits)[number] | undefined;
        if (burstOpen < b.maxOpenPositions) {
          for (const h of hits.slice(0, 3)) {
            this.cooldown.set(h.coin.mint, now + c.cooldownMinutes * 60_000);
            if (await this.launchOk(h.coin)) {
              hit = h;
              break;
            }
          }
        }
        if (hit) {
          signal(
            hit.coin,
            `${hit.coin.symbol} score ${hit.r.score}: ${hit.r.why}; age ${Math.round(hit.coin.ageMin)} min, mc $${Math.round(hit.coin.mcUsd)}, liq $${Math.round(hit.coin.liqUsd)}`,
            BURST_WALLET,
          );
        }
      }
      for (const [m, until] of this.cooldown) if (until < now) this.cooldown.delete(m);
    } catch (e) {
      log.warn('momentum poll failed:', e instanceof Error ? e.message : e);
    } finally {
      this.polling = false;
    }
  }

  /** Partial take-profit already sold (this run, or before a restart: the position cost shrank well below a full buy). */
  private partialDone(pos: { mint: string; cost_sol: number; source_wallet: string }): boolean {
    if (this.partialAt.has(pos.mint)) return true;
    const full = pos.source_wallet === BURST_WALLET ? this.d.cfg.burst.sizeSol : this.d.cfg.sizeSol;
    return full !== undefined && full > 0 && pos.cost_sol < full * 0.75;
  }

  /**
   * Holder watch: while we hold, re-read the dev's and the top wallets' bags and sell everything when one of
   * them dumps (see holderDump). The first read after the buy is the baseline.
   */
  async watchHolders(): Promise<void> {
    const w = this.d.cfg.holderWatch;
    if (!w?.enabled || !this.d.holderSnapshot || this.watchingHolders) return;
    this.watchingHolders = true;
    try {
      const open = this.d.positions();
      for (const m of [...this.holderBase.keys()]) if (!open.some((p) => p.mint === m)) this.holderBase.delete(m);
      for (const pos of open) {
        if (this.exiting.has(pos.mint)) continue;
        const snap = await this.d.holderSnapshot(pos.mint).catch(() => null);
        if (!snap) continue;
        const base = this.holderBase.get(pos.mint);
        if (!base) {
          this.holderBase.set(pos.mint, snap);
          log.info(
            `holder watch ${short(pos.mint)}: baseline dev ${snap.creatorPct === null ? 'n/a' : snap.creatorPct.toFixed(1) + '%'}, top5 ` +
              snap.top.slice(0, 5).map((x) => x.pct.toFixed(1)).join('/') + '%',
          );
          continue;
        }
        const hit = holderDump(base, snap, w);
        if (!hit) continue;
        this.exiting.set(pos.mint, this.now() + 120_000);
        log.info(`holder watch ${short(pos.mint)}: ${hit.reason}`);
        if (hit.dev && base.creator) this.d.onDevDump?.(pos.mint, base.creator, hit.reason);
        this.d.exit(pos.mint, hit.reason);
      }
    } catch (e) {
      log.warn('momentum holder watch failed:', e instanceof Error ? e.message : e);
    } finally {
      this.watchingHolders = false;
    }
  }

  /**
   * Fast tape: sample all open positions every few seconds and sell on a dump pattern (see dumpWatch.ts).
   * Runs alongside manage(); both go through the same `exiting` guard so a coin is only sold once.
   */
  async sample(): Promise<void> {
    const c = this.d.cfg.dump;
    if (!c.enabled || !this.d.quotes || this.sampling) return;
    this.sampling = true;
    try {
      const open = this.d.positions();
      const mints = open.map((p) => p.mint);
      for (const m of [...this.tape.keys()]) {
        if (!mints.includes(m)) (this.tape.delete(m), this.tapePeak.delete(m), this.partialAt.delete(m), this.stopHits.delete(m), this.tapeRef.delete(m));
      }
      if (mints.length === 0) return;
      const quotes = await this.d.quotes(mints);
      const now = this.now();
      for (const pos of open) {
        const q = quotes.get(pos.mint);
        if (!q) continue;
        const arr = this.tape.get(pos.mint) ?? [];
        arr.push({ ...q, t: now });
        while (arr.length && arr[0]!.t < now - 300_000) arr.shift();
        this.tape.set(pos.mint, arr);
        // Real fill price when recorded. cost / tokens includes the refundable token-account rent and fees, which made the
        // dump rules and small trails judge gains from an entry ~4% (0.05 SOL size) to ~10% (0.02) too high (2026-11-27).
        let entry =
          pos.entry_price_sol && pos.entry_price_sol > 0
            ? pos.entry_price_sol
            : pos.token_amount && pos.token_amount > 0
              ? pos.cost_sol / pos.token_amount
              : arr[0]!.price;
        // The tape reads the deepest DexScreener pair, the paper fill comes from Jupiter's route. A coin with several pools
        // (decoy or fresh pumpswap pool next to the curve) can differ by 90% between the two, which made the stop and the
        // dump rules fire seconds after a buy (HMUD, H4eq, 73R7, 2026-11-25). When the FIRST tape sample is far from the
        // fill, the tape is judged against its own first sample instead of the fill.
        let ref = this.tapeRef.get(pos.mint);
        if (ref === undefined) {
          const real = pos.entry_price_sol ?? entry;
          ref = real > 0 && Math.abs(q.price / real - 1) > 0.3 ? q.price : 0;
          this.tapeRef.set(pos.mint, ref);
          if (ref > 0) log.info(`fast tape ${short(pos.mint)}: tape price is ${((q.price / real - 1) * 100).toFixed(0)}% off the fill, using the tape's own first sample as the reference`);
        }
        if (ref > 0) entry = ref;
        const peak = Math.max(this.tapePeak.get(pos.mint) ?? entry, q.price);
        this.tapePeak.set(pos.mint, peak);
        if (this.exiting.has(pos.mint)) continue;

        // Plain stop and liquidity pull on the fast tape. manage() only runs every 30 s on values that are up to
        // 15 s old, so a rug could fall 90% before it looked. DexScreener lags the chain by a few seconds, so this
        // narrows the gap but cannot beat an instant rug; prevention (sell-route and holder checks) is a separate job.
        const stop = pos.source_wallet === BURST_WALLET ? this.d.cfg.burst.stopLossPercent : this.d.cfg.stopLossPercent;
        const entryPrice = ref > 0 ? ref : (pos.entry_price_sol ?? entry); // real entry price when known, else cost-based
        let hard: string | null = null;
        if (stop > 0 && entryPrice > 0) {
          const dropPct = (q.price / entryPrice - 1) * 100;
          // A single bad quote (stale or odd pair: HMUD read -95%, H4eq -27%, 73R7 -35% seconds after the buy while the
          // real move was -9% / +27% / -3%) must not sell the position: two samples in a row have to be under the stop.
          if (dropPct <= -stop) {
            const n = (this.stopHits.get(pos.mint) ?? 0) + 1;
            this.stopHits.set(pos.mint, n);
            if (n >= 2) hard = `fast stop-loss (price ${dropPct.toFixed(0)}%)`;
          } else {
            this.stopHits.delete(pos.mint);
          }
        }
        if (!hard && c.liquidityDropPct > 0 && q.liqUsd !== undefined) {
          const first = arr.find((x) => x.liqUsd !== undefined)?.liqUsd;
          if (first && first > 0 && q.liqUsd <= first * (1 - c.liquidityDropPct / 100)) {
            hard = `liquidity pulled: $${Math.round(first)} -> $${Math.round(q.liqUsd)}`;
          }
        }
        if (hard) {
          this.exiting.set(pos.mint, now + 120_000);
          log.info(`fast tape ${short(pos.mint)}: ${hard}`);
          this.d.exit(pos.mint, hard);
          continue;
        }

        const tp = this.d.cfg.partialTakeProfit;
        if (tp && tp.pct > 0 && entryPrice > 0 && !this.partialDone(pos)) {
          const upPct = (q.price / entryPrice - 1) * 100;
          if (upPct >= tp.pct) {
            this.partialAt.set(pos.mint, now);
            this.peaks.delete(pos.mint);
            const why = `take profit ${Math.round(tp.fraction * 100)}% at +${upPct.toFixed(0)}% (tier +${tp.pct}%)`;
            log.info(`fast tape ${short(pos.mint)}: ${why}`);
            this.d.exit(pos.mint, why, tp.fraction);
            continue;
          }
        }

        const reason = dumpSignal(arr, entry, peak, c);
        if (reason) {
          this.exiting.set(pos.mint, now + 120_000);
          log.info(`dump tape ${short(pos.mint)}: last 16 samples vs entry (%): ${arr.slice(-16).map((x) => ((x.price / entry - 1) * 100).toFixed(1)).join(' ')}`);
          this.d.exit(pos.mint, reason);
        }
      }
    } catch (e) {
      log.warn('momentum tape failed:', e instanceof Error ? e.message : e);
    } finally {
      this.sampling = false;
    }
  }

  /** Exits the position monitor doesn't do: trailing stop and "momentum broke". */
  async manage(): Promise<void> {
    if (this.managing) return;
    this.managing = true;
    try {
      const c = this.d.cfg;
      const now = this.now();
      const open = this.d.positions();
      const values = this.d.values();
      for (const m of [...this.peaks.keys()]) if (!open.some((p) => p.mint === m)) this.peaks.delete(m);
      for (const [m, t] of this.exiting) if (t < now || !open.some((p) => p.mint === m)) this.exiting.delete(m);
      for (const pos of open) {
        if (this.exiting.has(pos.mint)) continue;
        let reason: string | null = null;
        const value = values.get(pos.mint);
        const burst = pos.source_wallet === BURST_WALLET;
        if (burst) {
          // Burst positions are short scalps: tighter stop, tighter trail, short max hold.
          const b = c.burst;
          const heldMin = (now - pos.opened_ts) / 60_000;
          const runPct = c.runWinnersPct ?? 0;
          const netPct = value !== undefined && pos.cost_sol > 0 ? (value / pos.cost_sol - 1) * 100 : null;
          const running = runPct > 0 && netPct !== null && netPct >= runPct && heldMin < (c.runWinnersMaxMinutes ?? 120);
          if (b.maxHoldMinutes > 0 && heldMin >= b.maxHoldMinutes && !running) {
            reason = `burst max hold ${b.maxHoldMinutes} min${runPct > 0 && heldMin >= (c.runWinnersMaxMinutes ?? 120) ? ' (winner cap)' : ''}`;
          } else if (b.stopLossPercent > 0) {
            // Price vs entry price from the fast tape (the net-value number starts ~10% down because of fixed
            // costs). Without an entry price or a tape sample, fall back to the old net-value formula.
            const tapePrice = this.tape.get(pos.mint)?.at(-1)?.price;
            const pct =
              pos.entry_price_sol && pos.entry_price_sol > 0 && tapePrice
                ? (tapePrice / pos.entry_price_sol - 1) * 100
                : value !== undefined && pos.cost_sol > 0
                  ? (value / pos.cost_sol - 1) * 100
                  : null;
            if (pct !== null && pct <= -b.stopLossPercent) reason = `burst stop-loss (${pct.toFixed(0)}%)`;
          }
        }
        if (!reason && !burst && c.staleMinutes > 0 && value !== undefined && pos.cost_sol > 0) {
          // Dead money: the move didn't happen. Free the slot instead of sitting until max hold.
          const heldMin = (now - pos.opened_ts) / 60_000;
          const pct = (value / pos.cost_sol - 1) * 100;
          if (heldMin >= c.staleMinutes && pct < c.staleMinGainPct) {
            reason = `stale: ${pct.toFixed(1)}% after ${Math.round(heldMin)} min (needs +${c.staleMinGainPct}% by ${c.staleMinutes} min)`;
          }
        }
        // Right after a partial sell the monitor's value is up to 15 s old (still the full bag): wait for a fresh one.
        const partial = this.partialAt.get(pos.mint);
        const settling = partial !== undefined && now - partial < 45_000;
        if (!reason && value !== undefined && !settling) {
          const peak = Math.max(this.peaks.get(pos.mint) ?? value, value);
          this.peaks.set(pos.mint, peak);
          reason = burst
            ? trailingStop(peak, value, pos.cost_sol, c.burst.trailActivatePct, c.burst.trailPct)
            : trailingStop(peak, value, pos.cost_sol, c.trailActivatePct, c.trailPct);
        }
        if (!reason) {
          const l = await this.d.live(pos.mint).catch(() => null);
          if (l) reason = exitSignal(l, c.breakM5Pct);
        }
        if (reason) {
          this.exiting.set(pos.mint, now + 120_000);
          this.d.exit(pos.mint, reason);
        }
      }
    } catch (e) {
      log.warn('momentum manage failed:', e instanceof Error ? e.message : e);
    } finally {
      this.managing = false;
    }
  }
}
