import type { Config } from '../config/index.js';
import type { Db } from '../state/db.js';
import { loadReplayData } from './replay.js';
import { optimizeBucket, compareBuffers, type Suggestion } from './optimizer.js';
import { exitSlipBuffer } from '../report/daily.js';

const f = (n: number) => n.toFixed(4);
const pp = (p: Suggestion['params']) => `tp1 ${(p.tp1Fraction * 100).toFixed(0)}%@${p.tp1X}x, trail ${p.trailPct}%, stop k ${p.stopK}, time stop ${p.timeStopMin}m`;

/** Sunday job: walk-forward optimizer per preset + buffer test. NEVER applies anything: suggestions wait for /bot presets apply <id>. */
export async function runWeekly(db: Db, cfg: Config, now: number): Promise<string> {
  const data = loadReplayData(db, now - 36 * 86_400_000, now);
  const tag = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
  const lines: string[] = ['*Weekly preset report (replay, walk-forward)*'];
  const saved: Record<string, Suggestion> = {};
  for (const b of ['low', 'medium', 'high'] as const) {
    const r = await optimizeBucket(data, cfg, b, now, tag);
    if (!r.suggestion) { lines.push(`${b}: ${r.status}: ${r.why}`); continue; }
    const s = r.suggestion;
    lines.push(`${b}: ${r.status === 'suggest' ? 'SUGGEST' : 'keep current'} (${r.why})`,
      `   current ${pp(s.current)} -> test PnL ${f(s.currentTest.pnl)}, DD ${f(s.currentTest.maxDrawdown)}`,
      `   pick    ${pp(s.params)} -> test PnL ${f(s.test.pnl)}, DD ${f(s.test.maxDrawdown)}, ${s.test.n} trades, win ${(s.test.winRate * 100).toFixed(0)}%, median ${f(s.test.median)}, beat current in ${s.foldsWon}/${s.foldsUsed} folds`);
    if (r.status === 'suggest') { saved[s.id] = s; lines.push(`   apply with: /bot presets apply ${s.id}`); }
  }
  db.kvSet('preset_suggestions', JSON.stringify(saved));
  const p75 = exitSlipBuffer(db, now, cfg.beBuffer);
  const buf = await compareBuffers(loadReplayData(db, now - 14 * 86_400_000, now), cfg, p75.pct);
  lines.push('break-even stop test (last 14 days, presets strategy):', ...buf.map((x) => `   ${x.label}: PnL ${f(x.pnl)} SOL over ${x.n} trades`));
  const best = [...buf].sort((a, b) => b.pnl - a.pnl)[0];
  if (best && buf.some((x) => x.n > 0)) lines.push(`   best: ${best.label}`);
  return lines.join('\n');
}
