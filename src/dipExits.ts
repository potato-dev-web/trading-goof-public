import type { DipbuyConfig } from './config.js';

/**
 * Dip-buy exit profile, run by PositionMonitor on its 15 s tick for dip-buy positions only.
 * Exit levels belong to the position (recentHigh and localLow from the entry signal), not to the config.
 * Prices in SOL. `hardStop` decisions go through the monitor's confirmation (fresh re-read plus on-chain veto).
 */
export interface DipExitState {
  entryPrice: number;
  recentHigh: number;
  localLow: number;
  /** Highest price seen since TP1 (0 before TP1). */
  peakSol: number;
  /** Best price gain vs entry seen so far, percent (for the time stop). */
  bestPct: number;
  heldMin: number;
  /** TP1 already sold. */
  tp1Done: boolean;
}

export type DipExit =
  | { action: 'stop'; reason: string; belowPriceSol: number }
  | { action: 'sell'; fraction: number; reason: string; tp1?: boolean };

/** Price at which the stop below the dip's low sits. */
export const lowStopPrice = (localLow: number, c: Pick<DipbuyConfig, 'stopBelowLowPct'>) => localLow * (1 - c.stopBelowLowPct / 100);

/** Fibonacci retrace target: low + fraction x (high - low). */
export const retraceTarget = (low: number, high: number, c: Pick<DipbuyConfig, 'retraceFraction'>) => low + c.retraceFraction * (high - low);

/**
 * One decision per tick, in order: stop below the low, TP1, retrace / trail after TP1, time stop.
 * The -stopLossPct stop from entry and the max hold are the monitor's own limits (limits.stopLossPercent, maxHoldMinutes).
 */
export function dipExit(price: number, s: DipExitState, c: DipbuyConfig): DipExit | null {
  if (!(price > 0) || !(s.entryPrice > 0)) return null;
  const pct = (price / s.entryPrice - 1) * 100;
  const stop = lowStopPrice(s.localLow, c);
  if (c.stopBelowLowPct > 0 && price <= stop) {
    return { action: 'stop', belowPriceSol: stop, reason: `dip:low-stop price ${pct.toFixed(0)}% from entry, under the dip low x${(1 - c.stopBelowLowPct / 100).toFixed(2)}` };
  }
  if (!s.tp1Done) {
    if (c.tp1Pct > 0 && pct >= c.tp1Pct) {
      return { action: 'sell', fraction: c.tp1SellFraction, tp1: true, reason: `dip:tp1 +${pct.toFixed(0)}% (sell ${Math.round(c.tp1SellFraction * 100)}%)` };
    }
  } else {
    const target = retraceTarget(s.localLow, s.recentHigh, c);
    if (price >= target) return { action: 'sell', fraction: 1, reason: `dip:retrace ${Math.round(c.retraceFraction * 1000) / 10}% of the dip reached (+${pct.toFixed(0)}%)` };
    if (c.trailPct > 0 && s.peakSol > 0 && price <= s.peakSol * (1 - c.trailPct / 100)) {
      return { action: 'sell', fraction: 1, reason: `dip:trail ${(((price / s.peakSol) - 1) * 100).toFixed(0)}% from the peak after TP1` };
    }
  }
  if (!s.tp1Done && c.timeStopMinutes > 0 && s.heldMin >= c.timeStopMinutes && Math.max(s.bestPct, pct) < c.timeStopMinGainPct) {
    return { action: 'sell', fraction: 1, reason: `dip:time-stop best +${Math.max(s.bestPct, pct).toFixed(1)}% after ${Math.round(s.heldMin)} min (needs +${c.timeStopMinGainPct}%)` };
  }
  return null;
}
