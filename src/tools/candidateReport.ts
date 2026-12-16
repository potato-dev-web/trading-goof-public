/**
 * Candidate report: reads the candidate recorder's sqlite file (strategy.momentum.recorder, default
 * data/candidates.db) and shows how the recorded coins did after they qualified, by kind, by whether the
 * REAL rules would have taken them, by the real rule that refused them, and for your own filters.
 *
 *   npm run candreport -- --db <candidates.db copy> [--since 2026-11-28T00:00] [--stop 25] [--hold 30]
 *                         [--filter "name=expr" ...] [--only "expr"] [--split 2026-12-01T00:00] [--csv out.csv]
 *
 * Per candidate (prices relative to the poll price at the moment it qualified):
 *   r10 / r30 / r60   price change at the first sample after 10 / 30 / 60 min (n/a when the window is not over)
 *   min30 / max30     lowest / highest change within 30 min; 2+ samples in a row with no pair = -100 (pulled)
 *   tail              min30 <= -50
 *   sim               ROUGH exit: sell at the first sample <= -stop (at that sample's price, often worse than
 *                     a real stop), else at `hold` min. 60 s samples, no fees: compare groups, not absolute PnL.
 * Filter expressions see: kind ('burst'|'main'), real (1 = real rules pass), rej (real rule, numbers as #),
 * score, age, mc, liq, liqMc, buys (buy share %), bsr, pace, tpm, ch5, ch15, h1, h6, pump (1/0), dex,
 * vrank (1 = highest 1 h volume in that poll; only rows recorded since 2026-11-29), vol1h, vol5m.
 * Kind 'vol' = a top-3 coin by 1 h volume that no relaxed rule took (e.g. --filter "top1=vrank==1 && h1>0").
 * Free indicators (rows since 2026-11-30): soc / web (social and website links), boost (active paid boosts), img,
 * bs1h / bs6h (buys / sells over 1 h / 6 h), tx1h, grads1h (pump.fun graduations in the last hour), hour (UTC).
 * Unknown values are NaN and compare false.
 *
 * Several --filter flags = several strategies scored on the same coins, ranked by sim avg. With --split, each
 * strategy is also scored on the rows BEFORE (in-sample) and FROM (held-out) that time: pick strategies on the
 * first part and believe only what still holds on the second (many filters tried = one looks good by luck).
 */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { compileFilter, type Trade } from './momentumReplay.js';

export interface CandRow {
  id: number;
  mint: string;
  symbol: string | null;
  kind: string;
  ts: number;
  price_sol: number;
  score: number | null;
  real_reject: string | null;
  f: string | null;
}
export interface PathRow {
  ts: number;
  price_sol: number | null;
  liq_usd: number | null;
}
export interface Outcome {
  r10: number;
  r30: number;
  r60: number;
  min30: number;
  max30: number;
  sim: number;
  /** Sim is final (stopped, or the hold window is over). */
  done: boolean;
}

const pct = (p: number, p0: number) => (p / p0 - 1) * 100;

export function outcome(c: { ts: number; price_sol: number }, path: PathRow[], stopPct = 25, holdMin = 30): Outcome {
  const p0 = c.price_sol;
  const after = (min: number) => path.find((x) => x.ts - c.ts >= min * 60_000 && x.price_sol != null);
  const at = (min: number) => {
    const x = after(min);
    return x ? pct(x.price_sol!, p0) : NaN;
  };
  let min30 = Infinity;
  let max30 = -Infinity;
  let gap = 0;
  for (const x of path) {
    if (x.ts - c.ts > 30 * 60_000) break;
    if (x.price_sol == null) {
      if (++gap >= 2) min30 = -100;
      continue;
    }
    gap = 0;
    const r = pct(x.price_sol, p0);
    min30 = Math.min(min30, r);
    max30 = Math.max(max30, r);
  }
  let sim = NaN;
  let done = false;
  gap = 0;
  for (const x of path) {
    if (x.ts - c.ts > holdMin * 60_000) break;
    if (x.price_sol == null) {
      if (++gap >= 2) {
        sim = -100;
        done = true;
        break;
      }
      continue;
    }
    gap = 0;
    const r = pct(x.price_sol, p0);
    if (r <= -stopPct) {
      sim = r;
      done = true;
      break;
    }
  }
  if (!done) {
    const h = at(holdMin);
    if (Number.isFinite(h)) {
      sim = h;
      done = true;
    }
  }
  return {
    r10: at(10),
    r30: at(30),
    r60: at(60),
    min30: Number.isFinite(min30) ? min30 : NaN,
    max30: Number.isFinite(max30) ? max30 : NaN,
    sim,
    done,
  };
}

/** Real rule text -> category (numbers become #). */
export const rejCategory = (r: string | null) => (r == null ? '(taken)' : r.replace(/[\d.,]+/g, '#').slice(0, 70));

export function candFeatures(c: CandRow): Record<string, number | string> {
  let m: Record<string, unknown> = {};
  try {
    m = c.f ? (JSON.parse(c.f) as Record<string, unknown>) : {};
  } catch {
    /* keep empty */
  }
  const n = (k: string) => (typeof m[k] === 'number' && Number.isFinite(m[k] as number) ? (m[k] as number) : NaN);
  const trades = n('buysM5') + n('sellsM5');
  const dex = String(m.dex ?? '');
  return {
    kind: c.kind,
    real: c.real_reject == null ? 1 : 0,
    rej: rejCategory(c.real_reject),
    score: c.score ?? NaN,
    age: n('ageMin'),
    mc: n('mcUsd'),
    liq: n('liqUsd'),
    liqMc: n('mcUsd') > 0 ? (n('liqUsd') / n('mcUsd')) * 100 : NaN,
    buys: trades > 0 ? (n('buysM5') / trades) * 100 : NaN,
    bsr: n('sellersM5') > 0 ? n('buyersM5') / n('sellersM5') : NaN,
    pace: n('volH1') > 0 ? (n('volM5') * 12) / n('volH1') : NaN,
    tpm: trades,
    ch5: n('m5'),
    ch15: n('m15'),
    h1: n('h1'),
    h6: n('h6'),
    pump: dex.startsWith('pump') || c.mint.endsWith('pump') ? 1 : 0,
    dex,
    vrank: n('volRank'),
    vol1h: n('volH1'),
    vol5m: n('volM5'),
    // Free indicators (rows since 2026-11-30): NaN on older rows.
    soc: n('socials'),
    web: n('websites'),
    boost: n('boosts'),
    img: n('hasImage'),
    bs1h: n('sellsH1') > 0 ? n('buysH1') / n('sellsH1') : NaN,
    bs6h: n('sellsH6') > 0 ? n('buysH6') / n('sellsH6') : NaN,
    tx1h: n('buysH1') + n('sellsH1'),
    grads1h: n('grads1h'),
    hour: new Date(c.ts).getUTCHours(),
  };
}

export interface Rec {
  c: CandRow;
  o: Outcome;
  f: Record<string, number | string>;
}

const median = (xs: number[]) => {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return NaN;
  const i = Math.floor(s.length / 2);
  return s.length % 2 ? s[i]! : (s[i - 1]! + s[i]!) / 2;
};
const mean = (xs: number[]) => {
  const s = xs.filter(Number.isFinite);
  return s.length ? s.reduce((a, b) => a + b, 0) / s.length : NaN;
};

export function summary(rs: Rec[]) {
  const done = rs.filter((r) => r.o.done);
  const known = rs.filter((r) => Number.isFinite(r.o.min30));
  return {
    n: rs.length,
    done: done.length,
    tails: known.filter((r) => r.o.min30 <= -50).length,
    known: known.length,
    simAvg: mean(done.map((r) => r.o.sim)),
    simWin: done.length ? (done.filter((r) => r.o.sim > 0).length / done.length) * 100 : NaN,
    r30med: median(rs.map((r) => r.o.r30)),
    up25: known.length ? (known.filter((r) => r.o.max30 >= 25).length / known.length) * 100 : NaN,
  };
}

const fx = (v: number, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : 'n/a');
export function line(label: string, rs: Rec[]): string {
  const s = summary(rs);
  return (
    `${label.padEnd(44)} n ${String(s.n).padStart(4)}  tails ${String(s.tails).padStart(3)}/${String(s.known).padEnd(4)}` +
    ` sim avg ${fx(s.simAvg).padStart(6)}% win ${fx(s.simWin, 0).padStart(3)}% (${s.done} done)  r30 med ${fx(s.r30med).padStart(6)}%  max30>=25% ${fx(s.up25, 0)}%`
  );
}

export function load(dbPath: string, since = 0, stopPct = 25, holdMin = 30): Rec[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const cands = db.prepare('SELECT id, mint, symbol, kind, ts, price_sol, score, real_reject, f FROM cand WHERE ts >= ? ORDER BY ts').all(since) as unknown as CandRow[];
    const q = db.prepare('SELECT ts, price_sol, liq_usd FROM cand_path WHERE cand_id = ? ORDER BY ts');
    return cands.map((c) => {
      const path = q.all(c.id) as unknown as PathRow[];
      return { c, o: outcome(c, path, stopPct, holdMin), f: candFeatures(c) };
    });
  } finally {
    db.close();
  }
}

/**
 * Strategies side by side, ranked by sim avg (on the in-sample part when split is a time). Held-out columns
 * show the same strategy on rows from `split` on; a strategy that only shines in-sample is probably luck.
 */
export function strategyTable(strategies: { name: string; kept: Rec[] }[], split = NaN): string {
  const hasSplit = Number.isFinite(split);
  const part = (rs: Rec[], held: boolean) => (hasSplit ? rs.filter((r) => (r.c.ts >= split) === held) : rs);
  const cell = (rs: Rec[]) => {
    const s = summary(rs);
    return `n ${String(s.n).padStart(4)} sim ${fx(s.simAvg).padStart(6)}% win ${fx(s.simWin, 0).padStart(3)}% tails ${String(s.tails).padStart(3)}`;
  };
  const rows = strategies
    .map((x) => ({ ...x, key: summary(part(x.kept, false)).simAvg }))
    .sort((a, b) => (Number.isFinite(b.key) ? b.key : -Infinity) - (Number.isFinite(a.key) ? a.key : -Infinity));
  const head = hasSplit
    ? `strategies ranked by in-sample sim avg (in-sample = before ${new Date(split).toISOString()}, held-out = from then on):`
    : 'strategies ranked by sim avg (no --split: everything is in-sample, expect the top one to be partly luck):';
  const out = [head];
  for (const r of rows) {
    out.push(`  ${r.name.slice(0, 30).padEnd(30)} ${hasSplit ? 'in: ' : ''}${cell(part(r.kept, false))}${hasSplit ? `  |  held-out: ${cell(part(r.kept, true))}` : ''}`);
  }
  return out.join('\n');
}

const asTrade = (r: Rec): Trade => ({ mint: r.c.mint, opened: r.c.ts, pnlSol: 0, pnlPct: 0, reason: '', f: r.f });

function main() {
  const a = process.argv.slice(2);
  const get = (k: string) => {
    const i = a.indexOf(k);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const all = (k: string) => a.flatMap((x, i) => (x === k && a[i + 1] ? [a[i + 1]!] : []));
  const dbPath = get('--db');
  if (!dbPath) {
    console.error('usage: npm run candreport -- --db <candidates.db> [--since iso] [--stop 25] [--hold 30] [--filter "name=expr"] [--only "expr"] [--csv f]');
    process.exit(1);
  }
  const since = get('--since') ? Date.parse(get('--since')!) : 0;
  const stop = Number(get('--stop') ?? 25);
  const hold = Number(get('--hold') ?? 30);
  let rs = load(dbPath, since, stop, hold);
  const only = get('--only');
  if (only) rs = rs.filter((r) => compileFilter(only)(asTrade(r)));
  console.log(`candidates: ${rs.length}${since ? ` since ${new Date(since).toISOString()}` : ''}; sim = stop ${stop}% at the sample price, else ${hold} min (rough)`);
  console.log(line('all', rs));
  for (const kind of ['burst', 'main', 'vol']) {
    const k = rs.filter((r) => r.f.kind === kind);
    if (!k.length) continue;
    console.log(line(`${kind}: real rules take it`, k.filter((r) => r.f.real === 1)));
    console.log(line(`${kind}: real rules skip it`, k.filter((r) => r.f.real === 0)));
  }
  console.log('\nby real rule that skips it (top 12):');
  const by = new Map<string, Rec[]>();
  for (const r of rs) by.set(`${r.f.kind} ${r.f.rej}`, [...(by.get(`${r.f.kind} ${r.f.rej}`) ?? []), r]);
  for (const [k, v] of [...by.entries()].sort((x, y) => y[1].length - x[1].length).slice(0, 12)) console.log(line(k.slice(0, 44), v));
  if (rs.some((r) => /liq>mc/.test(String(r.f.rej)))) {
    console.log(
      '\nNOTE: "liq>mc" rows use DexScreener prices that are NOT tradable: a Jupiter check on 11-28 found 13 of 14 such\n' +
        'pump coins unsellable (round trip -100% or no route; control coins -0.6..-4%). Their sim/win numbers are fake; keep the filter.',
    );
  }
  const filters = all('--filter');
  if (filters.length) console.log('\nfilters (kept / dropped):');
  const strategies: { name: string; kept: Rec[] }[] = [];
  for (const spec of filters) {
    const eq = spec.indexOf('=');
    const named = eq > 0 && spec[eq + 1] !== '=' && /^\w+$/.test(spec.slice(0, eq));
    const name = named ? spec.slice(0, eq) : spec;
    const keep = compileFilter(named ? spec.slice(eq + 1) : spec);
    const kept = rs.filter((r) => keep(asTrade(r)));
    strategies.push({ name, kept });
    console.log(line(`${name.slice(0, 36)}: kept`, kept));
    console.log(line(`${name.slice(0, 36)}: dropped`, rs.filter((r) => !kept.includes(r))));
  }
  const split = get('--split') ? Date.parse(get('--split')!) : NaN;
  if (strategies.length > 1 || Number.isFinite(split)) console.log(`\n${strategyTable(strategies, split)}`);
  const csv = get('--csv');
  if (csv) {
    const keys = Object.keys(rs[0]?.f ?? {});
    const q = (v: unknown) => (typeof v === 'string' ? `"${v.replace(/"/g, '""')}"` : Number.isFinite(v as number) ? String(v) : '');
    const rows = rs.map((r) =>
      [new Date(r.c.ts).toISOString(), r.c.mint, q(r.c.symbol ?? ''), ...keys.map((k) => q(r.f[k])), ...(['r10', 'r30', 'r60', 'min30', 'max30', 'sim'] as const).map((k) => q(r.o[k]))].join(','),
    );
    fs.writeFileSync(csv, ['ts,mint,symbol,' + keys.join(',') + ',r10,r30,r60,min30,max30,sim', ...rows].join('\n'));
    console.log(`\nwrote ${rows.length} rows to ${csv}`);
  }
}

if (process.argv[1] && /candidateReport\.[tj]s$/.test(process.argv[1])) main();
