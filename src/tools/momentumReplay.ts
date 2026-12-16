/**
 * Momentum replay: tests ENTRY filters on the trades the momentum paper bot actually made, in seconds instead of
 * days of paper trading. Read-only; runs on this PC.
 *
 * Inputs
 *   --db <file>       copy of data/momentum.db (closed_positions + trades)
 *   --log <file>      grep of bot.log: `grep -E "momentum: signal|RUGCHECK|SELLPROBE|CHECKTIME|holder watch .*baseline|TRADE \[momentum" bot.log`
 *   --candles <dir>   GeckoTerminal 1-minute candle cache (pools_*, meta_*, ohlcv_* files); --fetch fills in missing coins
 *   --since <iso>     only trades opened at or after this time (e.g. 2026-11-24T15:21:47Z, the pump.fun-only fixes)
 *   --filter "name=expr"  (repeatable) a JS expression over the trade's features; true = the trade would be taken.
 *                     Features: kind ('main'|'burst'), score, age (min, burst signals only), mc, liq, liqMc (liq/mc),
 *                     buys (%), bsr (buyers/sellers), pace (vol pace x), tpm (trades/5m), ch5, ch15, ch6h (%), turnover,
 *                     top10, top1, creator, funded (rug check %), probe (sell-probe round trip %), checkMs, dev, top5
 *                     (holder baseline %), and from the candles before the buy: run5, run15 (%), offHigh15 (% under the
 *                     15-min high), wick (last minute's high/low range %), volx (last 5 min volume / the 10 before).
 *                     Missing values are NaN, so a comparison with them is false: write `!(age < 15)` to keep unknowns.
 *   --only "expr"     restrict every table to the trades matching this expression (e.g. "kind=='burst' && age<15")
 *   --csv <file>      write one row per trade with every feature
 *   --fetch           fetch candles for coins missing from the cache (GeckoTerminal, ~3.5 s per call)
 *
 *   npx tsx src/tools/momentumReplay.ts --db mom.db --log momfeat.log --candles gt --since 2026-11-24T15:21:47Z \
 *     --filter "burst15=kind=='main' || age>=15" --filter "probe2=!(probe < -2)"
 *
 * Reading it. Kept trades keep their REAL results; a filter only removes trades, so it cannot invent winners. That is
 * why it is trustworthy for entry filters and says nothing about coins the bot never bought (that needs the
 * recorder). Exit rules are not simulated: 1-minute candles are too coarse next to the 4 s tape. With ~7 tail trades
 * since the fixes, any rule found here is a hypothesis: the "halves" columns show whether it held in both the first and
 * the second half of the period; confirm it on the next trades before trusting it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const FEE = 0.000205;
const RENT = 0.00203928;
const TAIL_PCT = -50;

export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface LogInfo {
  signals: { ts: number; short: string; kind: 'main' | 'burst'; f: Record<string, number> }[];
  checks: { ts: number; short: string; f: Record<string, number> }[];
}

export const shortMint = (m: string) => `${m.slice(0, 4)}..${m.slice(-4)}`;

const num = (s: string | undefined) => (s === undefined ? NaN : Number(s));

/** Score features from a `momentum: signal` line. */
export function parseSignal(line: string): LogInfo['signals'][number] | null {
  const m = /^(\S+)\s+\w+\s+momentum: signal (\S+) .*? score (\d+): (.*)$/.exec(line);
  if (!m) return null;
  const body = m[4]!;
  const g = (re: RegExp) => num(re.exec(body)?.[1]);
  const f: Record<string, number> = {
    score: Number(m[3]),
    buys: g(/buys (\d+)%/),
    bsr: g(/buyers\/sellers ([\d.]+)/),
    pace: g(/vol pace ([\d.]+)x/),
    tpm: g(/(\d+) trades\/5m/),
    ch5: g(/(?:^|, )5m (-?[\d.]+)%/),
    ch15: g(/15m (-?[\d.]+)%/),
    ch6h: g(/6h (-?[\d.]+)%/),
    turnover: g(/turnover ([\d.]+)x/),
    age: g(/age (\d+) min/),
    mc: g(/mc \$(\d+)/),
    liq: g(/liq \$(\d+)/),
  };
  return { ts: Date.parse(m[1]!), short: m[2]!, kind: body.startsWith('burst:') ? 'burst' : 'main', f };
}

/** Rug check, sell probe, check timing and holder baseline lines. */
export function parseCheck(line: string): LogInfo['checks'][number] | null {
  const ts = Date.parse(line.slice(0, 24));
  let m = /RUGCHECK (\S+) \S+: top10 ([\d.]+)%, top1 ([\d.]+)%, creator ([\d.?]+)%?(?:, creator-funded ([\d.?]+)%?)?/.exec(line);
  if (m) return { ts, short: m[1]!, f: { top10: num(m[2]), top1: num(m[3]), creator: num(m[4]), funded: num(m[5]) } };
  m = /SELLPROBE (\S+): .*round trip (-?[\d.]+)%/.exec(line);
  if (m) return { ts, short: m[1]!.replace(/:$/, ''), f: { probe: num(m[2]) } };
  m = /CHECKTIME (\S+): (\d+) ms/.exec(line);
  if (m) return { ts, short: m[1]!.replace(/:$/, ''), f: { checkMs: num(m[2]) } };
  m = /holder watch (\S+): baseline dev ([\d.]+)%, top5 ([\d.]+)\//.exec(line);
  if (m) return { ts, short: m[1]!.replace(/:$/, ''), f: { dev: num(m[2]), top5: num(m[3]) } };
  return null;
}

export function parseLog(text: string): LogInfo {
  const out: LogInfo = { signals: [], checks: [] };
  for (const l of text.split('\n')) {
    const s = parseSignal(l);
    if (s) {
      out.signals.push(s);
      continue;
    }
    const c = parseCheck(l);
    if (c) out.checks.push(c);
  }
  return out;
}

/** Features from the 1-minute candles BEFORE the buy minute (the buy minute itself is still forming at the fill). */
export function candleFeatures(cs: Candle[], buyTs: number, fill: number): Record<string, number> {
  const minute = Math.floor(buyTs / 60_000) * 60_000;
  const before = cs.filter((x) => x.t < minute);
  const last = before.at(-1);
  const at = (n: number) => before.find((x) => x.t === minute - n * 60_000);
  const nan = { run5: NaN, run15: NaN, offHigh15: NaN, wick: NaN, volx: NaN };
  if (!last || minute - last.t > 5 * 60_000) return nan;
  const ref5 = at(5) ?? at(6) ?? at(4);
  const ref15 = at(15) ?? at(14) ?? at(16);
  const w15 = before.filter((x) => x.t >= minute - 15 * 60_000);
  const v5 = before.filter((x) => x.t >= minute - 5 * 60_000).reduce((a, x) => a + x.v, 0);
  const v10 = before.filter((x) => x.t < minute - 5 * 60_000 && x.t >= minute - 15 * 60_000).reduce((a, x) => a + x.v, 0);
  return {
    run5: ref5 ? (last.c / ref5.o - 1) * 100 : NaN,
    run15: ref15 ? (last.c / ref15.o - 1) * 100 : NaN,
    offHigh15: w15.length ? (fill / Math.max(...w15.map((x) => x.h)) - 1) * 100 : NaN,
    wick: last.l > 0 ? (last.h / last.l - 1) * 100 : NaN,
    volx: v10 > 0 ? v5 / 5 / (v10 / 10) : NaN,
  };
}

export interface Trade {
  mint: string;
  opened: number;
  pnlSol: number;
  pnlPct: number;
  reason: string;
  f: Record<string, number | string>;
}

export const isTail = (t: Trade) => t.pnlPct <= TAIL_PCT;

export function stats(ts: Trade[]) {
  const sol = ts.reduce((a, t) => a + t.pnlSol, 0);
  return {
    n: ts.length,
    sol,
    per: ts.length ? sol / ts.length : NaN,
    win: ts.length ? (ts.filter((t) => t.pnlSol > 0).length / ts.length) * 100 : NaN,
    tails: ts.filter(isTail).length,
  };
}

export function compileFilter(expr: string): (t: Trade) => boolean {
  // eslint-disable-next-line no-new-func
  const fn = new Function('f', `with (f) { return (${expr}); }`) as (f: Record<string, unknown>) => unknown;
  return (t) => Boolean(fn({ ...t.f, NaN }));
}

// ---------- loading ----------

function loadCandles(dir: string) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const metas = files
    .filter((f) => f.startsWith('meta_'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as { mint: string; pool: string; dex?: string });
  const cache = new Map<string, Candle[]>();
  const candles = (pool: string) => {
    let arr = cache.get(pool);
    if (arr) return arr;
    const out = new Map<number, Candle>();
    for (const f of files.filter((f) => f.startsWith(`ohlcv_${pool}_`))) {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      for (const r of j?.data?.attributes?.ohlcv_list ?? []) out.set(r[0] * 1000, { t: r[0] * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] });
    }
    arr = [...out.values()].sort((a, b) => a.t - b.t);
    cache.set(pool, arr);
    return arr;
  };
  return { metas, candles };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fill the candle cache for coins it lacks: top 2 SOL-quoted pools, 1-minute candles from open-20 min to close+60 min. */
async function fetchMissing(dir: string, closed: { mint: string; opened_ts: number; closed_ts: number }[]) {
  fs.mkdirSync(dir, { recursive: true });
  const G = 'https://api.geckoterminal.com/api/v2/networks/solana';
  const WSOL = 'So11111111111111111111111111111111111111112';
  let calls = 0;
  let r429 = 0;
  const get = async (url: string): Promise<any> => {
    for (let attempt = 1; attempt <= 6; attempt++) {
      await sleep(3500);
      calls++;
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (res.status === 429) {
        r429++;
        await sleep(30_000 * attempt);
        continue;
      }
      if (!res.ok) return null;
      return res.json();
    }
    return null;
  };
  const have = new Set(fs.readdirSync(dir).filter((f) => f.startsWith('pools_')).map((f) => f.slice(6, -5)));
  const byMint = new Map<string, { from: number; to: number }[]>();
  for (const c of closed) (byMint.get(c.mint) ?? byMint.set(c.mint, []).get(c.mint)!).push({ from: c.opened_ts - 20 * 60_000, to: c.closed_ts + 60 * 60_000 });
  const todo = [...byMint.keys()].filter((m) => !have.has(m));
  console.log(`fetch: ${todo.length} coins missing from the cache`);
  for (const mint of todo) {
    const pools = await get(`${G}/tokens/${mint}/pools?page=1`);
    fs.writeFileSync(path.join(dir, `pools_${mint}.json`), JSON.stringify(pools ?? {}));
    const list = ((pools?.data ?? []) as any[])
      .filter((p) => p?.relationships?.base_token?.data?.id === `solana_${mint}` && p?.relationships?.quote_token?.data?.id === `solana_${WSOL}`)
      .slice(0, 2);
    for (const p of list) {
      const pool = p.attributes.address as string;
      fs.writeFileSync(path.join(dir, `meta_${mint}_${pool}.json`), JSON.stringify({ mint, pool, dex: p?.relationships?.dex?.data?.id }));
      for (const w of byMint.get(mint)!) {
        const before = Math.floor(w.to / 1000);
        const limit = Math.min(1000, Math.ceil((w.to - w.from) / 60_000) + 1);
        const j = await get(`${G}/pools/${pool}/ohlcv/minute?aggregate=1&before_timestamp=${before}&limit=${limit}&currency=token&token=base`);
        if (j) fs.writeFileSync(path.join(dir, `ohlcv_${pool}_${before}.json`), JSON.stringify(j));
      }
    }
  }
  console.log(`fetch: done, ${calls} calls, ${r429} rate-limited`);
}

export function buildTrades(dbPath: string, logText: string, candleDir: string, since = 0): { trades: Trade[]; fidelity: number[] } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const closed = db
    .prepare(`SELECT mint, source_wallet, opened_ts, closed_ts, pnl_sol, pnl_pct FROM closed_positions WHERE opened_ts >= ? ORDER BY opened_ts`)
    .all(since) as { mint: string; source_wallet: string; opened_ts: number; closed_ts: number; pnl_sol: number; pnl_pct: number }[];
  const rows = db
    .prepare(`SELECT ts, mint, side, sol_amount, token_amount, reason FROM trades WHERE status = 'filled' AND ts >= ? ORDER BY ts`)
    .all(since - 60_000) as { ts: number; mint: string; side: string; sol_amount: number; token_amount: number; reason: string | null }[];
  db.close();
  const log = parseLog(logText);
  const { metas, candles } = loadCandles(candleDir);
  const trades: Trade[] = [];
  const fidelity: number[] = [];
  for (const c of closed) {
    const buys = rows.filter((t) => t.mint === c.mint && t.side === 'buy' && t.ts >= c.opened_ts - 10_000 && t.ts <= c.closed_ts);
    const sells = rows.filter((t) => t.mint === c.mint && t.side === 'sell' && t.ts >= c.opened_ts && t.ts <= c.closed_ts + 5_000);
    const buyTs = buys[0]?.ts ?? c.opened_ts;
    const tok = buys.reduce((a, t) => a + t.token_amount, 0);
    const fill = tok > 0 ? buys.reduce((a, t, i) => a + t.sol_amount - FEE - (i === 0 ? RENT : 0), 0) / tok : NaN;
    const sh = shortMint(c.mint);
    const sig = log.signals.filter((s) => s.short === sh && s.ts <= buyTs && s.ts >= buyTs - 120_000).at(-1);
    const f: Record<string, number | string> = {
      kind: c.source_wallet.endsWith('burst') ? 'burst' : sig?.kind ?? 'main',
      ...(sig?.f ?? {}),
    };
    if (typeof f.mc === 'number' && typeof f.liq === 'number' && f.mc > 0) f.liqMc = f.liq / f.mc;
    for (const k of log.checks.filter((x) => x.short === sh && x.ts >= buyTs - 60_000 && x.ts <= buyTs + 120_000)) Object.assign(f, k.f);
    let best: { cs: Candle[]; dist: number } | null = null;
    for (const m of metas.filter((m) => m.mint === c.mint)) {
      const cs = candles(m.pool);
      const at = cs.find((x) => x.t <= buyTs && buyTs < x.t + 60_000);
      if (!at || !(fill > 0)) continue;
      const dist = fill < at.l ? at.l / fill - 1 : fill > at.h ? fill / at.h - 1 : 0;
      if (!best || dist < best.dist) best = { cs, dist };
    }
    if (best) {
      Object.assign(f, candleFeatures(best.cs, buyTs, fill));
      const sellTs = sells.at(-1)?.ts ?? c.closed_ts;
      const a = best.cs.find((x) => x.t <= buyTs && buyTs < x.t + 60_000);
      const b = best.cs.find((x) => x.t <= sellTs && sellTs < x.t + 60_000);
      if (a && b) fidelity.push((b.c / a.c - 1) * 100 - c.pnl_pct);
    }
    for (const k of ['score', 'age', 'mc', 'liq', 'liqMc', 'buys', 'bsr', 'pace', 'tpm', 'ch5', 'ch15', 'ch6h', 'turnover', 'top10', 'top1', 'creator', 'funded', 'probe', 'checkMs', 'dev', 'top5', 'run5', 'run15', 'offHigh15', 'wick', 'volx']) {
      if (typeof f[k] !== 'number') f[k] = NaN;
    }
    trades.push({ mint: c.mint, opened: c.opened_ts, pnlSol: c.pnl_sol, pnlPct: c.pnl_pct, reason: String(sells.at(-1)?.reason ?? ''), f });
  }
  return { trades, fidelity };
}

// ---------- report ----------

const fx = (x: number | undefined, d = 1) => (x !== undefined && Number.isFinite(x) ? x.toFixed(d) : 'n/a');
const line = (label: string, s: ReturnType<typeof stats>) =>
  `${label.padEnd(26)} n ${String(s.n).padStart(3)}  sol ${fx(s.sol, 4).padStart(8)}  per trade ${fx(s.per, 4).padStart(8)}  win ${fx(s.win, 0).padStart(3)}%  tails ${s.tails}`;

export function featureTable(trades: Trade[], keys: string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const known = trades.filter((t) => Number.isFinite(t.f[k] as number)).sort((a, b) => (a.f[k] as number) - (b.f[k] as number));
    if (known.length < 9) continue;
    const parts = [known.slice(0, Math.floor(known.length / 3)), known.slice(Math.floor(known.length / 3), Math.floor((2 * known.length) / 3)), known.slice(Math.floor((2 * known.length) / 3))];
    const cells = parts.map((p) => {
      const s = stats(p);
      return `${fx(p[0]!.f[k] as number, 1)}..${fx(p.at(-1)!.f[k] as number, 1)}: n ${s.n} ${fx(s.per, 4)}/tr t${s.tails}`;
    });
    out.push(`  ${k.padEnd(10)} ${String(known.length).padStart(3)} known | ${cells.join(' | ')}`);
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const opt = (k: string) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const filters = args.flatMap((a, i) => (a === '--filter' ? [args[i + 1]!] : []));
  const dbPath = opt('--db');
  const logPath = opt('--log');
  const candleDir = opt('--candles') ?? 'gt';
  if (!dbPath || !logPath) {
    console.error('usage: momentumReplay --db <momentum.db copy> --log <feature log> [--candles dir] [--since iso] [--filter "name=expr"]... [--csv file] [--fetch]');
    process.exit(2);
  }
  const since = opt('--since') ? Date.parse(opt('--since')!) : 0;
  const run = async () => {
    if (args.includes('--fetch')) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      const closed = db.prepare(`SELECT mint, opened_ts, closed_ts FROM closed_positions WHERE opened_ts >= ?`).all(since) as { mint: string; opened_ts: number; closed_ts: number }[];
      db.close();
      await fetchMissing(candleDir, closed);
    }
    const built = buildTrades(dbPath, fs.readFileSync(logPath, 'utf8'), candleDir, since);
    const only = opt('--only');
    const trades = only ? built.trades.filter(compileFilter(only)) : built.trades;
    const fidelity = built.fidelity;
    if (only) console.log(`only: ${only}`);
    const sorted = [...fidelity].sort((a, b) => a - b);
    const q = (p: number) => sorted[Math.floor(p * (sorted.length - 1))] ?? NaN;
    console.log(`trades ${trades.length} since ${since ? new Date(since).toISOString() : 'start'}; with candles ${fidelity.length}; with a signal line ${trades.filter((t) => Number.isFinite(t.f.score as number)).length}`);
    console.log(`candle check: candle PnL minus real, points p10/p50/p90 ${fx(q(0.1))}/${fx(q(0.5))}/${fx(q(0.9))}, within 5 points ${fidelity.filter((e) => Math.abs(e) <= 5).length}/${fidelity.length}`);
    console.log('\n' + line('ALL', stats(trades)));
    for (const k of ['main', 'burst']) console.log(line(`  ${k}`, stats(trades.filter((t) => t.f.kind === k))));
    console.log('\nFeature thirds (range: n, SOL per trade, tails t):');
    for (const l of featureTable(trades, ['score', 'age', 'mc', 'liq', 'liqMc', 'buys', 'bsr', 'pace', 'tpm', 'ch5', 'ch15', 'top10', 'top1', 'funded', 'probe', 'checkMs', 'run5', 'run15', 'offHigh15', 'wick', 'volx'])) console.log(l);
    console.log('\nTail trades (<= -50%):');
    for (const t of trades.filter(isTail)) {
      const f = t.f as Record<string, number>;
      console.log(`  ${shortMint(t.mint)} ${new Date(t.opened).toISOString().slice(5, 16)} ${String(t.f.kind).padEnd(5)} ${fx(t.pnlPct, 0)}% | score ${fx(f.score, 0)} age ${fx(f.age, 0)} mc ${fx((f.mc ?? NaN) / 1000, 0)}K liq ${fx((f.liq ?? NaN) / 1000, 0)}K buys ${fx(f.buys, 0)} bsr ${fx(f.bsr)} pace ${fx(f.pace)} | top10 ${fx(f.top10)} top1 ${fx(f.top1)} probe ${fx(f.probe)} | run5 ${fx(f.run5, 0)} run15 ${fx(f.run15, 0)} offHigh15 ${fx(f.offHigh15, 0)} wick ${fx(f.wick, 0)} volx ${fx(f.volx)}`);
    }
    if (filters.length) {
      const half = trades[Math.floor(trades.length / 2)]?.opened ?? 0;
      console.log(`\nFilters (kept trades keep their real results; halves split at ${new Date(half).toISOString().slice(5, 16)}):`);
      for (const spec of filters) {
        const eq = spec.indexOf('=');
        const name = eq > 0 && spec[eq + 1] !== '=' && /^\w+$/.test(spec.slice(0, eq)) ? spec.slice(0, eq) : spec;
        const expr = name === spec ? spec : spec.slice(eq + 1);
        const keep = compileFilter(expr);
        const kept = trades.filter(keep);
        const drop = trades.filter((t) => !keep(t));
        const h1 = stats(kept.filter((t) => t.opened < half));
        const h2 = stats(kept.filter((t) => t.opened >= half));
        const a1 = stats(trades.filter((t) => t.opened < half));
        const a2 = stats(trades.filter((t) => t.opened >= half));
        console.log(`  [${name}] ${expr}`);
        console.log('    ' + line('kept', stats(kept)));
        console.log('    ' + line('dropped', stats(drop)));
        console.log(`    halves, per trade kept vs all: 1st ${fx(h1.per, 4)} vs ${fx(a1.per, 4)} (tails ${h1.tails}/${a1.tails}), 2nd ${fx(h2.per, 4)} vs ${fx(a2.per, 4)} (tails ${h2.tails}/${a2.tails})`);
      }
    }
    const csv = opt('--csv');
    if (csv) {
      const keys = Object.keys(trades[0]?.f ?? {});
      const rowsOut = [['mint', 'opened', 'pnlSol', 'pnlPct', 'reason', ...keys].join(',')];
      for (const t of trades) rowsOut.push([t.mint, new Date(t.opened).toISOString(), t.pnlSol, t.pnlPct.toFixed(2), `"${t.reason.replace(/["\n]/g, "'")}"`, ...keys.map((k) => t.f[k])].join(','));
      fs.writeFileSync(csv, rowsOut.join('\n'));
      console.log(`\nwrote ${csv}`);
    }
  };
  run().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

if (process.argv[1] && /momentumReplay\.[tj]s$/.test(process.argv[1])) main();
