import { log } from './logger.js';
import type { DexPair } from './tokenInfo.js';

/**
 * Fast price tape + dump detector for open positions.
 *
 * The position monitor prices positions every 15 s, far too coarse to see a pump rolling over on a
 * 1 s / 30 s chart. This module samples every few seconds (one batched DexScreener request for ALL
 * open positions), keeps a short tape per coin, and looks for the shapes a dump leaves behind:
 *   - small-profit trail: a tight trailing stop that arms at small gains (the old one armed at +25%)
 *   - dump candle: price fell X% off its 30 s high and is still there on the next sample
 *   - blow-off top: a fast spike up, then the first real step back down
 *   - lower highs: each 15 s bucket tops out lower than the last, then breaks the previous low
 *   - buy-share collapse: buyers' share of recent trades falls away while price slips
 * Context first: a coin in a STAIRCASE uptrend (price steps up, rests in a box, steps up again, each box
 * holding above the last box's low) is allowed its pullbacks. The soft rules stand down until price breaks
 * below the last higher low, and a "dump candle" must beat the coin's own normal wobble and persist.
 * DexScreener prices lag the chain by a few seconds, so this is faster than before but not tick-exact.
 */

export interface Tick {
  /** ms timestamp of the sample. */
  t: number;
  /** SOL per token. */
  price: number;
  /** DexScreener's rolling 5 min buy / sell counts at the time of the sample. */
  buys: number;
  sells: number;
  /** Pool liquidity in USD at the time of the sample (when the feed reports it). */
  liqUsd?: number;
}

export interface SmallTrail {
  /** Armed once the peak was this far above entry (percent)... */
  activatePct: number;
  /** ...and sells when the price is this far (percent) below that peak. */
  trailPct: number;
}

export interface DumpCfg {
  /** Pattern exits (blow-off, lower highs, buy-share collapse) only fire at or above this gain vs entry. */
  minProfitPct: number;
  /** Dump candle: this far below the 30 s high on two samples in a row. */
  dropPct: number;
  /** Blow-off top: a rise this big inside 60 s, then a step back of `blowoffReversalPct`. */
  blowoffPct: number;
  blowoffReversalPct: number;
  /** Buy-share collapse: share of 5 min trades that are buys fell by this many points in 60 s (and is below 45%). */
  buyShareDropPts: number;
  smallTrails: SmallTrail[];
  /** A dump candle must also beat this multiple of the coin's own typical 30 s range (choppy coins wobble more). */
  noiseMult: number;
  /** ...and every sample in this many seconds must be under the floor (a 2 s wick is not a dump). A drop of twice the floor skips this wait. */
  confirmSeconds: number;
  /** Uptrend broken: price this far (percent) under the last higher low. */
  breakBufferPct: number;
  /** Sell at once when pool liquidity is this far (percent) below its first reading on the tape. 0 = off. */
  liquidityDropPct: number;
}

const bucketOf = (ticks: Tick[], from: number, to: number) => ticks.filter((x) => x.t > from && x.t <= to);

/** The coin's own typical 30 s range (percent): median over the tape of the high/low spread in a 30 s window. */
function noisePct(ticks: Tick[]): number {
  const ranges: number[] = [];
  for (let i = 0; i < ticks.length; i++) {
    const w = ticks.filter((x) => x.t <= ticks[i]!.t && x.t > ticks[i]!.t - 30_000);
    if (w.length < 3) continue;
    const hi = Math.max(...w.map((x) => x.price));
    const lo = Math.min(...w.map((x) => x.price));
    ranges.push((hi / lo - 1) * 100);
  }
  if (!ranges.length) return 0;
  ranges.sort((a, b) => a - b);
  return ranges[Math.floor(ranges.length / 2)]!;
}

/**
 * Staircase check on 60 s buckets (bucket 1 = the last full minute, 2 and 3 before it): the lows are rising
 * (higher lows). Returns the low of the last full minute, which is the level that must hold.
 */
function stairLow(ticks: Tick[], now: number): number | null {
  const lows: number[] = [];
  for (let k = 1; k <= 3; k++) {
    const b = bucketOf(ticks, now - 60_000 * (k + 1), now - 60_000 * k);
    if (b.length < 3) return null;
    lows.push(Math.min(...b.map((x) => x.price)));
  }
  // lows[0] = last minute, lows[2] = three minutes ago: each box must sit clearly higher than the one before
  // (a flat plateau is not a staircase)
  return lows[0]! > lows[1]! * 1.005 && lows[1]! > lows[2]! * 1.005 ? lows[0]! : null;
}

/**
 * Returns the reason to sell now, or null. `entryPrice` is cost / tokens (fees included), so the gains
 * here are net of entry costs but not of the exit costs (about 2-3 points).
 */
export function dumpSignal(ticks: Tick[], entryPrice: number, peakPrice: number, c: DumpCfg): string | null {
  if (ticks.length < 3 || !(entryPrice > 0) || !(peakPrice > 0)) return null;
  const last = ticks[ticks.length - 1]!;
  const prev = ticks[ticks.length - 2]!;
  const pct = (last.price / entryPrice - 1) * 100;
  const peakPct = (peakPrice / entryPrice - 1) * 100;
  const f = (n: number) => n.toFixed(1);

  const w30 = ticks.filter((x) => x.t >= last.t - 30_000);
  const hi30 = Math.max(...w30.map((x) => x.price));
  const off30 = (1 - last.price / hi30) * 100;
  const floorPct = Math.max(c.dropPct, c.noiseMult * noisePct(ticks));

  // 0. Crash. Three times the floor off the 30 s high on one sample is sold at once. Twice the floor needs a
  //    second sample (4 s later) that is just as low and not bouncing: one bad price must not sell a coin.
  if (w30.length >= 3) {
    if (off30 >= 3 * floorPct) return `dump candle (crash): ${f(off30)}% under the 30 s high`;
    const offPrev = (1 - prev.price / hi30) * 100;
    if (off30 >= 2 * floorPct && offPrev >= 2 * floorPct && last.price <= prev.price) {
      return `dump candle (crash, confirmed): ${f(off30)}% under the 30 s high on two samples`;
    }
  }

  // 1. Staircase context: the last box's low is the line. Below it, the uptrend is broken; above it, rest.
  const line = stairLow(ticks, last.t);
  if (line !== null) {
    if (last.price < line * (1 - c.breakBufferPct / 100)) {
      return `uptrend broken: ${f((1 - last.price / line) * 100)}% under the last higher low (now ${pct >= 0 ? '+' : ''}${f(pct)}%)`;
    }
    return null; // still stepping: pullbacks inside the box are noise
  }

  // 2. Small-profit trailing stop: the highest tier the peak reached decides the trail.
  const tier = [...c.smallTrails].sort((a, b) => b.activatePct - a.activatePct).find((t) => peakPct >= t.activatePct);
  if (tier) {
    const dd = (1 - last.price / peakPrice) * 100;
    if (dd >= tier.trailPct) return `small-profit trail: ${f(dd)}% off the peak (peak +${f(peakPct)}%, now +${f(pct)}%)`;
  }

  // 3. Dump candle: past the coin's own wobble, held for confirmSeconds, and not bouncing.
  const floor = hi30 * (1 - floorPct / 100);
  const held = ticks.filter((x) => x.t >= last.t - c.confirmSeconds * 1000);
  if (held.length >= 3 && held.every((x) => x.price <= floor) && last.price <= prev.price) {
    return `dump candle: ${f(off30)}% under the 30 s high for ${c.confirmSeconds}s`;
  }

  if (pct < c.minProfitPct) return null; // the patterns below only take profit, they don't cut losses

  // 3. Blow-off top: a fast spike inside 60 s, then the first step back.
  const w60 = ticks.filter((x) => x.t >= last.t - 60_000);
  let loI = 0;
  let hiI = 0;
  w60.forEach((x, i) => {
    if (x.price < w60[loI]!.price) loI = i;
    if (x.price >= w60[hiI]!.price) hiI = i;
  });
  const spike = (w60[hiI]!.price / w60[loI]!.price - 1) * 100;
  if (hiI > loI && spike >= c.blowoffPct && last.price <= w60[hiI]!.price * (1 - c.blowoffReversalPct / 100)) {
    return `blow-off top: +${f(spike)}% in a minute, now ${f((1 - last.price / w60[hiI]!.price) * 100)}% off the high`;
  }

  // 4. Lower highs: four 15 s buckets, the last three tops descending, price below the previous bucket's low.
  const b = [0, 1, 2, 3].map((i) => bucketOf(ticks, last.t - 60_000 + i * 15_000, last.t - 60_000 + (i + 1) * 15_000));
  if (b.every((x) => x.length > 0)) {
    const hi = b.map((x) => Math.max(...x.map((y) => y.price)));
    const lo2 = Math.min(...b[2]!.map((y) => y.price));
    if (hi[1]! > hi[2]! && hi[2]! > hi[3]! && last.price < lo2) {
      return `lower highs: three falling 15 s tops, broke the previous low (now +${f(pct)}%)`;
    }
  }

  // 5. Buy-share collapse while price slips.
  const old = w60[0]!;
  const share = (x: Tick) => (x.buys + x.sells >= 10 ? x.buys / (x.buys + x.sells) : null);
  const sNow = share(last);
  const sOld = share(old);
  if (sNow !== null && sOld !== null && sNow <= 0.45 && sOld - sNow >= c.buyShareDropPts / 100 && last.price < hi30) {
    return `buyers leaving: buy share ${(sOld * 100).toFixed(0)}% -> ${(sNow * 100).toFixed(0)}% with price slipping`;
  }
  return null;
}

const WSOL = 'So11111111111111111111111111111111111111112';

/** One request for all open positions: latest SOL price and 5 min buy / sell counts per mint. */
export async function fetchTapeQuotes(mints: string[]): Promise<Map<string, Tick>> {
  const out = new Map<string, Tick>();
  for (let i = 0; i < mints.length; i += 30) {
    try {
      const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mints.slice(i, i + 30).join(',')}`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        log.warn(`dump tape: DexScreener HTTP ${res.status}`);
        continue;
      }
      const pairs = (await res.json()) as DexPair[];
      if (!Array.isArray(pairs)) continue;
      const best = new Map<string, DexPair>();
      for (const p of pairs) {
        const m = p.baseToken?.address;
        if (!m || p.quoteToken?.address !== WSOL || !(Number(p.priceNative) > 0)) continue;
        if (!best.has(m) || (p.liquidity?.usd ?? 0) > (best.get(m)!.liquidity?.usd ?? 0)) best.set(m, p);
      }
      for (const [m, p] of best) {
        out.set(m, {
          t: Date.now(),
          price: Number(p.priceNative),
          buys: p.txns?.m5?.buys ?? 0,
          sells: p.txns?.m5?.sells ?? 0,
          liqUsd: p.liquidity?.usd,
        });
      }
    } catch (e) {
      log.warn(`dump tape request failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  return out;
}
