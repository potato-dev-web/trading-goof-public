/** Total trade fee (bps) on a canonical pump pool, by market cap in SOL. Tiers from on-chain FeeConfig. */
export function poolFeeBps(mcapSol: number, tiers: { fromSol: number; bps: number }[], fallback: number): number {
  if (!tiers.length) return fallback;
  let bps = tiers[0].bps;
  for (const t of tiers) if (mcapSol >= t.fromSol) bps = t.bps;
  return bps;
}
