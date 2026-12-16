import type { HolderStats } from '../src/rugCheck.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PublicKey } from '@solana/web3.js';
import { dipbuyDefaults, type Config } from '../src/config.js';
import type { Quote } from '../src/pricing.js';
import { Store } from '../src/store.js';
import type { TokenInfo } from '../src/tokenInfo.js';
import type { TargetSwap } from '../src/types.js';

// Valid base58 addresses used as fake wallets / mints.
export const W1 = '5cWfwxDg3ompXPSRWZoJS3FJ4W7WX1TLJ23mCeM7TdCJ';
export const W2 = 'GRiQVZPbsikDFa5gkurYtCP91TDYkY6qF4vsFh4LohPj';
export const W3 = '8k9uCJWUyss6z8ixJaWVQDh7Da1fVMeV9iFK33EeCFQv';
export const MINT = 'Hvjs47RvA6F6o1rAoE5LdxmZpJYUg5FGHWf9RtVxpump';
export const MINT2 = '4RkQjHC6Z9QP2pxsfrRMW84wut9MfL2Nb76RsTAbpump';

let n = 0;
export function tempStore(balance = 10): Store {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goof-test-'));
  return new Store(path.join(dir, `t${n++}.db`), balance);
}

export function limits(over: Partial<Config['limits']> = {}): Config['limits'] {
  return {
    minSolPerTrade: 0.01, maxSolPerTrade: 0.5, maxSolPerToken: 1, maxSolPerDay: 3, maxOpenPositions: 10,
    maxDailyLossSol: 1, slippagePercent: 15, minTargetBuySol: 0.05,
    minTargetMedianHoldSec: 0, minHoldSamples: 5, blockUntilHoldKnown: false,
    autoPauseLookbackDays: 7, autoPauseMinTrades: 5, autoPauseMaxConsecutiveLosses: 4, autoPauseMinLossSol: 0,
    maxPriceDriftPercent: 15, maxFillDriftPercent: 0, requireLivePrice: true,
    stopLossPercent: 50, takeProfitPercent: 0, maxHoldMinutes: 120,
    reentryCooldownMinutes: 0, reentryCooldownLossMinutes: 0, minSellSol: 0, maxFixedCostPercent: 0,
    minLiquidityUsd: 0, allowBondingCurve: true, minCurveLiquidityUsd: 0, minMarketCapUsd: 0, maxMarketCapUsd: 0,
    rejectMintAuthority: true, rejectFreezeAuthority: true, rejectMayhem: true, maxSignalAgeMs: 0, rugCheck: { mode: 'off', maxTop10Pct: 35, maxTop1Pct: 12, maxCreatorPct: 5, maxCreatorFundedPct: 5, fundingTxLimit: 50 }, sellProbe: { enabled: false, maxRoundTripLossPct: 12 }, blocklist: [], allowlist: [],
    ...over,
  };
}

export function config(over: { limits?: Partial<Config['limits']>; wallets?: Config['wallets']; sizing?: Config['defaults']['sizing']; mode?: Config['mode'] } = {}): Config {
  return {
    mode: over.mode ?? 'dry-run',
    copyTrading: true,
    wallets: over.wallets ?? [W1, W2].map((address) => ({ address, enabled: true })),
    defaults: { sizing: over.sizing ?? { mode: 'fixed', value: 0.1 }, mirrorSells: true },
    limits: limits(over.limits),
    dryRun: {
      startingBalanceSol: 10, assumedSlippagePercent: 1, platformFeePercent: 1, feePerTradeSol: 0.0005,
      networkFeeSol: 0, tokenAccountRentSol: 0, rentRefundedOnClose: false, curveFeePercent: 1, dexFeePercent: 0.25,
    },
    live: { executor: 'jupiter', jupiterBaseUrl: 'https://api.jup.ag/swap/v2', antiMev: true, confirmTimeoutSec: 90, pollSec: 2, dbFile: 'data/live.db' },
    history: { keepDays: 30, backfillTransactions: 0 },
    strategy: {
      cluster: { enabled: false, minWallets: 2, windowMinutes: 10, dbFile: 'data/cluster.db' },
      trend: { enabled: false, minScore: 60, exitScore: 25, maxPumpM5Pct: 80, maxDumpH1Pct: 30, maxTop10Pct: 50, gateCluster: true, gateCopy: false, checkExitSeconds: 60 },
      momentum: {
        enabled: false, pollSeconds: 90, minScore: 60, confirmations: 2, maxBuysPerPoll: 1, sizeSol: 0.03, maxOpenPositions: 4,
        maxSolPerDay: 0.3, maxDailyLossSol: 0.1, minMarketCapUsd: 50000, maxMarketCapUsd: 10000000, minLiquidityUsd: 15000,
        minLiquidityPctOfMc: 3, bigLiqUsd: 0, bigLiqMinPctOfMc: 3, pumpLists: false, minAgeMinutes: 45, maxAgeHours: 0, minH1Pct: 3, maxH1Pct: 150, maxM5Pct: 20, minM5Pct: -100, minBuyShare: 0, minBuyerRatio: 0, requireM15Up: false, minTradesM5: 15,
        minVolumeH1Usd: 50000, maxPriceDriftPercent: 10, stopLossPercent: 25, takeProfitPercent: 0, trailActivatePct: 25,
        trailPct: 15, breakM5Pct: 6, maxHoldMinutes: 120, staleMinutes: 0, staleMinGainPct: 3, cooldownMinutes: 180, pumpOnly: false, nonPump: { minMarketCapUsd: 100000, minLiquidityUsd: 50000, minAgeMinutes: 60 }, liqAboveMcUnderUsd: 100000, maxSignalAgeSec: 8, writeOffNoQuoteMinutes: 10, runWinnersPct: 0, runWinnersMaxMinutes: 120, lossCooldownHours: 0, partialTakeProfit: { pct: 0, fraction: 0.5 }, devBlacklist: { enabled: false, lossPct: 40, backfillDays: 7 }, holderWatch: { enabled: false, everySeconds: 30, devMinPct: 0.5, minHolderPct: 2, sellPct: 50 }, graduations: { enabled: false, keepMinutes: 360, maxTxPerPoll: 10 }, recorder: { enabled: false, trackMinutes: 90, everySeconds: 60, maxTracked: 90, dbFile: 'data/candidates.db' }, dbFile: 'data/momentum.db',
        dump: { enabled: false, sampleSeconds: 4, minProfitPct: 5, dropPct: 5, blowoffPct: 15, blowoffReversalPct: 2.5, buyShareDropPts: 15, noiseMult: 2.5, confirmSeconds: 10, breakBufferPct: 1, liquidityDropPct: 50, smallTrails: [{ activatePct: 5, trailPct: 2.5 }, { activatePct: 10, trailPct: 4 }] },
        burst: {
          enabled: true, minAgeMinutes: 10, maxAgeMinutes: 360, minMarketCapUsd: 20000, minLiquidityUsd: 8000, minTradesM5: 40,
          minBuyersM5: 20, minBuyShare: 0.58, minM5Pct: 2, maxM5Pct: 40, minH1Pct: 10, maxH1Pct: 400, minScore: 60, sizeSol: 0.02,
          maxOpenPositions: 3, stopLossPercent: 15, trailActivatePct: 15, trailPct: 10, maxHoldMinutes: 30,
        },
      },
      dipbuy: dipbuyDefaults(),
      perps: { enabled: false, symbol: 'SOLUSDT', interval: '15m', fastEma: 20, slowEma: 50, trendEma: 200, atrPeriod: 14, stopAtr: 2, leverage: 2, collateralPct: 50, startingUsd: 100, openFeePct: 0.06, closeFeePct: 0.06, borrowPctPerHour: 0.01, slippagePct: 0.05, stateFile: 'data/perps.json' },
    },
    discovery: {
      sources: ['pumpfun'],
      enabled: false, allowInLive: false, maxActiveWallets: 4, checkEveryMinutes: 5, scanCooldownMinutes: 20, replaceQuietMinutes: 15,
      idleMinutes: 45, minActiveMinutes: 60, benchHours: 6, lossBanDays: 7, manageConfigWallets: true, regions: {},
      maxEvaluationsPerScan: 8, scanTransactions: 150, historyTransactions: 120, rpcPauseMs: 0,
      screen: {
        minClosedTrades: 8, minDistinctTokens: 5, minSwapsPerHour: 1, maxSwapsPerHour: 60, maxTxPerHour: 600,
        maxMinutesSinceLastSwap: 60, minMedianHoldSec: 120, minProfitFactor: 1.3, minWinRate: 0.35, maxMedianBuySol: 5,
        applyCopyCosts: true, staleOpenMinutes: 120,
      },
      stress: { entryPenaltiesPercent: [5, 10], minProfitFactor: 1.0, platformFeePercent: 0, slippagePercent: 0.5, feePerTradeSol: 0.0002, rentRefundedOnClose: true },
    },
    slack: { allowedUserIds: [] },
    notify: { trades: true, skips: true, errors: true, statusEveryMinutes: 0 },
  };
}

export function swap(over: Partial<TargetSwap> = {}): TargetSwap {
  const priceSol = over.priceSol ?? 1e-6;
  return {
    signature: `sig${n++}`, wallet: W1, mint: MINT, side: 'buy', solAmount: 0.5,
    tokenAmount: (over.solAmount ?? 0.5) / priceSol, preTokenBalance: 0, priceSol, slot: 1, blockTime: null,
    ...over,
  };
}

/** Price feed whose price and availability tests can change. */
export class FakePrices {
  price = 1e-6;
  solReserve = 50;
  fail: 'none' | 'null' | 'throw' = 'none';
  /** Price the next `fresh` quote returns instead of `price` (to model a cached first read that a re-read disagrees with). */
  freshPrice: number | null = null;
  quoteAsset: Quote['quoteAsset'] = undefined;
  freshCalls = 0;
  /** What an on-chain pool read reports: null = no readable pool (the default), a number = the pool's price. */
  chainPrice: number | null = null;
  chainCalls = 0;
  async chainQuote(_mint: string): Promise<Quote | null> {
    this.chainCalls++;
    if (this.chainPrice == null) return null;
    return { priceSol: this.chainPrice, solReserve: this.solReserve, tokenReserve: this.solReserve / this.chainPrice, feePct: 1, source: 'dex' };
  }
  async quote(_mint: string, opts: { fresh?: boolean } = {}): Promise<Quote | null> {
    if (this.fail === 'throw') throw new Error('price feed down');
    if (this.fail === 'null') return null;
    if (opts.fresh) this.freshCalls++;
    const price = opts.fresh && this.freshPrice != null ? this.freshPrice : this.price;
    return { priceSol: price, solReserve: this.solReserve, tokenReserve: this.solReserve / price, feePct: 1, source: 'curve', quoteAsset: this.quoteAsset };
  }
}

export class FakeTokens {
  info: TokenInfo = { symbol: 'T', mintAuthority: null, freezeAuthority: null, liquidityUsd: 1e6, marketCapUsd: 1e6, curve: null, onCurve: false, mayhem: false, creator: null };
  holderStats: HolderStats | null = { top10Pct: 20, top1Pct: 5, creatorPct: 1 };
  holderCalls = 0;
  async holders(_mint: string, _creator: string | null, _fundingTxLimit = 0): Promise<HolderStats | null> {
    this.holderCalls++;
    return this.holderStats;
  }
  fail = false;
  async get(_mint: string): Promise<TokenInfo> {
    if (this.fail) throw new Error('rpc down');
    return this.info;
  }
  async solPrice() {
    return 80;
  }
}

export class FakeNotifier {
  messages: string[] = [];
  enabled = true;
  send(t: string) {
    this.messages.push(t);
  }
  async flush() {}
}

/** Runs `fn` with the working directory set to a fresh temp dir (for STOP files). */
export async function inTempCwd<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const prev = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goof-cwd-'));
  process.chdir(dir);
  try {
    return await fn(dir);
  } finally {
    process.chdir(prev);
  }
}

/** Minimal parsed transaction for parser tests. Account 0 = wallet, 1.. = token accounts. */
export function fakeTx(o: {
  wallet: string;
  pre: number[];
  post: number[];
  preTok?: { idx: number; mint: string; amt: string; owner?: string }[];
  postTok?: { idx: number; mint: string; amt: string; owner?: string }[];
  fee?: number;
  err?: unknown;
}) {
  const extra = Math.max(o.pre.length, o.post.length) - 1;
  const keys = [o.wallet, ...Array.from({ length: extra }, (_, i) => [W2, W3, MINT2][i % 3]!)];
  const tb = (t: { idx: number; mint: string; amt: string; owner?: string }) => ({
    accountIndex: t.idx, mint: t.mint, owner: t.owner ?? o.wallet, uiTokenAmount: { uiAmountString: t.amt, decimals: 6 },
  });
  return {
    slot: 1,
    blockTime: 1000,
    transaction: { message: { accountKeys: keys.map((k) => ({ pubkey: new PublicKey(k) })) } },
    meta: {
      err: o.err ?? null, fee: o.fee ?? 5000, preBalances: o.pre, postBalances: o.post,
      preTokenBalances: (o.preTok ?? []).map(tb), postTokenBalances: (o.postTok ?? []).map(tb),
    },
  } as any;
}
