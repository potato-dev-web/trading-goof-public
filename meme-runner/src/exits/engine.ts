import type { Config } from '../config/index.js';

export interface Position {
  entryPrice: number;      // SOL per token
  tokens: number;          // tokens still held
  costSol: number;         // initial cost incl. costs
  peak: number;            // highest price seen
  peakTs: number;
  tookInitial: boolean;
  ladderDone: number[];    // indexes of ladder steps done
  remainderBase: number;   // tokens held after initial take (ladder % applies to this)
}

export type ExitAction =
  | { kind: 'sell'; tokens: number; reason: string; panic: boolean };

export interface Tick {
  ts: number; price: number;
  devSold?: boolean; top5SoldPct?: number; liqDropPct60s?: number;
}

export function newPosition(entryPrice: number, tokens: number, costSol: number, ts: number): Position {
  return { entryPrice, tokens, costSol, peak: entryPrice, peakTs: ts, tookInitial: false, ladderDone: [], remainderBase: 0 };
}

/** Mutates position bookkeeping; returns at most one sell action per tick (most urgent first). */
export function evaluateExit(p: Position, t: Tick, c: Config['exits']): ExitAction | null {
  if (p.tokens <= 0) return null;
  if (t.price > p.peak) { p.peak = t.price; p.peakTs = t.ts; }

  if ((c.panicDevSell && t.devSold) || (t.top5SoldPct ?? 0) > c.panicTop5SellPct || (t.liqDropPct60s ?? 0) > c.panicLiqDropPct) {
    const reason = t.devSold ? 'panic: dev sold' : (t.top5SoldPct ?? 0) > c.panicTop5SellPct ? 'panic: top5 holder dumped' : 'panic: liquidity drop';
    return { kind: 'sell', tokens: p.tokens, reason, panic: true };
  }
  const x = t.price / p.entryPrice;
  if (x <= 1 - c.hardStopPct / 100) return { kind: 'sell', tokens: p.tokens, reason: 'hard stop', panic: false };

  if (!p.tookInitial && x >= c.firstTakeX) {
    // sell enough to recover initial cost (at current price; costs approximated by cost basis)
    const need = Math.min(p.tokens, p.costSol / t.price);
    p.tookInitial = true;
    p.remainderBase = p.tokens - need;
    return { kind: 'sell', tokens: need, reason: `${c.firstTakeX}x: take initial`, panic: false };
  }
  if (p.tookInitial) {
    for (let i = 0; i < c.ladder.length; i++) {
      const s = c.ladder[i];
      if (!p.ladderDone.includes(i) && x >= s.x) {
        p.ladderDone.push(i);
        const tk = Math.min(p.tokens, p.remainderBase * (s.pct / 100));
        if (tk > 0) return { kind: 'sell', tokens: tk, reason: `${s.x}x ladder`, panic: false };
      }
    }
    if (t.price <= p.peak * (1 - c.trailPct / 100)) return { kind: 'sell', tokens: p.tokens, reason: 'trailing stop', panic: false };
  }
  if (t.ts - p.peakTs >= c.timeStopMin * 60_000) return { kind: 'sell', tokens: p.tokens, reason: 'time stop (no new high)', panic: false };
  return null;
}
