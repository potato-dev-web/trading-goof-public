import { Connection, PublicKey } from '@solana/web3.js';
import { getCurveState } from './pumpCurve.js';
import { dexPairs, type TokenInfoService } from './tokenInfo.js';

const WSOL = 'So11111111111111111111111111111111111111112';

/** Current price plus the reserves needed to estimate our own price impact. */
export interface Quote {
  /** SOL per token. */
  priceSol: number;
  /** Pool reserves (SOL and tokens) for constant-product math. Virtual reserves on a curve. */
  solReserve: number;
  tokenReserve: number;
  /** Pool/curve trading fee, percent. */
  feePct: number;
  source: 'curve' | 'dex';
  /** Set when the price came from a curve priced in another token: which token, and the SOL value used for one unit of it. */
  quoteAsset?: { mint: string; solPerUnit: number };
}

/** Tokens received for `solIn` SOL on a constant-product pool. */
export function buyOut(solIn: number, q: Quote): number {
  const x = solIn * (1 - q.feePct / 100);
  return q.tokenReserve - (q.solReserve * q.tokenReserve) / (q.solReserve + x);
}

/** SOL received for `tokensIn` tokens on a constant-product pool. */
export function sellOut(tokensIn: number, q: Quote): number {
  const out = q.solReserve - (q.solReserve * q.tokenReserve) / (q.tokenReserve + tokensIn);
  return out * (1 - q.feePct / 100);
}

/**
 * Live quotes. pump.fun curve tokens: read the curve account (exact). Migrated / DEX tokens:
 * the deepest DexScreener pair, with reserves estimated from its USD liquidity (approximate,
 * DexScreener can lag a few seconds).
 */
export interface PoolFees {
  /** pump.fun bonding curve fee per swap, percent (protocol + creator). */
  curveFeePercent: number;
  /** DEX pool (PumpSwap / Raydium etc.) fee per swap, percent. */
  dexFeePercent: number;
}

export class PriceService {
  constructor(
    private conn: Connection,
    private tokens: TokenInfoService,
    private fees: PoolFees = { curveFeePercent: 1.25, dexFeePercent: 0.3 },
  ) {}

  /**
   * Quotes from the last second, shared by everything that asks for the same token: a prefetch started
   * when the target's tx arrives, the risk check and the paper fill. Concurrent callers share one request.
   * Failed or empty quotes are never kept, so a miss is always retried.
   */
  static readonly QUOTE_TTL_MS = 1000;
  private recent = new Map<string, { at: number; p: Promise<Quote | null> }>();

  /**
   * `fresh` skips every cache (this service's 1 s share and the quote token / SOL price caches) and
   * re-reads everything. Use it to confirm a decision that sells a position, so the second look is
   * an independent one and not the same cached number again.
   */
  quote(mint: string, opts: { fresh?: boolean } = {}): Promise<Quote | null> {
    const now = Date.now();
    const hit = this.recent.get(mint);
    if (!opts.fresh && hit && now - hit.at < PriceService.QUOTE_TTL_MS) return hit.p;
    if (this.recent.size > 200) {
      for (const [k, v] of this.recent) if (now - v.at >= PriceService.QUOTE_TTL_MS) this.recent.delete(k);
    }
    const p = this.fetchQuote(mint, opts.fresh === true);
    const entry = { at: now, p };
    this.recent.set(mint, entry);
    const forget = () => {
      if (this.recent.get(mint) === entry) this.recent.delete(mint);
    };
    p.then((q) => (q ? undefined : forget()), forget);
    return p;
  }

  private async fetchQuote(mint: string, fresh = false): Promise<Quote | null> {
    const curve = await getCurveState(this.conn, mint).catch(() => null);
    if (curve && !curve.complete && curve.virtualTokens > 0) {
      // A curve priced in another token (e.g. PUMP) is in quote units, not SOL: convert with that token's
      // SOL value. If it can't be priced, fall through to the DexScreener path rather than guess.
      const quoteSol = await this.tokens.quoteTokenInSol(curve.quoteMint, fresh);
      if (quoteSol != null) {
        return {
          priceSol: curve.priceQuote * quoteSol,
          solReserve: curve.virtualQuote * quoteSol,
          tokenReserve: curve.virtualTokens,
          feePct: this.fees.curveFeePercent,
          source: 'curve',
          ...(curve.quoteIsSol ? {} : { quoteAsset: { mint: curve.quoteMint, solPerUnit: quoteSol } }),
        };
      }
    }
    // DexScreener's price fields describe the pair's BASE token, so only pairs where our token is
    // the base are usable. (A pair where it is the quote would report the other token's price.)
    const pairs = (await dexPairs(mint)).filter((p) => p.baseToken?.address === mint);
    if (pairs.length === 0) return null;
    const best = pairs.reduce((a, b) => ((b.liquidity?.usd ?? 0) > (a.liquidity?.usd ?? 0) ? b : a));
    const solUsd = await this.tokens.solPrice(fresh);
    let priceSol: number | null = null;
    if (best.quoteToken?.address === WSOL && best.priceNative) {
      priceSol = Number(best.priceNative);
    } else if (best.priceUsd && solUsd) {
      priceSol = Number(best.priceUsd) / solUsd;
    }
    const liqUsd = best.liquidity?.usd ?? 0;
    if (!priceSol || !(priceSol > 0) || !solUsd || liqUsd <= 0) return null;
    const solReserve = liqUsd / 2 / solUsd;
    return { priceSol, solReserve, tokenReserve: solReserve / priceSol, feePct: this.fees.dexFeePercent, source: 'dex' };
  }

  /** PumpSwap pool address and its quote mint per token, so repeat quotes skip DexScreener entirely. */
  private pools = new Map<string, { pool: string; quoteMint: string; at: number }>();
  static readonly POOL_HINT_TTL_MS = 5 * 60_000;

  /** Total balance of `mint` held by the pool (its vault), or null if unreadable or empty. */
  private async vaultBalance(pool: PublicKey, mint: string): Promise<number | null> {
    try {
      const res = await this.conn.getParsedTokenAccountsByOwner(pool, { mint: new PublicKey(mint) });
      const total = res.value.reduce((s, a) => s + Number(a.account.data.parsed?.info?.tokenAmount?.uiAmountString ?? 0), 0);
      return Number.isFinite(total) && total > 0 ? total : null;
    } catch {
      return null;
    }
  }

  /**
   * An independent reading of a token that trades on a PumpSwap pool: the pool's own vault balances, read
   * from the chain (quote reserve / token reserve, the quote asset valued in SOL). Live to the block, while
   * DexScreener's price for the same pool can trail by many seconds: on a fast mover that reads as a crash the
   * chain never showed. A stop-loss fired at "-61%" while the pool was 6% under our entry.
   *
   * It is a SECOND OPINION, not the price. The vault ratio is not the executable price either (our own sell
   * filled about 20% above it) and on quiet pools it parts company with the indexers' last-trade price, so it
   * must not replace the main quote. Use it to confirm a decision that sells a position.
   * Null for anything that is not a readable PumpSwap pool, or when any piece is missing.
   */
  async chainQuote(mint: string): Promise<Quote | null> {
    const known = this.pools.get(mint);
    if (known && Date.now() - known.at < PriceService.POOL_HINT_TTL_MS) {
      const q = await this.poolQuote(mint, known.pool, known.quoteMint, true);
      if (q) return q;
      this.pools.delete(mint); // gone, drained or unreadable: look it up again below
    }
    const pairs = (await dexPairs(mint)).filter((p) => p.baseToken?.address === mint);
    if (pairs.length === 0) return null;
    const best = pairs.reduce((a, b) => ((b.liquidity?.usd ?? 0) > (a.liquidity?.usd ?? 0) ? b : a));
    if (best.dexId !== 'pumpswap' || !best.pairAddress || !best.quoteToken?.address) return null;
    const q = await this.poolQuote(mint, best.pairAddress, best.quoteToken.address, true);
    if (q) this.pools.set(mint, { pool: best.pairAddress, quoteMint: best.quoteToken.address, at: Date.now() });
    return q;
  }

  private async poolQuote(mint: string, poolAddress: string, quoteMint: string, fresh: boolean): Promise<Quote | null> {
    let pool: PublicKey;
    try {
      pool = new PublicKey(poolAddress);
    } catch {
      return null;
    }
    const [tokenRes, quoteRes] = await Promise.all([this.vaultBalance(pool, mint), this.vaultBalance(pool, quoteMint)]);
    if (tokenRes == null || quoteRes == null) return null;
    const quoteSol = await this.tokens.quoteTokenInSol(quoteMint, fresh);
    if (quoteSol == null || !(quoteSol > 0)) return null;
    const solReserve = quoteRes * quoteSol;
    return {
      priceSol: solReserve / tokenRes,
      solReserve,
      tokenReserve: tokenRes,
      feePct: this.fees.dexFeePercent,
      source: 'dex',
      ...(quoteMint === WSOL ? {} : { quoteAsset: { mint: quoteMint, solPerUnit: quoteSol } }),
    };
  }
}
