import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { log } from './logger.js';

/**
 * Long/short trend following on a perps market (e.g. SOL), PAPER ONLY.
 *
 * Signal on each CLOSED candle:
 *   long  when fast EMA > slow EMA and close > trend EMA
 *   short when fast EMA < slow EMA and close < trend EMA
 *   flat  otherwise
 * Position: collateral = collateralPct of balance, size = collateral x leverage, opened at the
 * close (plus slippage). Stop-loss stopAtr x ATR from entry, checked against each candle's
 * high/low. Exit on stop, liquidation, or when the signal is no longer the same side.
 * After a stop-out the same side is not re-entered until the signal changes (no churn).
 * Costs: open fee, close fee, hourly borrow fee, slippage both ways. A loss never exceeds the
 * collateral (that is liquidation).
 *
 * The same `step` runs the backtest and the live paper book, so their numbers are comparable.
 */

export type PerpsParams = Config['strategy']['perps'];
export type Side = 'long' | 'short';
export type Signal = Side | 'flat';

export interface Candle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  closeTime: number;
}

export interface PerpsPosition {
  side: Side;
  entry: number;
  sizeUsd: number;
  collateralUsd: number;
  stop: number;
  liq: number;
  openedTs: number;
}

export interface PerpsTrade {
  side: Side;
  entry: number;
  exit: number;
  sizeUsd: number;
  /** Net result after every fee. */
  pnlUsd: number;
  feesUsd: number;
  openedTs: number;
  closedTs: number;
  reason: string;
}

export interface PerpsState {
  balanceUsd: number;
  position: PerpsPosition | null;
  trades: PerpsTrade[];
  /** openTime of the last candle processed. */
  lastCandle: number;
  /** Side stopped out last; not re-entered until the signal changes. */
  blockedSide: Side | null;
}

export function ema(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = e;
  for (let i = period; i < values.length; i++) out[i] = e = values[i]! * k + e * (1 - k);
  return out;
}

/** Average true range (Wilder). */
export function atr(c: Candle[], period: number): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  const tr = c.map((x, i) =>
    i === 0 ? x.high - x.low : Math.max(x.high - x.low, Math.abs(x.high - c[i - 1]!.close), Math.abs(x.low - c[i - 1]!.close)),
  );
  if (c.length < period) return out;
  let a = tr.slice(0, period).reduce((s, v) => s + v, 0) / period;
  out[period - 1] = a;
  for (let i = period; i < c.length; i++) out[i] = a = (a * (period - 1) + tr[i]!) / period;
  return out;
}

export interface Indicators {
  fast: number[];
  slow: number[];
  trend: number[];
  atr: number[];
}

export function indicators(c: Candle[], p: PerpsParams): Indicators {
  const closes = c.map((x) => x.close);
  return { fast: ema(closes, p.fastEma), slow: ema(closes, p.slowEma), trend: ema(closes, p.trendEma), atr: atr(c, p.atrPeriod) };
}

export function signalAt(c: Candle[], ind: Indicators, i: number): Signal {
  const f = ind.fast[i]!, s = ind.slow[i]!, t = ind.trend[i]!, close = c[i]!.close;
  if (![f, s, t].every(Number.isFinite)) return 'flat';
  if (f > s && close > t) return 'long';
  if (f < s && close < t) return 'short';
  return 'flat';
}

export function initState(p: PerpsParams): PerpsState {
  return { balanceUsd: p.startingUsd, position: null, trades: [], lastCandle: 0, blockedSide: null };
}

const slip = (price: number, p: PerpsParams, worse: 1 | -1) => price * (1 + (worse * p.slippagePct) / 100);

/** Net result of closing `pos` at `exitPrice` (slippage already applied) at time `ts`. */
function settle(pos: PerpsPosition, exitPrice: number, ts: number, p: PerpsParams, reason: string): PerpsTrade {
  const move = pos.side === 'long' ? exitPrice / pos.entry - 1 : 1 - exitPrice / pos.entry;
  const hours = Math.max(0, ts - pos.openedTs) / 3_600_000;
  const fees = pos.sizeUsd * ((p.openFeePct + p.closeFeePct) / 100 + (p.borrowPctPerHour / 100) * hours);
  // Liquidation: you can never lose more than the collateral.
  const pnl = Math.max(-pos.collateralUsd, pos.sizeUsd * move - fees);
  return { side: pos.side, entry: pos.entry, exit: exitPrice, sizeUsd: pos.sizeUsd, pnlUsd: pnl, feesUsd: fees, openedTs: pos.openedTs, closedTs: ts, reason };
}

/** Process one closed candle. Mutates `st`; returns what happened. */
export function step(st: PerpsState, c: Candle, sig: Signal, atrNow: number, p: PerpsParams): { opened?: PerpsPosition; closed?: PerpsTrade } {
  const res: { opened?: PerpsPosition; closed?: PerpsTrade } = {};
  st.lastCandle = c.openTime;
  if (st.blockedSide && sig !== st.blockedSide) st.blockedSide = null;

  const pos = st.position;
  if (pos) {
    const long = pos.side === 'long';
    const hitLevel = long ? Math.max(pos.stop, pos.liq) : Math.min(pos.stop, pos.liq);
    const hit = long ? c.low <= hitLevel : c.high >= hitLevel;
    if (hit) {
      // Gap through the stop: filled at the open, not the stop.
      const raw = long ? Math.min(hitLevel, c.open) : Math.max(hitLevel, c.open);
      const liquidated = long ? raw <= pos.liq : raw >= pos.liq;
      res.closed = settle(pos, slip(raw, p, long ? -1 : 1), c.closeTime, p, liquidated ? 'liquidated' : 'stop-loss');
      st.blockedSide = pos.side;
    } else if (sig !== pos.side) {
      res.closed = settle(pos, slip(c.close, p, long ? -1 : 1), c.closeTime, p, sig === 'flat' ? 'trend faded' : 'trend flipped');
    }
    if (res.closed) {
      st.balanceUsd += res.closed.pnlUsd;
      st.trades.push(res.closed);
      st.position = null;
    }
  }

  if (!st.position && sig !== 'flat' && sig !== st.blockedSide && Number.isFinite(atrNow) && atrNow > 0) {
    const collateral = (st.balanceUsd * p.collateralPct) / 100;
    if (collateral >= 1) {
      const long = sig === 'long';
      const entry = slip(c.close, p, long ? 1 : -1);
      const stopDist = p.stopAtr * atrNow;
      // Liquidation roughly where the loss eats ~90% of collateral.
      const liqMove = (0.9 / p.leverage) * entry;
      st.position = res.opened = {
        side: sig,
        entry,
        sizeUsd: collateral * p.leverage,
        collateralUsd: collateral,
        stop: long ? entry - stopDist : entry + stopDist,
        liq: long ? entry - liqMove : entry + liqMove,
        openedTs: c.closeTime,
      };
    }
  }
  return res;
}

/** Unrealized result of the open position at `price`, after estimated fees to close now. */
export function unrealizedUsd(st: PerpsState, price: number, p: PerpsParams, now = Date.now()): number {
  if (!st.position) return 0;
  return settle(st.position, slip(price, p, st.position.side === 'long' ? -1 : 1), now, p, '').pnlUsd;
}

export interface BacktestResult {
  trades: PerpsTrade[];
  startUsd: number;
  endUsd: number;
  maxDrawdownPct: number;
  winRate: number;
  feesUsd: number;
  /** What simply holding the asset over the same candles would have returned, percent. */
  holdPct: number;
}

export function backtest(c: Candle[], p: PerpsParams): BacktestResult {
  const ind = indicators(c, p);
  const st = initState(p);
  let peak = st.balanceUsd;
  let maxDd = 0;
  const start = Math.max(p.trendEma, p.slowEma, p.atrPeriod);
  for (let i = start; i < c.length; i++) {
    step(st, c[i]!, signalAt(c, ind, i), ind.atr[i]!, p);
    const eq = st.balanceUsd + unrealizedUsd(st, c[i]!.close, p, c[i]!.closeTime);
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, (peak - eq) / peak);
  }
  const last = c[c.length - 1];
  if (st.position && last) {
    const t = settle(st.position, slip(last.close, p, st.position.side === 'long' ? -1 : 1), last.closeTime, p, 'end of test');
    st.balanceUsd += t.pnlUsd;
    st.trades.push(t);
    st.position = null;
  }
  const wins = st.trades.filter((t) => t.pnlUsd > 0).length;
  const first = c[start]?.close ?? 0;
  return {
    trades: st.trades,
    startUsd: p.startingUsd,
    endUsd: st.balanceUsd,
    maxDrawdownPct: maxDd * 100,
    winRate: st.trades.length ? wins / st.trades.length : 0,
    feesUsd: st.trades.reduce((s, t) => s + t.feesUsd, 0),
    holdPct: first && last ? (last.close / first - 1) * 100 : 0,
  };
}

/** Public Binance candles (no key). Oldest first. */
export async function fetchCandles(symbol: string, interval: string, limit = 1000, endTime?: number): Promise<Candle[]> {
  const q = new URLSearchParams({ symbol, interval, limit: String(Math.min(1000, limit)) });
  if (endTime) q.set('endTime', String(endTime));
  const res = await fetch(`https://api.binance.com/api/v3/klines?${q}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`candles HTTP ${res.status}`);
  const rows = (await res.json()) as (string | number)[][];
  return rows.map((r) => ({
    openTime: Number(r[0]), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), closeTime: Number(r[6]),
  }));
}

/** Up to `total` candles, paging backwards (Binance returns at most 1000 per request). */
export async function fetchHistory(symbol: string, interval: string, total: number): Promise<Candle[]> {
  let out: Candle[] = [];
  let end: number | undefined;
  while (out.length < total) {
    const batch = await fetchCandles(symbol, interval, Math.min(1000, total - out.length), end);
    if (!batch.length) break;
    out = [...batch, ...out];
    end = batch[0]!.openTime - 1;
    if (batch.length < 1000) break;
  }
  return out;
}

const fmt = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)} USD`;

/**
 * The live paper book: checks for a newly closed candle every minute, steps the strategy once,
 * saves state to a JSON file. After a restart it continues from the newest candle; it never
 * replays the time it was off.
 */
export class PerpsPaper {
  st: PerpsState;
  lastPrice: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  onEvent: (text: string) => void = () => {};

  constructor(private p: PerpsParams, private paused: () => boolean = () => false) {
    this.st = this.load();
  }

  private load(): PerpsState {
    try {
      return { ...initState(this.p), ...(JSON.parse(fs.readFileSync(this.p.stateFile, 'utf8')) as PerpsState) };
    } catch {
      return initState(this.p);
    }
  }

  private save() {
    fs.mkdirSync(path.dirname(this.p.stateFile), { recursive: true });
    const tmp = `${this.p.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.st));
    fs.renameSync(tmp, this.p.stateFile);
  }

  start() {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 60_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const need = Math.max(this.p.trendEma, this.p.slowEma) * 3;
      const all = await fetchCandles(this.p.symbol, this.p.interval, Math.min(1000, need));
      this.lastPrice = all[all.length - 1]?.close ?? this.lastPrice;
      const closed = all.filter((c) => c.closeTime < Date.now());
      const i = closed.length - 1;
      if (i < 0 || closed[i]!.openTime <= this.st.lastCandle) return;
      const ind = indicators(closed, this.p);
      const sig = signalAt(closed, ind, i);
      // STOP / STOP_ALL: no new positions; an open one is still managed (stop, exit).
      const r = step(this.st, closed[i]!, sig, ind.atr[i]!, this.p);
      if (this.paused() && r.opened) {
        // Paused: opening costs nothing until close, so dropping the new position is exact.
        this.st.position = null;
        delete r.opened;
      }
      if (r.closed) {
        const t = r.closed;
        this.onEvent(
          `${t.pnlUsd >= 0 ? ':moneybag:' : ':small_red_triangle_down:'} *PERPS CLOSE* ${t.side.toUpperCase()} ${this.p.symbol} ` +
            `${t.entry.toFixed(2)} -> ${t.exit.toFixed(2)} (${t.reason}), PnL *${fmt(t.pnlUsd)}* (fees ${t.feesUsd.toFixed(2)}) _[perps paper]_\n` +
            `Balance ${this.st.balanceUsd.toFixed(2)} USD`,
        );
      }
      if (r.opened) {
        const o = r.opened;
        this.onEvent(
          `:chart_with_${o.side === 'long' ? 'upwards' : 'downwards'}_trend: *PERPS ${o.side.toUpperCase()}* ${this.p.symbol} at ${o.entry.toFixed(2)}, ` +
            `size ${o.sizeUsd.toFixed(2)} USD (${this.p.leverage}x on ${o.collateralUsd.toFixed(2)}), stop ${o.stop.toFixed(2)} _[perps paper]_`,
        );
      }
      this.save();
    } catch (e) {
      log.warn('perps: tick failed:', e instanceof Error ? e.message : e);
    } finally {
      this.busy = false;
    }
  }

  status(): string {
    const pos = this.st.position;
    const u = pos && this.lastPrice ? unrealizedUsd(this.st, this.lastPrice, this.p) : 0;
    return (
      `Perps book: balance ${this.st.balanceUsd.toFixed(2)} USD, ` +
      (pos ? `${pos.side.toUpperCase()} from ${pos.entry.toFixed(2)} (open ${fmt(u)})` : 'no position')
    );
  }

  /** Trades closed in [from, to], for the session report. */
  report(from: number, to: number): string {
    const ts = this.st.trades.filter((t) => t.closedTs >= from && t.closedTs <= to);
    const pnl = ts.reduce((s, t) => s + t.pnlUsd, 0);
    const wins = ts.filter((t) => t.pnlUsd > 0).length;
    return (
      `${ts.length} closed trades, ${wins} wins, PnL ${fmt(pnl)} after fees. ${this.status()}` +
      (ts.length ? '\n' + ts.slice(-5).map((t) => `• ${t.side} ${t.entry.toFixed(2)} -> ${t.exit.toFixed(2)} ${fmt(t.pnlUsd)} (${t.reason})`).join('\n') : '')
    );
  }
}
