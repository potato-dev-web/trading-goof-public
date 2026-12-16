/**
 * What-if report: reads the bot log's `whatif ...` lines and shows, per refusal reason, how the refused
 * coins did 10 and 30 minutes later.
 *
 *   npm run whatif -- /opt/trading-goof-momentum/bot.log [--since 2026-11-25T12:00]
 *
 * Reading it: a filter is GOOD when the coins it refused mostly fell (negative average, many under -30%)
 * and TOO STRICT when they mostly rose (positive average, many over +20%). The numbers are raw coin
 * moves, not our trade results: our own exits would have captured only part of a rise.
 */
import fs from 'node:fs';

const LINE = /^(\S+)\s+\w+\s+whatif (\S+) (.*?) \[(.*?)\] (\d+)m: (n\/a|[-+][\d.]+)%?/;

export interface WhatIfRow {
  ts: string;
  mint: string;
  category: string;
  min: number;
  pct: number | null;
}

export function parseWhatIf(text: string, since = ''): WhatIfRow[] {
  const out: WhatIfRow[] = [];
  for (const l of text.split('\n')) {
    const m = LINE.exec(l);
    if (!m || m[1]! < since) continue;
    out.push({ ts: m[1]!, mint: m[2]!, category: m[4]!, min: Number(m[5]), pct: m[6] === 'n/a' ? null : Number(m[6]) });
  }
  return out;
}

export function summarize(rows: WhatIfRow[]) {
  const by = new Map<string, WhatIfRow[]>();
  for (const r of rows) {
    const k = `${r.category} @${r.min}m`;
    (by.get(k) ?? by.set(k, []).get(k)!).push(r);
  }
  return [...by.entries()]
    .map(([k, a]) => {
      const v = a.filter((r) => r.pct != null).map((r) => r.pct!).sort((x, y) => x - y);
      const avg = v.length ? v.reduce((s, x) => s + x, 0) / v.length : NaN;
      return {
        key: k,
        n: a.length,
        read: v.length,
        avg,
        median: v.length ? v[Math.floor(v.length / 2)]! : NaN,
        up: v.filter((x) => x > 0).length,
        big: v.filter((x) => x >= 20).length,
        crash: v.filter((x) => x <= -30).length,
      };
    })
    .sort((x, y) => y.n - x.n);
}

if (process.argv[1]?.includes('whatifReport')) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: npm run whatif -- <bot.log> [--since 2026-11-25T12:00]');
    process.exit(1);
  }
  const si = process.argv.indexOf('--since');
  const rows = parseWhatIf(fs.readFileSync(file, 'utf8'), si > 0 ? process.argv[si + 1] : '');
  const f = (x: number) => (Number.isNaN(x) ? '   n/a' : `${x >= 0 ? '+' : ''}${x.toFixed(1)}%`.padStart(7));
  console.log(`${rows.length} what-if readings\n`);
  console.log('reason @horizon'.padEnd(66), ' n  read    avg  median   up  >=+20  <=-30');
  for (const s of summarize(rows)) {
    console.log(s.key.padEnd(66), String(s.n).padStart(3), String(s.read).padStart(5), f(s.avg), f(s.median), String(s.up).padStart(4), String(s.big).padStart(5), String(s.crash).padStart(6));
  }
}
