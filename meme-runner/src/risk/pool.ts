import type { Db } from '../state/db.js';
import { FEATURES, type FeatureName } from './score.js';

/** All raw feature values of candidates in the last `days` days: the pool percentile ranks are taken against. */
export function loadPools(db: Db, now: number, days: number): { pools: Partial<Record<FeatureName, number[]>>; swings: number[] } {
  const rows = db.d.prepare('SELECT raw, swing FROM candidates WHERE ts >= ?').all(now - days * 86_400_000) as { raw: string; swing: number }[];
  const pools: Partial<Record<FeatureName, number[]>> = {};
  for (const n of FEATURES) pools[n] = [];
  for (const r of rows) { const o = JSON.parse(r.raw) as Record<string, number | null>; for (const n of FEATURES) { const v = o[n]; if (v != null && Number.isFinite(v)) pools[n]!.push(v); } }
  return { pools, swings: rows.map((r) => r.swing).filter((x) => Number.isFinite(x)) };
}
export const medianOf = (a: number[], fallback: number) => { if (!a.length) return fallback; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
