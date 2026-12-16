import type { Config } from '../config/index.js';

export interface TradeEv { ts: number; side: 'buy' | 'sell'; sol: number; trader: string; }
export interface Features {
  buyersPerMin: number; buyersSlope: number; buySellRatio: number; medianBuy: number;
  concentrationPenalty: number; smartHits: number; holderVsMcap: number; ageSec: number;
}

const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Pure + deterministic: same events + same `now` => same features. */
export function computeFeatures(events: TradeEv[], now: number, windowMin: number, smart: Set<string>,
  createdTs: number, holderGrowthPct = 0, mcapGrowthPct = 0): Features {
  const w = windowMin * 60_000;
  const inWin = events.filter((e) => e.ts > now - w && e.ts <= now);
  const buys = inWin.filter((e) => e.side === 'buy');
  const sells = inWin.filter((e) => e.side === 'sell');
  const uniq = (xs: TradeEv[]) => new Set(xs.map((e) => e.trader)).size;
  const half = now - w / 2;
  const firstHalf = uniq(buys.filter((e) => e.ts <= half));
  const secondHalf = uniq(buys.filter((e) => e.ts > half));
  const perMin = windowMin / 2;
  const sizes = buys.map((b) => b.sol);
  const total = sizes.reduce((a, b) => a + b, 0);
  const top3 = [...sizes].sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0);
  return {
    buyersPerMin: uniq(buys) / windowMin,
    buyersSlope: (secondHalf - firstHalf) / perMin,
    buySellRatio: buys.length / Math.max(1, sells.length),
    medianBuy: median(sizes),
    concentrationPenalty: total > 0 && buys.length > 3 ? top3 / total : 0,
    smartHits: new Set(buys.filter((b) => smart.has(b.trader)).map((b) => b.trader)).size,
    holderVsMcap: holderGrowthPct - mcapGrowthPct,
    ageSec: Math.max(0, (now - createdTs) / 1000),
  };
}

export function score(f: Features, w: Config['scoring']['weights']): number {
  return (w.buyersPerMin ?? 0) * f.buyersPerMin + (w.buyersSlope ?? 0) * f.buyersSlope +
    (w.buySellRatio ?? 0) * Math.min(f.buySellRatio, 10) + (w.medianBuy ?? 0) * Math.min(f.medianBuy * 10, 10) +
    (w.concentrationPenalty ?? 0) * f.concentrationPenalty * 10 + (w.smartHits ?? 0) * f.smartHits +
    (w.holderVsMcap ?? 0) * f.holderVsMcap / 10;
}
