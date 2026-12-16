import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { OrderAboveCapError, SOL_MINT, type BuyOptions, type ChainReader, type Executor, type SellOptions } from './executor.js';
import { log, short } from './logger.js';
import type { Fill } from './types.js';

/** Rent a new token account locks up (refunded when it is closed after a full sell). */
const TOKEN_ACCOUNT_RENT_SOL = 0.00203928;
/** Base fee of the close transaction (one signature, no priority fee), lamports. Same as closeAccounts.ts. */
const CLOSE_FEE_LAMPORTS = 5000;
/** A retry may widen slippage, but never past this (config validation warns above 30% in live mode). */
const MAX_RETRY_SLIPPAGE_PERCENT = 30;

/** GET /order response (Jupiter Swap API v2). Only the fields we use. */
export interface JupOrder {
  transaction?: string | null;
  requestId?: string;
  inputMint?: string;
  outputMint?: string;
  inAmount?: string;
  outAmount?: string;
  errorCode?: number | string;
  errorMessage?: string;
  error?: string;
}

/** POST /execute response. */
export interface JupExecute {
  status?: string;
  signature?: string;
  code?: number;
  error?: string;
  totalInputAmount?: string;
  totalOutputAmount?: string;
}

export interface JupiterApi {
  order(params: Record<string, string>): Promise<JupOrder>;
  execute(body: { signedTransaction: string; requestId: string }): Promise<JupExecute>;
}

/**
 * Jupiter Swap API v2 over HTTPS. Works without a key (keyless tier, ~0.5 requests/s, plenty
 * for copy trading); JUPITER_API_KEY raises the limit.
 */
export class JupiterHttp implements JupiterApi {
  constructor(
    private base = 'https://api.jup.ag/swap/v2',
    private apiKey?: string,
    private timeoutMs = 30_000,
  ) {}

  private async req<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json', ...(init.headers as Record<string, string>) };
    if (this.apiKey) headers['x-api-key'] = this.apiKey;
    const res = await fetch(`${this.base}${path}`, { ...init, headers, signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    if (!res.ok) {
      const msg = (body as { error?: string; errorMessage?: string } | null)?.error ?? (body as { errorMessage?: string } | null)?.errorMessage;
      throw new Error(`Jupiter ${path.split('?')[0]} HTTP ${res.status}: ${msg ?? text.slice(0, 200)}`);
    }
    return body as T;
  }

  order(params: Record<string, string>) {
    return this.req<JupOrder>(`/order?${new URLSearchParams(params)}`);
  }

  execute(body: { signedTransaction: string; requestId: string }) {
    return this.req<JupExecute>('/execute', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) {
    const v = B58.indexOf(ch);
    if (v < 0) throw new Error('not base58');
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch !== '1') break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/**
 * Wallet key from .env: the base58 string Phantom / Solflare export ("Export private key"), or a
 * JSON byte array (solana-keygen file). Never logged.
 */
export function loadKeypair(secret: string): Keypair {
  const s = secret.trim().replace(/^["']|["']$/g, '');
  let bytes: Uint8Array;
  try {
    bytes = s.startsWith('[') ? Uint8Array.from(JSON.parse(s) as number[]) : base58Decode(s);
  } catch {
    throw new Error('WALLET_PRIVATE_KEY is not a base58 key or a JSON byte array');
  }
  if (bytes.length !== 64) throw new Error(`WALLET_PRIVATE_KEY has ${bytes.length} bytes, expected 64`);
  return Keypair.fromSecretKey(bytes);
}

/** Lowest slippage a capped buy asks for, percent: below this ordinary noise would fail most orders. */
export const CAP_MIN_SLIPPAGE_PERCENT = 1;

/**
 * Slippage for a capped buy, percent: the room left between the drift the risk check saw and the cap, so the
 * on-chain minimum output keeps the worst fill at the cap. Never above the configured slippage, never below
 * CAP_MIN_SLIPPAGE_PERCENT. Unknown drift counts as 0.
 */
export function capSlippagePercent(checkDriftPercent: number | null, maxFillDriftPercent: number, configuredPercent: number): number {
  const d = Math.max(0, checkDriftPercent ?? 0);
  const room = (1 - (1 + d / 100) / (1 + maxFillDriftPercent / 100)) * 100;
  return Math.min(configuredPercent, Math.max(CAP_MIN_SLIPPAGE_PERCENT, room));
}

/** How far the order's own price (SOL in / tokens quoted) is above the target's fill, percent. */
export function orderDriftPercent(solIn: number, outRaw: bigint, decimals: number, targetPriceSol: number): number {
  const tokens = Number(outRaw) / 10 ** decimals;
  return (solIn / tokens / targetPriceSol - 1) * 100;
}

export interface JupiterOptions {
  slippagePercent: number;
}

/** Closes the empty token account of a mint after a full sell and returns the SOL gained (0 when nothing closed). Never throws. */
export interface AccountCloser {
  closeEmpty(mint: string): Promise<number>;
}

/**
 * Live executor through Jupiter: ask /order for a swap transaction, check it (right wallet pays,
 * right tokens, right amount), sign it locally with our burner wallet, hand it to /execute which
 * lands it. Amounts come from the confirmed transaction on-chain. One submit per trade, never
 * retried: anything ambiguous after sending throws "may still land ... NOT recorded".
 */
export class JupiterExecutor implements Executor {
  readonly mode = 'live' as const;
  private wallet: string;

  constructor(
    private api: JupiterApi,
    private chain: ChainReader,
    private keypair: Keypair,
    private o: JupiterOptions,
    private closer?: AccountCloser,
  ) {
    this.wallet = keypair.publicKey.toBase58();
  }

  /** Stopwatch of the last swap() call, ms: Jupiter /order, then sign + /execute until it reports landed. */
  private lastSwapMs = { order: 0, execute: 0 };

  private async swap(
    input: string,
    output: string,
    amountRaw: bigint,
    extraSlippagePercent = 0,
    /** Capped buy: this slippage instead of the configured one, and a check run on the order before signing. */
    capped?: { slippagePercent: number; check: (order: JupOrder) => Promise<void> },
  ) {
    const t0 = Date.now();
    const slippage = capped
      ? capped.slippagePercent
      : Math.max(this.o.slippagePercent, Math.min(MAX_RETRY_SLIPPAGE_PERCENT, this.o.slippagePercent + Math.max(0, extraSlippagePercent)));
    const order = await this.api.order({
      inputMint: input,
      outputMint: output,
      amount: amountRaw.toString(),
      taker: this.wallet,
      slippageBps: String(Math.round(slippage * 100)),
    });
    if (!order.transaction || !order.requestId) {
      throw new Error(`Jupiter gave no swap: ${order.errorMessage ?? order.error ?? `code ${order.errorCode ?? '?'}`}`);
    }
    // Never sign what we didn't ask for.
    if (order.inputMint && order.inputMint !== input) throw new Error('Jupiter order has the wrong input token');
    if (order.outputMint && order.outputMint !== output) throw new Error('Jupiter order has the wrong output token');
    if (order.inAmount && BigInt(order.inAmount) > amountRaw) throw new Error('Jupiter order spends more than asked');
    if (capped) await capped.check(order);
    const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, 'base64'));
    const signers = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures).map((k) => k.toBase58());
    if (!signers.includes(this.wallet)) throw new Error('Jupiter transaction is not for our wallet');
    tx.sign([this.keypair]);
    const signed = Buffer.from(tx.serialize()).toString('base64');
    const t1 = Date.now();

    let res: JupExecute;
    try {
      res = await this.api.execute({ signedTransaction: signed, requestId: order.requestId });
    } catch (e) {
      throw new Error(
        `Jupiter execute failed after sending (${e instanceof Error ? e.message : e}). ` +
          'It may still land: check the wallet; the bot did NOT record it.',
      );
    }
    if (res.status !== 'Success' || !res.signature) {
      const landed = res.signature ? ` (tx ${res.signature})` : '';
      throw new Error(`Jupiter swap ${res.status ?? 'unknown'}${landed}: ${res.error ?? `code ${res.code ?? '?'}`}`);
    }
    this.lastSwapMs = { order: t1 - t0, execute: Date.now() - t1 };
    return res;
  }

  private async amounts(res: JupExecute, mint: string, side: 'buy' | 'sell') {
    const d = await this.chain.txDelta(res.signature!, mint).catch(() => null);
    if (d && d.lamports !== 0 && d.tokens !== 0) return { sol: Math.abs(d.lamports) / 1e9, tokens: Math.abs(d.tokens) };
    if (res.totalInputAmount && res.totalOutputAmount) {
      const { decimals } = await this.chain.tokenBalance(mint);
      const solRaw = Number(side === 'buy' ? res.totalInputAmount : res.totalOutputAmount);
      const tokRaw = Number(side === 'buy' ? res.totalOutputAmount : res.totalInputAmount);
      return { sol: solRaw / 1e9, tokens: tokRaw / 10 ** decimals };
    }
    throw new Error(`swap landed (tx ${res.signature}) but amounts unreadable. Check the wallet; the bot did NOT record it.`);
  }

  async buy(mint: string, solAmount: number, _fallbackPriceSol?: number | null, opts: BuyOptions = {}): Promise<Fill> {
    const lamports = BigInt(Math.floor(solAmount * 1e9));
    if (lamports <= 0n) throw new Error('buy amount rounds to 0 lamports');
    const cap = opts.cap && opts.cap.maxFillDriftPercent > 0 && opts.cap.targetPriceSol > 0 ? opts.cap : undefined;
    let capped: { slippagePercent: number; check: (order: JupOrder) => Promise<void> } | undefined;
    if (cap) {
      const slippagePercent = capSlippagePercent(cap.checkDriftPercent, cap.maxFillDriftPercent, this.o.slippagePercent);
      // Read the decimals while /order runs; the check waits for them only after the order is back.
      const decimals = this.chain.mintDecimals ? this.chain.mintDecimals(mint).catch(() => null) : Promise.resolve(null);
      const check = async (order: JupOrder) => {
        const dec = await decimals;
        const out = order.outAmount ? BigInt(order.outAmount) : 0n;
        const head =
          `cap BUY ${short(mint)}: check ${cap.checkDriftPercent === null ? '?' : `${cap.checkDriftPercent >= 0 ? '+' : ''}${cap.checkDriftPercent.toFixed(1)}%`}, ` +
          `slippage ${slippagePercent.toFixed(1)}%, max ${cap.maxFillDriftPercent}%`;
        if (dec === null || out <= 0n) {
          log.info(`${head}, order price not checked (${dec === null ? 'no decimals' : 'no outAmount'})`);
          return;
        }
        const d = orderDriftPercent(Number(lamports) / 1e9, out, dec, cap.targetPriceSol);
        const tag = `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`;
        if (d > cap.maxFillDriftPercent) {
          log.info(`${head}, order ${tag}: NOT sent`);
          throw new OrderAboveCapError(`order price ${tag} above target's fill (max ${cap.maxFillDriftPercent}%), not sent`);
        }
        log.info(`${head}, order ${tag}`);
      };
      capped = { slippagePercent, check };
    }
    const res = await this.swap(SOL_MINT, mint, lamports, 0, capped);
    const sw = this.lastSwapMs;
    const tA = Date.now();
    const a = await this.amounts(res, mint, 'buy');
    // Stopwatch, ms: order = Jupiter quote + transaction; execute = sign, send, until Jupiter reports it landed
    // (the price is fixed by then); amounts = reading the confirmed transaction afterwards.
    log.info(`timing exec BUY ${short(mint)}: order ${sw.order} execute ${sw.execute} amounts ${Date.now() - tA}`);
    // Entry PRICE for the stop-loss: SOL the swap itself spent per token. a.sol also holds the token-account
    // rent and fees, which would make the entry look about 10% too expensive.
    const swapSol = res.totalInputAmount ? Number(res.totalInputAmount) / 1e9 : a.sol;
    const priceSol = a.tokens > 0 && swapSol > 0 ? swapSol / a.tokens : undefined;
    // Where the SOL went, from the confirmed transaction: the swap itself, and everything else the wallet paid.
    if (res.totalInputAmount) {
      const extra = a.sol - swapSol;
      log.info(
        `cost ${short(mint)} buy: swap ${swapSol.toFixed(5)} SOL, wallet paid ${a.sol.toFixed(5)} SOL, extra ${extra.toFixed(5)} SOL ` +
          `(network and priority fees, plus the rent of a new token account: about ${TOKEN_ACCOUNT_RENT_SOL.toFixed(5)} SOL, ` +
          `more for some token types; it comes back when the account is closed)`,
      );
    }
    return { signature: res.signature!, solAmount: a.sol, tokenAmount: a.tokens, priceSol };
  }

  async sell(mint: string, tokenAmount: number, _fallbackPriceSol?: number | null, opts: SellOptions = {}): Promise<Fill> {
    const tB = Date.now();
    const bal = await this.chain.tokenBalance(mint);
    const balanceMs = Date.now() - tB;
    if (bal.raw <= 0n) throw new Error('no tokens of this mint in the wallet on-chain');
    let raw = BigInt(Math.floor(tokenAmount * 10 ** bal.decimals));
    const all = raw >= (bal.raw * 999n) / 1000n; // (almost) everything: sell the exact balance, no dust
    if (all) raw = bal.raw;
    if (raw <= 0n) throw new Error('sell amount rounds to 0');
    const res = await this.swap(mint, SOL_MINT, raw, opts.extraSlippagePercent);
    const sw = this.lastSwapMs;
    const tA = Date.now();
    const a = await this.amounts(res, mint, 'sell');
    const tC = Date.now();
    // Full sell: close the now-empty token account and book the rent that comes back as part of the proceeds.
    // When the balance read told us the rent locked in the account, book it now and close in the background
    // (the close takes ~2 s and would hold up the next copied trade); rentAdjust corrects the books if the
    // close returns a different amount (e.g. it failed: the rent then waits for sweep-accounts).
    let rent = 0;
    let rentAdjust: Promise<number> | undefined;
    if (all && this.closer) {
      if (bal.lamports !== undefined && bal.lamports > 0) {
        const booked = Math.max(0, bal.lamports - CLOSE_FEE_LAMPORTS) / 1e9;
        rent = booked;
        const closer = this.closer;
        rentAdjust = closer
          .closeEmpty(mint)
          .then((got) => {
            log.info(`timing exec CLOSE ${short(mint)}: ${Date.now() - tC} ms (background), rent back ${got.toFixed(5)} SOL`);
            return got - booked;
          })
          .catch(() => -booked);
      } else {
        rent = await this.closer.closeEmpty(mint);
      }
    }
    // Stopwatch, ms: balance = reading our token balance before selling; order/execute as for buys (the price is
    // fixed when execute returns); amounts and close happen after the sale landed (bookkeeping only; close is ~0
    // here when it runs in the background, see "timing exec CLOSE").
    log.info(
      `timing exec SELL ${short(mint)}: balance ${balanceMs} order ${sw.order} execute ${sw.execute} ` +
        `amounts ${tC - tA} close ${Date.now() - tC}` +
        (opts.extraSlippagePercent ? ` (retry, slippage +${opts.extraSlippagePercent}%)` : ''),
    );
    if (res.totalOutputAmount) {
      const swapOut = Number(res.totalOutputAmount) / 1e9;
      log.info(
        `cost ${short(mint)} sell: swap returned ${swapOut.toFixed(5)} SOL, wallet received ${a.sol.toFixed(5)} SOL ` +
          `(network and priority fees ${(swapOut - a.sol).toFixed(5)} SOL)` +
          (rent > 0 ? `, plus ${rent.toFixed(5)} SOL of token-account rent back` : ''),
      );
    }
    const fill: Fill = { signature: res.signature!, solAmount: a.sol + rent, tokenAmount: all ? tokenAmount : a.tokens };
    if (rentAdjust) fill.rentAdjust = rentAdjust;
    return fill;
  }

  async balance() {
    return this.chain.solBalance();
  }
}
