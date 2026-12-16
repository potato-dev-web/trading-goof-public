import { Connection, PublicKey } from '@solana/web3.js';
import type { Config } from './config.js';
import type { Copier } from './copier.js';
import { log, short } from './logger.js';
import { netSellSol, type PaperCosts } from './executor.js';
import { sellOut, type PriceService, type Quote } from './pricing.js';
import { hardStopActive } from './risk.js';
import type { Store } from './store.js';
import type { Position } from './types.js';

const TICK_MS = 15_000;

export interface Extremes {
  worst: number;
  worstMin: number;
  best: number;
  bestMin: number;
  ticks: number;
  last: number;
}

/** One log line per closed position: price vs entry at the monitor's ticks (worst, best, last), minutes after entry. */
export function drawdownLine(mint: string, x: Extremes): string {
  const p = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`;
  return (
    `drawdown ${short(mint)}: worst ${p(x.worst)} at ${x.worstMin.toFixed(1)} min, best ${p(x.best)} at ${x.bestMin.toFixed(1)} min, ` +
    `last ${p(x.last)}, ticks ${x.ticks}`
  );
}
const RECONCILE_EVERY_TICKS = 20; // ~5 minutes

/** What a per-strategy exit profile can ask the monitor to do. 'stop' is confirmed (fresh re-read + on-chain veto) first. */
export type ProfileDecision =
  | { action: 'stop'; reason: string; belowPriceSol: number }
  | { action: 'sell'; fraction: number; reason: string };

/**
 * Per-strategy exit rules, run on the monitor's tick for every open position with a quote and an entry price.
 * Unset on the copy and momentum books, so they behave exactly as before.
 */
export interface ExitProfile {
  evaluate(pos: Position, q: Quote, ctx: { pricePct: number; heldMin: number }): ProfileDecision | null;
}

/**
 * Safety net for open positions, independent of the target's sells:
 * - stop-loss / take-profit on the live value of the position,
 * - max hold time,
 * - reconcile: if the target no longer holds the token (sold another way, or while we were
 *   offline), exit too.
 * Exits run through the bot's single queue (`enqueue`) so they never race with copy trades.
 */
export class PositionMonitor {
  private ticks = 0;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = new Set<string>();
  /** Latest exit value (after fees) of each open position, SOL. Updated every tick. */
  readonly values = new Map<string, number>();

  /** Unrealized PnL of open positions with a known value: exit value minus remaining cost. */
  unrealizedPnl(): number {
    let sum = 0;
    for (const pos of this.store.listPositions()) {
      const v = this.values.get(pos.mint);
      if (v !== undefined) sum += v - pos.cost_sol;
    }
    return sum;
  }

  constructor(
    private conn: Connection,
    private store: Store,
    private prices: PriceService,
    private copier: Copier,
    private limits: Config['limits'],
    private enqueue: (task: () => Promise<void>) => void,
    private costs: PaperCosts = { slippagePercent: 0, platformFeePercent: 0, feePerTradeSol: 0 },
  ) {}

  /** What selling the whole position now would return, after fees (same model as paper fills). */
  private exitValue(tokens: number, q: Quote): number {
    return netSellSol(sellOut(tokens, q), this.costs, true);
  }

  start() {
    void this.tick(true);
    this.timer = setInterval(() => void this.tick(false), TICK_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Failed exits per mint: retry with exponential backoff instead of hammering every tick. */
  private failures = new Map<string, { count: number; nextTryAt: number }>();
  /** Called when an exit keeps failing (3rd failure) so a human can step in. */
  onStuck: (mint: string, reason: string) => void = () => {};
  /** Delay before the stop-loss re-checks its price. 0 = fire on the first quote. */
  stopConfirmMs = 1200;
  private running = false;
  /** Max hold is skipped while the position is up at least minPct (net), until maxMinutes. Null = always sell at max hold. */
  maxHoldRunner: { minPct: number; maxMinutes: number } | null = null;
  /** Check that the source wallet still holds the token. Off for books with no source wallet (momentum). */
  reconcileTarget = true;
  /** Per-strategy exit rules (dip-buy). Null = only the limits above. */
  profile: ExitProfile | null = null;
  /** Extra check run on the startup tick and every ~5 minutes (live: close positions the wallet no longer holds). */
  onReconcile: (() => Promise<void>) | null = null;

  private requestExit(mint: string, fraction: number, reason: string, opts: { mirror?: boolean } = {}) {
    if (this.inFlight.has(mint)) return;
    if (hardStopActive()) return;
    const f = this.failures.get(mint);
    if (f && Date.now() < f.nextTryAt) return;
    this.inFlight.add(mint);
    this.enqueue(async () => {
      try {
        const ok = await this.copier.exit(mint, fraction, reason, { mirror: opts.mirror, valueSol: this.values.get(mint) });
        if (ok) {
          this.failures.delete(mint);
        } else {
          const count = (this.failures.get(mint)?.count ?? 0) + 1;
          const backoff = Math.min(600_000, 30_000 * 2 ** (count - 1));
          this.failures.set(mint, { count, nextTryAt: Date.now() + backoff });
          if (count === 3) this.onStuck(mint, `exit failed ${count} times (${reason}); retrying every ≤10 min`);
        }
      } finally {
        this.inFlight.delete(mint);
      }
    });
  }

  /** Called by the event loop when a target's balance of a token we hold dropped outside a SOL sell. */
  onTargetTokenDecrease(wallet: string, mint: string, fraction: number) {
    const pos = this.store.getPosition(mint);
    if (!pos || pos.source_wallet !== wallet) return;
    this.requestExit(mint, fraction, `target moved/sold ${(fraction * 100).toFixed(0)}% of its tokens without a SOL sale`, {
      mirror: true,
    });
  }

  private async tick(first: boolean) {
    // A slow RPC can make one tick outlast the interval; never run two at once.
    if (this.running) return;
    this.running = true;
    try {
      await this.tickInner(first);
    } finally {
      this.running = false;
    }
  }

  private async tickInner(first: boolean) {
    this.ticks++;
    const L = this.limits;
    const reconcile = first || this.ticks % RECONCILE_EVERY_TICKS === 0;
    const open = this.store.listPositions();
    // Live book: first drop positions the wallet no longer holds (sold by hand). Queued before any exit
    // below, so those exits find the position already closed.
    if (reconcile && this.onReconcile && open.length > 0) this.enqueue(this.onReconcile);
    for (const mint of this.values.keys()) if (!open.some((p) => p.mint === mint)) this.values.delete(mint);
    for (const [mint, x] of this.extremes) {
      if (open.some((p) => p.mint === mint)) continue;
      this.extremes.delete(mint);
      log.info(drawdownLine(mint, x));
    }
    for (const pos of open) {
      if (this.inFlight.has(pos.mint)) continue;
      try {
        const heldMin = (Date.now() - pos.opened_ts) / 60_000;
        if (L.maxHoldMinutes > 0 && heldMin >= L.maxHoldMinutes) {
          const run = this.maxHoldRunner;
          const v = this.values.get(pos.mint);
          const netPct = v !== undefined && pos.cost_sol > 0 ? (v / pos.cost_sol - 1) * 100 : null;
          const running = run !== null && netPct !== null && netPct >= run.minPct && heldMin < run.maxMinutes;
          if (!running) {
            this.requestExit(pos.mint, 1, `max hold ${L.maxHoldMinutes} min reached${run && heldMin >= run.maxMinutes ? ' (winner cap)' : ''}`);
            continue;
          }
        }

        const q = await this.prices.quote(pos.mint);
        this.trackBlind(pos.mint, q === null);
        if (q && pos.cost_sol > 0) {
          const value = this.exitValue(pos.token_amount, q);
          this.values.set(pos.mint, value);
          const pct = (value / pos.cost_sol - 1) * 100;
          // The stop looks at PRICE vs the entry price. `pct` is net of rent, tx cost and sell fees, so it
          // starts about 10% "down" and would stop positions out on a price dip of only a few percent.
          // Rows from before entry prices were recorded fall back to the net-value number.
          const hasEntry = pos.entry_price_sol != null && pos.entry_price_sol > 0;
          const pricePct = hasEntry ? (q.priceSol / pos.entry_price_sol! - 1) * 100 : pct;
          if (hasEntry) this.trackExtremes(pos.mint, pricePct, heldMin);
          if (L.stopLossPercent > 0 && pricePct <= -L.stopLossPercent) {
            // One bad quote (a thin-liquidity wick, a stale pool read) must not sell us out at the bottom of it.
            // Quote again; stop only if the price is still through the stop. The second look is `fresh`: it
            // re-reads the curve, the quote token's SOL value and SOL/USD, not the cached numbers behind the
            // first one. A curve priced in another token (e.g. PUMP) depends on those, so a bad reading of the
            // quote token would otherwise be "confirmed" by itself.
            let via = q.quoteAsset;
            if (this.stopConfirmMs > 0) {
              await new Promise((r) => setTimeout(r, this.stopConfirmMs));
              const q2 = await this.prices.quote(pos.mint, { fresh: true });
              const p2 = q2 && hasEntry ? (q2.priceSol / pos.entry_price_sol! - 1) * 100 : pricePct;
              if (p2 > -L.stopLossPercent) {
                log.info(`stop-loss on ${short(pos.mint)} not confirmed: price ${pricePct.toFixed(0)}% then ${p2.toFixed(0)}%, holding`);
                continue;
              }
              via = q2?.quoteAsset ?? via;
              // Both reads above come from the same price feed, so a feed that is behind confirms itself. For a
              // token on a PumpSwap pool, ask the chain too: the pool's vaults. If they say the price is not
              // through the stop, the feed is lagging: hold. (No readable pool, or no entry price: carry on.)
              if (hasEntry) {
                const chain = await this.chainReading(pos.mint);
                if (chain) {
                  const p3 = (chain.priceSol / pos.entry_price_sol! - 1) * 100;
                  if (p3 > -L.stopLossPercent) {
                    log.info(
                      `stop-loss on ${short(pos.mint)} not confirmed on-chain: feed says ${p2.toFixed(0)}%, pool vaults say ${p3.toFixed(0)}%, holding`,
                    );
                    continue;
                  }
                }
              }
            }
            if (via) log.info(`stop-loss on ${short(pos.mint)}: curve priced in ${short(via.mint)}, valued at ${via.solPerUnit.toPrecision(4)} SOL per unit`);
            this.requestExit(pos.mint, 1, hasEntry ? `stop-loss (price ${pricePct.toFixed(0)}%)` : `stop-loss (${pct.toFixed(0)}%)`);
            continue;
          }
          if (L.takeProfitPercent > 0 && pct >= L.takeProfitPercent) {
            this.requestExit(pos.mint, 1, `take-profit (+${pct.toFixed(0)}%)`);
            continue;
          }
          if (this.profile && hasEntry) {
            const d = this.profile.evaluate(pos, q, { pricePct, heldMin });
            if (d?.action === 'sell') {
              this.requestExit(pos.mint, d.fraction, d.reason);
              continue;
            }
            if (d?.action === 'stop') {
              if (await this.stopHolds(pos.mint, d.belowPriceSol)) continue;
              this.requestExit(pos.mint, 1, d.reason);
              continue;
            }
          }
        }

        if (reconcile && this.reconcileTarget) {
          const held = await this.targetBalance(pos.source_wallet, pos.mint);
          if (held === 0) this.requestExit(pos.mint, 1, 'target no longer holds this token');
        }
      } catch (e) {
        log.warn(`monitor ${short(pos.mint)}:`, e instanceof Error ? e.message : e);
      }
    }
  }

  /**
   * Same two-step confirmation as the percent stop, for a price-level stop: true when the stop should NOT fire
   * (a fresh re-read, or the pool's own vaults, say the price is still above the level).
   */
  private async stopHolds(mint: string, belowPriceSol: number): Promise<boolean> {
    if (this.stopConfirmMs <= 0) return false;
    await new Promise((r) => setTimeout(r, this.stopConfirmMs));
    const q2 = await this.prices.quote(mint, { fresh: true });
    if (q2 && q2.priceSol > belowPriceSol) {
      log.info(`stop on ${short(mint)} not confirmed: price back above the level, holding`);
      return true;
    }
    const chain = await this.chainReading(mint);
    if (chain && chain.priceSol > belowPriceSol) {
      log.info(`stop on ${short(mint)} not confirmed on-chain: pool vaults say the price is above the level, holding`);
      return true;
    }
    return false;
  }

  /** Longest the stop waits for the on-chain cross-check. A slow or hung read must never hold up a real stop. */
  chainCheckMs = 2500;

  /** The pool's on-chain price, or null if there is no readable pool, the read throws, or it takes too long. */
  private async chainReading(mint: string): Promise<Quote | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.prices.chainQuote(mint),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), this.chainCheckMs);
        }),
      ]);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Worst and best price vs entry seen by the monitor per open position (log only, to judge the stop level).
   * Logged as one `drawdown` line once the position is gone. Lost on restart; ticks are 15 s apart, so a
   * wick between ticks is not seen.
   */
  readonly extremes = new Map<string, Extremes>();

  private trackExtremes(mint: string, pct: number, heldMin: number) {
    const x = this.extremes.get(mint);
    if (!x) {
      this.extremes.set(mint, { worst: pct, worstMin: heldMin, best: pct, bestMin: heldMin, ticks: 1, last: pct });
      return;
    }
    x.ticks++;
    x.last = pct;
    if (pct < x.worst) {
      x.worst = pct;
      x.worstMin = heldMin;
    }
    if (pct > x.best) {
      x.best = pct;
      x.bestMin = heldMin;
    }
  }

  /** Consecutive ticks with no price per mint. */
  private blind = new Map<string, number>();
  static readonly BLIND_WARN_TICKS = 3;

  /**
   * No price means no stop-loss: the check above simply doesn't run. Say so out loud instead of staying
   * silent: after 3 ticks (about 45 s), then every 20 ticks (about 5 min) while it lasts.
   */
  private trackBlind(mint: string, noPrice: boolean) {
    if (!noPrice) {
      this.blind.delete(mint);
      return;
    }
    const n = (this.blind.get(mint) ?? 0) + 1;
    this.blind.set(mint, n);
    if (n === PositionMonitor.BLIND_WARN_TICKS || (n > PositionMonitor.BLIND_WARN_TICKS && n % 20 === 0)) {
      log.warn(`no live price for ${short(mint)} for ${n} ticks: stop-loss and take-profit are NOT protecting this position`);
    }
  }

  private async targetBalance(wallet: string, mint: string): Promise<number> {
    const res = await this.conn.getParsedTokenAccountsByOwner(new PublicKey(wallet), {
      mint: new PublicKey(mint),
    });
    return res.value.reduce(
      (sum, a) => sum + Number(a.account.data.parsed?.info?.tokenAmount?.uiAmountString ?? 0),
      0,
    );
  }
}
