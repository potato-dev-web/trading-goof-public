import type { Db } from '../state/db.js';

export interface PnlSummary { trades: number; wins: number; losses: number; missed: number; pnl: number; pnlZeroDelay: number; best: number; worst: number; }

/** Summary of closed positions since `sinceMs`, with real-delay vs zero-delay PnL (the cost of delay). */
export function pnlSince(db: Db, sinceMs: number, strategy?: string): PnlSummary {
  const rows = db.d.prepare("SELECT pnl_sol, pnl_zero_delay_sol FROM positions WHERE status='CLOSED' AND close_ts >= ?" + (strategy ? ' AND strategy = ?' : '')).all(...(strategy ? [sinceMs, strategy] : [sinceMs])) as { pnl_sol: number; pnl_zero_delay_sol: number | null }[];
  const missed = (db.d.prepare("SELECT COUNT(*) c FROM decisions WHERE kind='missed' AND ts >= ?").get(sinceMs) as any).c as number;
  const pnl = rows.reduce((a, r) => a + r.pnl_sol, 0);
  return { trades: rows.length, wins: rows.filter((r) => r.pnl_sol > 0).length, losses: rows.filter((r) => r.pnl_sol <= 0).length, missed,
    pnl, pnlZeroDelay: rows.reduce((a, r) => a + (r.pnl_zero_delay_sol ?? r.pnl_sol), 0),
    best: rows.length ? Math.max(...rows.map((r) => r.pnl_sol)) : 0, worst: rows.length ? Math.min(...rows.map((r) => r.pnl_sol)) : 0 };
}

export function rejectionCounts(db: Db, sinceMs: number): Record<string, number> {
  const rows = db.d.prepare("SELECT reason FROM decisions WHERE kind='reject' AND ts >= ?").all(sinceMs) as { reason: string }[];
  const out: Record<string, number> = {};
  for (const r of rows) for (const part of r.reason.split('; ')) { const k = part.replace(/[\d.]+%?/g, '#').slice(0, 40); out[k] = (out[k] || 0) + 1; }
  return out;
}

export function formatReport(title: string, s: PnlSummary, rej: Record<string, number>, lat: { entryDelayMs: number; parts: Record<string, { p50: number; p95: number; p99: number; max: number; n: number }> }): string {
  const f = (n: number) => (Number.isFinite(n) ? Math.round(n) : '-');
  const rejLine = Object.entries(rej).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k}: ${v}`).join('; ') || 'none';
  const latLine = Object.entries(lat.parts).map(([k, p]) => `${k} p50/p95/p99/max ${f(p.p50)}/${f(p.p95)}/${f(p.p99)}/${f(p.max)}ms (n=${p.n})`).join(' | ');
  return [`*${title}*`,
    `trades ${s.trades} (wins ${s.wins}, losses ${s.losses}), missed orders ${s.missed}`,
    `PnL with real delay ${s.pnl.toFixed(4)} SOL vs zero-delay ${s.pnlZeroDelay.toFixed(4)} SOL (delay costs ${(s.pnlZeroDelay - s.pnl).toFixed(4)} SOL)`,
    `best ${s.best.toFixed(4)}, worst ${s.worst.toFixed(4)}`, `kill-filter rejections: ${rejLine}`, `latency: ${latLine}; delay in use ${f(lat.entryDelayMs)}ms`].join('\n');
}

/** Hour and minute in Europe/Warsaw, for the 09:00 daily report. */
export function warsawHM(d: Date): { h: number; m: number } {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
  return { h: Number(p.find((x) => x.type === 'hour')!.value) % 24, m: Number(p.find((x) => x.type === 'minute')!.value) };
}

export interface Row { strategy: string; bucket: string; trades: number; wins: number; winRate: number; avgWin: number; avgLoss: number; pnl: number; }

/** PnL, win rate, average win / loss and trade count per strategy and per risk bucket. */
export function strategyBreakdown(db: Db, sinceMs: number): Row[] {
  const rows = db.d.prepare("SELECT strategy, COALESCE(json_extract(json,'$.bucket'),'-') AS bucket, pnl_sol FROM positions WHERE status='CLOSED' AND close_ts >= ?").all(sinceMs) as { strategy: string; bucket: string; pnl_sol: number }[];
  const g = new Map<string, number[]>();
  for (const r of rows) { const k = r.strategy + '|' + r.bucket; (g.get(k) ?? g.set(k, []).get(k)!).push(r.pnl_sol); }
  const out: Row[] = [];
  for (const [k, v] of g) {
    const [strategy, bucket] = k.split('|'); const w = v.filter((x) => x > 0), l = v.filter((x) => x <= 0);
    out.push({ strategy, bucket, trades: v.length, wins: w.length, winRate: w.length / v.length, avgWin: w.length ? w.reduce((a, b) => a + b, 0) / w.length : 0,
      avgLoss: l.length ? l.reduce((a, b) => a + b, 0) / l.length : 0, pnl: v.reduce((a, b) => a + b, 0) });
  }
  return out.sort((a, b) => a.strategy.localeCompare(b.strategy) || a.bucket.localeCompare(b.bucket));
}

/** Coins skipped as too risky (distinct coins, not one per strategy). */
export function skippedRisky(db: Db, sinceMs: number): number {
  return (db.d.prepare("SELECT COUNT(DISTINCT mint) c FROM decisions WHERE kind='reject' AND reason LIKE 'REJECTED: risk_too_high%' AND ts >= ?").get(sinceMs) as any).c as number;
}

/** p75 of real exit slippage (fraction) over the last 7 days; default until there are enough samples; clamped to [min,max] %. */
export function exitSlipBuffer(db: Db, now: number, c: { defaultPct: number; minPct: number; maxPct: number; minSamples: number }): { pct: number; n: number; p75: number | null } {
  const v = (db.d.prepare("SELECT slip FROM exit_fills WHERE ts >= ? AND strategy != 'zero_delay' ORDER BY slip").all(now - 7 * 86400_000) as { slip: number }[]).map((r) => r.slip);
  if (v.length < c.minSamples) return { pct: c.defaultPct / 100, n: v.length, p75: null };
  const p75 = v[Math.min(v.length - 1, Math.ceil(0.75 * v.length) - 1)];
  return { pct: Math.min(c.maxPct, Math.max(c.minPct, p75 * 100)) / 100, n: v.length, p75 };
}

export function formatStrategyReport(title: string, rows: Row[], skipped: number, buffer: { pct: number; n: number }): string {
  const line = (r: Row) => `${r.strategy} / ${r.bucket}: ${r.trades} trades, win ${(r.winRate * 100).toFixed(0)}%, avg win ${r.avgWin.toFixed(4)}, avg loss ${r.avgLoss.toFixed(4)}, PnL ${r.pnl.toFixed(4)} SOL`;
  const tot = new Map<string, number>(); for (const r of rows) tot.set(r.strategy, (tot.get(r.strategy) ?? 0) + r.pnl);
  const totals = [...tot.entries()].map(([k, v]) => `${k} ${v.toFixed(4)}`).join(' | ') || 'no closed trades';
  return [`*${title}*`, `PnL per strategy (SOL): ${totals}`, ...rows.map(line), `skipped as too risky: ${skipped}`,
    `exit slippage buffer in use: ${(buffer.pct * 100).toFixed(1)}% (${buffer.n} fills measured in 7d)`].join('\n');
}

/** 0 = Sunday ... 6 = Saturday, in Europe/Warsaw. */
export function warsawDow(d: Date): number {
  const w = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Warsaw', weekday: 'short' }).format(d);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(w);
}
