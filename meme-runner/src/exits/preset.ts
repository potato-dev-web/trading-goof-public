import type { Config, PresetCfg } from '../config/index.js';
import { clamp } from './swing.js';

/** Costs the engine needs; all derived from verified config (fees) and measured slippage. */
export interface ExitCosts {
  buyFeePct: number; sellFeePct: number;       // fractions, e.g. 0.0125
  exitCostsSol: number;                        // priority fee + tip for ONE exit
  bufferPct: number;                           // exit slippage buffer (fraction), already clamped
}

export interface PresetPos {
  preset: PresetCfg;
  entryPrice: number; tokens: number; tokensInit: number; costSol: number;
  openTs: number; peak: number; peakTs: number; maxX: number;
  stopDistance: number; stopPrice: number; stopKind: 'stop' | 'break-even' | 'trailing';
  tp1Fraction: number;                         // fee-aware, fixed at entry
  tp1Done: boolean; tp2Done: boolean; tp3Done: boolean; remainderBase: number;
  beStopPrice: number | null;
}

export interface PresetTick { ts: number; price: number; devSold?: boolean; top5SoldPct?: number; liqDropPct60s?: number; }
export type PresetAction = { kind: 'sell'; tokens: number; reason: string; panic: boolean };

/** (round trip fees fraction) of the position size: buy fee + sell fee + both sets of priority/tip costs. */
export function roundTripFeesPct(costs: ExitCosts, entryCostsSol: number, sizeSol: number): number {
  return costs.buyFeePct + costs.sellFeePct + (entryCostsSol + costs.exitCostsSol) / sizeSol;
}

/** TP1 sells enough that fees can never turn it into a loss: max(preset, (1+fees)/x + 0.10). */
export function tp1FractionFor(preset: PresetCfg, feesPct: number): number {
  return Math.min(1, Math.max(preset.tp1Fraction, (1 + feesPct) / preset.tp1X + 0.10));
}

export function clampBuffer(pct: number, c: Config['beBuffer']): number {
  return clamp(pct, c.minPct, c.maxPct) / 100;
}

export function newPresetPos(preset: PresetCfg, entryPrice: number, tokens: number, costSol: number, ts: number,
  stopDistance: number, tp1Fraction: number): PresetPos {
  return {
    preset, entryPrice, tokens, tokensInit: tokens, costSol, openTs: ts, peak: entryPrice, peakTs: ts, maxX: 1,
    stopDistance, stopPrice: entryPrice * (1 - stopDistance), stopKind: 'stop', tp1Fraction,
    tp1Done: false, tp2Done: false, tp3Done: false, remainderBase: 0, beStopPrice: null,
  };
}

/** Fee-covered break-even: entry x (1 + round-trip fees + exit slippage buffer). Fees for the remainder are % of ITS value. */
export function beStopPrice(p: PresetPos, costs: ExitCosts): number {
  const remValue = Math.max(p.tokens * p.entryPrice, 1e-12);
  const feesPct = costs.buyFeePct + costs.sellFeePct + costs.exitCostsSol / remValue;
  return p.entryPrice * (1 + feesPct + clamp(costs.bufferPct, 0, 1));
}

function raiseStop(p: PresetPos, price: number, kind: PresetPos['stopKind']) {
  if (price > p.stopPrice) { p.stopPrice = price; p.stopKind = kind; }   // the stop never moves down
}

/** Mutates bookkeeping; returns at most one sell per tick, most urgent first. Panic exits are the same for every preset. */
export function evaluatePreset(p: PresetPos, t: PresetTick, costs: ExitCosts, panic: Config['exits']): PresetAction | null {
  if (p.tokens <= 0) return null;
  if (t.price > p.peak) { p.peak = t.price; p.peakTs = t.ts; }
  const x = t.price / p.entryPrice;
  p.maxX = Math.max(p.maxX, x);
  const pr = p.preset;

  if ((panic.panicDevSell && t.devSold) || (t.top5SoldPct ?? 0) > panic.panicTop5SellPct || (t.liqDropPct60s ?? 0) > panic.panicLiqDropPct) {
    const reason = t.devSold ? 'panic: dev sold' : (t.top5SoldPct ?? 0) > panic.panicTop5SellPct ? 'panic: top5 holder dumped' : 'panic: liquidity drop';
    return { kind: 'sell', tokens: p.tokens, reason, panic: true };
  }

  if (p.tp1Done) raiseStop(p, p.peak * (1 - pr.trailPct / 100), 'trailing');
  if (t.price <= p.stopPrice) {
    const reason = p.stopKind === 'stop' ? 'stop loss' : p.stopKind === 'break-even' ? 'break-even stop' : 'trailing stop';
    return { kind: 'sell', tokens: p.tokens, reason, panic: false };
  }

  if (!p.tp1Done && x >= pr.tp1X) {
    const tk = Math.min(p.tokens, p.tokensInit * p.tp1Fraction);
    p.tp1Done = true;
    p.remainderBase = p.tokens - tk;
    // after TP1 only the remainder is at risk: stop moves to fee-covered break-even (value of what is left)
    const left = { ...p, tokens: p.tokens - tk } as PresetPos;
    p.beStopPrice = beStopPrice(left, costs);
    raiseStop(p, p.beStopPrice, 'break-even');
    return { kind: 'sell', tokens: tk, reason: `TP1 ${pr.tp1X}x: ${(p.tp1Fraction * 100).toFixed(0)}% sold`, panic: false };
  }
  if (p.tp1Done) {
    if (!p.tp2Done && x >= pr.tp2X) { p.tp2Done = true; const tk = Math.min(p.tokens, p.remainderBase * pr.tp2Pct / 100); if (tk > 0) return { kind: 'sell', tokens: tk, reason: `TP2 ${pr.tp2X}x`, panic: false }; }
    if (!p.tp3Done && x >= pr.tp3X) { p.tp3Done = true; const tk = Math.min(p.tokens, p.remainderBase * pr.tp3Pct / 100); if (tk > 0) return { kind: 'sell', tokens: tk, reason: `TP3 ${pr.tp3X}x`, panic: false }; }
  }
  if (!p.tp1Done && p.maxX < 1.3 && t.ts - p.openTs >= pr.preTp1TimeStopMin * 60_000)
    return { kind: 'sell', tokens: p.tokens, reason: 'pre-TP1 time stop (never reached 1.3x)', panic: false };
  if (p.maxX >= 1.3 && t.ts - p.peakTs >= pr.timeStopMin * 60_000)
    return { kind: 'sell', tokens: p.tokens, reason: 'time stop (no new high)', panic: false };
  return null;
}
