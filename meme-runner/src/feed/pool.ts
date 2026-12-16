import { PublicKey } from '@solana/web3.js';

const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const AMM = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');

/** The canonical PumpSwap pool a pump.fun coin migrates to (seeds from the pump + pump_amm IDLs; checked on a real migrated coin). */
export function poolAddress(mint: string): string {
  const m = new PublicKey(mint);
  const [auth] = PublicKey.findProgramAddressSync([Buffer.from('pool-authority'), m.toBuffer()], PUMP);
  const [pool] = PublicKey.findProgramAddressSync([Buffer.from('pool'), Buffer.from([0, 0]), auth.toBuffer(), m.toBuffer(), WSOL.toBuffer()], AMM);
  return pool.toBase58();
}

export interface PoolInfo { baseVault: string; quoteVault: string; virtualQuote: bigint; baseMint: string; quoteMint: string; }

/** Pool account layout (IDL): 8 disc, bump u8, index u16, creator, base_mint@43, quote_mint@75, lp_mint, base vault@139, quote vault@171,
 *  lp_supply u64, coin_creator, 2 bools, virtual_quote_reserves i128@245 (can be negative: it is added to the quote vault balance). */
export function decodePool(d: Uint8Array): PoolInfo | null {
  if (d.length < 261) return null;
  const b = Buffer.from(d);
  const pk = (o: number) => new PublicKey(b.subarray(o, o + 32)).toBase58();
  const lo = b.readBigUInt64LE(245), hi = b.readBigInt64LE(253);
  return { baseMint: pk(43), quoteMint: pk(75), baseVault: pk(139), quoteVault: pk(171), virtualQuote: (hi << 64n) | lo };
}

/** SPL token account balance (works for Token-2022 too): u64 at offset 64. */
export const tokenAmount = (d: Uint8Array): bigint => Buffer.from(d).readBigUInt64LE(64);
