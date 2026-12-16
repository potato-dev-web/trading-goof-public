import { SOL_MINT, netSellSol, txCostSol, type Executor, type PaperCosts } from './executor.js';
import type { JupiterApi } from './jupiter.js';
import type { Fill } from './types.js';

const LAMPORTS = 1e9;

/**
 * Paper executor that fills at REAL Jupiter quotes instead of the bot's own price model. Nothing is
 * signed or sent and no wallet is involved: it asks Jupiter's /order what a swap of this size would
 * return right now (route, price impact and Jupiter's fee are already inside the quote) and books that.
 * Only the fixed per-trade costs are added on top (priority fee + tip, network fee, token account
 * rent); the model's extra slippage and platform fee are NOT applied, Jupiter's quote replaces them.
 *
 * If Jupiter has no route or errors (rate limit, network), the trade fails exactly as it would live:
 * there is deliberately no fallback to the model price, so this shows what Jupiter would really do.
 */
export class JupiterPaperExecutor implements Executor {
  readonly mode = 'dry-run' as const;
  private decimalsCache = new Map<string, number>();

  constructor(
    private api: JupiterApi,
    private tokenDecimals: (mint: string) => Promise<number>,
    private costs: PaperCosts,
    private slippagePercent: number,
    private getBalance: () => number,
    /** Tokens we hold of `mint` (null = no position): decides rent on buy and refund on sell. */
    private held: (mint: string) => number | null = () => null,
    /**
     * Wait this long before asking Jupiter for the quote, so the fill is booked at the price that exists
     * AFTER the delay a live order has (build, sign, send, land), not at the price at the moment of the decision.
     */
    private delayMs = 0,
  ) {}

  private async decimals(mint: string): Promise<number> {
    const hit = this.decimalsCache.get(mint);
    if (hit !== undefined) return hit;
    const d = await this.tokenDecimals(mint);
    this.decimalsCache.set(mint, d);
    return d;
  }

  private async quote(input: string, output: string, amountRaw: bigint): Promise<bigint> {
    const order = await this.api.order({
      inputMint: input,
      outputMint: output,
      amount: amountRaw.toString(),
      slippageBps: String(Math.round(this.slippagePercent * 100)),
    });
    if (!order.outAmount) {
      throw new Error(`Jupiter gave no quote: ${order.errorMessage ?? order.error ?? `code ${order.errorCode ?? '?'}`}`);
    }
    if (order.outputMint && order.outputMint !== output) throw new Error('Jupiter quote has the wrong output token');
    if (order.inAmount && BigInt(order.inAmount) > amountRaw) throw new Error('Jupiter quote spends more than asked');
    const out = BigInt(order.outAmount);
    if (out <= 0n) throw new Error('Jupiter quote returns 0');
    return out;
  }

  async buy(mint: string, solAmount: number): Promise<Fill> {
    const lamports = BigInt(Math.floor(solAmount * LAMPORTS));
    if (lamports <= 0n) throw new Error('buy amount rounds to 0 lamports');
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    const outRaw = await this.quote(SOL_MINT, mint, lamports);
    const tokens = Number(outRaw) / 10 ** (await this.decimals(mint));
    const rent = this.held(mint) ? 0 : (this.costs.tokenAccountRentSol ?? 0);
    return {
      signature: null,
      solAmount: solAmount + txCostSol(this.costs) + rent,
      tokenAmount: tokens,
      priceSol: solAmount / tokens,
      priceSource: 'jupiter',
    };
  }

  async sell(mint: string, tokenAmount: number): Promise<Fill> {
    const dec = await this.decimals(mint);
    const raw = BigInt(Math.floor(tokenAmount * 10 ** dec));
    if (raw <= 0n) throw new Error('sell amount rounds to 0');
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    const outLamports = await this.quote(mint, SOL_MINT, raw);
    const gross = Number(outLamports) / LAMPORTS;
    const held = this.held(mint);
    const closes = held !== null && tokenAmount >= held * (1 - 1e-6);
    // Jupiter's quote already contains slippage-free price impact and fees: only fixed costs on top.
    const net = netSellSol(gross, { ...this.costs, slippagePercent: 0, platformFeePercent: 0 }, closes);
    return { signature: null, solAmount: net, tokenAmount, priceSol: gross / tokenAmount, priceSource: 'jupiter' };
  }

  async balance() {
    return this.getBalance();
  }
}
