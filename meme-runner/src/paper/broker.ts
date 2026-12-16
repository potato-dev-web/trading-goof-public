import { curveBuy, curveSell, spotPrice, type Reserves } from './curve.js';

export type FillResult =
  | { ok: true; tokens: bigint; solSpent: bigint; avgPrice: number; slippagePct: number; retried: boolean; delayMs: number }
  | { ok: false; reason: 'MISSED_FAIL' | 'MISSED_SLIPPAGE'; retried: boolean };

export interface BuyParams {
  reservesAtFill: Reserves;      // reserves at first real trade at/after fill time
  spotAtDecision: number;
  sizeSol: number; feeBps: number; slippageCapPct: number;
  costsSol: number;              // priority + tip, all from config
  failRate: number; landMs: number; baseDelayMs: number;
  roll: () => number;            // injected RNG in [0,1)
}

/** Entry: roll fail_rate, one retry (adds landMs), then price check vs slippage cap. */
export function simulateBuy(p: BuyParams): FillResult {
  let delay = p.baseDelayMs;
  let retried = false;
  if (p.roll() < p.failRate) {
    retried = true; delay += p.landMs;
    if (p.roll() < p.failRate) return { ok: false, reason: 'MISSED_FAIL', retried };
  }
  const solIn = BigInt(Math.round((p.sizeSol - p.costsSol) * 1e9));
  const { tokensOut } = curveBuy(p.reservesAtFill, solIn, p.feeBps);
  const avg = Number(solIn) / 1e9 / (Number(tokensOut) / 1e6);
  const slip = (avg / p.spotAtDecision - 1) * 100;
  if (slip > p.slippageCapPct) return { ok: false, reason: 'MISSED_SLIPPAGE', retried };
  return { ok: true, tokens: tokensOut, solSpent: solIn, avgPrice: avg, slippagePct: slip, retried, delayMs: delay };
}

/** Sell: SOL out after fee and costs; slippage vs reference price checked against cap (panic uses wider cap). */
export function simulateSell(r: Reserves, tokens: bigint, feeBps: number, refPrice: number, capPct: number, costsSol: number) {
  const { solOut } = curveSell(r, tokens, feeBps);
  const px = Number(solOut) / 1e9 / (Number(tokens) / 1e6);
  const slip = (1 - px / refPrice) * 100;
  if (slip > capPct) return { ok: false as const, reason: 'MISSED_SLIPPAGE' as const };
  return { ok: true as const, solOut: Number(solOut) / 1e9 - costsSol, avgPrice: px, slippagePct: slip };
}

export { spotPrice };
