/** pump.fun bonding curve + constant-product pool math. All bigint (lamports / raw token units). */
export interface Reserves { vSol: bigint; vToken: bigint; }

const BPS = 10_000n;

/** Buy: spend `solIn` lamports total (fee on top is carved out of it). Returns tokens out + fee. */
export function curveBuy(r: Reserves, solIn: bigint, feeBps: number) {
  const fee = (solIn * BigInt(feeBps)) / (BPS + BigInt(feeBps));
  const net = solIn - fee;
  const tokensOut = (net * r.vToken) / (r.vSol + net); // floor: k never shrinks
  return { tokensOut, fee, next: { vSol: r.vSol + net, vToken: r.vToken - tokensOut } };
}

/** Sell: returns SOL out after fee. */
export function curveSell(r: Reserves, tokensIn: bigint, feeBps: number) {
  const gross = (tokensIn * r.vSol) / (r.vToken + tokensIn);
  const fee = (gross * BigInt(feeBps)) / BPS;
  return { solOut: gross - fee, fee, next: { vSol: r.vSol - gross, vToken: r.vToken + tokensIn } };
}

/** Spot price in SOL per whole token (6 decimals). */
export function spotPrice(r: Reserves): number {
  return (Number(r.vSol) / 1e9) / (Number(r.vToken) / 1e6);
}

export function marketCapLamports(r: Reserves, supply: bigint): bigint {
  return (r.vSol * supply) / r.vToken;
}

/** progress 0..100 from real token reserves. */
export function bondingProgressPct(realToken: bigint, initialRealToken: bigint): number {
  if (initialRealToken <= 0n) return 0;
  const left = Number(realToken) / Number(initialRealToken);
  return Math.min(100, Math.max(0, (1 - left) * 100));
}

/** progress when only virtual reserves are known (PumpPortal events). */
export function progressFromVirtual(vToken: bigint, initialVToken: bigint, initialRealToken: bigint): number {
  const sold = initialVToken - vToken;
  return bondingProgressPct(initialRealToken - sold, initialRealToken);
}

/** Price impact of our own order vs spot, as fraction (0.1 = 10% worse). */
export function buyImpact(r: Reserves, solIn: bigint, feeBps: number): number {
  const { tokensOut } = curveBuy(r, solIn, feeBps);
  if (tokensOut <= 0n) return 1;
  const avg = Number(solIn) / Number(tokensOut);
  const spot = Number(r.vSol) / Number(r.vToken);
  return avg / spot - 1;
}

/** PumpSwap pool: constant product where the quote side is pool_quote + virtual_quote_reserves (verified on 270 real trades). */
export function poolReserves(baseReserve: bigint, quoteReserve: bigint, virtualQuote: bigint): Reserves {
  return { vSol: quoteReserve + virtualQuote, vToken: baseReserve };
}
