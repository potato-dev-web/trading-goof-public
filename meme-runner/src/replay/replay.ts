import type { Config, PresetCfg } from '../config/index.js';
import type { Db } from '../state/db.js';
import { Engine, rowToDecision } from '../strategy/engine.js';
import type { BookEvent, Decision, Snap, StrategyId } from '../strategy/book.js';

export interface ReplayData { decisions: (Decision & { afterSnap: number })[]; snaps: (Snap & { id: number })[]; }
export interface Trade { strategy: StrategyId; mint: string; bucket: string; net: number; openTs: number; closeTs: number; decisionId: number; }

/** Load everything stored for [fromTs, toTs). Snapshots of the same window are read in insertion order (= live order). */
export function loadReplayData(db: Db, fromTs: number, toTs: number): ReplayData {
  const cands = db.d.prepare('SELECT * FROM candidates WHERE ts >= ? AND ts < ? ORDER BY id').all(fromTs, toTs) as any[];
  const decisions = cands.map((r) => ({ ...rowToDecision(r), afterSnap: r.after_snap as number }));
  const first = decisions.length ? Math.min(...decisions.map((d) => d.snap.ts)) : fromTs;
  const snaps = (db.d.prepare('SELECT id,mint,ts,v_sol,v_token,complete,fee_bps FROM snaps WHERE ts >= ? AND ts < ? ORDER BY id').all(Math.min(first, fromTs), toTs) as any[])
    .map((r) => ({ id: r.id as number, mint: r.mint as string, ts: r.ts as number, vSol: BigInt(r.v_sol), vToken: BigInt(r.v_token), complete: !!r.complete, ...(r.fee_bps != null ? { feeBps: r.fee_bps as number } : {}) }));
  return { decisions, snaps };
}

export interface ReplayOpts {
  strategies?: StrategyId[];                                         // default: all in cfg
  presetOverride?: Partial<Record<'low' | 'medium' | 'high', Partial<PresetCfg>>>;
  bucket?: 'low' | 'medium' | 'high';                                // only coins of this risk bucket
  bufferPct?: number;                                                // force the exit slippage buffer (fraction); default = stored one
  bareBreakEven?: boolean;                                           // shadow test: break-even stop at the bare entry price
}

/** Same Engine as live. A decision is fed right after the snapshot that was newest when it was made. */
export function replay(data: ReplayData, cfg: Config, o: ReplayOpts = {}): Trade[] {
  const c: Config = { ...cfg, strategies: o.strategies ?? cfg.strategies,
    presets: { low: { ...cfg.presets.low, ...o.presetOverride?.low }, medium: { ...cfg.presets.medium, ...o.presetOverride?.medium }, high: { ...cfg.presets.high, ...o.presetOverride?.high } } };
  const trades: Trade[] = [];
  const eng = new Engine(c, null, (e: BookEvent) => {
    if (e.type === 'closed') trades.push({ strategy: e.strategy, mint: e.mint, bucket: e.bucket, net: e.net, openTs: e.openTs, closeTs: e.closeTs, decisionId: e.d.id });
  }, { bareBreakEven: o.bareBreakEven });
  const ds = data.decisions.filter((d) => !o.bucket || (d.bucket === 'skip' ? 'high' : d.bucket) === o.bucket);
  let di = 0;
  const feed = (afterId: number) => {
    while (di < ds.length && ds[di].afterSnap <= afterId) { const d = ds[di++]; eng.decision(o.bufferPct === undefined ? d : { ...d, bufferPct: o.bufferPct }); }
  };
  for (const s of data.snaps) { feed(s.id - 1); eng.snapshot(s, false); }
  return trades;
}

export interface Stats { pnl: number; maxDrawdown: number; objective: number; n: number; winRate: number; median: number; }
export function stats(trades: { net: number; closeTs: number }[]): Stats {
  const t = [...trades].sort((a, b) => a.closeTs - b.closeTs);
  let cum = 0, peak = 0, dd = 0;
  for (const x of t) { cum += x.net; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  const nets = t.map((x) => x.net).sort((a, b) => a - b);
  const median = nets.length ? (nets.length % 2 ? nets[nets.length >> 1] : (nets[nets.length / 2 - 1] + nets[nets.length / 2]) / 2) : 0;
  return { pnl: cum, maxDrawdown: dd, objective: cum - 0.5 * dd, n: t.length, winRate: t.length ? t.filter((x) => x.net > 0).length / t.length : 0, median };
}
