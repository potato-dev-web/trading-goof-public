export interface PricePoint { ts: number; price: number; }
export interface Candle { t: number; open: number; high: number; low: number; close: number; }

/** 1-minute candles from the stored price stream (no extra RPC). */
export function candles1m(points: PricePoint[]): Candle[] {
  const out: Candle[] = [];
  for (const p of points) {
    const t = Math.floor(p.ts / 60_000);
    const last = out[out.length - 1];
    if (last && last.t === t) { last.high = Math.max(last.high, p.price); last.low = Math.min(last.low, p.price); last.close = p.price; }
    else out.push({ t, open: p.price, high: p.price, low: p.price, close: p.price });
  }
  return out;
}

/** Average (high-low)/close over the last `n` candles, as a fraction. Fewer than `minCandles` => fallback (pool median). */
export function swingPct(points: PricePoint[], n: number, minCandles: number, fallback: number): number {
  const c = candles1m(points).slice(-n);
  if (c.length < minCandles) return fallback;
  return c.reduce((a, k) => a + (k.high - k.low) / k.close, 0) / c.length;
}

export const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** stop_distance (fraction) = clamp(k * swing, min, max). */
export function stopDistance(swing: number, k: number, minPct: number, maxPct: number): number {
  return clamp(k * swing, minPct / 100, maxPct / 100);
}
