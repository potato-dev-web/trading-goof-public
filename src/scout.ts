import { Connection, PublicKey } from '@solana/web3.js';
import type { Config } from './config.js';
import { log } from './logger.js';
import { parseSwap } from './parser.js';
import type { Store } from './store.js';
import type { TargetSwap } from './types.js';

/** What a wallet's recent history says about it. Built from its own on-chain swaps. */
export interface WalletStats {
  /** Decoded SOL<->token swaps in the sample. */
  swaps: number;
  /** All transactions per hour (swaps or not) over the sample span. Very high = bot/relayer. */
  txPerHour: number;
  /** Swaps per hour over the sample span. */
  swapsPerHour: number;
  lastSwapTs: number | null;
  /** Round trips: a token bought and then (almost) fully sold, inside the sample. */
  /** Round trips counted in the stats below: real closes plus stale unsold bags (see `staleBags`). */
  closedTrades: number;
  /** Positions held past `staleOpenSec` with no full sell: counted as closed trades with the rest written off. */
  staleBags: number;
  /** SOL cost still sitting in recent (not stale) open positions. Not in the PnL; shown for context. */
  openCostSol: number;
  distinctTokens: number;
  wins: number;
  winRate: number;
  /** SOL out minus SOL in over counted trades, minus our estimated copy costs (see `EvalOpts`). */
  netSol: number;
  /** Same, with the single best trade removed: kills "one lucky 100x" wallets. */
  netSolExBest: number;
  /** Gross wins / gross losses. Infinity when there were no losses. */
  profitFactor: number;
  medianHoldSec: number | null;
  medianBuySol: number | null;
  /** Rejected on transaction rate alone, history not read (cheap check). */
  quickReject?: boolean;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

export interface EvalOpts {
  /**
   * Our estimated cost of copying one round trip, as a % of the SOL put in (fees, slippage, rent;
   * see `copyCostPct`). Taken off every trade's PnL, so a wallet must beat our costs to look good.
   */
  costPct?: number;
  /**
   * Stress test: we enter this % worse than the target did (our delay). For the same SOL spent we get
   * 1/(1+x) of the tokens, so the sell proceeds shrink by the same factor. 0 = off.
   */
  entryPenaltyPct?: number;
  /** An open position older than this (vs the end of the sample) with no full sell is a stale bag. 0 = ignore open positions. */
  staleOpenSec?: number;
  /** "Now" in seconds for the stale check. Default: the latest swap in the sample. */
  nowSec?: number;
}

/**
 * Estimated cost of one copied round trip as a % of our trade size, from the dry-run fee model:
 * pool + platform fee + slippage on both legs, priority/network fees on both legs, and token-account
 * rent when it isn't refunded on close.
 */
export function copyCostPct(c: Pick<Config, 'dryRun'>, tradeSol: number): number {
  const d = c.dryRun;
  const perLegPct = d.platformFeePercent + Math.max(d.curveFeePercent, d.dexFeePercent) + d.assumedSlippagePercent;
  const fixedSol = 2 * (d.feePerTradeSol + d.networkFeeSol) + (d.rentRefundedOnClose ? 0 : d.tokenAccountRentSol);
  return 2 * perLegPct + (tradeSol > 0 ? (fixedSol / tradeSol) * 100 : 0);
}

/**
 * Turn a wallet's swaps into stats. Per token: SOL in, SOL out, tokens in, tokens out; a round
 * trip closes when 98%+ of the tokens bought have been sold. Sells of tokens bought before the
 * sample starts are ignored (we don't know their cost).
 *
 * Positions never fully sold are not skipped: a wallet that dumps its winners and keeps its rugs
 * would look perfect. One open longer than `staleOpenSec` is counted as a trade with whatever is
 * left written off (SOL out minus SOL in); younger ones are only reported in `openCostSol`.
 */
export function evaluateHistory(swaps: TargetSwap[], txTimesSec: number[] = [], opts: EvalOpts = {}): WalletStats {
  const sorted = [...swaps].sort((a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0));
  const open = new Map<string, { solIn: number; solOut: number; tokIn: number; tokOut: number; since: number }>();
  const trades: { pnl: number; holdSec: number; stale: boolean }[] = [];
  const cost = (solIn: number) => (solIn * (opts.costPct ?? 0)) / 100;
  const slip = 1 + Math.max(0, opts.entryPenaltyPct ?? 0) / 100;
  const pnlOf = (p: { solIn: number; solOut: number }) => p.solOut / slip - p.solIn - cost(p.solIn);
  for (const s of sorted) {
    const t = s.blockTime ?? 0;
    let p = open.get(s.mint);
    if (s.side === 'buy') {
      if (!p) open.set(s.mint, (p = { solIn: 0, solOut: 0, tokIn: 0, tokOut: 0, since: t }));
      p.solIn += s.solAmount;
      p.tokIn += s.tokenAmount;
    } else if (p) {
      p.solOut += s.solAmount;
      p.tokOut += s.tokenAmount;
      if (p.tokOut >= p.tokIn * 0.98) {
        trades.push({ pnl: pnlOf(p), holdSec: t - p.since, stale: false });
        open.delete(s.mint);
      }
    }
  }
  const lastT = sorted.reduce((m, s) => Math.max(m, s.blockTime ?? 0), 0);
  const nowSec = opts.nowSec ?? lastT;
  let openCostSol = 0;
  for (const p of open.values()) {
    if (opts.staleOpenSec && opts.staleOpenSec > 0 && nowSec - p.since >= opts.staleOpenSec) {
      trades.push({ pnl: pnlOf(p), holdSec: nowSec - p.since, stale: true });
    } else {
      openCostSol += Math.max(0, p.solIn - p.solOut);
    }
  }
  const times = sorted.map((s) => s.blockTime ?? 0).filter((t) => t > 0);
  const spanH = (xs: number[]) => (xs.length > 1 ? (Math.max(...xs) - Math.min(...xs)) / 3600 : 0);
  const rate = (n: number, h: number) => (h > 0 ? n / h : 0);
  const pnls = trades.map((t) => t.pnl);
  const gains = pnls.filter((p) => p > 0).reduce((a, b) => a + b, 0);
  const losses = -pnls.filter((p) => p < 0).reduce((a, b) => a + b, 0);
  const net = pnls.reduce((a, b) => a + b, 0);
  const best = pnls.length ? Math.max(...pnls) : 0;
  const wins = pnls.filter((p) => p > 0).length;
  return {
    swaps: sorted.length,
    txPerHour: rate(txTimesSec.length, spanH(txTimesSec)),
    swapsPerHour: rate(times.length, spanH(times)),
    lastSwapTs: times.length ? Math.max(...times) * 1000 : null,
    closedTrades: trades.length,
    staleBags: trades.filter((t) => t.stale).length,
    openCostSol,
    distinctTokens: new Set(sorted.map((s) => s.mint)).size,
    wins,
    winRate: trades.length ? wins / trades.length : 0,
    netSol: net,
    netSolExBest: net - Math.max(0, best),
    profitFactor: losses > 0 ? gains / losses : gains > 0 ? Infinity : 0,
    medianHoldSec: median(trades.filter((t) => !t.stale).map((t) => t.holdSec)),
    medianBuySol: median(sorted.filter((s) => s.side === 'buy').map((s) => s.solAmount)),
  };
}

/** Screening thresholds (config `discovery.screen`). */
export interface ScreenRules {
  minClosedTrades: number;
  minDistinctTokens: number;
  minSwapsPerHour: number;
  maxSwapsPerHour: number;
  maxTxPerHour: number;
  maxMinutesSinceLastSwap: number;
  minMedianHoldSec: number;
  minProfitFactor: number;
  minWinRate: number;
  minTargetBuySol: number;
  maxMedianBuySol: number;
}

/** Every rule a wallet fails. Empty = eligible. */
export function screen(s: WalletStats, r: ScreenRules, now = Date.now()): string[] {
  const out: string[] = [];
  if (s.quickReject) return [`bot-like: ${s.txPerHour.toFixed(0)} tx/h`]; // history was not read
  if (s.closedTrades < r.minClosedTrades) out.push(`only ${s.closedTrades} closed trades (min ${r.minClosedTrades})`);
  if (s.distinctTokens < r.minDistinctTokens) out.push(`only ${s.distinctTokens} tokens (min ${r.minDistinctTokens})`);
  if (s.swapsPerHour < r.minSwapsPerHour) out.push(`too quiet: ${s.swapsPerHour.toFixed(1)} swaps/h`);
  if (s.swapsPerHour > r.maxSwapsPerHour) out.push(`too busy: ${s.swapsPerHour.toFixed(0)} swaps/h`);
  if (s.txPerHour > r.maxTxPerHour) out.push(`bot-like: ${s.txPerHour.toFixed(0)} tx/h`);
  if (s.lastSwapTs == null || now - s.lastSwapTs > r.maxMinutesSinceLastSwap * 60_000) out.push('not trading right now');
  if (s.medianHoldSec == null || s.medianHoldSec < r.minMedianHoldSec) {
    out.push(`median hold ${s.medianHoldSec == null ? '?' : Math.round(s.medianHoldSec)}s (min ${r.minMedianHoldSec}s)`);
  }
  if (!(s.netSol > 0)) out.push(`net ${s.netSol.toFixed(3)} SOL in sample`);
  else if (!(s.netSolExBest > 0)) out.push('profit is all one lucky trade');
  if (s.profitFactor < r.minProfitFactor) out.push(`profit factor ${s.profitFactor.toFixed(2)} (min ${r.minProfitFactor})`);
  if (s.winRate < r.minWinRate) out.push(`win rate ${(s.winRate * 100).toFixed(0)}% (min ${(r.minWinRate * 100).toFixed(0)}%)`);
  if (s.medianBuySol == null || s.medianBuySol < r.minTargetBuySol) out.push('buys too small to copy');
  if (s.medianBuySol != null && s.medianBuySol > r.maxMedianBuySol) out.push(`whale buys (${s.medianBuySol.toFixed(1)} SOL) move the price`);
  return out;
}

/** Lower end of the 95% Wilson interval for a win rate: 3 wins of 3 is far less proof than 30 of 30. */
export function wilsonLower(wins: number, n: number, z = 1.96): number {
  if (n <= 0) return 0;
  const p = wins / n;
  const z2 = z * z;
  return (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / (1 + z2 / n);
}

/** Rank eligible wallets: consistent edge first, judged on the pessimistic win rate, more evidence counting for more. */
export function score(s: WalletStats): number {
  const pf = Math.min(Number.isFinite(s.profitFactor) ? s.profitFactor : 5, 5);
  const evidence = Math.min(1, s.closedTrades / 20);
  return (pf + wilsonLower(s.wins, s.closedTrades)) * evidence;
}

export interface CandidateSource {
  name: string;
  fetch(): Promise<string[]>;
}

export interface ScoutLike {
  /** Recently active swappers, most active first, excluding `skip`. */
  candidates(skip: Set<string>): Promise<string[]>;
  /** Pull the wallet's recent history, store its swaps (for the hold filter), return stats. */
  evaluate(wallet: string): Promise<WalletStats>;
}

/** Drop wallets seen more than `maxHits` times in the scan (bots), shuffle the rest. */
export function pickCandidates(counts: Map<string, number>, maxHits = 3, rand = Math.random): string[] {
  const ok = [...counts.entries()].filter(([, n]) => n <= maxHits).map(([w]) => w);
  for (let i = ok.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [ok[i], ok[j]] = [ok[j]!, ok[i]!];
  }
  return ok;
}

const PUMP_FUN = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Finds candidates among wallets swapping on pump.fun right now. Slow on purpose (one RPC
 * request at a time with pauses) so it never competes with copying for the Helius rate limit.
 */
export class WalletScout implements ScoutLike {
  constructor(
    private conn: Connection,
    private store: Store,
    private opts: {
      scanTransactions: number;
      historyTransactions: number;
      pauseMs: number;
      maxTxPerHour?: number;
      /** Lead sources tried first, in order (e.g. GMGN smart money). */
      sources?: CandidateSource[];
      /** Also scan raw pump.fun traffic (after the sources). Default true. */
      pumpfun?: boolean;
      /** Passed to `evaluateHistory`: copy-cost haircut and stale-bag cutoff. */
      eval?: EvalOpts;
    },
  ) {}

  /** Leads from the configured sources first, then pump.fun swappers. Deduplicated, `skip` removed. */
  async candidates(skip: Set<string>): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set(skip);
    const add = (ws: string[]) => {
      for (const w of ws) if (!seen.has(w)) (seen.add(w), out.push(w));
    };
    for (const s of this.opts.sources ?? []) {
      try {
        const ws = await s.fetch();
        const before = out.length;
        add(ws);
        log.info(`scout: ${s.name} gave ${ws.length} wallets, ${out.length - before} new`);
      } catch (e) {
        log.warn(`scout: ${s.name} failed: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (this.opts.pumpfun !== false) add(await this.pumpfunCandidates(seen));
    return out;
  }

  /**
   * Swappers seen in the latest pump.fun transactions. A human trader shows up once or twice in a
   * few seconds of pump.fun traffic; a wallet appearing more often is almost always a bot, so it is
   * dropped here. The rest come in random order, so every scan looks at different wallets.
   */
  async pumpfunCandidates(skip: Set<string>): Promise<string[]> {
    const sigs = (await this.conn.getSignaturesForAddress(PUMP_FUN, { limit: this.opts.scanTransactions })).filter(
      (s) => !s.err,
    );
    const counts = new Map<string, number>();
    for (const s of sigs) {
      const tx = await this.conn
        .getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 1, commitment: 'confirmed' })
        .catch(() => null);
      const payer = tx?.transaction.message.accountKeys[0]?.pubkey.toBase58();
      if (tx && payer && !skip.has(payer) && parseSwap(tx, s.signature, payer)) {
        counts.set(payer, (counts.get(payer) ?? 0) + 1);
      }
      await sleep(this.opts.pauseMs);
    }
    return pickCandidates(counts);
  }

  async evaluate(wallet: string): Promise<WalletStats> {
    const sigs = (
      await this.conn.getSignaturesForAddress(new PublicKey(wallet), { limit: this.opts.historyTransactions })
    ).filter((s) => !s.err);
    // Cheap bot check first: one request instead of one per transaction.
    const times = sigs.map((s) => s.blockTime ?? 0).filter((t) => t > 0);
    const quick = evaluateHistory([], times);
    if (this.opts.maxTxPerHour && quick.txPerHour > this.opts.maxTxPerHour) return { ...quick, quickReject: true };
    const swaps: TargetSwap[] = [];
    for (const s of sigs) {
      const tx = await this.conn
        .getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 1, commitment: 'confirmed' })
        .catch(() => null);
      const swap = tx ? parseSwap(tx, s.signature, wallet) : null;
      if (swap) {
        swaps.push(swap);
        this.store.recordTargetSwap(swap);
      }
      await sleep(this.opts.pauseMs);
    }
    return evaluateHistory(swaps, sigs.map((s) => s.blockTime ?? 0).filter((t) => t > 0), {
      ...this.opts.eval,
      nowSec: Math.floor(Date.now() / 1000),
    });
  }
}
