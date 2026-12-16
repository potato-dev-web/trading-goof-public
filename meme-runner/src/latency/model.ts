import type { Config } from '../config/index.js';

/** feed = lag of coins read by the 1 s poller (what entries and exits really use); feedSlow = the 3 s watch list, for information only. */
export type Part = 'feed' | 'feedSlow' | 'decision' | 'rtt';

export function percentile(values: number[], p: number): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}

/** Rolling 24h latency store + worst-case delay model. */
export class LatencyModel {
  private data: Record<Part, { t: number; v: number }[]> = { feed: [], feedSlow: [], decision: [], rtt: [] };
  constructor(private cfg: Config['latency'], private now: () => number = Date.now) {}

  record(part: Part, ms: number) {
    this.data[part].push({ t: this.now(), v: ms });
    this.prune(part);
  }
  private prune(part: Part) {
    const cut = this.now() - 24 * 3600_000;
    const a = this.data[part];
    let i = 0;
    while (i < a.length && a[i].t < cut) i++;
    if (i) a.splice(0, i);
  }
  values(part: Part): number[] { this.prune(part); return this.data[part].map((x) => x.v); }

  /** p99 of the last 24h, or the pessimistic default when there is no data yet. */
  p99(part: Part): number {
    const v = this.values(part);
    if (!v.length) {
      const d = this.cfg.defaults;
      return part === 'feed' || part === 'feedSlow' ? d.feedMs : part === 'decision' ? d.decisionMs : d.rttMs;
    }
    return percentile(v, 99);
  }

  entryDelayMs(): number {
    const sum = this.p99('feed') + this.p99('decision') + this.p99('rtt') + this.cfg.landMsWorst;
    return Math.max(this.cfg.floorEntryMs, sum);
  }
  exitDelayMs(): number { return this.entryDelayMs(); }
  panicExitDelayMs(): number { return this.exitDelayMs() * this.cfg.panicMultiplier; }

  report() {
    const out: Record<string, { p50: number; p95: number; p99: number; max: number; n: number }> = {};
    for (const part of ['feed', 'feedSlow', 'decision', 'rtt'] as Part[]) {
      const v = this.values(part);
      out[part] = { p50: percentile(v, 50), p95: percentile(v, 95), p99: percentile(v, 99), max: v.length ? Math.max(...v) : NaN, n: v.length };
    }
    return { parts: out, entryDelayMs: this.entryDelayMs(), panicExitDelayMs: this.panicExitDelayMs() };
  }
}
