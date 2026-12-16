import fs from 'node:fs';
import { log, short } from './logger.js';
import { autoPauseSince, type Config, type WalletConfig } from './config.js';
import type { PriceService } from './pricing.js';
import { paperCosts, txCostSol, type BuyCap } from './executor.js';
import { startOfUtcDay, type Store } from './store.js';
import type { TokenInfoService } from './tokenInfo.js';
import { holderSummary, rugReasons } from './rugCheck.js';
import type { Position, TargetSwap } from './types.js';

/** `cap`: hard maximum fill price for the live executor (only when limits.maxFillDriftPercent > 0). */
export type BuyDecision = { ok: true; solAmount: number; cap?: BuyCap } | { ok: false; reason: string };
export type SellDecision = { ok: true; tokenAmount: number } | { ok: false; reason: string };

/**
 * Kill switches (files in the working directory):
 *   STOP      no new buys; sells and safety exits still run, so open positions can be closed.
 *   STOP_ALL  nothing at all: no buys, no sells, no exits.
 */
export const killSwitchActive = () => fs.existsSync('STOP') || fs.existsSync('STOP_ALL');
export const hardStopActive = () => fs.existsSync('STOP_ALL');

const no = (reason: string) => ({ ok: false as const, reason });

export class RiskEngine {
  constructor(
    private cfg: Config,
    private store: Store,
    private tokens: TokenInfoService,
    private balance: () => Promise<number>,
    private prices?: PriceService,
  ) {}

  /** Wallets currently auto-paused (for one-time alerts). */
  private pausedWallets = new Set<string>();
  /** Called once when a wallet becomes paused. */
  onPause: (wallet: string, reason: string) => void = () => {};
  /** Wallet roster (discovery on): which wallets may open new positions. Unset = config `enabled`. */
  isActive?: (wallet: string) => boolean;
  /** Extra gate run after the token checks (e.g. trend score). Returns a reason to skip, or null. */
  extraBuyCheck?: (swap: TargetSwap) => Promise<string | null>;
  /** Sell-route probe (limits.sellProbe): SOL a buy of `solAmount` would return if sold straight back. Throws / returns {error} when no sell route. */
  sellProbe?: (mint: string, solAmount: number) => Promise<{ returnedSol: number } | { error: string }>;
  /** Where target hold times are read (a strategy book borrows the main store's target history). */
  holdHistory?: Store;
  /** Unrealized PnL of open positions (SOL), counted in the daily loss limit. */
  unrealizedPnl: () => number = () => 0;

  private paused(wallet: string, reason: string): BuyDecision {
    if (!this.pausedWallets.has(wallet)) {
      this.pausedWallets.add(wallet);
      this.onPause(wallet, reason);
    }
    return no(`wallet auto-paused: ${reason}`);
  }

  /**
   * Daily loss limit in SOL. With maxDailyLossPercent it is that share of the equity at the start of the UTC day,
   * estimated as cash + cost basis of open positions - realized PnL since midnight. Fails closed (limit 0) if that
   * equity is not positive.
   */
  private async dailyLossLimit(realizedSinceMidnight: number): Promise<number> {
    const L = this.cfg.limits;
    if (!(L.maxDailyLossPercent && L.maxDailyLossPercent > 0)) return L.maxDailyLossSol;
    const openCost = this.store.listPositions().reduce((s, p) => s + p.cost_sol, 0);
    const startEquity = (await this.balance()) + openCost - realizedSinceMidnight;
    return Math.max(0, startEquity) * (L.maxDailyLossPercent / 100);
  }

  walletConfig(address: string): WalletConfig | undefined {
    return this.cfg.wallets.find((w) => w.address === address);
  }

  async checkBuy(swap: TargetSwap): Promise<BuyDecision> {
    const checkStart = Date.now();
    const L = this.cfg.limits;
    const w = this.walletConfig(swap.wallet);
    const active = this.isActive ? this.isActive(swap.wallet) : Boolean(w?.enabled);
    if (!active) return no(this.isActive ? 'wallet not on the active roster' : 'wallet disabled');
    if (killSwitchActive()) return no('kill switch active (STOP or STOP_ALL file present)');
    if (L.blocklist.includes(swap.mint)) return no('token on blocklist');
    if (L.allowlist.length > 0 && !L.allowlist.includes(swap.mint)) return no('token not on allowlist');
    // Re-entry cooldown (persisted, starts when the last position closed). Adding to an open position is fine.
    const pos0 = this.store.getPosition(swap.mint);
    if (!pos0) {
      const until = this.store.cooldownUntil(swap.mint);
      if (until > Date.now()) {
        return no(`token on re-entry cooldown for ${Math.ceil((until - Date.now()) / 60_000)} more min`);
      }
    }
    if (swap.solAmount < L.minTargetBuySol) {
      return no(`target buy ${swap.solAmount.toFixed(4)} SOL below minTargetBuySol`);
    }

    // Auto-pause: judge each wallet by OUR copied results (they include our real delay and costs).
    // The lookback window rolls, so a paused wallet resumes once old losses age out.
    const since = autoPauseSince(L, Date.now());
    const ws = this.store.walletStats(swap.wallet, since);
    if (ws.closed >= L.autoPauseMinTrades && ws.pnlSol < 0 && -ws.pnlSol >= (L.autoPauseMinLossSol ?? 0)) {
      return this.paused(swap.wallet, `copied PnL ${ws.pnlSol.toFixed(4)} SOL over ${ws.closed} trades in ${L.autoPauseLookbackDays}d`);
    }
    if (L.autoPauseMaxConsecutiveLosses > 0 && ws.consecutiveLosses >= L.autoPauseMaxConsecutiveLosses) {
      return this.paused(swap.wallet, `${ws.consecutiveLosses} losing copies in a row`);
    }
    this.pausedWallets.delete(swap.wallet);

    // Hold-time filter: a wallet that dumps within seconds can't be copied profitably,
    // because our copy lands after its buy and its sell lands right after ours.
    if (L.minTargetMedianHoldSec > 0) {
      const holds = (this.holdHistory ?? this.store).targetHoldTimes(swap.wallet);
      if (holds.length >= L.minHoldSamples) {
        const sorted = [...holds].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)]!;
        if (median < L.minTargetMedianHoldSec) {
          return no(`target median hold ${Math.round(median)}s < ${L.minTargetMedianHoldSec}s (${holds.length} round trips)`);
        }
      } else if (L.blockUntilHoldKnown) {
        return no(`target hold time unknown yet (${holds.length}/${L.minHoldSamples} round trips seen)`);
      }
    }

    const pos = this.store.getPosition(swap.mint);
    if (!pos && this.store.openPositionCount() >= L.maxOpenPositions) {
      return no(`maxOpenPositions (${L.maxOpenPositions}) reached`);
    }
    // Hard cap: counts realized losses since midnight UTC and ignores manual resets of the daily counters,
    // so resetting the normal limit can never buy more than one extra limit's worth of losses.
    const sinceMidnight = this.store.realizedPnlSince(startOfUtcDay());
    const dailyLimit = await this.dailyLossLimit(sinceMidnight);
    if (sinceMidnight <= -2 * dailyLimit) {
      return no(`hard daily loss cap hit (realized ${sinceMidnight.toFixed(4)} SOL since midnight UTC, cap ${(-2 * dailyLimit).toFixed(4)})`);
    }
    const realized = this.store.realizedPnlToday();
    const unrealized = Math.min(0, this.unrealizedPnl()); // open losses count, open gains don't
    if (realized + unrealized <= -dailyLimit) {
      return no(
        `daily loss limit hit (realized ${realized.toFixed(4)} + open ${unrealized.toFixed(4)} SOL)`,
      );
    }

    // Sizing, then clamp to every budget.
    const sizing = w?.sizing ?? this.cfg.defaults.sizing;
    const balance = await this.balance();
    let size: number;
    switch (sizing.mode) {
      case 'fixed':
        size = sizing.value;
        break;
      case 'percent_of_target':
        size = (swap.solAmount * sizing.value) / 100;
        break;
      case 'percent_of_balance':
        size = (balance * sizing.value) / 100;
        break;
    }
    size = Math.min(
      size,
      L.maxSolPerTrade,
      L.maxSolPerDay - this.store.solSpentToday(),
      L.maxSolPerToken - (pos?.cost_sol ?? 0),
      // leave room for tx fees, plus rent when this buy opens a new token account
      balance - txCostSol(paperCosts(this.cfg.dryRun)) - (pos ? 0 : this.cfg.dryRun.tokenAccountRentSol),
    );
    if (!Number.isFinite(size)) return no('size not computable');
    if (size < L.minSolPerTrade || size <= 0) {
      return no(`size ${Math.max(size, 0).toFixed(4)} SOL below minSolPerTrade (budget or balance exhausted)`);
    }
    // Fixed costs per round trip (two tx fees, plus rent that is not refunded) as a share of this trade. On small
    // trades they alone can exceed what a coin typically moves; no strategy tuning fixes that.
    if (L.maxFixedCostPercent > 0) {
      const c = paperCosts(this.cfg.dryRun);
      const rent = pos || c.rentRefundedOnClose ? 0 : (c.tokenAccountRentSol ?? 0);
      const fixed = 2 * txCostSol(c) + rent;
      const fixedPct = (fixed / size) * 100;
      if (fixedPct > L.maxFixedCostPercent) {
        return no(`fixed costs ${fixedPct.toFixed(1)}% of a ${size.toFixed(4)} SOL trade (max ${L.maxFixedCostPercent}%)`);
      }
    }

    // Token checks last: they need network calls. `lap` times each network step for the CHECKTIME log line.
    // `wait` = signal -> start of the checks (queue; signal time is whole seconds, so +-1 s), `early` = the cheap checks and the balance read before the first network step.
    const lap: string[] = [];
    if (swap.blockTime) lap.push(`wait ${Math.max(0, checkStart - swap.blockTime * 1000)}`);
    let lapAt = Date.now();
    lap.push(`early ${lapAt - checkStart}`);
    const mark = (name: string) => {
      const x = Date.now();
      lap.push(`${name} ${x - lapAt}`);
      lapAt = x;
    };
    const checkTime = () =>
      `CHECKTIME ${short(swap.mint)}: ${swap.blockTime ? `${Date.now() - swap.blockTime * 1000} ms since the signal, ` : ''}steps (ms) ${lap.join(', ')}`;
    const info = await this.tokens.get(swap.mint);
    mark('info');
    if (L.rejectMintAuthority && info.mintAuthority) return no('mint authority still active');
    if (L.rejectFreezeAuthority && info.freezeAuthority) return no('freeze authority still active');
    if (L.rejectMayhem && info.mayhem) return no('pump.fun Mayhem-mode coin (rejectMayhem)');
    if (info.onCurve && !L.allowBondingCurve) return no('token still on pump.fun curve (allowBondingCurve off)');
    const minLiq = info.onCurve ? L.minCurveLiquidityUsd : L.minLiquidityUsd;
    const where = info.onCurve ? `curve ${info.curve!.progressPct.toFixed(0)}%` : 'dex';
    if (minLiq > 0 && (info.liquidityUsd == null || info.liquidityUsd < minLiq)) {
      const liq = info.liquidityUsd == null ? 'unknown' : Math.round(info.liquidityUsd);
      return no(`liquidity ${liq} USD below ${minLiq} (${where})`);
    }
    // A/B tagging (log only): which live limits would have rejected this buy?
    const ref = L.liveReference;
    const loose: string[] = [];
    if (ref) {
      if (ref.minTargetBuySol != null && swap.solAmount < ref.minTargetBuySol) {
        loose.push(`target buy ${swap.solAmount.toFixed(4)} SOL (live min ${ref.minTargetBuySol})`);
      }
      const refLiq = info.onCurve ? ref.minCurveLiquidityUsd : ref.minLiquidityUsd;
      if (refLiq != null && refLiq > 0 && info.liquidityUsd != null && info.liquidityUsd < refLiq) {
        loose.push(`${where} liquidity ${Math.round(info.liquidityUsd)} USD (live min ${refLiq})`);
      }
    }
    if (L.minMarketCapUsd > 0 && (info.marketCapUsd == null || info.marketCapUsd < L.minMarketCapUsd)) {
      return no(`market cap ${info.marketCapUsd ?? 'unknown'} USD below ${L.minMarketCapUsd}`);
    }
    if (L.maxMarketCapUsd > 0 && (info.marketCapUsd == null || info.marketCapUsd > L.maxMarketCapUsd)) {
      return no(`market cap ${info.marketCapUsd ?? 'unknown'} USD above ${L.maxMarketCapUsd}`);
    }

    // Rug check reads start NOW, in parallel with the price and sell-probe steps (they took ~2.6 s on their own,
    // the main reason buys were refused as too slow). The result is judged after the probe, as before.
    // Cost: a coin refused by the price or probe step has still paid for the holder reads.
    const rc = L.rugCheck;
    const rugStart = Date.now();
    let rugDone = 0;
    const rugRead =
      rc && rc.mode !== 'off'
        ? this.tokens
            .holders(swap.mint, info.creator ?? null, rc.maxCreatorFundedPct > 0 ? rc.fundingTxLimit : 0)
            .catch(() => null)
            .finally(() => (rugDone = Date.now()))
        : null;

    if (this.extraBuyCheck) {
      const why = await this.extraBuyCheck(swap);
      if (why) return no(why);
    }

    // Stale-price guard: by the time our copy lands the price may already have run
    // (the target's own buy, other copy bots). Don't chase it.
    let checkDrift: number | null = null;
    let priceAt = 0;
    if (this.prices) {
      const q = await this.prices.quote(swap.mint);
      mark('price');
      priceAt = Date.now();
      if (!q) {
        // Fail closed: without a live price we can't check drift, impact or exit value.
        if (L.requireLivePrice) return no('no live price for token (requireLivePrice)');
      } else if (L.maxPriceDriftPercent > 0) {
        if (!(swap.priceSol > 0) || !Number.isFinite(swap.priceSol)) return no('target price invalid');
        const drift = (q.priceSol / swap.priceSol - 1) * 100;
        checkDrift = drift;
        if (drift > L.maxPriceDriftPercent) {
          return no(`price already ${drift.toFixed(0)}% above target's fill (max ${L.maxPriceDriftPercent}%)`);
        }
        if (ref?.maxPriceDriftPercent != null && ref.maxPriceDriftPercent > 0 && drift > ref.maxPriceDriftPercent) {
          loose.push(`drift ${drift.toFixed(0)}% (live max ${ref.maxPriceDriftPercent}%)`);
        }
      }
    }

    // Sell-route probe: can this coin be sold back, and at what round-trip cost? (Jupiter only, no RPC credits.)
    if (L.sellProbe?.enabled && this.sellProbe) {
      const r = await this.sellProbe(swap.mint, size).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
      mark('probe');
      if ('error' in r) return no(`no sell route: ${r.error}`);
      const lossPct = (1 - r.returnedSol / size) * 100;
      log.info(`SELLPROBE ${short(swap.mint)}: ${size.toFixed(4)} SOL in -> ${r.returnedSol.toFixed(4)} SOL back (round trip ${lossPct >= 0 ? '-' : '+'}${Math.abs(lossPct).toFixed(1)}%)`);
      if (L.sellProbe.maxRoundTripLossPct > 0 && lossPct > L.sellProbe.maxRoundTripLossPct) {
        return no(`sell probe: round trip loses ${lossPct.toFixed(1)}% (max ${L.sellProbe.maxRoundTripLossPct}%)`);
      }
    }

    // Rug check verdict (reads started before the price step). `rug` = extra wait after the probe, `rugRead` = the reads' own time.
    if (rc && rugRead) {
      const h = await rugRead;
      mark('rug');
      lap.push(`rugRead ${rugDone - rugStart}`);
      if (!h) {
        log.info(`RUGCHECK ${short(swap.mint)}: holders unreadable (buy allowed)`);
      } else {
        const why = rugReasons(h, rc);
        if (why.length && rc.mode === 'block') return no(`rug check: ${why.join('; ')} [${holderSummary(h)}]`);
        log.info(`RUGCHECK ${short(swap.mint)} ${why.length ? 'WOULD BLOCK' : 'ok'}: ${holderSummary(h)}${why.length ? ' -> ' + why.join('; ') : ''}`);
      }
    }

    // The checks can take seconds on a slow RPC: re-check the price if the first quote is > 1.5 s old.
    if (this.prices && L.maxPriceDriftPercent > 0 && priceAt > 0 && Date.now() - priceAt > 1500 && swap.priceSol > 0) {
      const q2 = await this.prices.quote(swap.mint);
      mark('requote');
      if (q2) {
        const drift2 = (q2.priceSol / swap.priceSol - 1) * 100;
        if (drift2 > L.maxPriceDriftPercent) {
          return no(`price ran to ${drift2.toFixed(0)}% above the signal during the checks (max ${L.maxPriceDriftPercent}%)`);
        }
      }
    }
    if ((L.maxSignalAgeMs ?? 0) > 0 && swap.blockTime) {
      const age = Date.now() - swap.blockTime * 1000;
      if (age > L.maxSignalAgeMs!) log.info(checkTime());
      if (age > L.maxSignalAgeMs!) return no(`too slow: checks done ${(age / 1000).toFixed(1)} s after the signal (max ${(L.maxSignalAgeMs! / 1000).toFixed(0)} s)`);
    }

    if (lap.length > 4) log.info(checkTime());
    if (loose.length > 0) log.info(`LOOSE ${short(swap.mint)} ${short(swap.wallet)}: ${loose.join('; ')}`);
    if (L.maxFillDriftPercent > 0 && swap.priceSol > 0 && Number.isFinite(swap.priceSol)) {
      return {
        ok: true,
        solAmount: size,
        cap: { targetPriceSol: swap.priceSol, checkDriftPercent: checkDrift, maxFillDriftPercent: L.maxFillDriftPercent },
      };
    }
    return { ok: true, solAmount: size };
  }

  /** Mirror the fraction the target sold. Only sells mirrored from the wallet that opened the position. */
  // Disabled wallets still get their sells mirrored: disabling stops new copies, it must not
  // strand positions we already hold.
  checkSell(swap: TargetSwap, pos: Position): SellDecision {
    const w = this.walletConfig(swap.wallet);
    if (hardStopActive()) return no('hard stop active (STOP_ALL file present)');
    if (!(w?.mirrorSells ?? this.cfg.defaults.mirrorSells)) return no('mirrorSells off');
    if (pos.source_wallet !== swap.wallet) return no('position opened by another wallet');
    if (swap.preTokenBalance <= 0) return no('target pre-balance unknown');

    let fraction = Math.min(1, swap.tokenAmount / swap.preTokenBalance);
    if (fraction > 0.98) fraction = 1; // target dumped (almost) all: exit fully
    return { ok: true, tokenAmount: pos.token_amount * fraction };
  }
}
