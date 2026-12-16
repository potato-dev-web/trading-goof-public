import type { Config } from './config.js';
import { OrderAboveCapError, type Executor } from './executor.js';
import { log, short, sol } from './logger.js';
import type { Notifier } from './notifier.js';
import type { RiskEngine } from './risk.js';
import type { ClosedPosition, Store } from './store.js';
import type { TargetSwap } from './types.js';

const tokenLink = (mint: string) => `<https://gmgn.ai/sol/token/${mint}|${short(mint)}>`;
const txLink = (sig: string, label: string) => `<https://solscan.io/tx/${sig}|${label}>`;

/** Turns a decoded target swap into our own trade (or a logged rejection). */
export class Copier {
  constructor(
    private store: Store,
    private risk: RiskEngine,
    private exec: Executor,
    private notifier: Notifier,
    private notify: Config['notify'],
    private label: (wallet: string) => string,
    private solPln: () => Promise<number | null> = async () => null,
    /** Name of a strategy book (e.g. "cluster"), shown on its log lines and Slack messages. */
    private book = '',
  ) {}

  /** Re-entry cooldown set when a position closes (minutes; 0 = off). Set from the book's limits in index.ts. */
  reentryCooldown = { minutes: 0, lossMinutes: 0 };
  /** Mirrored partial sells worth less than this (SOL, estimated) are postponed and merged into the next one. 0 = off. */
  minSellSol = 0;
  /**
   * mint -> share of the current position whose mirrored sale was postponed (see handleSell). In memory on
   * purpose: after a restart the worst case is that a postponed slice waits for the target's next sell, the
   * reconcile check, the stop-loss or max hold. Nothing is lost, only delayed.
   */
  private deferred = new Map<string, number>();

  /**
   * PAPER ONLY. A sell that keeps failing because no route can quote the coin (liquidity pulled, coin dead)
   * is booked as sold for 0 SOL once the first such failure is this old. 0 = off (live never writes off).
   */
  writeOffNoQuoteMs = 0;
  /** mint -> time of the first "no quote" sell failure in the current run of failures. */
  private noQuoteSince = new Map<string, number>();

  /** Sell failures that mean "nobody will buy this coin" (as opposed to a network or RPC hiccup). */
  static isNoQuote(reason: string): boolean {
    return /failed to get quotes|no route|could not find any route|COULD_NOT_FIND_ANY_ROUTE|TOKEN_NOT_TRADABLE/i.test(reason);
  }

  /** Paper: close the position at 0 SOL (counted as a full loss), with the usual SELL line and TRADE SUMMARY. */
  async recordWriteOff(mint: string, why: string): Promise<ClosedPosition | null> {
    const pos = this.store.getPosition(mint);
    if (!pos) return null;
    const reason = `written off at 0 SOL: ${why}`;
    const closed = this.store.reducePosition(mint, pos.token_amount, pos.cost_sol, 0, this.exec.mode, await this.solPln());
    this.store.recordTrade({
      mode: this.exec.mode,
      targetSignature: `writeoff:${mint}:${Date.now()}`,
      wallet: pos.source_wallet,
      mint,
      side: 'sell',
      status: 'filled',
      solAmount: 0,
      tokenAmount: pos.token_amount,
      pnlSol: -pos.cost_sol,
      ourSignature: null,
      reason,
    });
    this.noQuoteSince.delete(mint);
    log.trade(`${this.bk()}SELL ${short(mint)} 100% (WRITE-OFF) -> 0 SOL pnl -${pos.cost_sol.toFixed(4)} SOL [${this.exec.mode}, ${why}]`);
    if (this.notify.trades) {
      this.notifier.send(
        `:skull: *WRITE-OFF* ${tokenLink(mint)} -> 0 SOL, PnL *-${pos.cost_sol.toFixed(4)} SOL*${this.tag()}\n${why}. Booked as a full loss; no more sell attempts.`,
      );
    }
    if (closed) {
      this.deferred.delete(mint);
      const mins = this.reentryCooldown.lossMinutes;
      if (mins > 0) this.store.setCooldown(mint, Date.now() + mins * 60_000, 'written off');
      this.summarize(closed, 'written off');
    }
    return closed;
  }

  private bk() {
    return this.book ? `[${this.book}] ` : '';
  }

  /** Round-trip summary (all buys and sells of one token), sent when a position fully closes. */
  /** Called after every full close (the round trip's numbers and the summary badge, e.g. 'written off'). */
  onClosed: ((c: ClosedPosition, badge: string) => void) | null = null;
  /** Called after every refused buy (risk check said no), with the reason. Used by the what-if log. */
  onRejected: ((swap: TargetSwap, reason: string) => void) | null = null;
  /** Called after every filled buy, with the id of the trade row (used by the dip-buy shadow log). */
  onBought: ((swap: TargetSwap, tradeId: number) => void) | null = null;
  /** Called when the executor failed a buy that passed the checks. */
  onBuyFailed: ((swap: TargetSwap, reason: string) => void) | null = null;

  private summarize(c: ClosedPosition, badge = '') {
    try {
      this.onClosed?.(c, badge);
    } catch (e) {
      log.warn('onClosed hook failed:', e instanceof Error ? e.message : e);
    }
    const sign = (n: number) => (n >= 0 ? '+' : '');
    const pln = (s: number) => (c.solPln == null ? 'n/a' : `${(s * c.solPln).toFixed(2)} PLN`);
    const pnlPln = c.solPln == null ? 'PLN n/a' : `${sign(c.pnlSol)}${(c.pnlSol * c.solPln).toFixed(2)} PLN`;
    const held = formatDuration(c.closedTs - c.openedTs);
    const result = `${sign(c.pnlSol)}${c.pnlSol.toFixed(4)} SOL | ${pnlPln} | ${sign(c.pnlPct)}${c.pnlPct.toFixed(1)}%`;

    log.trade(
      `${this.bk()}SUMMARY ${short(c.mint)} [${c.mode}${badge ? `, ${badge}` : ''}] held ${held}: in ${sol(c.costSol)}, out ${sol(c.proceedsSol)}, ` +
        `PnL ${result}`,
    );
    if (this.notify.trades) {
      this.notifier.send(
        `${c.pnlSol >= 0 ? ':white_check_mark:' : ':x:'} *TRADE SUMMARY* ${tokenLink(c.mint)}${this.tag()}${badge ? ` _(${badge})_` : ''}\n` +
          `${this.book === 'momentum' || this.book === 'dipbuy' ? 'Strategy' : 'Copied'} *${this.label(c.sourceWallet)}*, held ${held}\n` +
          `In: ${sol(c.costSol)} (${pln(c.costSol)})\n` +
          `Out: ${sol(c.proceedsSol)} (${pln(c.proceedsSol)})\n` +
          `*PnL: ${result}*` +
          (c.solPln == null ? '' : `\n_PLN at close: 1 SOL = ${c.solPln.toFixed(2)} PLN_`),
      );
    }
  }

  /**
   * One line for a position that is still open after a partial sell: what went in, what came out so far,
   * the profit already realized, and how much of it is still held (by cost).
   */
  private runningRecap(p: { total_cost_sol: number; proceeds_sol: number; cost_sol: number }): string {
    const soldCost = p.total_cost_sol - p.cost_sol;
    const realized = p.proceeds_sol - soldCost;
    const heldPct = p.total_cost_sol > 0 ? (p.cost_sol / p.total_cost_sol) * 100 : 0;
    return (
      `_Position so far: in ${sol(p.total_cost_sol)}, out ${sol(p.proceeds_sol)}, ` +
      `realized ${realized >= 0 ? '+' : ''}${realized.toFixed(4)} SOL, ${heldPct.toFixed(0)}% still open_`
    );
  }

  async handle(swap: TargetSwap) {
    if (swap.side === 'buy') await this.handleBuy(swap);
    else await this.handleSell(swap);
  }

  private tag() {
    return (this.exec.mode === 'dry-run' ? ' _[dry-run]_' : '') + (this.book ? ` _[${this.book}]_` : '');
  }

  private skipped(swap: TargetSwap, reason: string) {
    log.skip(`${swap.side} ${short(swap.mint)}: ${reason}`);
    if (this.notify.skips) {
      this.notifier.send(
        `:no_entry_sign: Skipped ${swap.side} ${tokenLink(swap.mint)} from *${this.label(swap.wallet)}*: ${reason}`,
      );
    }
  }

  private failed(swap: TargetSwap, reason: string) {
    log.error(`${swap.side} ${short(swap.mint)} failed: ${reason}`);
    if (this.notify.errors) {
      this.notifier.send(`:x: ${swap.side.toUpperCase()} ${tokenLink(swap.mint)} failed: ${reason}`);
    }
  }

  private async handleBuy(swap: TargetSwap) {
    const base = {
      mode: this.exec.mode,
      targetSignature: swap.signature,
      wallet: swap.wallet,
      mint: swap.mint,
      side: 'buy' as const,
    };
    // Any error inside the checks (RPC down, bad data) means "don't buy", never a crash.
    const tCheck0 = Date.now();
    const d = await this.risk.checkBuy(swap).catch((e: unknown) => ({
      ok: false as const,
      reason: `risk check error: ${e instanceof Error ? e.message : String(e)}`,
    }));
    const tChecked = Date.now();
    if (!d.ok) {
      this.store.recordTrade({ ...base, status: 'rejected', reason: d.reason });
      this.skipped(swap, d.reason);
      try {
        this.onRejected?.(swap, d.reason);
      } catch (e) {
        log.warn('onRejected hook failed:', e instanceof Error ? e.message : e);
      }
      return;
    }
    try {
      const fill = d.cap
        ? await this.exec.buy(swap.mint, d.solAmount, swap.priceSol, { cap: d.cap })
        : await this.exec.buy(swap.mint, d.solAmount, swap.priceSol);
      this.store.addToPosition(swap.mint, swap.wallet, fill.tokenAmount, fill.solAmount, fill.priceSol);
      if (this.exec.mode === 'dry-run') {
        this.store.setPaperBalance(this.store.getPaperBalance() - fill.solAmount);
      }
      const tradeId = this.store.recordTrade({
        ...base,
        status: 'filled',
        solAmount: fill.solAmount,
        tokenAmount: fill.tokenAmount,
        ourSignature: fill.signature,
      });
      try {
        this.onBought?.(swap, tradeId);
      } catch (e) {
        log.warn('onBought hook failed:', e instanceof Error ? e.message : e);
      }
      log.trade(
        `${this.bk()}BUY  ${short(swap.mint)} ${sol(fill.solAmount)} -> ${fill.tokenAmount.toFixed(2)} tokens ` +
          `[${this.exec.mode}${fill.priceSource ? `, ${fill.priceSource} price` : ''}]` +
          // Stopwatch: ms from the target's block time (whole seconds, so +-1 s) to our fill.
          (swap.blockTime ? ` (${Date.now() - swap.blockTime * 1000} ms after target block)` : ''),
      );
      const t = swap.timing;
      if (t) {
        // Stopwatch breakdown, all ms. detect = target block time (whole seconds, +-1000) to our receipt;
        // fetch = receipt to parsed tx; queue = waiting behind earlier swaps; check = risk checks;
        // order = the buy itself (paper: includes simulatedDelayMs). total = target block to our fill.
        const tDone = Date.now();
        const detect = swap.blockTime ? t.receivedAt - swap.blockTime * 1000 : NaN;
        log.info(
          `timing BUY ${short(swap.mint)}: detect ${Number.isNaN(detect) ? '?' : detect} fetch ${t.parsedAt - t.receivedAt} ` +
            `queue ${t.startedAt - t.parsedAt} check ${tChecked - tCheck0} order ${tDone - tChecked} ` +
            `total ${swap.blockTime ? tDone - swap.blockTime * 1000 : '?'}`,
        );
      }
      if (this.notify.trades) {
        this.notifier.send(
          `:large_green_circle: *BUY* ${tokenLink(swap.mint)} ${sol(fill.solAmount)}${this.tag()}\n` +
            (swap.signature.startsWith('signal:')
              ? `Signal from *${this.label(swap.wallet)}* (market data, no wallet copied)`
              : `Copied *${this.label(swap.wallet)}* (${txLink(swap.signature, `${sol(swap.solAmount)}`)})`) +
            (fill.signature ? ` · ${txLink(fill.signature, 'our tx')}` : ''),
        );
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (e instanceof OrderAboveCapError) {
        // Not a failure: the order was checked and never signed, nothing was spent. Same as a drift skip.
        this.store.recordTrade({ ...base, status: 'rejected', reason });
        this.skipped(swap, reason);
        return;
      }
      this.store.recordTrade({ ...base, status: 'failed', reason });
      this.failed(swap, reason);
      try {
        this.onBuyFailed?.(swap, reason);
      } catch (err) {
        log.warn('onBuyFailed hook failed:', err instanceof Error ? err.message : err);
      }
    }
  }

  private async handleSell(swap: TargetSwap) {
    const tCheck0 = Date.now();
    const pos = this.store.getPosition(swap.mint);
    if (!pos) return; // we never bought this token: nothing to mirror
    const base = {
      mode: this.exec.mode,
      targetSignature: swap.signature,
      wallet: swap.wallet,
      mint: swap.mint,
      side: 'sell' as const,
    };
    const d = this.risk.checkSell(swap, pos);
    if (!d.ok) {
      this.store.recordTrade({ ...base, status: 'rejected', reason: d.reason });
      this.skipped(swap, d.reason);
      return;
    }
    // Dust guard: a tiny partial sale returns almost nothing and still pays the tx cost. Postpone it and
    // merge it with the target's next sells (never leave dust behind either).
    const f = Math.min(1, d.tokenAmount / pos.token_amount);
    const prev = this.deferred.get(swap.mint) ?? 0;
    let combined = 1 - (1 - prev) * (1 - f);
    const est = pos.token_amount * combined * swap.priceSol; // gross SOL
    const restEst = pos.token_amount * (1 - combined) * swap.priceSol;
    if (restEst < this.minSellSol) combined = 1;
    if (combined < 1 && est < this.minSellSol) {
      this.deferred.set(swap.mint, combined);
      const reason = `sell below minSellSol, deferred (${(combined * 100).toFixed(0)}% pending)`;
      this.store.recordTrade({ ...base, status: 'rejected', reason });
      this.skipped(swap, reason);
      return;
    }
    this.deferred.delete(swap.mint);
    const tChecked = Date.now();
    const sold = await this.sellPosition(swap.mint, pos.token_amount * combined, {
      wallet: swap.wallet,
      targetSignature: swap.signature,
      fallbackPriceSol: swap.priceSol,
      why: `Mirrored *${this.label(swap.wallet)}* (${txLink(swap.signature, 'target tx')})`,
    });
    const t = swap.timing;
    if (t && sold) {
      // Same stopwatch as BUY, all ms. sell = the whole sale including bookkeeping after it landed
      // (the executor's own "timing exec SELL" line shows when the swap itself landed).
      const tDone = Date.now();
      const detect = swap.blockTime ? t.receivedAt - swap.blockTime * 1000 : NaN;
      log.info(
        `timing SELL ${short(swap.mint)}: detect ${Number.isNaN(detect) ? '?' : detect} fetch ${t.parsedAt - t.receivedAt} ` +
          `queue ${t.startedAt - t.parsedAt} check ${tChecked - tCheck0} sell ${tDone - tChecked} ` +
          `total ${swap.blockTime ? tDone - swap.blockTime * 1000 : '?'}`,
      );
    }
  }

  /**
   * Sell on our own initiative (stop-loss, take-profit, max hold, target left the token some
   * other way). `fraction` of the current position, at the live price.
   */
  /**
   * The position was closed outside the bot (sold by hand in a wallet app). Nothing is traded: the
   * database position is closed, the trade is recorded and the usual SELL line and TRADE SUMMARY are sent,
   * clearly marked as manual. `source` says how good the proceeds figure is.
   */
  async recordManualClose(
    mint: string,
    info: { proceedsSol: number; source: 'on-chain' | 'estimate' | 'unknown'; signatures: string[]; note?: string },
  ): Promise<ClosedPosition | null> {
    const pos = this.store.getPosition(mint);
    if (!pos) return null;
    const how =
      info.source === 'on-chain'
        ? 'proceeds read from the wallet transaction'
        : info.source === 'estimate'
          ? 'proceeds ESTIMATED from the last price the bot saw (sell transaction not found)'
          : 'proceeds UNKNOWN (sell transaction not found, no recent price), PnL for this piece is not real';
    const reason = `closed manually: ${how}${info.note ? `; ${info.note}` : ''}`;
    const costPortion = pos.cost_sol;
    const pnl = info.proceedsSol - costPortion;
    const closed = this.store.reducePosition(
      mint,
      pos.token_amount,
      costPortion,
      info.proceedsSol,
      this.exec.mode,
      await this.solPln(),
    );
    this.store.recordTrade({
      mode: this.exec.mode,
      targetSignature: `manual:${info.signatures[0] ?? 'wallet-reconcile'}`,
      wallet: pos.source_wallet,
      mint,
      side: 'sell',
      status: 'filled',
      solAmount: info.proceedsSol,
      tokenAmount: pos.token_amount,
      pnlSol: pnl,
      ourSignature: info.signatures[0] ?? null,
      reason,
    });
    const pnlText = `${pnl >= 0 ? '+' : ''}${pnl.toFixed(4)} SOL`;
    log.trade(`${this.bk()}SELL ${short(mint)} 100% (MANUAL) -> ${sol(info.proceedsSol)} pnl ${pnlText} [${this.exec.mode}, ${how}]`);
    if (this.notify.trades) {
      const links = info.signatures.slice(0, 3).map((s, i) => txLink(s, `tx ${i + 1}`)).join(' · ');
      this.notifier.send(
        `:hand: *SELL (manual)* 100% ${tokenLink(mint)} -> ${sol(info.proceedsSol)}, PnL *${pnlText}*${this.tag()}\n` +
          `You sold this outside the bot; the bot noticed the wallet no longer holds it. ${how}.` +
          (links ? ` ${links}` : ''),
      );
    }
    if (closed) {
      const mins = closed.pnlSol < 0 ? this.reentryCooldown.lossMinutes : this.reentryCooldown.minutes;
      if (mins > 0) this.store.setCooldown(mint, Date.now() + mins * 60_000, 'closed manually');
      this.deferred.delete(mint);
      this.summarize(closed, info.source === 'on-chain' ? 'closed manually' : `closed manually, PnL ${info.source}`);
    }
    return closed;
  }

  async exit(
    mint: string,
    fraction: number,
    reason: string,
    /** mirror: the exit follows the target (it moved part of its tokens), so the minSellSol dust guard applies
     *  like for a mirrored sell. valueSol: current value of the whole position, for that guard (cost if unknown). */
    opts: { mirror?: boolean; valueSol?: number } = {},
  ): Promise<boolean> {
    const pos = this.store.getPosition(mint);
    if (!pos) return true; // already closed
    let f = fraction > 0.98 ? 1 : fraction;
    if (opts.mirror && f < 1 && this.minSellSol > 0) {
      // Same rule as handleSell: postpone a slice worth less than minSellSol and merge it with later ones;
      // never leave less than minSellSol behind.
      const value = opts.valueSol !== undefined && opts.valueSol > 0 ? opts.valueSol : pos.cost_sol;
      const prev = this.deferred.get(mint) ?? 0;
      let combined = 1 - (1 - prev) * (1 - f);
      if (value * (1 - combined) < this.minSellSol) combined = 1;
      if (combined < 1 && value * combined < this.minSellSol) {
        this.deferred.set(mint, combined);
        log.info(`exit ${short(mint)} postponed: ${reason}; slice below minSellSol (${(combined * 100).toFixed(0)}% pending)`);
        return true;
      }
      this.deferred.delete(mint);
      f = combined;
    }
    log.info(`exit ${short(mint)} ${(f * 100).toFixed(0)}%: ${reason}`);
    return this.sellPosition(mint, pos.token_amount * f, {
      wallet: pos.source_wallet,
      targetSignature: `exit:${reason}`,
      fallbackPriceSol: null,
      why: `Exit: ${reason}`,
    });
  }

  /**
   * Fast retry of a failed sell: up to `sellRetry.attempts` more tries, `sellRetry.delaysMs` apart, each with
   * `sellRetry.slippageStepPercent` more slippage (the executor caps it). Only for failures where nothing was
   * sold (no swap offered, swap failed on-chain, HTTP error before sending). Never retried: "may still land"
   * (the sale may have happened), "amounts unreadable" (it did happen), "no tokens" (nothing left to sell).
   */
  sellRetry = { attempts: 3, delaysMs: [800, 1200, 1600], slippageStepPercent: 5 };
  /** Waits between retries; replaceable in tests. */
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  private async sellWithRetry(mint: string, tokenAmount: number, fallbackPriceSol: number | null) {
    for (let attempt = 0; ; attempt++) {
      try {
        const extra = attempt * this.sellRetry.slippageStepPercent;
        return await this.exec.sell(mint, tokenAmount, fallbackPriceSol, extra > 0 ? { extraSlippagePercent: extra } : undefined);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const retryable = !/may still land|amounts unreadable|no tokens of this mint|rounds to 0/.test(msg);
        const maxRetries = this.exec.mode === 'live' ? this.sellRetry.attempts : 0;
        if (!retryable || attempt >= maxRetries) {
          throw attempt > 0 ? new Error(`${msg} (after ${attempt + 1} attempts)`) : e;
        }
        const wait = this.sellRetry.delaysMs[Math.min(attempt, this.sellRetry.delaysMs.length - 1)] ?? 1000;
        log.warn(`sell ${short(mint)} attempt ${attempt + 1} failed (${msg}); retrying in ${wait} ms with more slippage`);
        await this.sleep(wait);
        // Sold elsewhere meanwhile (reconcile, manual close): stop.
        if (!this.store.getPosition(mint)) throw new Error(`position closed during sell retries (${msg})`);
      }
    }
  }

  private async sellPosition(
    mint: string,
    tokenAmount: number,
    ctx: { wallet: string; targetSignature: string; fallbackPriceSol: number | null; why: string },
  ): Promise<boolean> {
    const pos = this.store.getPosition(mint);
    if (!pos) return true;
    const base = {
      mode: this.exec.mode,
      targetSignature: ctx.targetSignature,
      wallet: ctx.wallet,
      mint,
      side: 'sell' as const,
    };
    try {
      const fill = await this.sellWithRetry(mint, Math.min(tokenAmount, pos.token_amount), ctx.fallbackPriceSol);
      if (fill.rentAdjust) {
        // The token-account close runs in the background; its rent is already in fill.solAmount. Fix the books
        // later only if the close returned a different amount (usually it does not).
        void fill.rentAdjust.then((d) => {
          if (Math.abs(d) < 1e-9) return;
          this.store.adjustSellProceeds(mint, fill.signature, d);
          log.warn(
            `close ${short(mint)}: rent back differs from booked by ${d >= 0 ? '+' : ''}${d.toFixed(5)} SOL; trade and PnL corrected` +
              (d < 0 ? ' (an unclosed account is recovered by sweep-accounts)' : ''),
          );
        });
      }
      const costPortion = pos.cost_sol * (fill.tokenAmount / pos.token_amount);
      const pnl = fill.solAmount - costPortion;
      const willClose = fill.tokenAmount >= pos.token_amount * (1 - 1e-6);
      const closed = this.store.reducePosition(
        mint,
        fill.tokenAmount,
        costPortion,
        fill.solAmount,
        this.exec.mode,
        willClose ? await this.solPln() : null,
      );
      if (this.exec.mode === 'dry-run') {
        this.store.setPaperBalance(this.store.getPaperBalance() + fill.solAmount);
      }
      this.store.recordTrade({
        ...base,
        status: 'filled',
        solAmount: fill.solAmount,
        tokenAmount: fill.tokenAmount,
        pnlSol: pnl,
        ourSignature: fill.signature,
        reason: ctx.targetSignature.startsWith('exit:') ? ctx.targetSignature.slice(5) : null,
      });
      const pct = ((fill.tokenAmount / pos.token_amount) * 100).toFixed(0);
      const pnlText = `${pnl >= 0 ? '+' : ''}${pnl.toFixed(4)} SOL`;
      // Still open after this sale: show where the whole position stands so far (the full TRADE SUMMARY
      // only comes when the last piece is sold).
      const rest = closed ? undefined : this.store.getPosition(mint);
      const recap = rest ? this.runningRecap(rest) : '';
      log.trade(
        `${this.bk()}SELL ${short(mint)} ${pct}% -> ${sol(fill.solAmount)} pnl ${pnlText} ` +
          `[${this.exec.mode}${fill.priceSource ? `, ${fill.priceSource} price` : ''}]` +
          (rest ? ` | ${recap.replace(/[_*]/g, '')}` : ''),
      );
      if (this.notify.trades) {
        this.notifier.send(
          `${pnl >= 0 ? ':moneybag:' : ':small_red_triangle_down:'} *SELL* ${pct}% ${tokenLink(mint)} ` +
            `-> ${sol(fill.solAmount)}, PnL *${pnlText}*${this.tag()}\n${ctx.why}` +
            (fill.signature ? ` · ${txLink(fill.signature, 'our tx')}` : '') +
            (rest ? `\n${recap}` : ''),
        );
      }
      if (closed) {
        this.deferred.delete(mint);
        const mins = closed.pnlSol < 0 ? this.reentryCooldown.lossMinutes : this.reentryCooldown.minutes;
        if (mins > 0) this.store.setCooldown(mint, Date.now() + mins * 60_000, closed.pnlSol < 0 ? 'closed at a loss' : 'closed');
        this.summarize(closed);
      }
      this.noQuoteSince.delete(mint);
      return true;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      this.store.recordTrade({ ...base, status: 'failed', reason });
      log.error(`sell ${short(mint)} failed: ${reason}`);
      const noQuote = Copier.isNoQuote(reason);
      const writeOff = this.exec.mode === 'dry-run' && this.writeOffNoQuoteMs > 0 && noQuote;
      if (!noQuote) this.noQuoteSince.delete(mint);
      const since = this.noQuoteSince.get(mint);
      if (writeOff && since === undefined) this.noQuoteSince.set(mint, Date.now());
      // Paper write-off on: post only the first "no quote" failure, not every retry.
      if (this.notify.errors && !(writeOff && since !== undefined)) {
        this.notifier.send(
          `:x: SELL ${tokenLink(mint)} failed: ${reason}` +
            (writeOff ? ` (paper: written off at 0 if still unsellable in ${Math.round(this.writeOffNoQuoteMs / 60_000)} min)` : ''),
        );
      }
      if (writeOff && since !== undefined && Date.now() - since >= this.writeOffNoQuoteMs) {
        const mins = Math.round((Date.now() - since) / 60_000);
        await this.recordWriteOff(mint, `no sell quote for ${mins} min (${reason})`);
        return true;
      }
      return false;
    }
  }
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}
