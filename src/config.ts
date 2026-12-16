import fs from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { PublicKey } from '@solana/web3.js';

const pubkey = z.string().refine((s) => {
  try {
    new PublicKey(s);
    return true;
  } catch {
    return false;
  }
}, 'invalid Solana address');

const sizing = z.object({
  mode: z.enum(['fixed', 'percent_of_target', 'percent_of_balance']),
  value: z.number().positive(),
});

const schema = z.object({
  mode: z.enum(['dry-run', 'live']).default('dry-run'),
  /**
   * Copy the target wallets' buys into the main book. false = only our own strategies run (cluster,
   * trend, perps). Sells of positions already open are still mirrored so they can close.
   */
  copyTrading: z.boolean().default(true),
  wallets: z
    .array(
      z.object({
        address: pubkey,
        label: z.string().optional(),
        enabled: z.boolean().default(true),
        sizing: sizing.optional(),
        mirrorSells: z.boolean().optional(),
        /** Region list this wallet belongs to (a key of discovery.regions). Copied only while that region is awake. */
        region: z.string().min(1).optional(),
      }),
    )
    .default([]),
  defaults: z.object({
    sizing,
    mirrorSells: z.boolean().default(true),
  }),
  limits: z
    .object({
      minSolPerTrade: z.number().min(0).default(0.01),
      maxSolPerTrade: z.number().positive().default(0.5),
      maxSolPerToken: z.number().positive().default(1),
      maxSolPerDay: z.number().positive().default(3),
      maxOpenPositions: z.number().int().positive().default(10),
      maxDailyLossSol: z.number().positive().default(1),
      /** Daily stop as a % of the equity at the start of the UTC day. When set it replaces maxDailyLossSol. */
      maxDailyLossPercent: z.number().positive().max(100).optional(),
      slippagePercent: z.number().positive().max(100).default(15),
      minTargetBuySol: z.number().min(0).default(0.05),
      minTargetMedianHoldSec: z.number().min(0).default(120),
      minHoldSamples: z.number().int().min(1).default(5),
      blockUntilHoldKnown: z.boolean().default(false),
      minLiquidityUsd: z.number().min(0).default(10000),
      autoPauseLookbackDays: z.number().positive().default(7),
      autoPauseMinTrades: z.number().int().min(1).default(5),
      autoPauseMaxConsecutiveLosses: z.number().int().min(0).default(4),
      /** The net-PnL pause needs a loss of at least this many SOL (0 = any loss pauses, the old behaviour). */
      autoPauseMinLossSol: z.number().min(0).default(0),
      /** Copied results closed before this ISO time are ignored by auto-pause (resets every pause at once). */
      autoPauseIgnoreBefore: z.string().refine((s) => Number.isFinite(Date.parse(s)), 'must be an ISO date-time').optional(),
      maxPriceDriftPercent: z.number().min(0).default(15),
      /**
       * Live buys only: hard cap on how far above the target's fill price our own fill may land, percent.
       * The Jupiter order is checked before signing and its slippage is tightened so the on-chain minimum
       * output enforces the cap. 0 = off (old behaviour). Sells are never capped.
       */
      maxFillDriftPercent: z.number().min(0).default(0),
      /**
       * A/B tests: the limits the LIVE bot uses. A buy that passes only because these limits are looser here is
       * logged as "LOOSE ..." so its result can be judged on its own. Log only, never changes a decision.
       */
      liveReference: z
        .object({
          minTargetBuySol: z.number().optional(),
          minLiquidityUsd: z.number().optional(),
          minCurveLiquidityUsd: z.number().optional(),
          maxPriceDriftPercent: z.number().optional(),
        })
        .optional(),
      requireLivePrice: z.boolean().default(true),
      stopLossPercent: z.number().min(0).max(100).default(50),
      takeProfitPercent: z.number().min(0).default(0),
      maxHoldMinutes: z.number().min(0).default(120),
      /** After a position closes without a loss, no new position in that token for this long (minutes). 0 = off. */
      reentryCooldownMinutes: z.number().min(0).default(30),
      /** Same, after a position that closed at a loss. */
      reentryCooldownLossMinutes: z.number().min(0).default(180),
      /** Mirrored partial sells worth less than this many SOL are postponed and merged into the next sell. 0 = off. */
      minSellSol: z.number().min(0).default(0.005),
      /** Skip a buy when the fixed round-trip costs (2 tx fees + token-account rent) are more than this % of its size. 0 = off. */
      maxFixedCostPercent: z.number().min(0).default(0),
      allowBondingCurve: z.boolean().default(true),
      minCurveLiquidityUsd: z.number().min(0).default(3000),
      minMarketCapUsd: z.number().min(0).default(0),
      maxMarketCapUsd: z.number().min(0).default(0),
      rejectMintAuthority: z.boolean().default(true),
      rejectFreezeAuthority: z.boolean().default(true),
      /** Skip pump.fun Mayhem-mode coins (96% of 200 traded by targets 11-18..11-24 were dead by 11-24). */
      rejectMayhem: z.boolean().default(true),
      /** Refuse a buy whose checks finish more than this long after the signal / target's block. 0 = off. */
      maxSignalAgeMs: z.number().min(0).default(0),
      /**
       * Holder concentration check at buy time (3-4 RPC calls, only for buys that passed every other check).
       * off = skip; log = log the numbers and "would block"; block = refuse the buy. Each max: 0 = that rule off.
       */
      rugCheck: z
        .object({
          mode: z.enum(['off', 'log', 'block']).default('off'),
          maxTop10Pct: z.number().min(0).max(100).default(35),
          maxTop1Pct: z.number().min(0).max(100).default(12),
          maxCreatorPct: z.number().min(0).max(100).default(5),
          /** Max share held by top wallets the creator sent SOL to (dev-funded snipers). 0 = rule off. */
          maxCreatorFundedPct: z.number().min(0).max(100).default(5),
          /** Creator transactions read to find the wallets it funded. 0 = don't read (rule then never fires). */
          fundingTxLimit: z.number().int().min(0).max(200).default(50),
        })
        .default({}),
      /**
       * Sell-route probe (paper books): before a buy, ask Jupiter what the coin would return if sold right back
       * (buy quote, then a quote selling those tokens). No sell route, or a round trip losing more than
       * maxRoundTripLossPct, refuses the buy (honeypot / thin or pulled pool). Two keyless Jupiter calls per buy.
       */
      sellProbe: z
        .object({
          enabled: z.boolean().default(false),
          maxRoundTripLossPct: z.number().min(0).max(100).default(12),
        })
        .default({}),
      blocklist: z.array(pubkey).default([]),
      allowlist: z.array(pubkey).default([]),
    })
    .default({}),
  dryRun: z
    .object({
      startingBalanceSol: z.number().positive().default(10),
      assumedSlippagePercent: z.number().min(0).max(50).default(1),
      platformFeePercent: z.number().min(0).max(10).default(1),
      feePerTradeSol: z.number().min(0).default(0.0005),
      networkFeeSol: z.number().min(0).default(0.000005),
      tokenAccountRentSol: z.number().min(0).default(0.00203928),
      rentRefundedOnClose: z.boolean().default(false),
      curveFeePercent: z.number().min(0).max(10).default(1.25),
      dexFeePercent: z.number().min(0).max(10).default(0.3),
      /** Fill paper trades at real Jupiter quotes (needs no wallet; nothing is signed or sent). */
      useJupiterQuotes: z.boolean().optional(),
      /** With useJupiterQuotes: wait this many ms before quoting each paper buy/sell, to model live order latency. 0 = off. */
      simulatedDelayMs: z.number().int().min(0).max(30_000).optional(),
      /** Paper only: cap on parallel transaction fetches (default 4). Lower it to stay under a small RPC rate limit. Ignored in live mode. */
      maxConcurrentFetches: z.number().int().min(1).max(8).optional(),
    })
    .default({}),
  live: z
    .object({
      /** Who swaps: jupiter (free, bot signs with WALLET_PRIVATE_KEY) or gmgn (paid API plan). */
      executor: z.enum(['jupiter', 'gmgn']).default('jupiter'),
      /** Your trading wallet: the burner whose key is WALLET_PRIVATE_KEY (jupiter), or your GMGN wallet (gmgn). */
      walletAddress: pubkey.optional(),
      jupiterBaseUrl: z.string().url().default('https://api.jup.ag/swap/v2'),
      antiMev: z.boolean().default(true),
      priorityFeeSol: z.number().min(0).max(0.01).optional(),
      tipFeeSol: z.number().min(0).max(0.01).optional(),
      confirmTimeoutSec: z.number().min(10).max(600).default(90),
      pollSec: z.number().min(1).max(30).default(2),
      gmgnCliPath: z.string().optional(),
      /** Live positions and trades live in their own database, never mixed with paper ones. */
      dbFile: z.string().default('data/live.db'),
    })
    .default({}),
  history: z
    .object({
      keepDays: z.number().positive().default(30),
      backfillTransactions: z.number().int().min(0).max(1000).default(150),
    })
    .default({}),
  discovery: z
    .object({
      enabled: z.boolean().default(false),
      /** Scouted wallets in live mode too. Off by default: screen them in dry-run first. */
      allowInLive: z.boolean().default(false),
      /** Where candidate wallets come from, tried in this order. GMGN feeds need GMGN_API_KEY. */
      sources: z.array(z.enum(['gmgn_smartmoney', 'gmgn_kol', 'pumpfun'])).min(1).default(['gmgn_smartmoney', 'gmgn_kol', 'pumpfun']),
      maxActiveWallets: z.number().int().min(1).max(20).default(4),
      checkEveryMinutes: z.number().min(1).default(5),
      scanCooldownMinutes: z.number().min(1).default(20),
      idleMinutes: z.number().min(5).default(45),
      /** Roster full but a wallet has been quiet this long: look for a busier one and swap it out. 0 = off. */
      replaceQuietMinutes: z.number().min(0).default(15),
      minActiveMinutes: z.number().min(0).default(60),
      benchHours: z.number().min(0).default(6),
      lossBanDays: z.number().min(0).default(7),
      /** Also bench config wallets by these rules (they come back after `benchHours`). */
      manageConfigWallets: z.boolean().default(true),
      /**
       * Region lists: UTC hours when each region's traders are awake (end < start wraps past midnight,
       * start = end means all day). A config wallet with `region: eu` is copied only inside that window;
       * outside it the slot goes to a wallet from a region that is awake (or one the scout finds).
       */
      regions: z
        .record(
          z.string().min(1),
          z.object({
            startHourUtc: z.number().int().min(0).max(23),
            endHourUtc: z.number().int().min(0).max(23),
          }),
        )
        .default({}),
      maxEvaluationsPerScan: z.number().int().min(1).max(30).default(8),
      scanTransactions: z.number().int().min(20).max(1000).default(150),
      historyTransactions: z.number().int().min(20).max(1000).default(120),
      rpcPauseMs: z.number().int().min(0).default(150),
      screen: z
        .object({
          minClosedTrades: z.number().int().min(1).default(8),
          minDistinctTokens: z.number().int().min(1).default(5),
          minSwapsPerHour: z.number().min(0).default(1),
          maxSwapsPerHour: z.number().positive().default(60),
          maxTxPerHour: z.number().positive().default(600),
          maxMinutesSinceLastSwap: z.number().positive().default(60),
          minMedianHoldSec: z.number().min(0).default(120),
          minProfitFactor: z.number().min(0).default(1.3),
          minWinRate: z.number().min(0).max(1).default(0.35),
          maxMedianBuySol: z.number().positive().default(5),
          /** Take our estimated copy costs (fees, slippage, rent) off the wallet's PnL before judging it. */
          applyCopyCosts: z.boolean().default(true),
          /** A position open this long with no full sell counts as a loss of what is left. 0 = ignore open positions. */
          staleOpenMinutes: z.number().min(0).default(120),
        })
        .default({}),
      /**
       * Stress test used by `npm run wallet-holds`: re-price every round trip as if we entered this % worse than the
       * target (our delay), on top of copy costs. Report only; does not change which wallets the bot copies.
       */
      stress: z
        .object({
          entryPenaltiesPercent: z.array(z.number().min(0).max(100)).default([5, 10]),
          /** A wallet "survives" a penalty when its profit factor stays at or above this. */
          minProfitFactor: z.number().min(0).default(1.0),
          /**
           * Live costs for the stress test, measured from the VM's `cost ... buy:/sell:` log lines (2026-11-20):
           * median fixed cost 0.0004 SOL per round trip, rent comes back on a full sell, no platform fee.
           * Override the dry-run fee model here so paper settings don't skew the report.
           */
          platformFeePercent: z.number().min(0).default(0),
          slippagePercent: z.number().min(0).default(0.5),
          feePerTradeSol: z.number().min(0).default(0.0002),
          rentRefundedOnClose: z.boolean().default(true),
        })
        .default({}),
    })
    .default({}),
  /** Own strategies, run as separate PAPER books next to copying (own balance and database). */
  strategy: z
    .object({
      cluster: z
        .object({
          /** Buy when minWallets different active roster wallets buy the same token within windowMinutes. */
          enabled: z.boolean().default(false),
          minWallets: z.number().int().min(2).max(10).default(2),
          windowMinutes: z.number().min(1).max(120).default(10),
          dbFile: z.string().default('data/cluster.db'),
        })
        .default({}),
      /** Trend score for meme coins (DexScreener momentum, buy pressure, volume, holder spread). */
      trend: z
        .object({
          enabled: z.boolean().default(false),
          /** Buy only at this score or higher (0-100). */
          minScore: z.number().min(0).max(100).default(60),
          /** Sell an open position when its score falls to this or lower. 0 = never. */
          exitScore: z.number().min(0).max(100).default(25),
          maxPumpM5Pct: z.number().positive().default(80),
          maxDumpH1Pct: z.number().positive().default(30),
          maxTop10Pct: z.number().positive().max(100).default(50),
          /** Which books it gates: the cluster book and/or plain copying. */
          gateCluster: z.boolean().default(true),
          gateCopy: z.boolean().default(false),
          checkExitSeconds: z.number().min(15).default(60),
        })
        .default({}),
      /**
       * Wallet-free momentum strategy: buys trending coins on market numbers alone (market cap,
       * liquidity, volume, buy pressure, price change). PAPER ONLY, own book and database.
       */
      momentum: z
        .object({
          enabled: z.boolean().default(false),
          pollSeconds: z.number().min(20).default(90),
          /** Buy at this score (0-100) or higher... */
          minScore: z.number().min(0).max(100).default(60),
          /** ...after qualifying on this many polls in a row. */
          confirmations: z.number().int().min(1).default(2),
          maxBuysPerPoll: z.number().int().min(1).default(1),
          sizeSol: z.number().positive().default(0.03),
          maxOpenPositions: z.number().int().positive().default(4),
          maxSolPerDay: z.number().positive().default(0.3),
          maxDailyLossSol: z.number().positive().default(0.1),
          minMarketCapUsd: z.number().min(0).default(50_000),
          maxMarketCapUsd: z.number().min(0).default(10_000_000),
          minLiquidityUsd: z.number().min(0).default(15_000),
          minLiquidityPctOfMc: z.number().min(0).default(3),
          /** Coins with liquidity >= bigLiqUsd only need bigLiqMinPctOfMc. 0 = off. */
          bigLiqUsd: z.number().min(0).default(0),
          bigLiqMinPctOfMc: z.number().min(0).default(3),
          /** Also read GeckoTerminal's busiest PumpSwap / pump.fun pools (one list every ~2 min, inside the 3-per-poll GeckoTerminal budget). */
          pumpLists: z.boolean().default(false),
          minAgeMinutes: z.number().min(0).default(45),
          /** Skip coins older than this. 0 = no limit. */
          maxAgeHours: z.number().min(0).default(0),
          minH1Pct: z.number().default(3),
          maxH1Pct: z.number().positive().default(150),
          maxM5Pct: z.number().positive().default(20),
          /** Entry confirmation: rising right now, buyers clearly ahead, not fading. */
          minM5Pct: z.number().default(1),
          minBuyShare: z.number().min(0).max(1).default(0.55),
          minBuyerRatio: z.number().min(0).default(1.2),
          requireM15Up: z.boolean().default(true),
          minTradesM5: z.number().int().min(0).default(15),
          minVolumeH1Usd: z.number().min(0).default(50_000),
          maxPriceDriftPercent: z.number().min(0).default(10),
          stopLossPercent: z.number().min(0).max(100).default(25),
          /** Fixed take-profit. 0 = off (the trailing stop does the selling). */
          takeProfitPercent: z.number().min(0).default(0),
          /** Trailing stop: active once up this much, sells when this far below the peak. */
          trailActivatePct: z.number().min(0).default(25),
          trailPct: z.number().min(0).max(100).default(15),
          /** Sell when 5 min price is down this much and sellers outnumber buyers. */
          breakM5Pct: z.number().positive().default(6),
          maxHoldMinutes: z.number().min(0).default(45),
          /** Dead-money exit: sell if not up `staleMinGainPct` after `staleMinutes`. 0 = off. */
          staleMinutes: z.number().min(0).default(15),
          staleMinGainPct: z.number().default(3),
          cooldownMinutes: z.number().min(0).default(180),
          /** Only buy coins trading on pump.fun (bonding curve or PumpSwap): their liquidity can't be pulled. */
          pumpOnly: z.boolean().default(false),
          /**
           * With pumpOnly: a coin NOT launched on pump.fun is still allowed when it is this big and this old
           * (fresh non-pump launches are where liquidity pulls happen). Any 0 = that floor off.
           */
          nonPump: z
            .object({
              minMarketCapUsd: z.number().min(0).default(100_000),
              minLiquidityUsd: z.number().min(0).default(50_000),
              minAgeMinutes: z.number().min(0).default(60),
            })
            .default({}),
          /** Skip coins under this market cap whose liquidity is bigger than the market cap (rug template). 0 = off. */
          liqAboveMcUnderUsd: z.number().min(0).default(100_000),
          /** Skip a buy that is still not decided this many seconds after the signal (slow checks). 0 = off. */
          maxSignalAgeSec: z.number().min(0).default(8),
          /** Book a position as sold for 0 when no route can quote a sell for this long (rugged coin). 0 = never. */
          writeOffNoQuoteMinutes: z.number().min(0).default(10),
          /**
           * Let winners run: a position up at least this much (net of costs) is not sold at max hold; the trailing
           * stops and dump patterns do the selling, up to runWinnersMaxMinutes. 0 = off (sell at max hold).
           */
          runWinnersPct: z.number().min(0).default(0),
          runWinnersMaxMinutes: z.number().min(0).default(120),
          /** After a LOSING close, don't buy that coin again for this long. */
          lossCooldownHours: z.number().min(0).default(0),
          /** Sell `fraction` of a position once its price is `pct` above entry; the rest rides the trails. pct 0 = off. */
          partialTakeProfit: z
            .object({ pct: z.number().min(0).default(0), fraction: z.number().gt(0).lt(1).default(0.5) })
            .default({}),
          /** Never buy a coin whose creator (dev) made one of our positions lose >= lossPct, or dumped on us. */
          devBlacklist: z
            .object({ enabled: z.boolean().default(false), lossPct: z.number().min(0).max(100).default(40), backfillDays: z.number().min(0).default(7) })
            .default({}),
          /**
           * While we hold: re-read the dev's and the top wallets' holdings every `everySeconds` (3-4 RPC calls per
           * position) and sell everything when the dev (holding >= devMinPct at our entry) or a top wallet
           * (holding >= minHolderPct) dropped its bag by >= sellPct.
           */
          holderWatch: z
            .object({
              enabled: z.boolean().default(false),
              everySeconds: z.number().min(5).default(30),
              devMinPct: z.number().min(0).default(0.5),
              minHolderPct: z.number().min(0).default(2),
              sellPct: z.number().min(1).max(100).default(50),
            })
            .default({}),
          /** Coins that just graduated from the pump.fun curve (read from the migration account on the chain). */
          graduations: z
            .object({ enabled: z.boolean().default(false), keepMinutes: z.number().min(1).default(360), maxTxPerPoll: z.number().int().min(1).default(10) })
            .default({}),
          /**
           * Candidate recorder (record only): coins that qualify under relaxed rules (burst without the age floor,
           * main with a $15K market-cap floor), bought or not, and their price path (DexScreener, 1 request per 30
           * coins per sample). Report: `npm run candreport`.
           */
          recorder: z
            .object({
              enabled: z.boolean().default(false),
              trackMinutes: z.number().min(1).default(90),
              everySeconds: z.number().min(10).default(60),
              maxTracked: z.number().int().min(1).default(90),
              dbFile: z.string().default('data/candidates.db'),
            })
            .default({}),
          dbFile: z.string().default('data/momentum.db'),
          /** Fast price tape (one batched request per sample) and dump-pattern exits for open positions. */
          dump: z
            .object({
              enabled: z.boolean().default(true),
              sampleSeconds: z.number().min(2).default(4),
              minProfitPct: z.number().default(5),
              dropPct: z.number().positive().default(5),
              blowoffPct: z.number().positive().default(15),
              blowoffReversalPct: z.number().positive().default(2.5),
              buyShareDropPts: z.number().positive().default(15),
              noiseMult: z.number().min(0).default(2.5),
              confirmSeconds: z.number().min(0).default(10),
              breakBufferPct: z.number().min(0).default(1),
              /** Liquidity pulled: sell when pool liquidity is this % below its first reading on the tape. 0 = off. */
              liquidityDropPct: z.number().min(0).max(100).default(50),
              smallTrails: z
                .array(z.object({ activatePct: z.number().positive(), trailPct: z.number().positive() }))
                .default([
                  { activatePct: 5, trailPct: 2.5 },
                  { activatePct: 10, trailPct: 4 },
                ]),
            })
            .default({}),
          /** Fast entries on fresh, busy coins (young pools with a surge of broad buying), with their own tighter exits. */
          burst: z
            .object({
              enabled: z.boolean().default(true),
              minAgeMinutes: z.number().min(0).default(10),
              maxAgeMinutes: z.number().positive().default(360),
              minMarketCapUsd: z.number().min(0).default(20_000),
              minLiquidityUsd: z.number().min(0).default(8_000),
              minTradesM5: z.number().int().min(0).default(40),
              minBuyersM5: z.number().int().min(0).default(20),
              minBuyShare: z.number().min(0).max(1).default(0.58),
              minM5Pct: z.number().default(2),
              maxM5Pct: z.number().positive().default(40),
              minH1Pct: z.number().default(10),
              maxH1Pct: z.number().positive().default(400),
              minScore: z.number().min(0).max(100).default(60),
              sizeSol: z.number().positive().default(0.02),
              maxOpenPositions: z.number().int().positive().default(3),
              stopLossPercent: z.number().min(0).max(100).default(15),
              trailActivatePct: z.number().min(0).default(15),
              trailPct: z.number().min(0).max(100).default(10),
              maxHoldMinutes: z.number().min(0).default(30),
            })
            .default({}),
        })
        .default({}),
      /**
       * Dip-buy: mean reversion on established post-graduation pump.fun coins. Buys a controlled pullback
       * after the fall has stopped. PAPER ONLY, own book and database. Every threshold is a hypothesis to tune.
       */
      dipbuy: z
        .object({
          enabled: z.boolean().default(false),
          /** Live mode with dipbuy enabled is refused unless this is true (and even then dipbuy only runs on paper). */
          allowLiveDipbuy: z.boolean().default(false),
          dbFile: z.string().default('data/dipbuy.db'),
          // Universe
          minAgeSinceGradMin: z.number().min(0).default(360),
          /** Ignore coins that graduated longer ago than this. 0 = no ceiling. */
          maxAgeSinceGradHours: z.number().min(0).default(72),
          minMcUsd: z.number().min(0).default(500_000),
          minLiqUsd: z.number().min(0).default(75_000),
          minLiqPctOfMc: z.number().min(0).default(8),
          minVol24hUsd: z.number().min(0).default(250_000),
          minVol1hUsd: z.number().min(0).default(20_000),
          maxWatchlist: z.number().int().min(1).default(150),
          /** Also read pump.fun's migration account for graduated coins (1 + up to graduationTxPerPoll RPC calls per discovery round). */
          useGraduationFeed: z.boolean().default(true),
          graduationTxPerPoll: z.number().int().min(1).default(3),
          /** How often the shared discovery feeds are read (seconds). */
          discoverySec: z.number().min(30).default(120),
          /** How often every watchlist coin is re-polled (seconds). */
          watchPollSec: z.number().min(20).default(60),
          // Entry signal
          minDipPct: z.number().positive().default(20),
          maxDipPct: z.number().positive().default(45),
          maxHighAgeMin: z.number().positive().default(180),
          /** The dip's high must be at least this old (minutes); a high under ~2 h old usually means the coin is still falling. 0 = off. */
          minHighAgeMin: z.number().min(0).default(0),
          maxSingleCandleDropPct: z.number().positive().default(20),
          minLiqRetentionPct: z.number().min(0).max(100).default(80),
          stabilizeCandles: z.number().int().min(1).default(3),
          minBounceFromLowPct: z.number().min(0).default(3),
          maxBounceFromLowPct: z.number().positive().default(10),
          /** Creator or a top holder cutting its balance by this much (or more) during the dip rejects the coin. */
          maxInsiderSellPct: z.number().min(1).max(100).default(30),
          insiderTopN: z.number().int().min(1).max(5).default(5),
          /** Smallest creator / holder share (percent of supply) that counts for the insider check. */
          insiderMinHolderPct: z.number().min(0).default(0.5),
          /** Re-read holders of shortlisted coins this often (minutes) so a baseline from before the high exists. */
          snapshotEveryMin: z.number().min(5).default(90),
          minScore: z.number().min(0).max(100).default(70),
          /** Seconds a coin must wait between two OHLCV fetches (GeckoTerminal free tier is tight). */
          ohlcvCooldownSec: z.number().min(30).default(300),
          confirmWaitSec: z.number().min(0).default(20),
          // Size and limits
          sizeSol: z.number().positive().default(0.02),
          maxOpenPositions: z.number().int().positive().default(3),
          maxDailyLossSol: z.number().positive().default(0.1),
          maxSolPerDay: z.number().positive().default(0.2),
          lossCooldownHours: z.number().min(0).default(12),
          maxSignalAgeSec: z.number().min(0).default(15),
          maxPriceDriftPercent: z.number().min(0).default(6),
          // Exits
          stopBelowLowPct: z.number().min(0).max(100).default(5),
          stopLossPct: z.number().min(0).max(100).default(18),
          tp1Pct: z.number().min(0).default(12),
          tp1SellFraction: z.number().gt(0).lt(1).default(0.5),
          retraceFraction: z.number().gt(0).max(1).default(0.618),
          trailPct: z.number().min(0).max(100).default(8),
          timeStopMinutes: z.number().min(0).default(60),
          timeStopMinGainPct: z.number().default(5),
          maxHoldMinutes: z.number().positive().default(180),
          writeOffNoQuoteMinutes: z.number().min(0).default(10),
          holderWatch: z
            .object({
              enabled: z.boolean().default(true),
              everySeconds: z.number().min(10).default(60),
              devMinPct: z.number().min(0).default(0.5),
              minHolderPct: z.number().min(0).default(1),
              sellPct: z.number().min(1).max(100).default(50),
            })
            .default({}),
          devBlacklist: z
            .object({ enabled: z.boolean().default(true), lossPct: z.number().min(0).max(100).default(40) })
            .default({}),
          /** Forward returns of every shadow signal, minutes after the signal. */
          forwardMinutes: z.array(z.number().positive()).default([15, 30, 60, 120]),
          /** Free-tier request budgets per minute (GeckoTerminal documents 30, DexScreener 300 for pair data). */
          geckoPerMin: z.number().positive().default(20),
          dexPerMin: z.number().positive().default(150),
        })
        .default({}),
      /** Long/short trend following on a perps market. PAPER ONLY. */
      perps: z
        .object({
          enabled: z.boolean().default(false),
          symbol: z.string().default('SOLUSDT'),
          interval: z.enum(['5m', '15m', '30m', '1h', '4h']).default('15m'),
          fastEma: z.number().int().min(2).default(20),
          slowEma: z.number().int().min(3).default(50),
          trendEma: z.number().int().min(10).default(200),
          atrPeriod: z.number().int().min(2).default(14),
          /** Stop-loss distance in ATRs from entry. */
          stopAtr: z.number().positive().default(2),
          leverage: z.number().min(1).max(5).default(2),
          /** Share of the paper balance put up as collateral per trade. */
          collateralPct: z.number().positive().max(100).default(50),
          startingUsd: z.number().positive().default(100),
          /** Fee estimates (Jupiter Perps-like): percent of position size. Verify before trusting results. */
          openFeePct: z.number().min(0).default(0.06),
          closeFeePct: z.number().min(0).default(0.06),
          borrowPctPerHour: z.number().min(0).default(0.01),
          slippagePct: z.number().min(0).default(0.05),
          stateFile: z.string().default('data/perps.json'),
        })
        .default({}),
    })
    .default({}),
  slack: z
    .object({
      /** Slack member IDs (U...) allowed to run /stop1, /start1, /status1. Empty = nobody. */
      allowedUserIds: z.array(z.string().regex(/^[UW][A-Z0-9]+$/, 'Slack member ID like U012ABCDEF')).default([]),
    })
    .default({}),
  notify: z
    .object({
      trades: z.boolean().default(true),
      skips: z.boolean().default(false),
      errors: z.boolean().default(true),
      statusEveryMinutes: z.number().min(0).default(60),
      /** Text put in front of every Slack message from this process (e.g. "[DIP]"). */
      prefix: z.string().max(20).optional(),
    })
    .default({}),
});

export type Config = z.infer<typeof schema>;
export type DipbuyConfig = Config['strategy']['dipbuy'];

/** Dip-buy settings with every default filled in (overrides on top). Used by tests and tools. */
export function dipbuyDefaults(over: Partial<DipbuyConfig> = {}): DipbuyConfig {
  return schema.shape.strategy.removeDefault().shape.dipbuy.parse(over);
}
export type WalletConfig = Config['wallets'][number];
export type Sizing = z.infer<typeof sizing>;

/** Start of the window auto-pause looks at: the lookback, but never earlier than `autoPauseIgnoreBefore`. */
export function autoPauseSince(L: { autoPauseLookbackDays: number; autoPauseIgnoreBefore?: string }, now: number): number {
  const lookback = now - L.autoPauseLookbackDays * 86_400_000;
  const ignore = L.autoPauseIgnoreBefore ? Date.parse(L.autoPauseIgnoreBefore) : 0;
  return Math.max(lookback, Number.isFinite(ignore) ? ignore : 0);
}

export function loadConfig(path: string): Config {
  if (!fs.existsSync(path)) {
    throw new Error(`Config file not found: ${path}. Copy config.example.yaml to config.yaml.`);
  }
  const raw = parse(fs.readFileSync(path, 'utf8'));
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid config in ${path}:\n${issues}`);
  }
  const problems = crossCheck(result.data);
  if (problems.length) throw new Error(`Invalid config in ${path}:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  return result.data;
}

/** Rules that span several fields, which the schema alone can't express. */
export function crossCheck(c: Config): string[] {
  const L = c.limits;
  const out: string[] = [];
  // A wallet-free strategy (momentum, paper only) is a valid reason to have no wallets.
  if (c.wallets.length === 0 && !c.discovery.enabled && !((c.strategy.momentum.enabled || c.strategy.dipbuy.enabled) && c.mode === 'dry-run')) {
    out.push('wallets: list at least one wallet, turn on discovery, or turn on strategy.momentum / strategy.dipbuy (dry-run)');
  }
  if (c.mode === 'live' && c.wallets.length === 0 && !c.discovery.allowInLive) {
    out.push('wallets: live mode with no config wallets needs discovery.allowInLive');
  }
  const seen = new Set<string>();
  for (const w of c.wallets) {
    if (seen.has(w.address)) out.push(`wallets: ${w.address} is listed twice`);
    seen.add(w.address);
    if (w.region && !c.discovery.regions[w.region]) {
      out.push(`wallets: ${w.address} has region "${w.region}", which is not defined in discovery.regions`);
    }
  }
  if (L.minSolPerTrade > L.maxSolPerTrade) out.push('limits.minSolPerTrade is above limits.maxSolPerTrade');
  if (L.maxSolPerTrade > L.maxSolPerDay) out.push('limits.maxSolPerTrade is above limits.maxSolPerDay');
  if (L.maxSolPerTrade > L.maxSolPerToken) out.push('limits.maxSolPerTrade is above limits.maxSolPerToken');
  if (L.maxMarketCapUsd > 0 && L.minMarketCapUsd > L.maxMarketCapUsd) {
    out.push('limits.minMarketCapUsd is above limits.maxMarketCapUsd');
  }
  const overlap = L.allowlist.filter((m) => L.blocklist.includes(m));
  if (overlap.length) out.push(`limits: ${overlap.join(', ')} is on both allowlist and blocklist`);
  for (const s of [c.defaults.sizing, ...c.wallets.flatMap((w) => (w.sizing ? [w.sizing] : []))]) {
    if (s.mode !== 'fixed' && s.value > 100) out.push(`sizing: ${s.mode} value ${s.value} is above 100%`);
  }
  const P = c.strategy.perps;
  if (P.fastEma >= P.slowEma) out.push('strategy.perps.fastEma must be below slowEma');
  if (c.strategy.trend.exitScore >= c.strategy.trend.minScore) out.push('strategy.trend.exitScore must be below minScore');
  if (c.mode === 'live' && c.limits.slippagePercent > 30) out.push('limits.slippagePercent above 30% in live mode');
  if (c.limits.maxFillDriftPercent > 0 && c.limits.maxFillDriftPercent < c.limits.maxPriceDriftPercent) {
    out.push('limits.maxFillDriftPercent is below limits.maxPriceDriftPercent: buys that pass the drift check will be refused');
  }
  const D = c.strategy.dipbuy;
  if (D.enabled && c.mode === 'live' && !D.allowLiveDipbuy) {
    out.push('strategy.dipbuy: live mode is refused unless strategy.dipbuy.allowLiveDipbuy is true');
  }
  if (D.enabled) {
    if (D.minDipPct >= D.maxDipPct) out.push('strategy.dipbuy.minDipPct must be below maxDipPct');
    if (D.minBounceFromLowPct >= D.maxBounceFromLowPct) out.push('strategy.dipbuy.minBounceFromLowPct must be below maxBounceFromLowPct');
  }
  if (c.mode === 'live' && !c.live.walletAddress) out.push('live.walletAddress is required in live mode');
  if (c.mode === 'live' && c.wallets.some((w) => w.address === c.live.walletAddress)) {
    out.push('live.walletAddress is also a target wallet');
  }
  return out;
}

export function rpcEndpoints(): { http: string; ws: string } {
  const key = process.env.HELIUS_API_KEY?.trim();
  const http =
    process.env.RPC_URL?.trim() ||
    (key ? `https://mainnet.helius-rpc.com/?api-key=${key}` : '');
  const ws =
    process.env.WS_URL?.trim() || (key ? `wss://mainnet.helius-rpc.com/?api-key=${key}` : '');
  if (!http || !ws) {
    throw new Error('Set HELIUS_API_KEY (or RPC_URL and WS_URL) in .env');
  }
  return { http, ws };
}
