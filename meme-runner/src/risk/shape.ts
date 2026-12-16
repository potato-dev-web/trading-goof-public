import type { TradeEv } from '../scoring/score.js';

export interface ChartShape {
  efficiency: number | null;     // |net move| / total path length: 1 = a clean staircase, ~0 = noise
  upShare: number | null;        // share of price moves that were up (fake charts almost never tick down)
  stepShare: number | null;      // share of the total climb made by the 3 biggest single steps (one-wallet jumps)
  drawdownRatio: number | null;  // deepest dip from a running high / total gain: a real market dips back
  gapCv: number | null;          // variation of the time between trades: machine-timed trades are regular (low)
  sizeCv: number | null;         // variation of buy sizes: bots buy the same amount (low)
}

const cv = (a: number[]) => { if (a.length < 5) return null; const m = a.reduce((x, y) => x + y, 0) / a.length; if (m <= 0) return null; return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length) / m; };

/** Pure. Everything comes from data the bot already stores (price snapshots and inferred trades). Fewer than 10 price points => all null. */
export function chartShape(prices: { ts: number; price: number }[], events: TradeEv[]): ChartShape {
  const out: ChartShape = { efficiency: null, upShare: null, stepShare: null, drawdownRatio: null, gapCv: null, sizeCv: null };
  const buys = events.filter((e) => e.side === 'buy').sort((a, b) => a.ts - b.ts);
  out.sizeCv = cv(buys.map((b) => b.sol));
  out.gapCv = cv(buys.slice(1).map((b, i) => b.ts - buys[i].ts));
  if (prices.length < 10) return out;
  const steps: number[] = []; let path = 0, up = 0, moves = 0, peak = prices[0].price, dd = 0, climb = 0;
  for (let i = 1; i < prices.length; i++) {
    const d = prices[i].price - prices[i - 1].price;
    path += Math.abs(d);
    if (d !== 0) { moves++; if (d > 0) { up++; steps.push(d); climb += d; } }
    peak = Math.max(peak, prices[i].price); dd = Math.max(dd, (peak - prices[i].price) / peak);
  }
  const first = prices[0].price, last = prices[prices.length - 1].price;
  if (path > 0) out.efficiency = Math.abs(last - first) / path;
  if (moves >= 5) out.upShare = up / moves;
  if (climb > 0) out.stepShare = steps.sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0) / climb;
  const gain = last / first - 1;
  if (gain > 0.05) out.drawdownRatio = dd / gain;
  return out;
}
