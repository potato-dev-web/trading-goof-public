import type { Config, PresetCfg } from '../config/index.js';
import { replay, stats, type ReplayData, type Stats, type Trade } from './replay.js';

export const GRID = {
  tp1Fraction: [0.5, 0.6, 0.7], tp1X: [1.8, 2, 2.5], trailPct: [25, 30, 35, 40, 50], stopK: [1.25, 1.5, 2, 2.5, 3], timeStopMin: [5, 10, 15, 20],
} as const;
export type GridKey = keyof typeof GRID;
export type Params = { [K in GridKey]: (typeof GRID)[K][number] };
const KEYS = Object.keys(GRID) as GridKey[];
const DAY = 86_400_000;
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

export const keyOf = (p: Params) => KEYS.map((k) => p[k]).join('|');
export function allParams(): Params[] {
  let out: Partial<Params>[] = [{}];
  for (const k of KEYS) out = out.flatMap((o) => (GRID[k] as readonly number[]).map((v) => ({ ...o, [k]: v })));
  return out as Params[];
}
/** One grid step each way in each dimension. A lone spike has unprofitable neighbours. */
export function neighbours(p: Params): Params[] {
  const out: Params[] = [];
  for (const k of KEYS) {
    const vals = GRID[k] as readonly number[]; const i = vals.indexOf(p[k] as number);
    for (const j of [i - 1, i + 1]) if (j >= 0 && j < vals.length) out.push({ ...p, [k]: vals[j] } as Params);
  }
  return out;
}
/** A pick only counts if every neighbour (one grid step each way) is profitable too. A lone spike is luck. */
export function plateauHolds(p: Params, pnlOf: (q: Params) => number): boolean { return neighbours(p).every((n) => pnlOf(n) > 0); }
export const paramsOf = (pr: PresetCfg): Params => ({ tp1Fraction: pr.tp1Fraction, tp1X: pr.tp1X, trailPct: pr.trailPct, stopK: pr.stopK, timeStopMin: pr.timeStopMin } as Params);

export interface Fold { trainFrom: number; testFrom: number; testTo: number; }
/** Train 14 days -> test the next 7 -> roll by 7. Newest first. */
export function folds(now: number, count = 3): Fold[] {
  return Array.from({ length: count }, (_, k) => { const testTo = now - k * 7 * DAY; return { testTo, testFrom: testTo - 7 * DAY, trainFrom: testTo - 21 * DAY }; });
}
const within = (t: Trade[], a: number, b: number) => t.filter((x) => x.openTs >= a && x.openTs < b);

export interface Suggestion {
  id: string; bucket: 'low' | 'medium' | 'high'; params: Params; current: Params;
  test: Stats; currentTest: Stats; foldsWon: number; foldsUsed: number; plateauOk: boolean;
}
export interface BucketResult { bucket: string; status: 'suggest' | 'keep' | 'insufficient_data'; why: string; suggestion?: Suggestion; }

/** Walk-forward grid search for one bucket. Pure replay of stored data; only TEST-window results count. */
export async function optimizeBucket(data: ReplayData, cfg: Config, bucket: 'low' | 'medium' | 'high', now: number, tag: string): Promise<BucketResult> {
  const fs = folds(now);
  const firstTs = data.decisions.length ? Math.min(...data.decisions.map((d) => d.ts)) : Infinity;
  const valid = fs.filter((f) => firstTs <= f.trainFrom + DAY);          // need ~the full train window stored
  if (valid.length < 3) return { bucket, status: 'insufficient_data', why: `need 35 days of stored candidates, have ${valid.length} full fold(s)` };
  const run = (p: Partial<PresetCfg>) => replay(data, cfg, { strategies: ['presets'], bucket, presetOverride: { [bucket]: p } });
  const cache = new Map<string, Trade[]>();
  const get = async (p: Params) => { const k = keyOf(p); let t = cache.get(k); if (!t) { t = run(p); cache.set(k, t); await yieldLoop(); } return t; };
  const cur = paramsOf(cfg.presets[bucket]);
  const curTrades = await get(cur);
  const grid = allParams();
  const picks: { fold: Fold; p: Params }[] = [];
  for (const f of valid) {
    let best: Params | null = null, bestObj = -Infinity;
    for (const p of grid) { const o = stats(within(await get(p), f.trainFrom, f.testFrom)).objective; if (o > bestObj) { bestObj = o; best = p; } }
    picks.push({ fold: f, p: best! });
  }
  let won = 0; const testTrades: Trade[] = []; const curTest: Trade[] = [];
  for (const { fold, p } of picks) {
    const a = within(await get(p), fold.testFrom, fold.testTo), b = within(curTrades, fold.testFrom, fold.testTo);
    if (stats(a).objective > stats(b).objective) won++;
    testTrades.push(...a); curTest.push(...b);
  }
  const latest = picks[0].p;                                              // newest fold's pick
  const inTest = (t: Trade[]) => valid.flatMap((f) => within(t, f.testFrom, f.testTo));
  const nPnl = new Map<string, number>();
  for (const n of neighbours(latest)) nPnl.set(keyOf(n), stats(inTest(await get(n))).pnl);
  const plateauOk = plateauHolds(latest, (q) => nPnl.get(keyOf(q)) ?? -1);
  const test = stats(testTrades), currentTest = stats(curTest);
  const sug: Suggestion = { id: `${tag}-${bucket}`, bucket, params: latest, current: cur, test, currentTest, foldsWon: won, foldsUsed: valid.length, plateauOk };
  const why: string[] = [];
  if (keyOf(latest) === keyOf(cur)) why.push('current preset already the pick');
  if (won < 2) why.push(`beat current in only ${won}/${valid.length} folds`);
  if (test.n < 50) why.push(`only ${test.n} test trades (< 50)`);
  if (!plateauOk) why.push('plateau check failed (lone spike)');
  return why.length ? { bucket, status: 'keep', why: why.join('; '), suggestion: sug } : { bucket, status: 'suggest', why: 'passes all checks', suggestion: sug };
}

/** Buffer test {0%, 5%, 10%, measured p75} + the bare-entry break-even shadow, on the last 14 days. */
export async function compareBuffers(data: ReplayData, cfg: Config, measuredP75: number): Promise<{ label: string; pnl: number; n: number }[]> {
  const opts: { label: string; o: Parameters<typeof replay>[2] }[] = [
    { label: 'bare entry (no fees, no buffer)', o: { bareBreakEven: true } },
    { label: 'fees + buffer 0%', o: { bufferPct: 0 } }, { label: 'fees + buffer 5%', o: { bufferPct: 0.05 } },
    { label: 'fees + buffer 10%', o: { bufferPct: 0.10 } }, { label: `fees + measured p75 ${(measuredP75 * 100).toFixed(1)}%`, o: { bufferPct: measuredP75 } },
  ];
  const out = [];
  for (const { label, o } of opts) { const s = stats(replay(data, cfg, { strategies: ['presets'], ...o })); out.push({ label, pnl: s.pnl, n: s.n }); await yieldLoop(); }
  return out;
}
