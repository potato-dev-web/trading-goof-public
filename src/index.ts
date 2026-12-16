import 'dotenv/config';
import { fetchTapeQuotes } from './dumpWatch.js';
import { ModeSwitch, MODES, parseMode, type BotMode } from './mode.js';
import { Connection, PublicKey } from '@solana/web3.js';
import { loadConfig, rpcEndpoints } from './config.js';
import { Copier } from './copier.js';
import type { TargetSwap } from './types.js';
import { GmgnExecutor, PaperExecutor, SOL_MINT, buyOverheadSol, paperCosts, txCostSol, type Executor } from './executor.js';
import { GmgnCli, resolveGmgnCli } from './gmgn.js';
import { SolanaChainReader } from './chain.js';
import { JupiterExecutor, JupiterHttp, loadKeypair } from './jupiter.js';
import { TokenAccountCloser } from './closeAccounts.js';
import { reconcileHoldings } from './manualClose.js';
import { JupiterPaperExecutor } from './jupiterPaper.js';
import { log, short, sol } from './logger.js';
import { Notifier } from './notifier.js';
import { SlackCommands } from './slackCommands.js';
import { sessionReport } from './sessionReport.js';
import { solPln } from './fiat.js';
import { backfillTargets } from './backfill.js';
import { PositionMonitor } from './monitor.js';
import { fetchTx, parseSwap, tokenDecreases } from './parser.js';
import { PriceService } from './pricing.js';
import { hardStopActive, killSwitchActive, RiskEngine } from './risk.js';
import { Store } from './store.js';
import { TokenInfoService } from './tokenInfo.js';
import { Watcher } from './watcher.js';
import { RpcStats } from './rpcStats.js';
import { Roster } from './roster.js';
import { WalletScout, copyCostPct, type CandidateSource } from './scout.js';
import { gmgnCandidates } from './gmgnSource.js';
import { ClusterDetector } from './cluster.js';
import { TrendService } from './trend.js';
import { PerpsPaper } from './perps.js';
import { BURST_WALLET, fetchTrendingCoins, isPumpCoin, liveSignal, MomentumStrategy, MOMENTUM_WALLET } from './momentum.js';
import { DIPBUY_WALLET, DipExitProfile, DipStrategy } from './dipStrategy.js';
import { DipStore } from './dipStore.js';
import { DipFeed } from './dipFeed.js';
import { RateLimiter } from './rateLimit.js';
import { GraduationFeed } from './graduations.js';
import { WhatIfTracker, fetchDexPricesSol } from './whatif.js';
import { startRecorder } from './candidateRecorder.js';

const cfg = loadConfig(process.argv[2] ?? 'config.yaml');

const live = cfg.mode === 'live';
const { http, ws } = rpcEndpoints();
const rpcStats = new RpcStats();
const conn = new Connection(http, { commitment: 'confirmed', wsEndpoint: ws, fetchMiddleware: rpcStats.middleware() });
rpcStats.instrument(conn);
setInterval(() => log.info(rpcStats.report()), 10 * 60_000).unref();
const store = new Store(live ? cfg.live.dbFile : 'data/bot.db', cfg.dryRun.startingBalanceSol);
const tokens = new TokenInfoService(conn);
const prices = new PriceService(conn, tokens, cfg.dryRun);
const costs = paperCosts(cfg.dryRun);

async function mintDecimals(mint: string): Promise<number> {
  const info = await conn.getParsedAccountInfo(new PublicKey(mint));
  const d = (info.value?.data as { parsed?: { info?: { decimals?: number } } } | undefined)?.parsed?.info?.decimals;
  if (typeof d !== 'number') throw new Error(`cannot read decimals of ${mint}`);
  return d;
}

/** Paper executor for one book: real Jupiter quotes when dryRun.useJupiterQuotes, else the fee model. */
function paperExecutor(s: Store): Executor {
  const balance = () => s.getPaperBalance();
  const held = (mint: string) => s.getPosition(mint)?.token_amount ?? null;
  if (cfg.dryRun.useJupiterQuotes) {
    return new JupiterPaperExecutor(
      new JupiterHttp(cfg.live.jupiterBaseUrl, process.env.JUPITER_API_KEY?.trim() || undefined),
      mintDecimals, costs, cfg.limits.slippagePercent, balance, held, cfg.dryRun.simulatedDelayMs);
  }
  return new PaperExecutor(prices, costs, balance, held);
}

function buildExecutor(): Executor {
  if (!live) {
    return paperExecutor(store);
  }
  if (cfg.live.executor === 'jupiter') {
    const secret = process.env.WALLET_PRIVATE_KEY?.trim();
    if (!secret) {
      log.error('Live mode (jupiter) needs WALLET_PRIVATE_KEY in .env: the private key of a NEW burner wallet (see README, "Going live").');
      process.exit(1);
    }
    let kp;
    try {
      kp = loadKeypair(secret);
    } catch (e) {
      log.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    }
    if (kp.publicKey.toBase58() !== cfg.live.walletAddress) {
      log.error(`WALLET_PRIVATE_KEY belongs to ${kp.publicKey.toBase58()}, but live.walletAddress is ${cfg.live.walletAddress}. They must match.`);
      process.exit(1);
    }
    return new JupiterExecutor(
      new JupiterHttp(cfg.live.jupiterBaseUrl, process.env.JUPITER_API_KEY?.trim() || undefined, cfg.live.confirmTimeoutSec * 1000),
      new SolanaChainReader(conn, cfg.live.walletAddress), kp, { slippagePercent: cfg.limits.slippagePercent },
      new TokenAccountCloser(conn, kp, 25_000, (m) => log.warn(m)));
  }
  const apiKey = process.env.GMGN_API_KEY?.trim();
  const privateKey = process.env.GMGN_PRIVATE_KEY?.trim();
  if (!apiKey || !privateKey) {
    log.error('Live mode needs GMGN_API_KEY and GMGN_PRIVATE_KEY in .env (see README, "Going live").');
    process.exit(1);
  }
  const wallet = cfg.live.walletAddress!;
  return new GmgnExecutor(new GmgnCli(resolveGmgnCli(cfg.live.gmgnCliPath), { apiKey, privateKey }),
    new SolanaChainReader(conn, wallet), {
      wallet,
      slippagePercent: cfg.limits.slippagePercent,
      antiMev: cfg.live.antiMev,
      priorityFeeSol: cfg.live.priorityFeeSol,
      tipFeeSol: cfg.live.tipFeeSol,
      confirmTimeoutMs: cfg.live.confirmTimeoutSec * 1000,
      pollMs: cfg.live.pollSec * 1000,
    });
}
const exec = buildExecutor();
const risk = new RiskEngine(cfg, store, tokens, () => exec.balance(), prices);
const notifier = new Notifier(process.env.SLACK_WEBHOOK_URL?.trim() || undefined, cfg.notify.prefix ? `${cfg.notify.prefix}` : '');

// Wallet roster: config wallets plus wallets the scout finds, switched by the rules in roster.ts.
// In live mode only when discovery.allowInLive is set.
const useRoster = cfg.discovery.enabled && (!live || cfg.discovery.allowInLive);
function leadSources(): CandidateSource[] {
  const feeds = cfg.discovery.sources.filter((s) => s !== 'pumpfun');
  if (!feeds.length) return [];
  const apiKey = process.env.GMGN_API_KEY?.trim();
  if (!apiKey) {
    log.warn('discovery: GMGN feeds need GMGN_API_KEY in .env; using pump.fun only until it is set');
    return [];
  }
  let runner: GmgnCli;
  try {
    runner = new GmgnCli(resolveGmgnCli(cfg.live.gmgnCliPath), { apiKey });
  } catch (e) {
    log.warn(`discovery: ${e instanceof Error ? e.message : e}; using pump.fun only`);
    return [];
  }
  return feeds.map((f) => {
    const feed = f === 'gmgn_smartmoney' ? 'smartmoney' : 'kol';
    return { name: `GMGN ${feed}`, fetch: () => gmgnCandidates(runner, feed) };
  });
}
const roster = useRoster
  ? new Roster(store, cfg, new WalletScout(conn, store, {
      scanTransactions: cfg.discovery.scanTransactions,
      historyTransactions: cfg.discovery.historyTransactions,
      pauseMs: cfg.discovery.rpcPauseMs,
      maxTxPerHour: cfg.discovery.screen.maxTxPerHour,
      sources: leadSources(),
      pumpfun: cfg.discovery.sources.includes('pumpfun'),
      eval: {
        costPct: cfg.discovery.screen.applyCopyCosts
          ? copyCostPct(
              cfg,
              Math.min(
                cfg.limits.maxSolPerTrade,
                cfg.defaults.sizing.mode === 'fixed' ? cfg.defaults.sizing.value : cfg.limits.maxSolPerTrade,
              ),
            )
          : 0,
        staleOpenSec: cfg.discovery.screen.staleOpenMinutes * 60,
      },
    }))
  : null;
if (roster) {
  roster.init();
  risk.isActive = (w) => roster.isActive(w);
}
const configWallets = cfg.wallets.filter((w) => w.enabled).map((w) => w.address);
/** Wallets to watch: active roster + wallets we hold positions from (so their sells are mirrored). */
/** Wallets the cluster book holds positions from (set once the book exists). */
let clusterSources: () => string[] = () => [];
const watchList = () => [
  ...new Set([
    ...(roster ? roster.watchList() : [...configWallets, ...store.positionSources()]),
    ...clusterSources(),
  ]),
];
const wallets = watchList();
const labels = new Map(cfg.wallets.map((w) => [w.address, w.label ?? short(w.address)]));
const label = (w: string) => labels.get(w) ?? (roster ? roster.label(w) : short(w));

const copier = new Copier(store, risk, exec, notifier, cfg.notify, label, () =>
  solPln(() => tokens.solPrice()),
);
copier.reentryCooldown = { minutes: cfg.limits.reentryCooldownMinutes, lossMinutes: cfg.limits.reentryCooldownLossMinutes };
copier.minSellSol = cfg.limits.minSellSol;

// Process events one at a time so limits and balances stay consistent.
let queue: Promise<void> = Promise.resolve();
const enqueue = (task: () => Promise<void>) => {
  queue = queue.then(task).catch((e) => log.error('queued task:', e instanceof Error ? e.message : e));
};
const monitor = new PositionMonitor(conn, store, prices, copier, cfg.limits, enqueue, costs);
risk.unrealizedPnl = () => monitor.unrealizedPnl();
// Live: a position sold by hand (wallet app) is closed in the database, with a SELL line and a TRADE SUMMARY.
if (live) {
  const holdings = new SolanaChainReader(conn, cfg.live.walletAddress!);
  monitor.onReconcile = async () => {
    await reconcileHoldings(store, copier, holdings, { lastValue: (m) => monitor.values.get(m) });
  };
}
monitor.onStuck = (mint, reason) => {
  log.error(`stuck position ${short(mint)}: ${reason}`);
  notifier.send(`:rotating_light: Can't close position ${short(mint)}: ${reason}. Check it manually.`);
};

// Cluster-buy strategy: a separate PAPER book (own balance, positions and database) that buys
// when several active roster wallets buy the same token close together. Never trades live.
const clusterCfg = cfg.strategy.cluster;
const cluster = (() => {
  if (!clusterCfg.enabled) return null;
  if (live) {
    log.warn('strategy.cluster is paper-only: ignored in live mode');
    return null;
  }
  if (!roster) {
    log.warn('strategy.cluster needs discovery (the roster decides which wallets count as good): off');
    return null;
  }
  const cStore = new Store(clusterCfg.dbFile, cfg.dryRun.startingBalanceSol);
  const cExec = paperExecutor(cStore);
  const cRisk = new RiskEngine(cfg, cStore, tokens, () => cExec.balance(), prices);
  cRisk.isActive = (w) => roster.isActive(w);
  cRisk.holdHistory = store; // target hold times live in the main store
  const cCopier = new Copier(cStore, cRisk, cExec, notifier, cfg.notify, label, () => solPln(() => tokens.solPrice()), 'cluster');
  cCopier.reentryCooldown = { minutes: cfg.limits.reentryCooldownMinutes, lossMinutes: cfg.limits.reentryCooldownLossMinutes };
  cCopier.minSellSol = cfg.limits.minSellSol;
  const cMonitor = new PositionMonitor(conn, cStore, prices, cCopier, cfg.limits, enqueue, costs);
  cRisk.unrealizedPnl = () => cMonitor.unrealizedPnl();
  cMonitor.onStuck = monitor.onStuck;
  const detector = new ClusterDetector(clusterCfg.minWallets, clusterCfg.windowMinutes * 60_000);
  return { store: cStore, risk: cRisk, copier: cCopier, monitor: cMonitor, detector };
})();
if (cluster) {
  clusterSources = () => cluster.store.positionSources();
  log.info(
    `strategy: cluster buy ON (paper book ${clusterCfg.dbFile}): ` +
      `${clusterCfg.minWallets}+ good wallets within ${clusterCfg.windowMinutes} min`,
  );
}

// Trend score: buy only coins in a healthy uptrend; sell when the trend breaks.
const trendCfg = cfg.strategy.trend;
const trend = trendCfg.enabled ? new TrendService(conn, trendCfg) : null;
/** Books the trend gate applies to (for the exit check). */
const trendBooks: { name: string; store: Store; copier: Copier }[] = [];
if (trend) {
  const gate = async (swap: TargetSwap): Promise<string | null> => {
    const r = await trend.score(swap.mint).catch(() => null);
    if (!r) return 'trend: no market data for this coin';
    if (r.reject) return `trend: ${r.reject}`;
    if (r.score < trendCfg.minScore) return `trend score ${r.score} < ${trendCfg.minScore} (${r.why})`;
    log.info(`trend: ${short(swap.mint)} score ${r.score} (${r.why})`);
    return null;
  };
  if (trendCfg.gateCopy) {
    risk.extraBuyCheck = gate;
    trendBooks.push({ name: 'copy', store, copier });
  }
  if (trendCfg.gateCluster && cluster) {
    cluster.risk.extraBuyCheck = gate;
    trendBooks.push({ name: 'cluster', store: cluster.store, copier: cluster.copier });
  }
  log.info(
    `strategy: trend score ON (buy at ${trendCfg.minScore}+, exit at ${trendCfg.exitScore} or less) for ` +
      (trendBooks.map((b) => b.name).join(' + ') || 'nothing (gateCopy/gateCluster both off)'),
  );
}
/** Sell positions whose trend broke. Positions younger than 2 minutes are left alone. */
async function trendExits() {
  if (!trend || trendCfg.exitScore <= 0 || hardStopActive()) return;
  for (const b of trendBooks) {
    for (const pos of b.store.listPositions()) {
      if (Date.now() - pos.opened_ts < 120_000) continue;
      const r = await trend.score(pos.mint).catch(() => null);
      if (!r) continue;
      const broke = r.score <= trendCfg.exitScore || (r.reject?.startsWith('down') ?? false);
      if (broke) enqueue(async () => void (await b.copier.exit(pos.mint, 1, `trend broke (score ${r.score}${r.reject ? `, ${r.reject}` : ''})`)));
    }
  }
}

// Perps long/short trend book (paper only).
const perps = cfg.strategy.perps.enabled && !live ? new PerpsPaper(cfg.strategy.perps, killSwitchActive) : null;
if (cfg.strategy.perps.enabled && live) log.warn('strategy.perps is paper-only: ignored in live mode');
if (perps) {
  perps.onEvent = (t) => {
    log.trade(t.replace(/[*_]|:[a-z_]+: /g, ''));
    if (cfg.notify.trades) notifier.send(t);
  };
  const P = cfg.strategy.perps;
  log.info(`strategy: perps ON (paper, ${P.symbol} ${P.interval}, EMA ${P.fastEma}/${P.slowEma}/${P.trendEma}, ${P.leverage}x). ${perps.status()}`);
}

// Momentum strategy: no wallets at all. Buys trending coins on market numbers (market cap,
// liquidity, volume, buy pressure, price change) in its own PAPER book; the position monitor
// handles stop-loss / max hold, the strategy handles the trailing stop and "momentum broke".
// Bot mode (analytic / copy), switchable at runtime from Slack (/mode1) or `npm run mode`.
const modeSwitch = new ModeSwitch(cfg.copyTrading ? 'copy' : 'analytic');
const momentumCfg = cfg.strategy.momentum;
const momentum = (() => {
  if (!momentumCfg.enabled) return null;
  if (live) {
    log.warn('strategy.momentum is paper-only: ignored in live mode');
    return null;
  }
  const M = momentumCfg;
  // The book runs on the normal risk engine with its own limits (sizing, budgets, token checks).
  const mCfg: typeof cfg = {
    ...cfg,
    defaults: { ...cfg.defaults, sizing: { mode: 'fixed', value: M.sizeSol } },
    // The burst entries open under their own pseudo wallet so they get their own size.
    wallets: [
      ...cfg.wallets,
      { address: BURST_WALLET, enabled: true, mirrorSells: true, sizing: { mode: 'fixed', value: M.burst.sizeSol } },
    ],
    limits: {
      ...cfg.limits,
      minSolPerTrade: Math.min(cfg.limits.minSolPerTrade, M.sizeSol, M.burst.sizeSol),
      maxSolPerTrade: Math.max(M.sizeSol, M.burst.sizeSol),
      maxSolPerToken: Math.max(M.sizeSol, M.burst.sizeSol),
      maxSolPerDay: M.maxSolPerDay,
      maxOpenPositions: M.maxOpenPositions + (M.burst.enabled ? M.burst.maxOpenPositions : 0),
      maxDailyLossSol: M.maxDailyLossSol,
      maxDailyLossPercent: undefined, // the momentum book keeps its own SOL limit, not the main book's percent
      minTargetBuySol: 0,
      minTargetMedianHoldSec: 0,
      minLiquidityUsd: M.minLiquidityUsd,
      minMarketCapUsd: M.minMarketCapUsd,
      maxMarketCapUsd: M.maxMarketCapUsd,
      maxPriceDriftPercent: M.maxPriceDriftPercent,
      stopLossPercent: M.stopLossPercent,
      takeProfitPercent: M.takeProfitPercent,
      maxHoldMinutes: M.maxHoldMinutes,
      reentryCooldownMinutes: M.cooldownMinutes,
      reentryCooldownLossMinutes: Math.max(M.cooldownMinutes * 2, M.lossCooldownHours * 60),
      autoPauseMinTrades: 20,
      maxSignalAgeMs: M.maxSignalAgeSec * 1000,
      autoPauseMaxConsecutiveLosses: 0,
    },
  };
  const mStore = new Store(M.dbFile, cfg.dryRun.startingBalanceSol, 'momentum');
  const mExec = paperExecutor(mStore);
  const mRisk = new RiskEngine(mCfg, mStore, tokens, () => mExec.balance(), prices);
  mRisk.isActive = (w) => w === MOMENTUM_WALLET || w === BURST_WALLET;
  if (mCfg.limits.sellProbe?.enabled) {
    // Quote the buy, then quote selling those tokens straight back: no sell route (or a big round-trip loss) = skip.
    const probeApi = new JupiterHttp(cfg.live.jupiterBaseUrl, process.env.JUPITER_API_KEY?.trim() || undefined, 8000);
    mRisk.sellProbe = async (mint, solAmount) => {
      const lamports = BigInt(Math.floor(solAmount * 1e9));
      const slip = String(Math.round(cfg.limits.slippagePercent * 100));
      const buy = await probeApi.order({ inputMint: SOL_MINT, outputMint: mint, amount: lamports.toString(), slippageBps: slip });
      if (!buy.outAmount || BigInt(buy.outAmount) <= 0n) return { error: `no buy quote (${buy.errorMessage ?? buy.error ?? buy.errorCode ?? '?'})` };
      const sell = await probeApi.order({ inputMint: mint, outputMint: SOL_MINT, amount: buy.outAmount, slippageBps: slip });
      if (!sell.outAmount || BigInt(sell.outAmount) <= 0n) return { error: `no sell quote (${sell.errorMessage ?? sell.error ?? sell.errorCode ?? '?'})` };
      return { returnedSol: Number(sell.outAmount) / 1e9 };
    };
  }
  const mCopier = new Copier(mStore, mRisk, mExec, notifier, cfg.notify, () => 'market momentum', () => solPln(() => tokens.solPrice()), 'momentum');
  mCopier.reentryCooldown = { minutes: mCfg.limits.reentryCooldownMinutes, lossMinutes: mCfg.limits.reentryCooldownLossMinutes };
  mCopier.minSellSol = mCfg.limits.minSellSol;
  mCopier.writeOffNoQuoteMs = M.writeOffNoQuoteMinutes * 60_000;
  const mMonitor = new PositionMonitor(conn, mStore, prices, mCopier, mCfg.limits, enqueue, costs);
  mMonitor.reconcileTarget = false;
  if (M.runWinnersPct > 0) mMonitor.maxHoldRunner = { minPct: M.runWinnersPct, maxMinutes: M.runWinnersMaxMinutes };
  mRisk.unrealizedPnl = () => mMonitor.unrealizedPnl();
  mMonitor.onStuck = monitor.onStuck;
  // Dev blacklist: creators whose coin lost us >= lossPct (or was written off / dumped by the dev) are skipped.
  const BL = M.devBlacklist;
  const blacklistByMint = async (mint: string, reason: string) => {
    const creator = (await tokens.get(mint).catch(() => null))?.creator;
    if (creator && mStore.blacklistDev(creator, mint, reason)) log.info(`dev blacklist: +${short(creator)} (${short(mint)}: ${reason})`);
  };
  if (BL.enabled) {
    mCopier.onClosed = (c, badge) => {
      if (badge === 'written off' || c.pnlPct <= -BL.lossPct) void blacklistByMint(c.mint, badge === 'written off' ? 'written off' : `lost ${c.pnlPct.toFixed(0)}%`);
    };
    // Seed from the book's recent big losses (1 RPC read per coin, in the background).
    setTimeout(async () => {
      const rows = mStore.bigLossesSince(Date.now() - BL.backfillDays * 86_400_000, BL.lossPct);
      for (const r of rows) await blacklistByMint(r.mint, `lost ${r.pnl_pct.toFixed(0)}%`);
      log.info(`dev blacklist: ${mStore.devBlacklistCount()} creators (${rows.length} big losses in the last ${BL.backfillDays} days checked)`);
    }, 10_000).unref();
  }
  // What-if log: refused buys (and coins under the market-cap floor) are priced again 10 and 30 minutes later.
  // Read it with `npm run whatif -- bot.log`. Log only, no trades.
  const whatIf = new WhatIfTracker({ fetchPrices: fetchDexPricesSol });
  const SKIP_WHATIF = /re-entry cooldown|auto-paused|risk check error/;
  mCopier.onRejected = (swap, reason) => {
    if (!SKIP_WHATIF.test(reason)) whatIf.record(swap.mint, '', reason, swap.priceSol);
  };
  setInterval(() => void whatIf.check().catch((e) => log.warn('whatif check failed:', e instanceof Error ? e.message : e)), 60_000).unref();
  // Out-of-money alert: when the paper book can no longer fund a buy, send ONE Slack message.
  // It re-arms once the balance is refilled, so the next time it runs dry it speaks again.
  {
    const needSol = mCfg.limits.minSolPerTrade + buyOverheadSol(costs);
    let brokeAlerted = false;
    const checkBroke = async () => {
      const bal = await mExec.balance().catch(() => null);
      if (bal == null) return;
      if (bal >= needSol) {
        brokeAlerted = false;
        return;
      }
      if (brokeAlerted) return;
      brokeAlerted = true;
      log.warn(`momentum book out of money: balance ${bal.toFixed(4)} SOL, a buy needs ${needSol.toFixed(4)} SOL`);
      notifier.send(
        `:rotating_light: Momentum paper book is out of money: balance ${bal.toFixed(4)} SOL, a buy needs ${needSol.toFixed(4)} SOL. ` +
          `Open positions: ${mStore.listPositions().length}. Buys are stopped until the balance is refilled.`,
      );
    };
    setTimeout(() => void checkBroke(), 30_000).unref();
    setInterval(() => void checkBroke(), 60_000).unref();
  }
  const grads = M.graduations.enabled ? new GraduationFeed(conn, M.graduations.keepMinutes, M.graduations.maxTxPerPoll) : null;
  // Candidate recorder: relaxed-rule candidates (bought or not) and their price paths, own sqlite file. Record only.
  const recorder = startRecorder(M.recorder, M, { quotes: fetchTapeQuotes, grads1h: () => grads?.countSince(60) ?? null });
  const strategy = new MomentumStrategy({
    cfg: M,
    coins: async () => {
      const list = await fetchTrendingCoins(M.burst.maxAgeMinutes, M.pumpLists);
      if (!grads) return list;
      await grads.refresh();
      const have = new Set(list.map((c) => c.mint));
      const extra = (await grads.coins()).filter((c) => !have.has(c.mint));
      if (extra.length) log.info(`graduations: ${extra.length} extra coins this poll (${grads.mints().length} graduated in the last ${M.graduations.keepMinutes} min)`);
      return [...list, ...extra];
    },
    devBlocked: BL.enabled
      ? async (mint) => {
          const creator = (await tokens.get(mint)).creator;
          const hit = creator ? mStore.devBlacklisted(creator) : null;
          return hit ? `dev ${short(creator!)} blacklisted (its coin ${short(hit.mint)}: ${hit.reason})` : null;
        }
      : undefined,
    holderSnapshot: async (mint) => {
      const creator = (await tokens.get(mint)).creator;
      const snap = await tokens.holderSnapshot(mint, creator);
      if (!snap) return null;
      const pct = (x: number) => (x / snap.total) * 100;
      return { creator, creatorPct: snap.creatorPct, top: snap.top.slice(0, 10).map((x) => ({ owner: x.owner, pct: pct(x.amount) })) };
    },
    onDevDump: (mint, creator, reason) => {
      if (BL.enabled && mStore.blacklistDev(creator, mint, reason)) log.info(`dev blacklist: +${short(creator)} (${short(mint)}: ${reason})`);
    },
    live: liveSignal,
    hint: (c) => tokens.hint(c.mint, c.liqUsd, c.mcUsd),
    whatIf: (c, reason) => whatIf.record(c.mint, c.symbol, reason, c.priceSol),
    observe: recorder ? (coins) => recorder.observe(coins) : undefined,
    isPumpLaunch: async (mint) => {
      const info = await tokens.get(mint);
      return info.curve != null || info.creator != null;
    },
    quotes: fetchTapeQuotes,
    entriesEnabled: () => modeSwitch.get() === 'analytic',
    positions: () => mStore.listPositions(),
    values: () => mMonitor.values,
    buy: (swap) => enqueue(async () => void (await mCopier.handle(swap))),
    exit: (mint, reason, fraction = 1) => enqueue(async () => void (await mCopier.exit(mint, fraction, reason))),
  });
  return { store: mStore, monitor: mMonitor, strategy };
})();
if (momentum) {
  const M = momentumCfg;
  log.info(
    `strategy: momentum ON (paper book ${M.dbFile}): mc $${M.minMarketCapUsd}-${M.maxMarketCapUsd}, liq $${M.minLiquidityUsd}+, ` +
      `score ${M.minScore}+ on ${M.confirmations} polls, stop ${M.stopLossPercent}%, trail ${M.trailPct}% after +${M.trailActivatePct}%`,
  );
}

// Dip-buy strategy: mean reversion on established post-graduation pump.fun coins. Own PAPER book and database,
// own exit profile (dipExits.ts) run by its position monitor. Never trades live.
const dipCfg = cfg.strategy.dipbuy;
const dipbuy = (() => {
  if (!dipCfg.enabled) return null;
  if (live) {
    log.warn('strategy.dipbuy is paper-only: ignored in live mode');
    return null;
  }
  const D = dipCfg;
  const rugRules = { ...cfg.limits.rugCheck, mode: 'block' as const, maxCreatorFundedPct: 0, fundingTxLimit: 0 };
  const dCfg: typeof cfg = {
    ...cfg,
    defaults: { ...cfg.defaults, sizing: { mode: 'fixed', value: D.sizeSol } },
    wallets: [...cfg.wallets, { address: DIPBUY_WALLET, enabled: true, mirrorSells: true, sizing: { mode: 'fixed', value: D.sizeSol } }],
    limits: {
      ...cfg.limits,
      minSolPerTrade: Math.min(cfg.limits.minSolPerTrade, D.sizeSol),
      maxSolPerTrade: D.sizeSol,
      maxSolPerToken: D.sizeSol,
      maxSolPerDay: D.maxSolPerDay,
      maxOpenPositions: D.maxOpenPositions,
      maxDailyLossSol: D.maxDailyLossSol,
      maxDailyLossPercent: undefined,
      minTargetBuySol: 0,
      minTargetMedianHoldSec: 0,
      minLiquidityUsd: D.minLiqUsd,
      minMarketCapUsd: D.minMcUsd,
      maxMarketCapUsd: 0,
      allowBondingCurve: false,
      maxPriceDriftPercent: D.maxPriceDriftPercent,
      stopLossPercent: D.stopLossPct,
      takeProfitPercent: 0,
      maxHoldMinutes: D.maxHoldMinutes,
      minSellSol: 0,
      reentryCooldownMinutes: 0,
      reentryCooldownLossMinutes: D.lossCooldownHours * 60,
      autoPauseMinTrades: 1000,
      autoPauseMaxConsecutiveLosses: 0,
      maxSignalAgeMs: D.maxSignalAgeSec * 1000,
      rugCheck: rugRules,
    },
  };
  const dStore = new Store(D.dbFile, cfg.dryRun.startingBalanceSol, 'dipbuy');
  const dip = new DipStore(D.dbFile);
  tokens.holderCacheMs = 30_000; // one holder read serves both the insider check and the rug check in risk.ts
  const dExec = paperExecutor(dStore);
  const dRisk = new RiskEngine(dCfg, dStore, tokens, () => dExec.balance(), prices);
  dRisk.isActive = (w) => w === DIPBUY_WALLET;
  const dCopier = new Copier(dStore, dRisk, dExec, notifier, cfg.notify, () => 'dip-buy', () => solPln(() => tokens.solPrice()), 'dipbuy');
  dCopier.reentryCooldown = { minutes: 0, lossMinutes: dCfg.limits.reentryCooldownLossMinutes };
  dCopier.minSellSol = 0;
  dCopier.writeOffNoQuoteMs = D.writeOffNoQuoteMinutes * 60_000;
  const dMonitor = new PositionMonitor(conn, dStore, prices, dCopier, dCfg.limits, enqueue, costs);
  dMonitor.reconcileTarget = false;
  dMonitor.profile = new DipExitProfile(D, dip);
  dRisk.unrealizedPnl = () => dMonitor.unrealizedPnl();
  dMonitor.onStuck = monitor.onStuck;
  const BL = D.devBlacklist;
  const blacklistByMint = async (mint: string, reason: string) => {
    const creator = (await tokens.get(mint).catch(() => null))?.creator;
    if (creator && dStore.blacklistDev(creator, mint, reason)) log.info(`dev blacklist: +${short(creator)} (${short(mint)}: ${reason})`);
  };
  dCopier.onClosed = (c, badge) => {
    dip.closePosition(c.mint);
    if (BL.enabled && (badge === 'written off' || c.pnlPct <= -BL.lossPct)) void blacklistByMint(c.mint, badge === 'written off' ? 'written off' : `lost ${c.pnlPct.toFixed(0)}%`);
  };
  const feed = new DipFeed(new RateLimiter(D.geckoPerMin), new RateLimiter(D.dexPerMin));
  const grads = D.useGraduationFeed ? new GraduationFeed(conn, (D.maxAgeSinceGradHours || 72) * 60, D.graduationTxPerPoll) : null;
  const holders = async (mint: string, creator: string | null) => {
    const snap = await tokens.holderSnapshot(mint, creator);
    if (!snap) return null;
    return { creator, creatorPct: snap.creatorPct, top: snap.top.slice(0, 10).map((x) => ({ owner: x.owner, pct: (x.amount / snap.total) * 100 })) };
  };
  const strategy = new DipStrategy({
    cfg: D,
    store: dip,
    feed,
    discover: async () => {
      const out = new Map<string, { mint: string; gradMs?: number }>();
      // Shared discovery with momentum (unchanged module): trending / volume / new pools and the pump lists.
      for (const c of await fetchTrendingCoins(360, true)) {
        const pumpSwap = isPumpCoin(c) && c.dex !== 'pump-fun' && c.dex !== 'pumpfun';
        if (!pumpSwap) continue;
        if ((c.mcUsd > 0 && c.mcUsd < D.minMcUsd * 0.8) || (c.liqUsd > 0 && c.liqUsd < D.minLiqUsd * 0.8)) continue;
        out.set(c.mint, { mint: c.mint });
      }
      if (grads) {
        await grads.refresh();
        for (const m of grads.mints()) {
          const ago = grads.graduatedMinAgo(m);
          if (ago !== null && ago >= D.minAgeSinceGradMin) out.set(m, { mint: m, gradMs: Date.now() - ago * 60_000 });
        }
      }
      return [...out.values()];
    },
    verify: async (mint) => {
      const info = await tokens.get(mint).catch(() => null);
      return info ? { creator: info.creator, complete: info.curveComplete === true, mayhem: info.mayhem } : null;
    },
    holders,
    devBlocked: BL.enabled
      ? async (mint) => {
          const creator = (await tokens.get(mint)).creator;
          const hit = creator ? dStore.devBlacklisted(creator) : null;
          return hit ? `dev ${short(creator!)} blacklisted (its coin ${short(hit.mint)}: ${hit.reason})` : null;
        }
      : undefined,
    held: () => new Set(dStore.listPositions().map((p) => p.mint)),
    onCooldown: (mint) => dStore.cooldownUntil(mint) > Date.now(),
    buy: (swap) => enqueue(async () => void (await dCopier.handle(swap))),
    exit: (mint, reason) => enqueue(async () => void (await dCopier.exit(mint, 1, reason))),
    onDevDump: (mint, creator, reason) => {
      if (BL.enabled && dStore.blacklistDev(creator, mint, reason)) log.info(`dev blacklist: +${short(creator)} (${short(mint)}: ${reason})`);
    },
    prices: fetchDexPricesSol,
    rpcCalls: () => rpcStats.httpCalls,
    rug: rugRules,
    entriesEnabled: () => modeSwitch.get() === 'analytic',
    positions: () => dStore.listPositions(),
  });
  dCopier.onRejected = (swap, reason) => strategy.onRejected(swap, reason);
  dCopier.onBuyFailed = (swap, reason) => strategy.onRejected(swap, `buy failed: ${reason}`);
  dCopier.onBought = (swap, id) => strategy.onFilled(swap, id);
  return { store: dStore, dip, monitor: dMonitor, strategy };
})();
if (dipbuy) {
  const D = dipCfg;
  log.info(
    `strategy: dipbuy ON (paper book ${D.dbFile}): graduated ${D.minAgeSinceGradMin / 60}-${D.maxAgeSinceGradHours || 'any'} h ago, mc $${D.minMcUsd}+, liq $${D.minLiqUsd}+, ` +
      `dip ${D.minDipPct}-${D.maxDipPct}%, bounce ${D.minBounceFromLowPct}-${D.maxBounceFromLowPct}%, size ${D.sizeSol} SOL, max ${D.maxOpenPositions} open`,
  );
}

// Last-resort handlers. An unexpected async error is logged and the bot keeps running;
// a synchronous crash exits with code 1 so the process supervisor (systemd) restarts it.
process.on('unhandledRejection', (e) => {
  const msg = e instanceof Error ? e.message : String(e);
  log.error('unhandled rejection:', msg);
  notifier.send(`:warning: Unhandled error (bot still running): ${msg}`);
});
process.on('uncaughtException', (e) => {
  log.error('uncaught exception, exiting:', e);
  notifier.send(`:rotating_light: Bot crashed: ${e.message}. Restarting if a supervisor is set up.`);
  void notifier.flush(3000).finally(() => process.exit(1));
});
risk.onPause = (wallet, reason) => {
  log.warn(`auto-paused ${label(wallet)}: ${reason}`);
  notifier.send(`:pause_button: Auto-paused *${label(wallet)}*: ${reason}. Resumes when old results age out of the window.`);
};

// Transactions are fetched in parallel (the slow part), but decisions run strictly in arrival
// order through the queue, so budgets stay consistent and a wallet's sell never overtakes its buy.
// Helius free tier allows ~10 requests/second. Live mode always uses 4; the paper bot may lower it
// (dryRun.maxConcurrentFetches) to stay under a smaller RPC limit.
const MAX_CONCURRENT_FETCHES = live ? 4 : (cfg.dryRun.maxConcurrentFetches ?? 4);
let activeFetches = 0;
const fetchWaiters: (() => void)[] = [];
async function limitedFetch(signature: string) {
  while (activeFetches >= MAX_CONCURRENT_FETCHES) await new Promise<void>((r) => fetchWaiters.push(r));
  activeFetches++;
  try {
    return await fetchTx(conn, signature);
  } finally {
    activeFetches--;
    fetchWaiters.shift()?.();
  }
}

// Flood protection: a hyperactive wallet (relayer, MM bot) can emit many tx/second and
// overwhelm the RPC rate limit. Cap the backlog and drop signatures too old to copy anyway.
const MAX_PENDING = 30;
const MAX_AGE_MS = 20_000;
let pending = 0;
let dropped = 0;
let stale = 0;
setInterval(() => {
  if (dropped || stale) {
    const msg = `backlog protection: dropped ${dropped} (queue full), skipped ${stale} stale (>${MAX_AGE_MS / 1000}s) in last minute. A target wallet may be too busy to copy.`;
    log.warn(msg);
    if (cfg.notify.errors) notifier.send(`:warning: ${msg}`);
    dropped = 0;
    stale = 0;
  }
}, 60_000);

/** Cluster book: buy on the buy that completes a cluster; mirror sells of the wallet that triggered it. */
async function clusterStep(swap: TargetSwap) {
  if (!cluster) return;
  if (swap.side === 'sell') return cluster.copier.handle(swap);
  if (!roster?.isActive(swap.wallet)) return;
  const wallets = cluster.detector.onBuy(swap.mint, swap.wallet, swap.blockTime ? swap.blockTime * 1000 : Date.now());
  if (!wallets) return;
  const names = wallets.map(label).join(', ');
  log.info(`cluster: ${short(swap.mint)} bought by ${wallets.length} good wallets (${names}) within ${clusterCfg.windowMinutes} min`);
  await cluster.copier.handle(swap);
}

function onSignature(wallet: string, signature: string) {
  if (!store.markProcessed(signature)) return;
  if (pending >= MAX_PENDING) {
    dropped++;
    return;
  }
  pending++;
  const receivedAt = Date.now();
  // Start fetching now; prefetch token data for buys so the risk check finds it cached.
  const txPromise = limitedFetch(signature);
  let parsedAt = 0; // stopwatch: when the transaction came back from the RPC
  txPromise
    .then((tx) => {
      parsedAt = Date.now();
      const s = parseSwap(tx, signature, wallet);
      if (s?.side === 'buy') {
        void tokens.get(s.mint).catch(() => {});
        // The live quote is the other network call the buy check makes; start it now too (only for wallets we
        // would actually copy, so rejected wallets don't burn rate limit). The check then finds it ready.
        if (roster ? roster.isActive(wallet) : risk.walletConfig(wallet)?.enabled) void prices.quote(s.mint).catch(() => {});
      }
    })
    .catch(() => {}); // errors are reported when the queue awaits txPromise
  queue = queue.then(async () => {
    try {
      const tx = await txPromise;
      if (Date.now() - receivedAt > MAX_AGE_MS) {
        stale++;
        return;
      }
      const swap = parseSwap(tx, signature, wallet);
      if (!swap) {
        // Not a SOL swap. Did the target get rid of a token we copied some other way?
        for (const d of tokenDecreases(tx, wallet)) {
          monitor.onTargetTokenDecrease(wallet, d.mint, d.fraction);
          cluster?.monitor.onTargetTokenDecrease(wallet, d.mint, d.fraction);
        }
        return;
      }
      const lagMs = swap.blockTime ? Date.now() - swap.blockTime * 1000 : null;
      log.info(
        `target ${label(wallet)} ${swap.side.toUpperCase()} ${short(swap.mint)} ` +
          `${sol(swap.solAmount)} (lag ${lagMs ?? '?'} ms) ${signature}`,
      );
      swap.timing = { receivedAt, parsedAt: parsedAt || Date.now(), startedAt: Date.now() };
      // Decide first, then record: the wallet's stats used for this decision exclude this swap.
      if (modeSwitch.get() === 'copy' || swap.side === 'sell') await copier.handle(swap);
      if (cluster) await clusterStep(swap);
      store.recordTargetSwap(swap);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error(`processing ${signature}:`, msg);
      if (cfg.notify.errors) notifier.send(`:warning: Error processing \`${signature}\`: ${msg}`);
    } finally {
      pending--;
    }
  });
}

const watcher = new Watcher(conn, wallets, onSignature, (healthy, detail) => {
  if (healthy) log.info(detail);
  else log.warn(detail);
  notifier.send(`${healthy ? ':white_check_mark:' : ':rotating_light:'} ${detail}`);
}, {
  // Some RPCs cap logsSubscribe per websocket (Solana Tracker: 20); spread wallets over extra websockets.
  maxPerConnection: 20,
  extraConnection: () => {
    const c = new Connection(http, { commitment: 'confirmed', wsEndpoint: ws, fetchMiddleware: rpcStats.middleware() });
    rpcStats.instrument(c);
    return c;
  },
});

// Live balance is read from the chain on a timer so status lines stay synchronous.
let shownBalance = store.getPaperBalance();
async function refreshBalance() {
  shownBalance = await exec.balance().catch(() => shownBalance);
}
function modeNote(m: BotMode) {
  return m === 'analytic'
    ? 'Momentum opens new positions; wallet buys are not copied. Open positions keep being managed.'
    : "Roster wallets' buys are copied; momentum opens no new positions. Open positions keep being managed.";
}
function statusText() {
  return (
    `mode ${modeSwitch.get()}, ${live ? 'wallet' : 'paper'} balance ${sol(shownBalance)}, open positions ${store.openPositionCount()}, ` +
    `spent today ${sol(store.solSpentToday())}, realized PnL today ${store.realizedPnlToday().toFixed(4)} SOL, ` +
    `open PnL ${monitor.unrealizedPnl().toFixed(4)} SOL, ` +
    `copying ${roster ? roster.active().map((r) => label(r.address)).join(', ') || 'nobody yet' : configWallets.map(label).join(', ')}` +
    (roster && roster.regionSummary() ? ` [${roster.regionSummary()}]` : '') +
    (cluster
      ? `. Cluster book: balance ${sol(cluster.store.getPaperBalance())}, open ${cluster.store.openPositionCount()}, ` +
        `realized today ${cluster.store.realizedPnlToday().toFixed(4)} SOL`
      : '') +
    (momentum
      ? `. Momentum book: balance ${sol(momentum.store.getPaperBalance())}, open ${momentum.store.openPositionCount()}, ` +
        `realized today ${momentum.store.realizedPnlToday().toFixed(4)} SOL, open PnL ${momentum.monitor.unrealizedPnl().toFixed(4)} SOL`
      : '') +
    (dipbuy
      ? `. Dip-buy book: balance ${sol(dipbuy.store.getPaperBalance())}, open ${dipbuy.store.openPositionCount()}, ` +
        `realized today ${dipbuy.store.realizedPnlToday().toFixed(4)} SOL, open PnL ${dipbuy.monitor.unrealizedPnl().toFixed(4)} SOL, watchlist ${dipbuy.dip.watchlist().length}`
      : '') +
    (perps ? '. ' + perps.status() : '') +
    (killSwitchActive() ? ' [KILL SWITCH ON]' : '')
  );
}

log.info(
  `mode=${cfg.mode}, wallets=${wallets.length}, sizing=${cfg.defaults.sizing.mode}:${cfg.defaults.sizing.value}, ` +
    `discovery=${roster ? `on (max ${cfg.discovery.maxActiveWallets} wallets)` : cfg.discovery.enabled ? 'off in live (allowInLive false)' : 'off'}`,
);
/** One line per book: what a round trip costs at its trade size, before the coin has moved at all. */
function logRoundTripCost(book: string, size: number) {
  const fixedSol = 2 * txCostSol(costs) + (costs.rentRefundedOnClose ? 0 : (costs.tokenAccountRentSol ?? 0));
  const fixed = (fixedSol / size) * 100;
  const d = cfg.dryRun;
  const pct = 2 * (d.platformFeePercent + d.assumedSlippagePercent) + 2 * d.dexFeePercent;
  const total = fixed + pct;
  const line = `${book}: round-trip cost at ${size} SOL: fixed ${fixed.toFixed(1)}% + percent fees about ${pct.toFixed(1)}% = ${total.toFixed(1)}%`;
  if (total > 8) log.warn(line);
  else log.info(line);
}
{
  const copySize = Math.min(cfg.limits.maxSolPerTrade, cfg.defaults.sizing.mode === 'fixed' ? cfg.defaults.sizing.value : cfg.limits.maxSolPerTrade);
  logRoundTripCost('copy book', copySize);
  if (cluster) logRoundTripCost('cluster book', copySize);
  if (momentum) {
    logRoundTripCost('momentum book', momentumCfg.sizeSol);
    if (momentumCfg.burst.enabled) logRoundTripCost('momentum burst', momentumCfg.burst.sizeSol);
  }
  if (dipbuy) logRoundTripCost('dipbuy book', dipCfg.sizeSol);
  if (cfg.limits.maxFixedCostPercent > 0) {
    log.info(`limits.maxFixedCostPercent ${cfg.limits.maxFixedCostPercent}%: buys whose fixed costs are a bigger share of their size are skipped`);
  }
}
if (wallets.length === 0 && !roster && !momentum && !dipbuy) {
  log.error('No enabled wallets in config.');
  process.exit(1);
}
log.info(notifier.enabled ? 'Slack alerts on' : 'Slack alerts off (no SLACK_WEBHOOK_URL)');
const prune = () => {
  const r = store.prune(cfg.history.keepDays);
  if (r.processed || r.targetSwaps) {
    log.info(`pruned ${r.processed} old signatures and ${r.targetSwaps} old target swaps (> ${cfg.history.keepDays} days)`);
  }
};
prune();
if (live) {
  await refreshBalance();
  log.warn(`LIVE MODE (${cfg.live.executor}): real trades from ${cfg.live.walletAddress}, wallet balance ${sol(shownBalance)}`);
  if (shownBalance < cfg.limits.minSolPerTrade + buyOverheadSol(costs)) {
    log.error('Wallet balance too low for even one minimum trade. Fund the trading wallet or lower limits.');
    process.exit(1);
  }
} else {
  shownBalance = store.getPaperBalance();
}
// Trading sessions: /start1 opens one, /stop1 closes it and posts its report. A bot that starts
// with no kill switch on and no session running opens one by itself.
let plnRate: number | null = null;
const refreshPln = () => solPln(() => tokens.solPrice()).then((r) => { plnRate = r ?? plnRate; }).catch(() => {});
void refreshPln();
setInterval(() => void refreshPln(), 15 * 60_000).unref();
/** Session report, plus the cluster book's report for the same window when it runs. */
const withCluster = (s: Parameters<typeof sessionReport>[1]) =>
  sessionReport(store, s, reportExtras()) +
  (cluster
    ? '\n\n*Cluster strategy (paper):*\n' +
      sessionReport(cluster.store, s, { ...reportExtras(), mode: 'cluster dry-run', openPositions: cluster.store.openPositionCount(), unrealizedPnl: cluster.monitor.unrealizedPnl() })
    : '') +
  (momentum
    ? '\n\n*Momentum strategy (paper):*\n' +
      sessionReport(momentum.store, s, { ...reportExtras(), mode: 'momentum dry-run', openPositions: momentum.store.openPositionCount(), unrealizedPnl: momentum.monitor.unrealizedPnl() })
    : '') +
  (perps ? `\n\n*Perps trend strategy (paper):*\n${perps.report(s.started_ts, s.stopped_ts ?? Date.now())}` : '');
const reportExtras = () => ({
  mode: live ? 'LIVE' : 'dry-run',
  openPositions: store.openPositionCount(),
  unrealizedPnl: monitor.unrealizedPnl(),
  solPln: plnRate,
  label,
});
if (!store.openSession() && !killSwitchActive()) store.startSession('bot start');

const appToken = process.env.SLACK_APP_TOKEN?.trim();
const slackCommands = appToken
  ? new SlackCommands(appToken, {
      allowedUserIds: cfg.slack.allowedUserIds,
      status: () => `${live ? 'LIVE' : 'dry-run'}: ${statusText()}`,
      announce: (t) => notifier.send(t),
      onStop: (by) => {
        const s = store.stopSession(by);
        return s ? withCluster(s) : null;
      },
      onStart: (by) => (store.openSession() ? false : (store.startSession(by), true)),
      mode: (arg, by) => {
        if (!arg) return `Mode: *${modeSwitch.get()}*. Switch with /model1 (copy) or /model2 (analytic).`;
        const m = parseMode(arg);
        if (!m) return `Unknown mode "${arg}". Use: ${MODES.join(", ")}.`;
        if (m === modeSwitch.get()) return `Already in ${m} mode.`;
        const prev = modeSwitch.set(m);
        log.warn(`slack: ${by} switched mode ${prev} -> ${m}`);
        notifier.send(`:twisted_rightwards_arrows: *${by}* switched mode: ${prev} -> *${m}*. ${modeNote(m)}`);
        return `Switched to ${m}. ${modeNote(m)}`;
      },
      report: () => {
        const s = store.openSession() ?? store.lastSession();
        return s ? withCluster(s) : 'No sessions yet.';
      },
    })
  : null;
if (slackCommands && cfg.slack.allowedUserIds.length === 0) {
  log.warn('SLACK_APP_TOKEN set but slack.allowedUserIds is empty: every Slack command will be refused.');
}
slackCommands?.start();
modeSwitch.onChange = (m, prev) => {
  log.warn(`mode switched ${prev} -> ${m} (file)`);
  notifier.send(`:twisted_rightwards_arrows: Mode switched: ${prev} -> *${m}*. ${modeNote(m)}`);
};
modeSwitch.watch();
log.info(`mode: ${modeSwitch.get()} (switch with /mode1 in Slack or "npm run mode -- copy|analytic")`);
// Nothing to watch (wallet-free paper momentum instance): no websocket at all. Some RPCs cap websockets per key.
if (wallets.length > 0 || roster) watcher.start();
else log.info("watcher: no wallets and no roster, websocket not opened");
monitor.start();
cluster?.monitor.start();
momentum?.monitor.start();
dipbuy?.monitor.start();
perps?.start();
const momentumTimers = momentum
  ? [
      setInterval(() => void momentum.strategy.poll(), momentumCfg.pollSeconds * 1000),
      setInterval(() => void momentum.strategy.manage(), 30_000),
      setInterval(() => void momentum.strategy.sample(), momentumCfg.dump.sampleSeconds * 1000),
      setInterval(() => void momentum.strategy.watchHolders(), momentumCfg.holderWatch.everySeconds * 1000),
    ]
  : [];
if (momentum) setTimeout(() => void momentum.strategy.poll(), 5_000).unref();
const dipTimers = dipbuy
  ? [
      setInterval(() => void dipbuy.strategy.discoverTick(), dipCfg.discoverySec * 1000),
      setInterval(() => void dipbuy.strategy.watchTick(), dipCfg.watchPollSec * 1000),
      setInterval(() => void dipbuy.strategy.forwardTick(), 60_000),
      setInterval(() => void dipbuy.strategy.watchHolders(), dipCfg.holderWatch.everySeconds * 1000),
      setInterval(() => dipbuy.dip.prune(Date.now()), 3_600_000),
      setInterval(() => log.info(dipbuy.strategy.summary()), 10 * 60_000),
    ]
  : [];
if (dipbuy) {
  setTimeout(() => void dipbuy.strategy.discoverTick(), 5_000).unref();
  setTimeout(() => void dipbuy.strategy.watchTick(), 40_000).unref();
}
const trendTimer = trend ? setInterval(() => void trendExits(), trendCfg.checkExitSeconds * 1000) : null;
void backfillTargets(conn, store, wallets, cfg.history.backfillTransactions);
if (roster) {
  roster.onEvent = (t) => {
    log.info(t.replace(/[*`]|:[a-z_]+: /g, ''));
    notifier.send(t);
  };
  roster.onWatchChange = () => {
    const list = watchList();
    void watcher.setWallets(list).then(() => log.info(`roster: watching ${list.length} wallet(s)`));
    void backfillTargets(conn, store, list, cfg.history.backfillTransactions);
  };
  // First round after the backfill had time to load history (hold times), then on a timer.
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    await roster.tick().catch((e) => log.warn('roster tick failed:', e instanceof Error ? e.message : e));
    ticking = false;
  };
  setTimeout(() => void tick(), 90_000).unref();
  setInterval(() => void tick(), cfg.discovery.checkEveryMinutes * 60_000).unref();
}
log.info(`status: ${statusText()}`);
notifier.send(`:robot_face: Bot started (${cfg.mode}), watching ${wallets.length} wallet(s). ${statusText()}`);

const timers = [
  setInterval(() => void (live ? refreshBalance() : (shownBalance = store.getPaperBalance())), 60_000),
  setInterval(() => log.info(`status: ${statusText()}`), 10 * 60_000),
  setInterval(prune, 24 * 3_600_000),
];
if (cfg.notify.statusEveryMinutes > 0) {
  timers.push(
    setInterval(() => notifier.send(`:bar_chart: ${statusText()}`), cfg.notify.statusEveryMinutes * 60_000),
  );
}

async function shutdown() {
  log.info('shutting down...');
  timers.forEach(clearInterval);
  monitor.stop();
  cluster?.monitor.stop();
  momentum?.monitor.stop();
  dipbuy?.monitor.stop();
  momentumTimers.forEach(clearInterval);
  dipTimers.forEach(clearInterval);
  perps?.stop();
  modeSwitch.stop();
  if (trendTimer) clearInterval(trendTimer);
  slackCommands?.stop();
  await watcher.stop();
  await queue;
  notifier.send(':octagonal_sign: Bot stopped.');
  await notifier.flush();
  store.close();
  cluster?.store.close();
  momentum?.store.close();
  dipbuy?.store.close();
  dipbuy?.dip.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
