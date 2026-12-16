import type { Config } from '../config/index.js';

export interface LabelState { price0: number; ts0: number; }

/** dumped = 1 if price fell dumpDropPct from the decision price within the window BEFORE ever reaching reachX; 0 if it reached reachX
 *  first or the window ended without a dump; null = still open. Pure, so live tracking and backfill give the same label. */
export function labelStep(st: LabelState, price: number, ts: number, c: Config['risk']['model']): 0 | 1 | null {
  if (price <= st.price0 * (1 - c.dumpDropPct / 100)) return 1;
  if (price >= st.price0 * c.dumpReachX) return 0;
  if (ts - st.ts0 >= c.dumpWindowMin * 60_000) return 0;
  return null;
}

export function labelFromPath(st: LabelState, path: { ts: number; price: number }[], c: Config['risk']['model']): 0 | 1 | null {
  for (const p of path) { if (p.ts < st.ts0) continue; const l = labelStep(st, p.price, p.ts, c); if (l !== null) return l; }
  return null;
}

export class LabelTracker {
  private pending = new Map<number, { mint: string; st: LabelState }>();
  constructor(private c: Config['risk']['model'], private save: (id: number, dumped: 0 | 1, ts: number) => void) {}
  add(id: number, mint: string, price0: number, ts0: number) { this.pending.set(id, { mint, st: { price0, ts0 } }); }
  has(mint: string): boolean { for (const p of this.pending.values()) if (p.mint === mint) return true; return false; }
  size() { return this.pending.size; }
  onPrice(mint: string, price: number, ts: number) {
    for (const [id, p] of this.pending) {
      if (p.mint !== mint) continue;
      const l = labelStep(p.st, price, ts, this.c);
      if (l !== null) { this.pending.delete(id); this.save(id, l, ts); }
    }
  }
}
