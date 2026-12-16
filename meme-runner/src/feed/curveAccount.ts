/** Decode a pump.fun BondingCurve account (layout per pump-public-docs; creator at 49..81). */
export interface CurveState {
  vToken: bigint; vSol: bigint; realToken: bigint; realSol: bigint; supply: bigint;
  complete: boolean; creator: string; mayhem: boolean;
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function toBase58(buf: Uint8Array): string {
  let n = 0n;
  for (const b of buf) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b === 0) s = '1' + s; else break; }
  return s;
}

export function decodeCurve(data: Uint8Array): CurveState | null {
  if (data.length < 81) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    vToken: dv.getBigUint64(8, true), vSol: dv.getBigUint64(16, true),
    realToken: dv.getBigUint64(24, true), realSol: dv.getBigUint64(32, true),
    supply: dv.getBigUint64(40, true), complete: data[48] === 1,
    creator: toBase58(data.subarray(49, 81)), mayhem: data.length > 81 && data[81] === 1,
  };
}

/** PDA derivation needs ed25519 curve check: use web3.js. */
import { PublicKey } from '@solana/web3.js';
export const PUMP_PROGRAM = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
export function curveAddress(mint: string): string {
  return PublicKey.findProgramAddressSync([Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()], PUMP_PROGRAM)[0].toBase58();
}
