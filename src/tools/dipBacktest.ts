import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Dip / spike backtest on majors (SOL, BTC, ETH), 1-minute Binance candles, no key needed.
 *
 * LONG rule:  close is >= D% below the highest high of the last W minutes -> buy at the next open.
 * SHORT rule: close is >= D% above the lowest low of the last W minutes -> short at the next open.
 * Exit: take-profit TP% (limit), stop S% (or liquidation at the leverage), or max hold H hours.
 * One position per symbol and side at a time; after an exit, wait W minutes before the next entry.
 * If TP and stop/liquidation fall in the same 1-minute candle, the bad one is assumed (pessimistic).
 *
 *   npm run dipbt -- --fetch [--from 2023-01-01] [--symbols SOLUSDT,BTCUSDT,ETHUSDT]
 *   npm run dipbt -- [--tp 5] [--split 0.67] [--top 25] [--csv out.csv]
 */

const args = process.argv.slice(2);
const opt = (name: string, def: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1]! : def;
};
const has = (name: string) => args.includes(`--${name}`);

const SYMBOLS = opt('symbols', 'SOLUSDT,BTCUSDT,ETHUSDT').split(',');
const FROM = opt('from', '2023-01-01');
const DIR = opt('dir', 'data/klines');
const TP = Number(opt('tp', '5')) / 100;
const SPLIT = Number(opt('split', '0.67'));
const TOP = Number(opt('top', '25'));
const MIN_TRADES = Number(opt('min-trades', '20'));
const RISK = Number(opt('risk', '10')) / 100; // margin per trade as a share of balance, for the equity column
const MMR = 0.005; // maintenance margin: liquidation at a price move of 1/lev - 0.5%

const pad = (n: number) => String(n).padStart(2, '0');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- download ----------

async function getJson(url: string): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (res.status === 429 || res.status === 418 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return await res.json();
    } catch (e) {
      if (attempt >= 6) throw e;
      await sleep(2000 * attempt);
    }
  }
}

async function fetchMonth(sym: string, y: number, m: number): Promise<void> {
  const file = join(DIR, `${sym}-1m-${y}-${pad(m)}.csv`);
  const start = Date.UTC(y, m - 1, 1);
  const end = Date.UTC(y, m, 1);
  const complete = end <= Date.now() - 120_000;
  if (complete && existsSync(file)) return;
  if (complete) {
    // A finished month: Binance's ready-made monthly zip is one request instead of ~45.
    const z = await fetchMonthZip(sym, y, m);
    if (z !== null) {
      writeFileSync(file, z.join('\n'));
      console.log(`${sym} ${y}-${pad(m)}: ${z.length} candles (zip)`);
      return;
    }
  }
  const rows: string[] = [];
  let from = start;
  while (from < end) {
    const url = `https://api.binance.com/api/v3/klines?symbol=${sym}&interval=1m&limit=1000&startTime=${from}&endTime=${end - 1}`;
    const batch = (await getJson(url)) as unknown[][];
    if (!batch.length) break;
    for (const k of batch) rows.push(`${k[0]},${k[1]},${k[2]},${k[3]},${k[4]}`);
    from = Number(batch[batch.length - 1]![0]) + 60_000;
    if (batch.length < 1000) break;
    await sleep(120);
  }
  writeFileSync(file + (complete ? '' : '.partial'), rows.join('\n'));
  console.log(`${sym} ${y}-${pad(m)}: ${rows.length} candles${complete ? '' : ' (month not over)'}`);
}

/** Rows "t,o,h,l,c" from data.binance.vision, [] if the coin was not listed that month, null on other failures. */
async function fetchMonthZip(sym: string, y: number, m: number): Promise<string[] | null> {
  const name = `${sym}-1m-${y}-${pad(m)}`;
  const url = `https://data.binance.vision/data/spot/monthly/klines/${sym}/1m/${name}.zip`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (res.status === 404) return [];
    if (!res.ok) return null;
    const tmp = join(DIR, `.tmp-${name}`);
    mkdirSync(tmp, { recursive: true });
    const zip = join(tmp, 'k.zip');
    writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    const { execFileSync } = await import('node:child_process');
    if (process.platform === 'win32') execFileSync('C:\\Windows\\System32\\tar.exe', ['-xf', zip, '-C', tmp]);
    else execFileSync('unzip', ['-o', '-q', zip, '-d', tmp]);
    const csv = readFileSync(join(tmp, `${name}.csv`), 'utf8');
    const { rmSync } = await import('node:fs');
    rmSync(tmp, { recursive: true, force: true });
    const out: string[] = [];
    for (const line of csv.split('\n')) {
      const p = line.split(',');
      if (p.length < 5 || !/^\d/.test(p[0]!)) continue; // header or blank
      let t = Number(p[0]);
      if (t > 1e14) t = Math.floor(t / 1000); // 2025+ files are in microseconds
      out.push(`${t},${p[1]},${p[2]},${p[3]},${p[4]}`);
    }
    return out;
  } catch {
    return null;
  }
}

async function download(): Promise<void> {
  mkdirSync(DIR, { recursive: true });
  const [fy, fm] = FROM.split('-').map(Number) as [number, number];
  const now = new Date();
  const jobs: [string, number, number][] = [];
  for (const sym of SYMBOLS) {
    for (let y = fy, m = fm; y < now.getUTCFullYear() || (y === now.getUTCFullYear() && m <= now.getUTCMonth() + 1); m === 12 ? (y++, (m = 1)) : m++) {
      jobs.push([sym, y, m]);
    }
  }
  const workers = Number(opt('workers', '8'));
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < jobs.length) {
        const [sym, y, m] = jobs[next++]!;
        await fetchMonth(sym, y, m);
      }
    }),
  );
}

// ---------- load ----------

interface Bars {
  sym: string;
  t: Float64Array;
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
}

function load(sym: string): Bars {
  const files = readdirSync(DIR)
    .filter((f) => f.startsWith(`${sym}-1m-`) && (f.endsWith('.csv') || f.endsWith('.csv.partial')))
    .filter((f, _i, all) => !f.endsWith('.partial') || !all.includes(f.slice(0, -'.partial'.length)))
    .sort();
  const lines: string[] = [];
  for (const f of files) {
    const txt = readFileSync(join(DIR, f), 'utf8');
    if (txt) lines.push(...txt.split('\n'));
  }
  const n = lines.length;
  const b: Bars = { sym, t: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n) };
  for (let i = 0; i < n; i++) {
    const p = lines[i]!.split(',');
    b.t[i] = Number(p[0]);
    b.o[i] = Number(p[1]);
    b.h[i] = Number(p[2]);
    b.l[i] = Number(p[3]);
    b.c[i] = Number(p[4]);
  }
  return b;
}

// ---------- signals ----------

type Side = 'long' | 'short';

/** Bars whose close is D% below the W-minute high (long) or D% above the W-minute low (short). */
function signalBars(b: Bars, side: Side, W: number, D: number): Int32Array {
  const n = b.t.length;
  const out: number[] = [];
  const dq = new Int32Array(n);
  let head = 0;
  let tail = 0;
  const src = side === 'long' ? b.h : b.l;
  for (let i = 0; i < n; i++) {
    const v = src[i]!;
    if (side === 'long') while (tail > head && src[dq[tail - 1]!]! <= v) tail--;
    else while (tail > head && src[dq[tail - 1]!]! >= v) tail--;
    dq[tail++] = i;
    const tMin = b.t[i]! - (W - 1) * 60_000;
    while (b.t[dq[head]!]! < tMin) head++;
    const ext = src[dq[head]!]!;
    const c = b.c[i]!;
    if (side === 'long' ? c <= ext * (1 - D) : c >= ext * (1 + D)) out.push(i);
  }
  return Int32Array.from(out);
}

/** Falling-knife filter: drop long signals where the close is already more than X below the 24 h high
 *  (short: more than X above the 24 h low). X <= 0 = off. */
function knifeFilter(b: Bars, sig: Int32Array, side: Side, X: number): Int32Array {
  if (X <= 0 || !sig.length) return sig;
  const day = signalBars(b, side, 1440, X); // bars already X past the 24 h extreme
  const bad = new Set(day);
  return sig.filter((i) => !bad.has(i));
}

// ---------- simulation ----------

interface Trade {
  t: number;
  move: number; // price move in our favour, after slippage (fraction)
  hours: number;
  reason: 'tp' | 'stop' | 'liq' | 'time';
}

interface PathParams {
  side: Side;
  W: number;
  stop: number; // fraction, Infinity = none
  holdH: number;
  lev: number;
  slip: number; // fraction per taker fill
}

let ambiguous = 0;

function runPath(b: Bars, sig: Int32Array, p: PathParams): Trade[] {
  const n = b.t.length;
  const dir = p.side === 'long' ? 1 : -1;
  const liqMove = p.lev > 1 ? 1 / p.lev - MMR : Infinity;
  const adv = Math.min(p.stop, liqMove);
  const isLiq = liqMove <= p.stop;
  const trades: Trade[] = [];
  let nextFree = 0;
  for (const s of sig) {
    if (s < nextFree) continue;
    const e = s + 1;
    if (e >= n) break;
    const entry = b.o[e]! * (1 + dir * p.slip);
    const tpPx = entry * (1 + dir * TP);
    const advPx = entry * (1 - dir * adv);
    const lastT = b.t[e]! + p.holdH * 3_600_000;
    let j = e;
    let exitPx = NaN;
    let reason: Trade['reason'] = 'time';
    for (; j < n; j++) {
      if (b.t[j]! >= lastT) {
        j--;
        exitPx = b.c[j]! * (1 - dir * p.slip);
        reason = 'time';
        break;
      }
      const o = b.o[j]!;
      const hiFav = dir === 1 ? b.h[j]! >= tpPx : b.l[j]! <= tpPx;
      const hitAdv = adv !== Infinity && (dir === 1 ? b.l[j]! <= advPx : b.h[j]! >= advPx);
      if (hitAdv) {
        if (hiFav) ambiguous++;
        const gap = dir === 1 ? Math.min(o, advPx) : Math.max(o, advPx);
        exitPx = gap * (1 - dir * p.slip);
        reason = isLiq ? 'liq' : 'stop';
        break;
      }
      if (hiFav) {
        exitPx = dir === 1 ? Math.max(o, tpPx) : Math.min(o, tpPx);
        reason = 'tp';
        break;
      }
    }
    if (j >= n) {
      j = n - 1;
      exitPx = b.c[j]! * (1 - dir * p.slip);
      reason = 'time';
    }
    trades.push({ t: b.t[e]!, move: dir * (exitPx / entry - 1), hours: (b.t[j]! - b.t[e]! + 60_000) / 3_600_000, reason });
    nextFree = j + 1 + p.W;
  }
  return trades;
}

interface FeeSet {
  name: string;
  feePct: number; // per side, % of position
  borrowPctH: number; // % of position per hour
  slipPct: number;
  longOnly?: boolean;
  maxLev?: number;
}

const FEES: FeeSet[] = [
  { name: 'jup', feePct: 0.06, borrowPctH: 0.01, slipPct: 0.03 },
  { name: 'hl', feePct: 0.045, borrowPctH: 0, slipPct: 0.02 },
  { name: 'spot', feePct: 0.1, borrowPctH: 0, slipPct: 0.02, longOnly: true, maxLev: 1 },
];

/** PnL of one trade in % of the margin put up. */
function pnlPct(tr: Trade, lev: number, f: FeeSet): number {
  if (tr.reason === 'liq') return -100;
  const v = lev * (tr.move * 100 - 2 * f.feePct - f.borrowPctH * tr.hours);
  return Math.max(-100, v);
}

interface Stats {
  n: number;
  win: number;
  avg: number;
  sum: number;
  worst: number;
  pf: number;
  eq: number; // % growth if each trade puts RISK of the balance up as margin, compounding
  liq: number;
}

function stats(pnls: number[], reasons: Trade['reason'][]): Stats {
  let w = 0, s = 0, gw = 0, gl = 0, worst = 0, eq = 1, liq = 0;
  for (let i = 0; i < pnls.length; i++) {
    const v = pnls[i]!;
    s += v;
    if (v > 0) (w++, (gw += v));
    else gl -= v;
    if (v < worst) worst = v;
    eq *= 1 + (RISK * v) / 100;
    if (reasons[i] === 'liq') liq++;
  }
  const n = pnls.length;
  return { n, win: n ? w / n : 0, avg: n ? s / n : 0, sum: s, worst, pf: gl ? gw / gl : gw ? 99 : 0, eq: (eq - 1) * 100, liq };
}

// ---------- main ----------

async function main(): Promise<void> {
  if (has('fetch')) {
    await download();
    return;
  }
  const bars = SYMBOLS.map(load).filter((b) => b.t.length > 0);
  if (!bars.length) throw new Error(`no candles in ${DIR}; run with --fetch first`);
  const t0 = Math.min(...bars.map((b) => b.t[0]!));
  const t1 = Math.max(...bars.map((b) => b.t[b.t.length - 1]!));
  const splitTs = t0 + (t1 - t0) * SPLIT;
  const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
  console.log(`candles: ${bars.map((b) => `${b.sym} ${b.t.length}`).join(', ')}`);
  console.log(`period ${day(t0)} -> ${day(t1)}; fitting half before ${day(splitTs)}, held-out half after. TP ${TP * 100}%\n`);

  const Ws = (opt('w', '15,30,60,120,240,1440')).split(',').map(Number);
  const Ds = (opt('d', '2,3,4,5,6,8,10,15')).split(',').map(Number);
  const stops = (opt('stops', 'none,2,3,5,8')).split(',').map((s) => (s === 'none' ? Infinity : Number(s) / 100));
  const holds = (opt('holds', '6,24,72')).split(',').map(Number);
  const levs = (opt('levs', '1,3,5,10')).split(',').map(Number);
  const sides: Side[] = ['long', 'short'];

  interface Row {
    side: Side;
    W: number;
    D: number;
    stop: number;
    holdH: number;
    lev: number;
    fee: string;
    is: Stats;
    oos: Stats;
    perSymOos: string;
    symsPosOos: number;
  }
  const rows: Row[] = [];
  const t = Date.now();
  for (const side of sides) {
    for (const W of Ws) {
      for (const D of Ds) {
        const knife = Number(opt('knife', '0')) / 100;
        const sigs = bars.map((b) => knifeFilter(b, signalBars(b, side, W, D / 100), side, knife));
        for (const stop of stops) {
          for (const holdH of holds) {
            for (const lev of levs) {
              // path depends only on slippage among the fee params; use one per fee set
              for (const f of FEES) {
                if (f.longOnly && side === 'short') continue;
                if (f.maxLev !== undefined && lev > f.maxLev) continue;
                const p: PathParams = { side, W, stop, holdH, lev, slip: f.slipPct / 100 };
                const all: { t: number; v: number; r: Trade['reason']; sym: string }[] = [];
                bars.forEach((b, k) => {
                  for (const tr of runPath(b, sigs[k]!, p)) all.push({ t: tr.t, v: pnlPct(tr, lev, f), r: tr.reason, sym: b.sym });
                });
                all.sort((a, b) => a.t - b.t);
                if (has('list')) {
                  bars.forEach((b, k) => {
                    for (const tr of runPath(b, sigs[k]!, p)) {
                      console.log(`${new Date(tr.t).toISOString().slice(0, 16)} ${b.sym} ${side} ${f.name} ${lev}x move ${(tr.move * 100).toFixed(2)}% ${tr.hours.toFixed(2)}h ${tr.reason} pnl ${pnlPct(tr, lev, f).toFixed(1)}% of margin`);
                    }
                  });
                }
                const isT = all.filter((x) => x.t < splitTs);
                const ooT = all.filter((x) => x.t >= splitTs);
                const per = bars.map((b) => {
                  const xs = ooT.filter((x) => x.sym === b.sym);
                  return { sym: b.sym, st: stats(xs.map((x) => x.v), xs.map((x) => x.r)) };
                });
                rows.push({
                  side, W, D, stop, holdH, lev, fee: f.name,
                  is: stats(isT.map((x) => x.v), isT.map((x) => x.r)),
                  oos: stats(ooT.map((x) => x.v), ooT.map((x) => x.r)),
                  perSymOos: per.map((x) => `${x.sym.replace('USDT', '')} ${x.st.n}/${x.st.avg >= 0 ? '+' : ''}${x.st.avg.toFixed(1)}`).join(' '),
                  symsPosOos: per.filter((x) => x.st.n > 0 && x.st.avg > 0).length,
                });
              }
            }
          }
        }
      }
    }
  }
  console.log(`${rows.length} configs in ${((Date.now() - t) / 1000).toFixed(0)} s; same-candle TP+stop cases (taken as stop): ${ambiguous}\n`);

  const fmt = (r: Row) => {
    const st = r.stop === Infinity ? 'none' : `${(r.stop * 100).toFixed(0)}%`;
    const s = (x: Stats) =>
      `${String(x.n).padStart(4)} ${(x.win * 100).toFixed(0).padStart(3)}% ${(x.avg >= 0 ? '+' : '') + x.avg.toFixed(1).padStart(5)} PF ${x.pf.toFixed(2).padStart(5)} worst ${x.worst.toFixed(0).padStart(4)} eq ${(x.eq >= 0 ? '+' : '') + x.eq.toFixed(0)}% liq ${x.liq}`;
    return `${r.side.padEnd(5)} W${String(r.W).padEnd(4)} D${String(r.D).padEnd(3)} stop ${st.padEnd(4)} hold ${String(r.holdH).padEnd(2)}h ${String(r.lev).padStart(2)}x ${r.fee.padEnd(4)} | IS ${s(r.is)} | OOS ${s(r.oos)} | ${r.perSymOos}`;
  };
  const header = 'side  window dip  stop     hold   lev fee  | fitting half: trades win avg%margin PF equity liq | held-out half: same | held-out per coin trades/avg%';
  for (const side of sides) {
    for (const fee of FEES.map((f) => f.name)) {
      const pick = rows
        .filter((r) => r.side === side && r.fee === fee && r.is.n >= MIN_TRADES)
        .sort((a, b) => b.is.avg - a.is.avg)
        .slice(0, TOP);
      if (!pick.length) continue;
      console.log(`=== ${side.toUpperCase()} / fees ${fee}: top ${pick.length} by fitting-half avg (>= ${MIN_TRADES} trades), then how they did held-out ===`);
      console.log(header);
      for (const r of pick) console.log(fmt(r));
      const held = pick.filter((r) => r.oos.n > 0);
      const pos = held.filter((r) => r.oos.avg > 0).length;
      console.log(`held-out: ${pos} of ${held.length} still positive\n`);
    }
  }
  // share of all configs positive, as a base rate
  for (const side of sides) {
    for (const f of FEES) {
      const rs = rows.filter((r) => r.side === side && r.fee === f.name && r.is.n >= MIN_TRADES && r.oos.n >= 10);
      if (!rs.length) continue;
      const both = rs.filter((r) => r.is.avg > 0 && r.oos.avg > 0).length;
      const isPos = rs.filter((r) => r.is.avg > 0).length;
      console.log(`${side} ${f.name}: ${rs.length} configs, ${isPos} positive in fitting half, ${both} positive in both halves`);
    }
  }

  const csv = opt('csv', '');
  if (csv) {
    const head = 'side,W,D,stop,holdH,lev,fee,is_n,is_win,is_avg,is_pf,is_eq,is_liq,oos_n,oos_win,oos_avg,oos_pf,oos_eq,oos_liq,syms_pos_oos';
    const lines = rows.map((r) =>
      [r.side, r.W, r.D, r.stop === Infinity ? 'none' : r.stop * 100, r.holdH, r.lev, r.fee,
        r.is.n, r.is.win.toFixed(3), r.is.avg.toFixed(2), r.is.pf.toFixed(2), r.is.eq.toFixed(1), r.is.liq,
        r.oos.n, r.oos.win.toFixed(3), r.oos.avg.toFixed(2), r.oos.pf.toFixed(2), r.oos.eq.toFixed(1), r.oos.liq, r.symsPosOos].join(','),
    );
    writeFileSync(csv, [head, ...lines].join('\n'));
    console.log(`\nall ${rows.length} configs written to ${csv}`);
  }
}

await main();
