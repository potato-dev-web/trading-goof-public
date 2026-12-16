import { Connection, PublicKey } from '@solana/web3.js';

export const PUMP_FUN_PROGRAM = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

// pump.fun tokens use 6 decimals; the curve sells 793.1M tokens before it completes.
const TOKEN_DECIMALS = 6;
const INITIAL_REAL_TOKEN_RESERVES = 793_100_000_000_000n;

export interface CurveState {
  /** Mint the curve is priced in: wSOL for classic curves, otherwise another token (e.g. PUMP). */
  quoteMint: string;
  /** True when the quote asset is SOL. Every *Quote field below is in QUOTE units, not SOL, when false. */
  quoteIsSol: boolean;
  /** Quote asset actually deposited in the curve (real liquidity), in quote units. */
  realQuote: number;
  /** Current price, quote units per token, from virtual reserves. */
  priceQuote: number;
  /** Total token supply, UI units. */
  supply: number;
  /** 0-100: how far the curve is towards migrating to a DEX pool. */
  progressPct: number;
  /** True once the curve finished and liquidity moved to a DEX (PumpSwap/Raydium). */
  complete: boolean;
  /** Virtual reserves used by the curve's constant-product pricing: quote asset and tokens (UI units). */
  virtualQuote: number;
  virtualTokens: number;
}

export interface RawCurve {
  vTok: bigint;
  vQuote: bigint;
  rTok: bigint;
  rQuote: bigint;
  supply: bigint;
  complete: boolean;
  quoteMint: string;
  /** pump.fun "Mayhem mode" coin (byte 81): an automated agent trades it after launch. Almost all of them die. */
  mayhem: boolean;
  /** Coin creator (dev) wallet from the curve account (bytes 49..81); null when absent or all-zero. */
  creator: string | null;
}

export function bondingCurveAddress(mint: string): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()],
    PUMP_FUN_PROGRAM,
  )[0];
}

/**
 * Bonding curve account layout (Anchor, from the program's on-chain IDL):
 *   8 discriminator | u64 virtual_token_reserves | u64 virtual_quote_reserves |
 *   u64 real_token_reserves | u64 real_quote_reserves | u64 token_total_supply | bool complete |
 *   pubkey creator | bool is_mayhem_mode | bool is_cashback_coin | pubkey quote_mint | ...
 * The "quote" reserves used to be called virtual/real SOL reserves. A curve can now be priced in
 * another token (quote_mint), in which case those two fields are in that token's units, not lamports.
 * Accounts that predate the field, or that hold the default (all-zero) key, are SOL curves.
 */
export function decodeCurveAccount(d: Buffer): RawCurve | null {
  if (d.length < 49) return null;
  let quoteMint = WSOL_MINT;
  if (d.length >= 115) {
    const raw = d.subarray(83, 115);
    if (raw.some((b) => b !== 0)) quoteMint = new PublicKey(raw).toBase58();
  }
  return {
    vTok: d.readBigUInt64LE(8),
    vQuote: d.readBigUInt64LE(16),
    rTok: d.readBigUInt64LE(24),
    rQuote: d.readBigUInt64LE(32),
    supply: d.readBigUInt64LE(40),
    complete: d.readUInt8(48) === 1,
    quoteMint,
    mayhem: d.length > 81 && d.readUInt8(81) === 1,
    creator: d.length >= 81 && d.subarray(49, 81).some((b) => b !== 0) ? new PublicKey(d.subarray(49, 81)).toBase58() : null,
  };
}

const quoteDecimalsCache = new Map<string, number>();

/**
 * Decimals of a quote mint. wSOL is 9; others are read from chain once and cached. Null when they can't be
 * read: callers must not guess (quote tokens range from 6 to 9 decimals, and a wrong guess scales every price
 * by 10^n). Failures are not cached, so the next call retries.
 */
export async function quoteDecimals(conn: Connection, quoteMint: string): Promise<number | null> {
  if (quoteMint === WSOL_MINT) return 9;
  const hit = quoteDecimalsCache.get(quoteMint);
  if (hit != null) return hit;
  try {
    const acc = await conn.getParsedAccountInfo(new PublicKey(quoteMint));
    const data = acc.value?.data;
    const dec = data && 'parsed' in data ? Number(data.parsed?.info?.decimals) : NaN;
    if (Number.isInteger(dec) && dec >= 0 && dec <= 18) {
      quoteDecimalsCache.set(quoteMint, dec);
      return dec;
    }
  } catch {
    // unreadable: report it
  }
  return null;
}

/** Pure maths on a decoded account, so it can be tested without a connection. */
export function curveStateFrom(raw: RawCurve, qDecimals: number): CurveState | null {
  if (raw.vTok === 0n) return null;
  const tokScale = 10 ** TOKEN_DECIMALS;
  const qScale = 10 ** qDecimals;
  const progress = raw.complete
    ? 100
    : Math.max(0, Math.min(100, 100 * (1 - Number(raw.rTok) / Number(INITIAL_REAL_TOKEN_RESERVES))));
  return {
    quoteMint: raw.quoteMint,
    quoteIsSol: raw.quoteMint === WSOL_MINT,
    realQuote: Number(raw.rQuote) / qScale,
    priceQuote: Number(raw.vQuote) / qScale / (Number(raw.vTok) / tokScale),
    supply: Number(raw.supply) / tokScale,
    progressPct: progress,
    complete: raw.complete,
    virtualQuote: Number(raw.vQuote) / qScale,
    virtualTokens: Number(raw.vTok) / tokScale,
  };
}

/**
 * Returns null if the mint has no pump.fun curve, or if its quote token's decimals can't be read (the
 * callers then use their DexScreener path instead of a price scaled by a guess).
 */
export async function getCurveState(conn: Connection, mint: string): Promise<CurveState | null> {
  return (await getCurveInfo(conn, mint)).state;
}

/**
 * One account read: the curve state (as getCurveState) plus the Mayhem flag. The flag is kept even when the
 * state is null (graduated curves with zeroed reserves, unreadable quote decimals). No curve = not Mayhem.
 */
export async function getCurveInfo(conn: Connection, mint: string): Promise<{ state: CurveState | null; mayhem: boolean; creator: string | null; complete?: boolean }> {
  const none = { state: null, mayhem: false, creator: null };
  const acc = await conn.getAccountInfo(bondingCurveAddress(mint));
  if (!acc || !acc.owner.equals(PUMP_FUN_PROGRAM)) return none;
  const raw = decodeCurveAccount(acc.data);
  if (!raw) return none;
  const dec = await quoteDecimals(conn, raw.quoteMint);
  return { state: dec == null ? null : curveStateFrom(raw, dec), mayhem: raw.mayhem, creator: raw.creator, complete: raw.complete };
}
