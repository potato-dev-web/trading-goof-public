/**
 * Scoreboard: one line per closed live position with the numbers that decide the goal
 * (GOALS_AND_PROBLEMS_2026-11-23.md, section 1), plus daily and per-wallet summaries.
 *
 * Read-only. Joins the bot DB (closed_positions, trades, target_swaps) with the journal's
 * `cost <mint> buy|sell:` and `timing ...` lines, matched by short mint and time.
 *
 *   entry gap  = our swap price per token / target's price - 1      (+ = we paid more)
 *   exit gap   = 1 - our swap price per token / target's price      (+ = we got less; mirrored sells only)
 *   delay      = target block time to our fill, from `timing BUY|SELL ... total` (block time is whole seconds: +-1 s)
 *
 * On the VM:
 *   sudo journalctl -u trading-goof --no-pager | grep -E ' (cost|timing|drawdown) ' > /tmp/sb-journal.txt
 *   sudo -u goof /opt/trading-goof/node_modules/.bin/tsx scoreboard.ts --db /opt/trading-goof/data/live.db \
 *     --journal /tmp/sb-journal.txt [--since 2026-11-22] [--trades]
 */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const shortMint = (addr: string) => `${addr.slice(0, 4)}..${addr.slice(-4)}`;

export type JournalEvent =
  | { kind: 'costBuy'; ts: number; mint: string; swapSol: number; paidSol: number }
  | { kind: 'costSell'; ts: number; mint: string; swapSol: number; receivedSol: number }
  | { kind: 'timingBuy'; ts: number; mint: string; detect: number | null; queue: number; total: number | null }
  | { kind: 'timingSell'; ts: number; mint: string; detect: number | null; queue: number; total: number | null }
  | { kind: 'execBuy'; ts: number; mint: string; order: number; execute: number }
  | { kind: 'execSell'; ts: number; mint: string; balance: number; order: number; execute: number }
  | { kind: 'drawdown'; ts: number; mint: string; worst: number; best: number };

const num = (s: string | undefined) => (s === undefined || s === '?' ? null : Number(s));

/** Parse one journal line (the bot's own ISO timestamp is used, not journald's). Unknown lines give null. */
export function parseJournalLine(line: string): JournalEvent | null {
  const head = line.match(/(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (?:INFO|WARN|TRADE)\s+(.*)$/);
  if (!head) return null;
  const ts = Date.parse(head[1]!);
  const body = head[2]!;
  let m: RegExpMatchArray | null;
  if ((m = body.match(/^cost (\S+) buy: swap ([\d.]+) SOL, wallet paid ([\d.]+) SOL/))) {
    return { kind: 'costBuy', ts, mint: m[1]!, swapSol: Number(m[2]), paidSol: Number(m[3]) };
  }
  if ((m = body.match(/^cost (\S+) sell: swap returned ([\d.]+) SOL, wallet received ([\d.]+) SOL/))) {
    return { kind: 'costSell', ts, mint: m[1]!, swapSol: Number(m[2]), receivedSol: Number(m[3]) };
  }
  if ((m = body.match(/^timing (BUY|SELL) (\S+): detect (\S+) fetch \S+ queue (-?\d+) check \S+ (?:order|sell) \S+ total (\S+)/))) {
    const rest = { ts, mint: m[2]!, detect: num(m[3]), queue: Number(m[4]), total: num(m[5]) };
    return m[1] === 'BUY' ? { kind: 'timingBuy', ...rest } : { kind: 'timingSell', ...rest };
  }
  if ((m = body.match(/^timing exec BUY (\S+): order (\d+) execute (\d+)/))) {
    return { kind: 'execBuy', ts, mint: m[1]!, order: Number(m[2]), execute: Number(m[3]) };
  }
  if ((m = body.match(/^timing exec SELL (\S+): balance (\d+) order (\d+) execute (\d+)/))) {
    return { kind: 'execSell', ts, mint: m[1]!, balance: Number(m[2]), order: Number(m[3]), execute: Number(m[4]) };
  }
  if ((m = body.match(/^drawdown (\S+): worst ([+-][\d.]+)% at [\d.]+ min, best ([+-][\d.]+)%/))) {
    return { kind: 'drawdown', ts, mint: m[1]!, worst: Number(m[2]), best: Number(m[3]) };
  }
  return null;
}

/** Index of events by kind + short mint, for nearest-in-time lookups. */
export class JournalIndex {
  private by = new Map<string, JournalEvent[]>();
  constructor(events: JournalEvent[]) {
    for (const e of events) {
      const k = `${e.kind}|${e.mint}`;
      const list = this.by.get(k) ?? [];
      list.push(e);
      this.by.set(k, list);
    }
  }
  /** Closest event of this kind for the mint within maxMs of ts, used at most once. */
  take<K extends JournalEvent['kind']>(kind: K, mint: string, ts: number, maxMs = 15_000): Extract<JournalEvent, { kind: K }> | null {
    const list = this.by.get(`${kind}|${shortMint(mint)}`);
    if (!list) return null;
    let best = -1;
    let bestD = Infinity;
    list.forEach((e, i) => {
      const d = Math.abs(e.ts - ts);
      if (d <= maxMs && d < bestD) {
        best = i;
        bestD = d;
      }
    });
    if (best < 0) return null;
    const [e] = list.splice(best, 1);
    return (e ?? null) as Extract<JournalEvent, { kind: K }> | null;
  }
}

export interface TradeRow {
  ts: number;
  mint: string;
  side: string;
  token_amount: number | null;
  target_signature: string;
  reason: string | null;
  target_price: number | null;
}

export interface ClosedRow {
  mint: string;
  source_wallet: string;
  opened_ts: number;
  closed_ts: number;
  cost_sol: number;
  pnl_sol: number;
  pnl_pct: number;
}

export interface Score {
  closedTs: number;
  wallet: string;
  mint: string;
  holdMin: number;
  costSol: number;
  pnlSol: number;
  pnlPct: number;
  entryGapPct: number | null;
  exitGapPct: number | null;
  buyDelayMs: number | null;
  sellDelayMs: number | null;
  buyExecMs: number | null;
  sellExecMs: number | null;
  /** Worst / best price vs entry seen by the monitor (from the `drawdown` line; logged since 2026-11-23). */
  worstPct: number | null;
  bestPct: number | null;
  exit: string;
}

/** Token-weighted mean of (value, weight) pairs, null if none. */
function wmean(pairs: [number, number][]): number | null {
  const w = pairs.reduce((s, [, x]) => s + x, 0);
  return w > 0 ? pairs.reduce((s, [v, x]) => s + v * x, 0) / w : null;
}

/** Short label for why the position closed. */
export function exitLabel(sells: TradeRow[]): string {
  const own = sells.find((s) => s.target_signature.startsWith('exit:'));
  if (own) {
    const r = own.target_signature.slice(5).toLowerCase();
    if (r.startsWith('dip:')) return r.slice(4).split(/[ (:]/)[0]!; // dip-buy exits: low-stop, tp1, retrace, trail, time-stop, holder-watch
    if (r.includes('stop')) return 'stop-loss';
    if (r.includes('take')) return 'take-profit';
    if (r.includes('hold 1') || r.startsWith('max hold')) return 'max-hold';
    if (r.startsWith('target moved/sold')) return 'target-moved';
    if (r.startsWith('target no longer holds')) return 'target-gone';
    return 'own:' + r.split(/[ (:]/)[0];
  }
  if (sells.some((s) => (s.reason ?? '').startsWith('closed manually'))) return 'manual';
  return sells.length ? 'copy' : 'no-sell-row';
}

export function scorePosition(c: ClosedRow, trades: TradeRow[], j: JournalIndex): Score {
  const buys = trades.filter((t) => t.side === 'buy');
  const sells = trades.filter((t) => t.side === 'sell');
  const entry: [number, number][] = [];
  let buyDelay: number | null = null;
  let buyExec: number | null = null;
  for (const b of buys) {
    const cost = j.take('costBuy', b.mint, b.ts);
    const tm = j.take('timingBuy', b.mint, b.ts);
    const ex = j.take('execBuy', b.mint, b.ts);
    if (buyDelay === null && tm?.total != null) buyDelay = tm.total;
    if (buyExec === null && ex) buyExec = ex.order + ex.execute;
    if (cost && b.token_amount && b.target_price) {
      entry.push([((cost.swapSol / b.token_amount) / b.target_price - 1) * 100, b.token_amount]);
    }
  }
  const exit: [number, number][] = [];
  let sellDelay: number | null = null;
  let sellExec: number | null = null;
  for (const s of sells) {
    const cost = j.take('costSell', s.mint, s.ts);
    const tm = j.take('timingSell', s.mint, s.ts);
    const ex = j.take('execSell', s.mint, s.ts);
    if (sellDelay === null && tm?.total != null) sellDelay = tm.total;
    if (sellExec === null && ex) sellExec = ex.balance + ex.order + ex.execute;
    if (cost && s.token_amount && s.target_price) {
      exit.push([(1 - (cost.swapSol / s.token_amount) / s.target_price) * 100, s.token_amount]);
    }
  }
  // Logged on the monitor tick after the close (ticks are 15 s apart).
  const dd = j.take('drawdown', c.mint, c.closed_ts + 7_500, 30_000);
  return {
    worstPct: dd?.worst ?? null,
    bestPct: dd?.best ?? null,
    closedTs: c.closed_ts,
    wallet: c.source_wallet,
    mint: c.mint,
    holdMin: (c.closed_ts - c.opened_ts) / 60_000,
    costSol: c.cost_sol,
    pnlSol: c.pnl_sol,
    pnlPct: c.pnl_pct,
    entryGapPct: wmean(entry),
    exitGapPct: wmean(exit),
    buyDelayMs: buyDelay,
    sellDelayMs: sellDelay,
    buyExecMs: buyExec,
    sellExecMs: sellExec,
    exit: exitLabel(sells),
  };
}

// ---------- summaries ----------

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const h = s.length >> 1;
  return s.length % 2 ? s[h]! : (s[h - 1]! + s[h]!) / 2;
};
const f = (x: number | null, d = 1, unit = '') => (x === null ? '-' : `${x >= 0 && unit === '%' ? '+' : ''}${x.toFixed(d)}${unit}`);
const pad = (s: string, n: number) => s.padStart(n);
const vals = (xs: (number | null)[]) => xs.filter((x): x is number => x !== null);

export function summaryRow(label: string, ss: Score[]): string {
  const pnl = ss.reduce((a, s) => a + s.pnlSol, 0);
  const wins = ss.filter((s) => s.pnlSol > 0).length;
  const cost = ss.reduce((a, s) => a + s.costSol, 0);
  const e = vals(ss.map((s) => s.entryGapPct));
  const x = vals(ss.map((s) => s.exitGapPct));
  const bd = vals(ss.map((s) => s.buyDelayMs));
  const sd = vals(ss.map((s) => s.sellDelayMs));
  return [
    label.padEnd(12),
    pad(String(ss.length), 5),
    pad(`${ss.length ? Math.round((wins / ss.length) * 100) : 0}%`, 5),
    pad(`${pnl >= 0 ? '+' : ''}${pnl.toFixed(4)}`, 9),
    pad(cost > 0 ? f((pnl / cost) * 100, 1, '%') : '-', 8),
    pad(`${f(avg(e), 1, '%')} (${e.length})`, 13),
    pad(`${f(avg(x), 1, '%')} (${x.length})`, 13),
    pad(`${f(median(bd) === null ? null : median(bd)! / 1000, 1)}/${f(median(sd) === null ? null : median(sd)! / 1000, 1)}s`, 11),
    pad(f(median(ss.map((s) => s.holdMin)), 1), 7),
  ].join(' ');
}

export const SUMMARY_HEAD = [
  'group'.padEnd(12),
  pad('n', 5),
  pad('win', 5),
  pad('PnL SOL', 9),
  pad('net/trd', 8),
  pad('entry gap', 13),
  pad('exit gap', 13),
  pad('delay b/s', 11),
  pad('holdMin', 7),
].join(' ');

function group<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    m.set(k, [...(m.get(k) ?? []), x]);
  }
  return m;
}

/** Bucket of the worst price dip vs entry seen while the position was open. */
export function dipBucket(w: number | null): string {
  if (w === null) return 'not logged';
  if (w > -10) return '> -10%';
  if (w > -20) return '-10..-20%';
  if (w > -30) return '-20..-30%';
  if (w > -50) return '-30..-50%';
  return '<= -50%';
}

export function gapBucket(g: number | null): string {
  if (g === null) return 'unknown';
  if (g < 0) return '<0%';
  if (g < 3) return '0-3%';
  if (g < 6) return '3-6%';
  if (g < 10) return '6-10%';
  return '>=10%';
}

// ---------- strategy report (PF, haircut, drawdown, breakdowns) ----------

export interface TradeLine {
  closedTs: number;
  costSol: number;
  pnlSol: number;
  exit: string;
  /** Dip size of the entry signal (dip-buy only). */
  dipPct: number | null;
}

/** PnL after taking `haircutPct` of the traded value off each side (buy cost and sell proceeds). Paper overstates live. */
export const haircutPnl = (t: { costSol: number; pnlSol: number }, haircutPct: number) =>
  t.pnlSol - ((t.costSol + (t.costSol + t.pnlSol)) * haircutPct) / 100;

export interface Stats {
  n: number;
  winRate: number;
  pf: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  pnl: number;
  pnlWithoutBest: number;
  maxDrawdown: number;
}

/** Profit factor = gross wins / gross losses (null with no losses). Drawdown = worst peak-to-trough of cumulative PnL, in closing order. */
export function statsOf(pnls: number[]): Stats {
  const wins = pnls.filter((x) => x > 0);
  const losses = pnls.filter((x) => x < 0);
  const gw = wins.reduce((a, b) => a + b, 0);
  const gl = -losses.reduce((a, b) => a + b, 0);
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const x of pnls) {
    cum += x;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  const total = pnls.reduce((a, b) => a + b, 0);
  return {
    n: pnls.length,
    winRate: pnls.length ? wins.length / pnls.length : 0,
    pf: gl > 0 ? gw / gl : null,
    avgWin: wins.length ? gw / wins.length : null,
    avgLoss: losses.length ? -gl / losses.length : null,
    pnl: total,
    pnlWithoutBest: pnls.length ? total - Math.max(...pnls) : 0,
    maxDrawdown: dd,
  };
}

const fx = (x: number | null, d = 4) => (x === null ? '-' : x.toFixed(d));

function statsRow(label: string, pnls: number[]): string {
  const s = statsOf(pnls);
  return [
    label.padEnd(14),
    pad(String(s.n), 4),
    pad(`${Math.round(s.winRate * 100)}%`, 5),
    pad(s.pf === null ? (s.n ? 'inf' : '-') : s.pf.toFixed(2), 6),
    pad(fx(s.avgWin), 8),
    pad(fx(s.avgLoss), 9),
    pad(fx(s.pnl), 9),
    pad(fx(s.pnlWithoutBest), 10),
    pad(fx(s.maxDrawdown), 8),
  ].join(' ');
}
const STATS_HEAD = ['group'.padEnd(14), pad('n', 4), pad('win', 5), pad('PF', 6), pad('avg win', 8), pad('avg loss', 9), pad('PnL SOL', 9), pad('w/o best', 10), pad('max DD', 8)].join(' ');

/** Dip-size bucket of a dip-buy entry. */
export function dipSizeBucket(d: number | null): string {
  if (d === null) return 'n/a';
  if (d < 25) return '20-25%';
  if (d < 30) return '25-30%';
  if (d < 35) return '30-35%';
  if (d < 40) return '35-40%';
  return '40%+';
}

/** The strategy report: raw and haircut table, then breakdowns by exit type and dip size. */
export function strategyReport(lines: TradeLine[], haircutPct: number): string {
  const sorted = [...lines].sort((a, b) => a.closedTs - b.closedTs);
  const out: string[] = [];
  const block = (title: string, pick: (t: TradeLine) => number) => {
    out.push(title, STATS_HEAD, statsRow('ALL', sorted.map(pick)));
  };
  block('Results (paper, as booked)', (t) => t.pnlSol);
  if (haircutPct > 0) {
    out.push('');
    block(`After a ${haircutPct}% cost haircut per side (buy cost and sell proceeds)`, (t) => haircutPnl(t, haircutPct));
  }
  const by = (title: string, key: (t: TradeLine) => string) => {
    out.push('', `${title}${haircutPct > 0 ? ` (haircut ${haircutPct}%)` : ''}`, STATS_HEAD);
    for (const [k, rows] of [...group(sorted, key)].sort((a, b) => a[0].localeCompare(b[0]))) {
      out.push(statsRow(k, rows.map((t) => (haircutPct > 0 ? haircutPnl(t, haircutPct) : t.pnlSol))));
    }
  };
  by('By exit type', (t) => t.exit);
  if (sorted.some((t) => t.dipPct !== null)) by('By dip size', (t) => dipSizeBucket(t.dipPct));
  return out.join('\n');
}

// ---------- main ----------

function main() {
  const args = process.argv.slice(2);
  const opt = (k: string) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const dbPath = opt('--db') ?? 'data/live.db';
  const journalPath = opt('--journal');
  const sinceArg = opt('--since');
  const since = sinceArg ? Date.parse(sinceArg) : 0;
  const mode = opt('--mode') ?? (opt('--strategy') === 'dipbuy' || opt('--strategy') === 'momentum' ? 'dry-run' : 'live');
  const strategy = opt('--strategy');
  const haircut = Number(opt('--haircut') ?? 0);
  if (!Number.isFinite(haircut) || haircut < 0) throw new Error('--haircut must be a non-negative percent per side');

  const events = journalPath
    ? fs.readFileSync(journalPath, 'utf8').split('\n').map(parseJournalLine).filter((e): e is JournalEvent => e !== null)
    : [];
  const j = new JournalIndex(events);
  const db = new DatabaseSync(dbPath, { readOnly: true });

  const hasStrategy = (db.prepare(`PRAGMA table_info(closed_positions)`).all() as { name: string }[]).some((c) => c.name === 'strategy');
  if (strategy && !hasStrategy) throw new Error('this database has no strategy column yet (start the bot once with the new code to migrate it)');
  const closed = db
    .prepare(
      `SELECT mint, source_wallet, opened_ts, closed_ts, cost_sol, pnl_sol, pnl_pct FROM closed_positions
       WHERE mode = ? AND closed_ts >= ?${strategy ? ' AND strategy = ?' : ''} ORDER BY closed_ts`,
    )
    .all(...(strategy ? [mode, since, strategy] : [mode, since])) as unknown as ClosedRow[];
  const tradeStmt = db.prepare(
    `SELECT t.ts, t.mint, t.side, t.token_amount, t.target_signature, t.reason, s.price_sol AS target_price
     FROM trades t LEFT JOIN target_swaps s ON s.signature = t.target_signature
     WHERE t.mode = ? AND t.status = 'filled' AND t.mint = ? AND t.ts BETWEEN ? AND ? ORDER BY t.ts`,
  );
  const scores = closed.map((c) =>
    scorePosition(c, tradeStmt.all(mode, c.mint, c.opened_ts - 2000, c.closed_ts + 2000) as unknown as TradeRow[], j),
  );

  if (strategy || haircut > 0) {
    // Dip size of each dip-buy entry, from the shadow log (the traded signal just before the position opened).
    const hasSignals = (db.prepare(`SELECT name FROM sqlite_master WHERE name = 'dip_signals'`).all() as unknown[]).length > 0;
    const sigStmt = hasSignals
      ? db.prepare(`SELECT dip_pct FROM dip_signals WHERE mint = ? AND status = 'traded' AND ts <= ? AND ts >= ? ORDER BY ts DESC LIMIT 1`)
      : null;
    const lines: TradeLine[] = scores.map((s, i) => ({
      closedTs: s.closedTs,
      costSol: s.costSol,
      pnlSol: s.pnlSol,
      exit: s.exit,
      dipPct: sigStmt ? ((sigStmt.get(s.mint, closed[i]!.opened_ts + 5000, closed[i]!.opened_ts - 600_000) as { dip_pct: number } | undefined)?.dip_pct ?? null) : null,
    }));
    console.log(`Strategy report${strategy ? ` (${strategy})` : ''}: ${lines.length} closed round trips\n`);
    console.log(strategyReport(lines, haircut) + '\n');
  }

  const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);
  const w4 = (w: string) => w.slice(0, 4);
  console.log(
    `Scoreboard (${mode}, ${closed.length} closed positions${since ? ` since ${new Date(since).toISOString()}` : ''}; ` +
      `journal events: ${events.length})`,
  );
  console.log('gap + = worse for us; delay = target block to our fill, median, buy/sell; net/trd = PnL / cost\n');

  if (args.includes('--trades')) {
    console.log('closed (UTC)      wallet mint         hold  cost     PnL SOL   PnL%   entry   exit  dly b/s  worst/best  exit');
    for (const s of scores) {
      console.log(
        [
          new Date(s.closedTs).toISOString().slice(5, 16).replace('T', ' '),
          w4(s.wallet).padEnd(6),
          shortMint(s.mint).padEnd(12),
          pad(s.holdMin.toFixed(0), 5),
          s.costSol.toFixed(4),
          pad(`${s.pnlSol >= 0 ? '+' : ''}${s.pnlSol.toFixed(4)}`, 8),
          pad(f(s.pnlPct, 0, '%'), 6),
          pad(f(s.entryGapPct, 1, '%'), 7),
          pad(f(s.exitGapPct, 1, '%'), 7),
          pad(`${f(s.buyDelayMs === null ? null : s.buyDelayMs / 1000, 1)}/${f(s.sellDelayMs === null ? null : s.sellDelayMs / 1000, 1)}`, 8),
          pad(s.worstPct === null ? '-' : `${s.worstPct.toFixed(0)}/${s.bestPct!.toFixed(0)}`, 10),
          ' ' + s.exit,
        ].join(' '),
      );
    }
    console.log('');
  }

  const section = (title: string, groups: Map<string, Score[]>, sort?: (a: string, b: string) => number) => {
    console.log(`${title}\n${SUMMARY_HEAD}`);
    for (const k of [...groups.keys()].sort(sort)) console.log(summaryRow(k, groups.get(k)!));
    console.log('');
  };
  section('By day (UTC)', group(scores, (s) => day(s.closedTs)));
  section('By wallet', group(scores, (s) => w4(s.wallet)), (a, b) => {
    const p = (k: string) => scores.filter((s) => w4(s.wallet) === k).reduce((x, s) => x + s.pnlSol, 0);
    return p(b) - p(a);
  });
  const order = ['<0%', '0-3%', '3-6%', '6-10%', '>=10%', 'unknown'];
  section('By entry gap', group(scores, (s) => gapBucket(s.entryGapPct)), (a, b) => order.indexOf(a) - order.indexOf(b));
  section('By exit type', group(scores, (s) => s.exit));
  const dips = ['> -10%', '-10..-20%', '-20..-30%', '-30..-50%', '<= -50%', 'not logged'];
  section('By worst dip seen (monitor ticks)', group(scores, (s) => dipBucket(s.worstPct)), (a, b) => dips.indexOf(a) - dips.indexOf(b));
  console.log(`${SUMMARY_HEAD}\n${summaryRow('ALL', scores)}\n`);

  // Buys blocked per day by the limits (rejected trade rows), section 1's last metric.
  const blocked = db
    .prepare(
      `SELECT ts, reason FROM trades WHERE mode = ? AND side = 'buy' AND status = 'rejected' AND ts >= ?
       AND (reason LIKE '%daily loss%' OR reason LIKE 'wallet auto-paused%' OR reason LIKE 'price already%')`,
    )
    .all(mode, since) as { ts: number; reason: string }[];
  console.log('Buys blocked per day     daily-loss  auto-pause  drift');
  for (const [d, rows] of [...group(blocked, (r) => day(r.ts))].sort((a, b) => a[0].localeCompare(b[0]))) {
    const n = (p: RegExp) => rows.filter((r) => p.test(r.reason)).length;
    console.log(`${d.padEnd(24)} ${pad(String(n(/daily loss/)), 10)}  ${pad(String(n(/auto-paused/)), 10)}  ${pad(String(n(/^price already/)), 5)}`);
  }
}

if (process.argv[1] && /scoreboard\.ts$/.test(process.argv[1])) main();
