import { existsSync, readFileSync, renameSync, appendFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { log } from './logger.js';
import { Notifier } from './notifier.js';

/**
 * SimpleBot (PAPER): dip-buy on majors (SOL/BTC/ETH) with simulated perps, from the 2026-11-30 backtest
 * (src/tools/dipBacktest.ts, W60 D5, TP 5%, no tight stop, 72 h max hold).
 *
 * Rule per coin, on every closed 1-minute Binance candle:
 *  - BUY (long) when the close is >= dipPct below the highest high of the last windowMin minutes,
 *    at the open of the next candle, if no position in that coin and the cooldown has passed.
 *  - SELL at +tpPct (limit), at -stopPct price (insurance stop, below the 3x liquidation), or after maxHoldH.
 *  - Margin = 1/3 of the balance (capped by free cash), leverage 3x. Fees as Hyperliquid taker.
 * Stops and take-profits are checked on closed candles' high/low, like the backtest (stop first if both).
 * Funding payments are NOT modelled.
 */

export interface Bar {
  t: number; // open time, ms
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface SimpleParams {
  symbols: string[];
  windowMin: number;
  dipPct: number;
  tpPct: number;
  stopPct: number;
  maxHoldH: number;
  leverage: number;
  marginFraction: number;
  feePct: number; // per side, % of notional
  slipPct: number; // per taker fill
  cooldownMin: number; // after an exit, per coin
  startBalanceUsd: number;
  maxSignalAgeSec: number; // do not enter on a candle that closed longer ago than this (restart catch-up)
  /** Per-coin rule changes, e.g. memes: { "PEPEUSDT": { windowMin: 15, tpPct: 10, cooldownMin: 15 } }. */
  overrides?: Record<string, Partial<Pick<SimpleParams, 'windowMin' | 'dipPct' | 'tpPct' | 'stopPct' | 'maxHoldH' | 'cooldownMin'>>>;
}

/** The rule for one coin: the defaults plus its override, if any. */
export function paramsFor(p: SimpleParams, sym: string): SimpleParams {
  const o = p.overrides?.[sym];
  return o ? { ...p, ...o } : p;
}

export const DEFAULTS: SimpleParams = {
  symbols: ['SOLUSDT', 'BTCUSDT', 'ETHUSDT'],
  windowMin: 60,
  dipPct: 5,
  tpPct: 5,
  stopPct: 25,
  maxHoldH: 72,
  leverage: 3,
  marginFraction: 1 / 3,
  feePct: 0.045,
  slipPct: 0.02,
  cooldownMin: 60,
  startBalanceUsd: 100,
  maxSignalAgeSec: 120,
};

export interface Position {
  sym: string;
  entryTs: number;
  entry: number;
  qty: number; // coins
  margin: number; // USD
  tp: number;
  stop: number;
  openFee: number;
}

export interface ClosedTrade extends Position {
  exitTs: number;
  exit: number;
  reason: 'tp' | 'stop' | 'time';
  pnlUsd: number; // after both fees
  pnlPctMargin: number;
}

export interface State {
  balance: number; // realized USD (margins are part of it)
  positions: Record<string, Position>;
  nextEntryTs: Record<string, number>;
  lastBarTs: Record<string, number>;
  closed: number;
  wins: number;
  startedTs: number;
}

export function initState(p: SimpleParams, now = Date.now()): State {
  return { balance: p.startBalanceUsd, positions: {}, nextEntryTs: {}, lastBarTs: {}, closed: 0, wins: 0, startedTs: now };
}

/** Close is >= dipPct below the highest high of the last windowMin closed candles (the last one included). */
export function isDip(bars: Bar[], p: SimpleParams): boolean {
  const last = bars[bars.length - 1];
  if (!last) return false;
  const from = last.t - (p.windowMin - 1) * 60_000;
  let hi = -Infinity;
  for (let i = bars.length - 1; i >= 0 && bars[i]!.t >= from; i--) hi = Math.max(hi, bars[i]!.h);
  return last.c <= hi * (1 - p.dipPct / 100);
}

/** Exit of an open position on one closed candle, or null. Stop before TP when both are inside the candle. */
export function exitOn(pos: Position, bar: Bar, p: SimpleParams): { exit: number; reason: ClosedTrade['reason'] } | null {
  const slip = p.slipPct / 100;
  if (bar.l <= pos.stop) return { exit: Math.min(bar.o, pos.stop) * (1 - slip), reason: 'stop' };
  if (bar.h >= pos.tp) return { exit: Math.max(bar.o, pos.tp), reason: 'tp' };
  if (bar.t + 60_000 >= pos.entryTs + p.maxHoldH * 3_600_000) return { exit: bar.c * (1 - slip), reason: 'time' };
  return null;
}

export function usedMargin(st: State): number {
  return Object.values(st.positions).reduce((s, x) => s + x.margin, 0);
}

export function openPosition(st: State, sym: string, ts: number, price: number, p: SimpleParams): Position | null {
  const free = st.balance - usedMargin(st);
  const margin = Math.min(st.balance * p.marginFraction, free);
  if (margin <= 0.01) return null;
  const entry = price * (1 + p.slipPct / 100);
  const notional = margin * p.leverage;
  const openFee = (notional * p.feePct) / 100;
  const pos: Position = {
    sym,
    entryTs: ts,
    entry,
    qty: notional / entry,
    margin,
    tp: entry * (1 + p.tpPct / 100),
    stop: entry * (1 - p.stopPct / 100),
    openFee,
  };
  st.balance -= openFee;
  st.positions[sym] = pos;
  return pos;
}

export function closePosition(st: State, pos: Position, ts: number, exit: number, reason: ClosedTrade['reason'], p: SimpleParams): ClosedTrade {
  const closeFee = (pos.qty * exit * p.feePct) / 100;
  const gross = pos.qty * (exit - pos.entry);
  const pnlNoOpen = Math.max(-pos.margin, gross - closeFee); // a position can't lose more than its margin
  st.balance += pnlNoOpen;
  delete st.positions[pos.sym];
  st.nextEntryTs[pos.sym] = ts + p.cooldownMin * 60_000;
  const pnlUsd = pnlNoOpen - pos.openFee;
  st.closed++;
  if (pnlUsd > 0) st.wins++;
  return { ...pos, exitTs: ts, exit, reason, pnlUsd, pnlPctMargin: (pnlUsd / pos.margin) * 100 };
}

export interface StepEvents {
  opened: Position[];
  closed: ClosedTrade[];
}

/**
 * Feed the closed candles of one coin (history, oldest first) plus the open of the candle now forming.
 * Processes every closed candle newer than the last one seen: exits first, then a possible entry.
 */
export function step(st: State, sym: string, closed: Bar[], forming: Bar | null, now: number, pAll: SimpleParams, entriesAllowed = true): StepEvents {
  const p = paramsFor(pAll, sym);
  const ev: StepEvents = { opened: [], closed: [] };
  const seen = st.lastBarTs[sym] ?? 0;
  for (let i = 0; i < closed.length; i++) {
    const bar = closed[i]!;
    if (bar.t <= seen) continue;
    const pos = st.positions[sym];
    if (pos && bar.t >= pos.entryTs) {
      const x = exitOn(pos, bar, p);
      if (x) ev.closed.push(closePosition(st, pos, bar.t + 60_000, x.exit, x.reason, p));
    }
    st.lastBarTs[sym] = bar.t;
    if (st.positions[sym]) continue;
    if (!entriesAllowed) continue;
    const fresh = now - (bar.t + 60_000) <= p.maxSignalAgeSec * 1000;
    if (!fresh) continue;
    if ((st.nextEntryTs[sym] ?? 0) > bar.t + 60_000) continue;
    if (!isDip(closed.slice(0, i + 1), p)) continue;
    const next = closed[i + 1] ?? forming;
    if (!next) continue;
    const pos2 = openPosition(st, sym, next.t, next.o, p);
    if (pos2) ev.opened.push(pos2);
  }
  return ev;
}

// ---------- runner ----------

async function fetchBars(sym: string, limit = 120): Promise<{ closed: Bar[]; forming: Bar | null }> {
  const res = await fetch(`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=1m&limit=${limit}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Binance HTTP ${res.status}`);
  const rows = (await res.json()) as unknown[][];
  const now = Date.now();
  const bars = rows.map((k) => ({ t: Number(k[0]), o: Number(k[1]), h: Number(k[2]), l: Number(k[3]), c: Number(k[4]), closeT: Number(k[6]) }));
  const closed = bars.filter((b) => b.closeT < now).map(({ closeT: _c, ...b }) => b);
  const f = bars.find((b) => b.closeT >= now);
  return { closed, forming: f ? { t: f.t, o: f.o, h: f.h, l: f.l, c: f.c } : null };
}

const usd = (v: number) => `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(2)}`;
const coin = (s: string) => s.replace(/USDT$/, '');
const px = (v: number) => (v >= 100 ? v.toFixed(2) : v >= 1 ? v.toFixed(4) : v.toPrecision(5));

async function main(): Promise<void> {
  const cfgFile = process.argv[2] ?? 'simplebot.json';
  const p: SimpleParams = { ...DEFAULTS, ...(existsSync(cfgFile) ? (JSON.parse(readFileSync(cfgFile, 'utf8')) as Partial<SimpleParams>) : {}) };
  mkdirSync('data', { recursive: true });
  const stateFile = 'data/simplebot-state.json';
  const tradesFile = 'data/simplebot-trades.jsonl';
  const st: State = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as State) : initState(p);
  const save = () => {
    writeFileSync(stateFile + '.tmp', JSON.stringify(st, null, 1));
    renameSync(stateFile + '.tmp', stateFile);
  };
  save();
  const slack = new Notifier(process.env.SLACK_WEBHOOK_URL?.trim() || undefined, '[SimpleBot]');
  const ovr = Object.entries(p.overrides ?? {}).filter(([s]) => p.symbols.includes(s));
  const groups = new Map<string, string[]>();
  for (const [s, o] of ovr) {
    const k = JSON.stringify(o);
    groups.set(k, [...(groups.get(k) ?? []), coin(s)]);
  }
  const ovrText = [...groups.values()].map((coins) => {
    const q = paramsFor(p, coins[0] + 'USDT');
    return `; ${coins.join('/')}: ${q.dipPct}% under the ${q.windowMin}-min high, TP +${q.tpPct}%`;
  }).join('');
  const rules = `buy ${p.dipPct}% under the ${p.windowMin}-min high, TP +${p.tpPct}%, stop -${p.stopPct}%, max hold ${p.maxHoldH} h, ${p.leverage}x, margin ${(p.marginFraction * 100).toFixed(1)}% of balance${ovrText}`;
  const open = Object.values(st.positions);
  log.info(`SimpleBot PAPER start: ${p.symbols.join(', ')}; ${rules}; balance $${st.balance.toFixed(2)}, ${open.length} open; Slack ${slack.enabled ? 'on' : 'off'}`);
  slack.send(`:robot_face: PAPER start (fake money). ${p.symbols.map(coin).join('/')}: ${rules}. Balance $${st.balance.toFixed(2)}, ${open.length} open.`);

  let lastStatusDay = new Date().toISOString().slice(0, 10);
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const entriesAllowed = !existsSync('STOP');
      for (const sym of p.symbols) {
        let data;
        try {
          data = await fetchBars(sym);
        } catch (e) {
          log.warn(`${sym}: candles not read: ${(e as Error).message}`);
          continue;
        }
        const ev = step(st, sym, data.closed, data.forming, Date.now(), p, entriesAllowed);
        for (const o of ev.opened) {
          const msg = `BUY ${coin(sym)} ${p.leverage}x at ${px(o.entry)}: margin $${o.margin.toFixed(2)}, size $${(o.qty * o.entry).toFixed(2)}, TP ${px(o.tp)}, stop ${px(o.stop)}`;
          log.trade(msg);
          slack.send(`:large_green_circle: ${msg}`);
        }
        for (const c of ev.closed) {
          const hours = ((c.exitTs - c.entryTs) / 3_600_000).toFixed(1);
          const msg = `SELL ${coin(sym)} (${c.reason}) at ${px(c.exit)} after ${hours} h: ${usd(c.pnlUsd)} (${c.pnlPctMargin >= 0 ? '+' : ''}${c.pnlPctMargin.toFixed(1)}% of margin). Balance $${st.balance.toFixed(2)}, ${st.wins}/${st.closed} wins`;
          log.trade(msg);
          slack.send(`${c.pnlUsd >= 0 ? ':white_check_mark:' : ':red_circle:'} ${msg}`);
          appendFileSync(tradesFile, JSON.stringify(c) + '\n');
        }
        if (ev.opened.length || ev.closed.length) save();
      }
      if (Object.keys(st.lastBarTs).length) save();
      const today = new Date().toISOString().slice(0, 10);
      if (today !== lastStatusDay) {
        lastStatusDay = today;
        const ops = Object.values(st.positions).map((x) => `${coin(x.sym)} since ${new Date(x.entryTs).toISOString().slice(5, 16)} at ${px(x.entry)}`);
        const msg = `daily: balance $${st.balance.toFixed(2)} (start $${p.startBalanceUsd}), ${st.closed} closed, ${st.wins} wins, open: ${ops.length ? ops.join('; ') : 'none'}${entriesAllowed ? '' : ' (STOP file: no new buys)'}`;
        log.info(msg);
        slack.send(`:bar_chart: ${msg}`);
      }
    } catch (e) {
      log.error(`tick failed: ${(e as Error).stack ?? e}`);
    } finally {
      busy = false;
    }
  };
  await tick();
  const timer = setInterval(() => void tick(), 15_000);
  const stop = async (sig: string) => {
    clearInterval(timer);
    save();
    log.info(`SimpleBot stopping (${sig})`);
    slack.send(`:octagonal_sign: stopping (${sig}). Balance $${st.balance.toFixed(2)}, ${Object.keys(st.positions).length} open (kept, resumes on start).`);
    await slack.flush();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}

if (process.argv[1] && /simpleBot\.(ts|js)$/.test(process.argv[1])) await main();
