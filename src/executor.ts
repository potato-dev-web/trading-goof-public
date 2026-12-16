import { buyOut, sellOut, type PriceService } from './pricing.js';
import type { Fill } from './types.js';
import type { GmgnOrder, GmgnRunner } from './gmgn.js';
import type { Config } from './config.js';

export interface Executor {
  readonly mode: 'dry-run' | 'live';
  /**
   * Spend `solAmount` SOL on `mint`. `fallbackPriceSol` is used only if no live quote exists.
   * `opts.cap`: hard maximum price vs the target's fill (live only; paper ignores it).
   */
  buy(mint: string, solAmount: number, fallbackPriceSol: number | null, opts?: BuyOptions): Promise<Fill>;
  /** Sell `tokenAmount` of `mint`. `opts.extraSlippagePercent` widens the slippage for a retry (live only). */
  sell(mint: string, tokenAmount: number, fallbackPriceSol: number | null, opts?: SellOptions): Promise<Fill>;
  balance(): Promise<number>;
}

/** Hard maximum price for a live buy, relative to the target's own fill. */
export interface BuyCap {
  /** The target's fill price, SOL per token (UI units). */
  targetPriceSol: number;
  /** Drift the risk check measured on its quote, percent (null if it had no quote). */
  checkDriftPercent: number | null;
  /** Our fill may land at most this far above the target's price, percent. */
  maxFillDriftPercent: number;
}

export interface BuyOptions {
  cap?: BuyCap;
}

/** The order came back above the cap and was not signed: nothing was sent or spent. */
export class OrderAboveCapError extends Error {}

export interface SellOptions {
  /** Percentage points added to the configured slippage (fast retry of a failed sell). */
  extraSlippagePercent?: number;
}

export interface PaperCosts {
  /** Extra adverse price movement assumed on top of modeled price impact, percent. */
  slippagePercent: number;
  /** Platform / router fee per trade (e.g. GMGN), percent of trade size. */
  platformFeePercent: number;
  /** Fixed SOL cost per transaction: priority fee + Jito tip. */
  feePerTradeSol: number;
  /** Solana base network fee per transaction. */
  networkFeeSol?: number;
  /** Rent locked when a new token account is opened (first buy of a token). */
  tokenAccountRentSol?: number;
  /** Whether that rent comes back when the position is fully sold (account closed). */
  rentRefundedOnClose?: boolean;
}

/** The fee model from the config's `dryRun` section. */
export function paperCosts(d: Config['dryRun']): PaperCosts {
  return {
    slippagePercent: d.assumedSlippagePercent,
    platformFeePercent: d.platformFeePercent,
    feePerTradeSol: d.feePerTradeSol,
    networkFeeSol: d.networkFeeSol,
    tokenAccountRentSol: d.tokenAccountRentSol,
    rentRefundedOnClose: d.rentRefundedOnClose,
  };
}

/** Fixed SOL cost of one transaction (priority fee + tip + network fee). */
export function txCostSol(c: PaperCosts): number {
  return c.feePerTradeSol + (c.networkFeeSol ?? 0);
}

/** Worst-case fixed SOL a buy needs on top of its size (tx cost + rent for a new token account). */
export function buyOverheadSol(c: PaperCosts): number {
  return txCostSol(c) + (c.tokenAccountRentSol ?? 0);
}

/**
 * SOL received for selling `sol` worth of tokens (gross, pool fee already applied), after extra
 * slippage, platform fee and tx cost; plus the rent refund when the sale closes the position.
 * One formula for paper sells, open-position value and the report.
 */
export function netSellSol(grossSol: number, c: PaperCosts, closesPosition: boolean): number {
  const net = grossSol * (1 - c.slippagePercent / 100) * (1 - c.platformFeePercent / 100) - txCostSol(c);
  const refund = closesPosition && c.rentRefundedOnClose ? (c.tokenAccountRentSol ?? 0) : 0;
  return Math.max(0, net) + refund;
}

/**
 * Paper executor. Fills at the CURRENT price (pump.fun curve or DEX pool) including our own
 * price impact (constant-product math) and the pool fee, plus platform fee, priority fee + tip,
 * network fee, token account rent and an extra slippage margin. Falls back to the target's price
 * only when no live quote exists.
 * Fill.solAmount = total SOL spent (buy) or received (sell), after all fees.
 */
export class PaperExecutor implements Executor {
  readonly mode = 'dry-run' as const;

  constructor(
    private prices: PriceService,
    private costs: PaperCosts,
    private getBalance: () => number,
    /** Tokens we hold of `mint` (null = no position): decides rent on buy and refund on sell. */
    private held: (mint: string) => number | null = () => null,
  ) {}

  async buy(mint: string, solAmount: number, fallbackPriceSol: number | null): Promise<Fill> {
    const c = this.costs;
    const intoPool = solAmount * (1 - c.platformFeePercent / 100);
    const q = await this.prices.quote(mint).catch(() => null); // feed error = no quote, use fallback
    let tokens: number;
    if (q) tokens = buyOut(intoPool, q);
    else if (fallbackPriceSol) tokens = intoPool / fallbackPriceSol;
    else throw new Error('no price available for paper buy');
    tokens *= 1 - c.slippagePercent / 100;
    const rent = this.held(mint) ? 0 : (c.tokenAccountRentSol ?? 0);
    return {
      signature: null,
      solAmount: solAmount + txCostSol(c) + rent,
      tokenAmount: tokens,
      // price paid per token: size / tokens, so it includes impact and percent fees but not rent or tx cost
      priceSol: solAmount / tokens,
      priceSource: q?.source ?? 'target',
    };
  }

  async sell(mint: string, tokenAmount: number, fallbackPriceSol: number | null): Promise<Fill> {
    const c = this.costs;
    const q = await this.prices.quote(mint).catch(() => null); // feed error = no quote, use fallback
    let gross: number;
    if (q) gross = sellOut(tokenAmount, q);
    else if (fallbackPriceSol) gross = tokenAmount * fallbackPriceSol;
    else throw new Error('no price available for paper sell');
    const held = this.held(mint);
    const closes = held !== null && tokenAmount >= held * (1 - 1e-6);
    return {
      signature: null,
      solAmount: netSellSol(gross, c, closes),
      tokenAmount,
      priceSource: q?.source ?? 'target',
    };
  }

  async balance() {
    return this.getBalance();
  }
}

export const SOL_MINT = 'So11111111111111111111111111111111111111112';

/** What the live executor reads from the chain (abstracted so tests can fake it). */
export interface ChainReader {
  solBalance(): Promise<number>;
  /**
   * Our wallet's balance of `mint`, raw units plus decimals. Zero if no account. `lamports`: SOL locked in
   * the mint's token account(s) as rent, when the reader knows it (used to book the rent before the close).
   */
  tokenBalance(mint: string): Promise<{ raw: bigint; decimals: number; lamports?: number }>;
  /** Our wallet's SOL (lamports, fees included) and token (UI units) change in a transaction. */
  txDelta(signature: string, mint: string): Promise<{ lamports: number; tokens: number } | null>;
  /** Decimals of a mint (cached). Optional: without it the live buy cap only tightens slippage. */
  mintDecimals?(mint: string): Promise<number>;
}

export interface LiveOptions {
  wallet: string;
  slippagePercent: number;
  antiMev: boolean;
  priorityFeeSol?: number;
  tipFeeSol?: number;
  confirmTimeoutMs: number;
  pollMs: number;
}

const DONE_OK = new Set(['confirmed', 'successful', 'success']);
const DONE_BAD = new Set(['failed', 'expired', 'fail', 'cancelled']);

/**
 * Live executor: GMGN builds, signs (for the wallet bound to the API key) and submits the swap
 * with anti-MEV. We poll the order until it is final, then take the real amounts from the
 * confirmed transaction on-chain (GMGN's report only as a fallback). Never retries a swap by
 * itself: a failed or timed-out order throws, and the caller decides.
 */
export class GmgnExecutor implements Executor {
  readonly mode = 'live' as const;

  constructor(
    private gmgn: GmgnRunner,
    private chain: ChainReader,
    private o: LiveOptions,
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private swapArgs(input: string, output: string, amountRaw: bigint): string[] {
    const a = [
      'swap', '--chain', 'sol', '--from', this.o.wallet,
      '--input-token', input, '--output-token', output,
      '--amount', amountRaw.toString(),
      '--slippage', String(Math.round(this.o.slippagePercent)),
    ];
    if (this.o.antiMev) a.push('--anti-mev');
    if (this.o.priorityFeeSol !== undefined) a.push('--priority-fee', String(this.o.priorityFeeSol));
    if (this.o.tipFeeSol !== undefined) a.push('--tip-fee', String(this.o.tipFeeSol));
    return a;
  }

  /** Submit once, then poll until confirmed. Throws on failure, expiry or timeout. */
  private async execute(args: string[]): Promise<GmgnOrder> {
    let order = (await this.gmgn.run(args)) as GmgnOrder;
    const id = order?.order_id;
    if (!id) throw new Error(`GMGN returned no order_id: ${JSON.stringify(order).slice(0, 200)}`);
    const deadline = Date.now() + this.o.confirmTimeoutMs;
    for (;;) {
      const st = (order.status ?? '').toLowerCase();
      if (DONE_OK.has(st)) return order;
      if (DONE_BAD.has(st)) {
        throw new Error(`order ${id} ${st}: ${order.error_status ?? order.error_code ?? 'no reason given'}`);
      }
      if (Date.now() > deadline) {
        throw new Error(
          `order ${id} still "${st || 'unknown'}" after ${Math.round(this.o.confirmTimeoutMs / 1000)}s` +
            (order.hash ? ` (tx ${order.hash})` : '') +
            '. It may still land: check the wallet on GMGN; the bot did NOT record it.',
        );
      }
      await this.sleep(this.o.pollMs);
      try {
        const next = (await this.gmgn.run(['order', 'get', '--chain', 'sol', '--order-id', id])) as GmgnOrder;
        order = { ...order, ...next, order_id: id };
      } catch {
        // transient query error (rate limit, network): keep polling until the deadline
      }
    }
  }

  private async amounts(order: GmgnOrder, mint: string, side: 'buy' | 'sell') {
    if (order.hash) {
      const d = await this.chain.txDelta(order.hash, mint).catch(() => null);
      if (d && d.lamports !== 0 && d.tokens !== 0) {
        return { sol: Math.abs(d.lamports) / LAMPORTS, tokens: Math.abs(d.tokens) };
      }
    }
    const r = order.report;
    if (r?.input_amount && r.output_amount) {
      const inUi = Number(r.input_amount) / 10 ** (r.input_token_decimals ?? 9);
      const outUi = Number(r.output_amount) / 10 ** (r.output_token_decimals ?? 9);
      const gas = Number(r.gas_native ?? 0) || 0;
      return side === 'buy'
        ? { sol: inUi + gas, tokens: outUi }
        : { sol: Math.max(0, outUi - gas), tokens: inUi };
    }
    throw new Error(
      `order ${order.order_id} confirmed (tx ${order.hash ?? '?'}) but amounts unreadable. Check the wallet; the bot did NOT record it.`,
    );
  }

  async buy(mint: string, solAmount: number): Promise<Fill> {
    const lamports = BigInt(Math.floor(solAmount * LAMPORTS));
    if (lamports <= 0n) throw new Error('buy amount rounds to 0 lamports');
    const order = await this.execute(this.swapArgs(SOL_MINT, mint, lamports));
    const a = await this.amounts(order, mint, 'buy');
    return { signature: order.hash ?? null, solAmount: a.sol, tokenAmount: a.tokens, priceSol: a.sol / a.tokens };
  }

  async sell(mint: string, tokenAmount: number): Promise<Fill> {
    const bal = await this.chain.tokenBalance(mint);
    if (bal.raw <= 0n) throw new Error('no tokens of this mint in the wallet on-chain');
    const scale = 10 ** bal.decimals;
    let raw = BigInt(Math.floor(tokenAmount * scale));
    // Selling (almost) everything we hold: sell the exact on-chain balance, so no dust is left.
    const all = raw >= (bal.raw * 999n) / 1000n;
    if (all) raw = bal.raw;
    if (raw <= 0n) throw new Error('sell amount rounds to 0');
    const order = await this.execute(this.swapArgs(mint, SOL_MINT, raw));
    const a = await this.amounts(order, mint, 'sell');
    // When the whole balance went, report the requested amount so the position closes cleanly.
    return { signature: order.hash ?? null, solAmount: a.sol, tokenAmount: all ? tokenAmount : a.tokens };
  }

  async balance() {
    return this.chain.solBalance();
  }
}

const LAMPORTS = 1_000_000_000;
