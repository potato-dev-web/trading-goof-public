import type { RiskCfg } from '../config/index.js';
import type { TradeEv } from '../scoring/score.js';
import { chartShape } from './shape.js';

export const FEATURES = ['bundle', 'top10', 'liqToMcap', 'sniper', 'dev', 'attention', 'holderVsMcap', 'buySell', 'meanMedian', 'holders', 'age', 'smartHits', 'volume',
  // chart-shape features (fake-chart detection). Weight 0 until the weekly test shows they predict dumps; recorded on every candidate meanwhile.
  'efficiency', 'upShare', 'stepShare', 'drawdownRatio', 'gapCv', 'sizeCv'] as const;
export type FeatureName = (typeof FEATURES)[number];
/** A raw feature the bot could not measure is null (never guessed): it is dropped and the other weights are re-scaled. */
export type RawFeatures = Record<FeatureName, number | null>;
export type Bucket = 'low' | 'medium' | 'high' | 'skip';

/** higher = riskier, lower = riskier, or far from the pool middle = riskier (wash / dead volume). */
const DIRECTION: Record<FeatureName, 'high' | 'low' | 'two' | 'abs'> = {
  bundle: 'high', top10: 'high', liqToMcap: 'low', sniper: 'high', dev: 'high', attention: 'low', holderVsMcap: 'low',
  buySell: 'abs', meanMedian: 'high', holders: 'low', age: 'low', smartHits: 'low', volume: 'two',
  efficiency: 'high', upShare: 'high', stepShare: 'high', drawdownRatio: 'low', gapCv: 'low', sizeCv: 'low',
};

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** Mid-rank percentile of x inside pool, 0..1 (ties count half, so zero-heavy pools do not look extreme). */
export function percentRank(pool: number[], x: number): number {
  if (!pool.length) return 0.5;
  let less = 0, eq = 0;
  for (const v of pool) { if (v < x) less++; else if (v === x) eq++; }
  return (less + eq / 2) / pool.length;
}

/** buy/sell ratio is judged on its absolute meaning: far below 1 = dumping, above 6 = usually faked. */
export function buySellRisk(ratio: number): number {
  if (ratio < 1) return clamp01(1 - ratio);
  if (ratio > 6) return clamp01((ratio - 6) / 6);
  return 0;
}

export function featureRisk(name: FeatureName, x: number, pool: number[], c: RiskCfg): number {
  const dir = DIRECTION[name];
  if (dir === 'abs') return buySellRisk(x);
  if (pool.length >= c.minPool) {
    const p = percentRank(pool, x);
    return dir === 'high' ? p : dir === 'low' ? 1 - p : Math.abs(2 * p - 1);
  }
  const rg = c.ranges[name];
  if (!rg) return 0.5;
  const [safe, danger] = rg;
  return clamp01((x - safe) / (danger - safe));
}

export interface RiskResult {
  risk: number;                       // 0..100
  bucket: Bucket;
  parts: { name: FeatureName; x: number; r: number; w: number }[];  // w = effective (re-scaled) weight
  missing: FeatureName[];
  drivers: string[];                  // top 3 contributions
}

export function bucketOf(risk: number, b: RiskCfg['buckets']): Bucket {
  return risk < b.low ? 'low' : risk < b.medium ? 'medium' : risk < b.high ? 'high' : 'skip';
}

export function riskScore(raw: RawFeatures, pools: Partial<Record<FeatureName, number[]>>, c: RiskCfg): RiskResult {
  const parts: RiskResult['parts'] = []; const missing: FeatureName[] = [];
  let wsum = 0;
  for (const n of FEATURES) {
    const w = c.weights[n] ?? 0; const x = raw[n];
    if (x === null || x === undefined || !Number.isFinite(x)) { if (w > 0) missing.push(n); continue; }
    if (w <= 0) continue;
    parts.push({ name: n, x, r: featureRisk(n, x, pools[n] ?? [], c), w }); wsum += w;
  }
  for (const p of parts) p.w = wsum > 0 ? p.w / wsum : 0;
  const risk = 100 * parts.reduce((a, p) => a + p.w * p.r, 0);
  const drivers = [...parts].sort((a, b) => b.w * b.r - a.w * a.r).slice(0, 3).map((p) => `${p.name} ${p.x.toFixed(3)} (risk ${(p.r * 100).toFixed(0)}%)`);
  return { risk, bucket: bucketOf(risk, c.buckets), parts, missing, drivers };
}

export interface RawInput {
  top10Pct: number | null; devPct: number | null; sniperPct?: number | null; bundlePct?: number | null;
  holders?: number | null; holderGrowth5m?: number | null; smartHits?: number | null;
  vSol: bigint; vToken: bigint; realSol: bigint; supply: bigint;
  events: TradeEv[]; prices?: { ts: number; price: number }[]; now: number; windowMin: number; createdTs: number; mcapGrowth5m?: number | null;
}

const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Pure: same input => same raw features. Wallet-level inputs are optional and stay null until the bot can measure them. */
export function extractRaw(i: RawInput): RawFeatures {
  const mcapSol = (Number(i.vSol) * Number(i.supply)) / Number(i.vToken) / 1e9;
  const w = i.windowMin * 60_000;
  const win = i.events.filter((e) => e.ts > i.now - w && e.ts <= i.now);
  const buys = win.filter((e) => e.side === 'buy'); const sells = win.filter((e) => e.side === 'sell');
  const sizes = buys.map((b) => b.sol);
  const med = median(sizes), mean = sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : 0;
  const vol = win.reduce((a, e) => a + e.sol, 0);
  const h = i.holderGrowth5m, m = i.mcapGrowth5m;
  const shape = chartShape(i.prices ?? [], i.events);
  return {
    bundle: i.bundlePct ?? null, top10: i.top10Pct, liqToMcap: mcapSol > 0 ? Number(i.realSol) / 1e9 / mcapSol : null,
    sniper: i.sniperPct ?? null, dev: i.devPct,
    // unique buyers are not visible with curve polling: buys per minute is the attention proxy
    attention: buys.length / i.windowMin,
    holderVsMcap: h != null && m != null ? h - m : null,
    buySell: buys.length / Math.max(1, sells.length),
    meanMedian: med > 0 ? mean / med : null,
    holders: i.holders ?? null, age: Math.max(0, (i.now - i.createdTs) / 60_000), smartHits: i.smartHits ?? null,
    volume: mcapSol > 0 ? vol / mcapSol : null,
    ...shape,
  };
}
