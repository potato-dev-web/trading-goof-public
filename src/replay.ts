import { netSellSol, txCostSol, type PaperCosts } from './executor.js';

/**
 * Offline replay of a target wallet: what would copying it have returned with OUR delay and OUR costs?
 * Pure functions (no database, no network) so they can be unit-tested; src/tools/replay.ts does the I/O.
 *
 * Model, per round trip (first buy of a token until the sell that takes 98%+ of what the wallet held):
 *   - we buy `sizeSol` at the wallet's price plus `driftPct` (we land after it), paying the platform fee, the pool
 *     fee and extra slippage like the paper executor, plus tx cost and token-account rent;
 *   - each sell of the wallet sells the same fraction of OUR tokens at its price minus `driftPct`, through
 *     `netSellSol` (slippage, platform fee, tx cost, rent refund when that is configured);
 *   - later buys of the same token by the wallet are ignored (we only copy the opening buy);
 *   - round trips shorter than `minHoldSec` are skipped (we could not have been in time), unpriced ones are dropped.
 * Partial sells each pay a tx cost here; the live bot postpones tiny ones (limits.minSellSol), so this is slightly harsh.
 */

export interface ReplaySwap {
  mint: string;
  side: 'buy' | 'sell';
  /** ms. */
  ts: number;
  /** SOL per token the wallet traded at; null when it was not recorded. */
  priceSol: number | null;
  /** Share of the wallet's balance a sell took (0-1); null = unknown, treated as everything. */
  fractionSold: number | null;
}

export interface ReplayOpts {
  sizeSol: number;
  /** We buy this many percent above the wallet's price and sell this many below it. */
  driftPct: number;
  /** Skip round trips shorter than this. */
  minHoldSec: number;
  costs: PaperCosts;
  /** Pool fee per trade, percent (curve or DEX). */
  poolFeePct: number;
}

export interface RoundTrip {
  mint: string;
  openedTs: number;
  closedTs: number;
  holdSec: number;
  costSol: number;
  proceedsSol: number;
  pnlSol: number;
}

export interface SimResult {
  trips: RoundTrip[];
  /** Closed round trips with prices on every swap (before the hold filter). */
  eligible: number;
  /** Eligible round trips dropped for being shorter than `minHoldSec`. */
  skippedShort: number;
}

interface OpenTrip {
  openedTs: number;
  tokens: number;
  costSol: number;
  proceedsSol: number;
  priced: boolean;
}

const valid = (p: number | null): p is number => p !== null && Number.isFinite(p) && p > 0;

/** Walk one wallet's swaps (any order is sorted by time) and simulate our copy of each round trip. */
export function simulateWallet(swaps: ReplaySwap[], o: ReplayOpts): SimResult {
  const c = o.costs;
  const ordered = [...swaps].sort((a, b) => a.ts - b.ts);
  const open = new Map<string, OpenTrip>();
  const trips: RoundTrip[] = [];
  let eligible = 0;
  let skippedShort = 0;

  for (const s of ordered) {
    const t = open.get(s.mint);
    if (s.side === 'buy') {
      if (t) continue; // already in: we copy only the opening buy
      if (!valid(s.priceSol)) {
        open.set(s.mint, { openedTs: s.ts, tokens: 0, costSol: 0, proceedsSol: 0, priced: false });
        continue;
      }
      const buyPrice = s.priceSol * (1 + o.driftPct / 100);
      const intoPool = o.sizeSol * (1 - c.platformFeePercent / 100);
      const tokens = ((intoPool * (1 - o.poolFeePct / 100)) / buyPrice) * (1 - c.slippagePercent / 100);
      open.set(s.mint, {
        openedTs: s.ts,
        tokens,
        costSol: o.sizeSol + txCostSol(c) + (c.tokenAccountRentSol ?? 0),
        proceedsSol: 0,
        priced: true,
      });
      continue;
    }

    if (!t) continue; // a sell of something bought before the sample: nothing of ours to sell
    let f = s.fractionSold ?? 1;
    if (f >= 0.98) f = 1;
    if (t.priced && !valid(s.priceSol)) t.priced = false;
    if (t.priced) {
      const sold = t.tokens * f;
      const gross = sold * s.priceSol! * (1 - o.driftPct / 100) * (1 - o.poolFeePct / 100);
      t.proceedsSol += netSellSol(gross, c, f === 1);
      t.tokens -= sold;
    }
    if (f < 1) continue;

    open.delete(s.mint);
    if (!t.priced) continue;
    eligible++;
    const holdSec = (s.ts - t.openedTs) / 1000;
    if (holdSec < o.minHoldSec) {
      skippedShort++;
      continue;
    }
    trips.push({
      mint: s.mint,
      openedTs: t.openedTs,
      closedTs: s.ts,
      holdSec,
      costSol: t.costSol,
      proceedsSol: t.proceedsSol,
      pnlSol: t.proceedsSol - t.costSol,
    });
  }
  return { trips, eligible, skippedShort };
}

export interface ReplayStats {
  roundTrips: number;
  winRate: number;
  /** Gross profit / gross loss; Infinity when there is no loss. */
  profitFactor: number;
  netSol: number;
  /** Net result without the single best trade: a wallet that lives off one lucky coin scores low here. */
  netSolWithoutBest: number;
  medianHoldSec: number;
}

export function summarizeTrips(trips: RoundTrip[]): ReplayStats {
  if (trips.length === 0) {
    return { roundTrips: 0, winRate: 0, profitFactor: 0, netSol: 0, netSolWithoutBest: 0, medianHoldSec: 0 };
  }
  const pnl = trips.map((t) => t.pnlSol);
  const net = pnl.reduce((a, b) => a + b, 0);
  const wins = pnl.filter((p) => p > 0);
  const gain = wins.reduce((a, b) => a + b, 0);
  const lossSum = -pnl.filter((p) => p < 0).reduce((a, b) => a + b, 0);
  const holds = trips.map((t) => t.holdSec).sort((a, b) => a - b);
  return {
    roundTrips: trips.length,
    winRate: wins.length / trips.length,
    profitFactor: lossSum > 0 ? gain / lossSum : gain > 0 ? Infinity : 0,
    netSol: net,
    netSolWithoutBest: net - Math.max(...pnl),
    medianHoldSec: holds[Math.floor(holds.length / 2)]!,
  };
}

export interface WalletReplay extends ReplayStats {
  wallet: string;
  eligible: number;
  skippedShort: number;
}

/** Replay every wallet with at least `minTrips` priced, closed round trips; best (net without best trade) first. */
export function rankWallets(byWallet: Map<string, ReplaySwap[]>, o: ReplayOpts, minTrips = 10): WalletReplay[] {
  const out: WalletReplay[] = [];
  for (const [wallet, swaps] of byWallet) {
    const sim = simulateWallet(swaps, o);
    if (sim.eligible < minTrips) continue;
    out.push({ wallet, eligible: sim.eligible, skippedShort: sim.skippedShort, ...summarizeTrips(sim.trips) });
  }
  return out.sort((a, b) => b.netSolWithoutBest - a.netSolWithoutBest);
}
