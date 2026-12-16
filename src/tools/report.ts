import 'dotenv/config';
import { Connection } from '@solana/web3.js';
import { loadConfig, rpcEndpoints } from '../config.js';
import { PriceService, sellOut } from '../pricing.js';
import { netSellSol, paperCosts, type PaperCosts } from '../executor.js';
import { Store } from '../store.js';
import { sessionReport } from '../sessionReport.js';
import { short } from '../logger.js';
import { TokenInfoService } from '../tokenInfo.js';

// Prints open positions (valued live), PnL, per-wallet results and recent trades.
// Reads the live database when config.yaml is in live mode (or with --live).
const cfg = (() => {
  try {
    return loadConfig('config.yaml');
  } catch {
    return null;
  }
})();
const liveDb = process.argv.includes('--live') || cfg?.mode === 'live';
// --cluster: the cluster-buy strategy's paper book.
const clusterDb = process.argv.includes('--cluster');
// --momentum: the wallet-free momentum strategy's paper book.
const momentumDb = process.argv.includes('--momentum');
const dbFile = momentumDb
  ? (cfg?.strategy.momentum.dbFile ?? 'data/momentum.db')
  : clusterDb
  ? (cfg?.strategy.cluster.dbFile ?? 'data/cluster.db')
  : liveDb ? (cfg?.live.dbFile ?? 'data/live.db') : 'data/bot.db';
const store = new Store(dbFile, cfg?.dryRun.startingBalanceSol ?? 10);
console.log(
  momentumDb ? '=== Momentum strategy (paper) trades ===\n' : clusterDb ? '=== Cluster strategy (paper) trades ===\n' : liveDb ? '=== LIVE trades ===\n' : '=== Paper (dry-run) trades ===\n',
);
let prices: PriceService | null = null;
try {
  const conn = new Connection(rpcEndpoints().http, 'confirmed');
  prices = new PriceService(conn, new TokenInfoService(conn), cfg?.dryRun);
} catch {
  console.log('(no RPC configured: open positions shown without live value)\n');
}
const fee: PaperCosts = cfg ? paperCosts(cfg.dryRun) : { slippagePercent: 0, platformFeePercent: 0, feePerTradeSol: 0 };

const positions = store.listPositions();
const valued = await Promise.all(
  positions.map(async (p) => {
    const q = prices ? await prices.quote(p.mint).catch(() => null) : null;
    const value = q ? netSellSol(sellOut(p.token_amount, q), fee, true) : null;
    return { p, value };
  }),
);
const unrealized = valued.reduce((s, v) => s + (v.value == null ? 0 : v.value - v.p.cost_sol), 0);

// --session: only the report for the running (or last) /start1 → /stop1 session.
if (process.argv.includes('--session')) {
  const s = store.openSession() ?? store.lastSession();
  const labels = new Map((cfg?.wallets ?? []).map((w) => [w.address, w.label ?? short(w.address)]));
  console.log(
    s
      ? sessionReport(store, s, {
          mode: liveDb ? 'LIVE' : 'dry-run',
          openPositions: positions.length,
          unrealizedPnl: unrealized,
          solPln: null,
          label: (w) => labels.get(w) ?? short(w),
        }).replace(/[*_]/g, '').replace(/:[a-z_]+: /g, '')
      : 'No sessions yet.',
  );
  store.close();
  process.exit(0);
}

if (!liveDb) console.log(`Paper balance:      ${store.getPaperBalance().toFixed(4)} SOL`);
console.log(`Realized PnL today: ${store.realizedPnlToday().toFixed(4)} SOL`);
console.log(`Realized PnL total: ${store.realizedPnlTotal().toFixed(4)} SOL`);
console.log(`Unrealized (open):  ${unrealized.toFixed(4)} SOL`);
console.log(`Spent today:        ${store.solSpentToday().toFixed(4)} SOL\n`);

console.log('Open positions (value = what selling now would return, after fees):');
console.table(
  valued.map(({ p, value }) => ({
    mint: p.mint.slice(0, 8),
    costSol: Number(p.cost_sol.toFixed(4)),
    valueSol: value == null ? 'n/a' : Number(value.toFixed(4)),
    pnlPct: value == null || p.cost_sol <= 0 ? 'n/a' : Number(((value / p.cost_sol - 1) * 100).toFixed(1)),
    heldMin: Number(((Date.now() - p.opened_ts) / 60000).toFixed(1)),
    source: p.source_wallet.slice(0, 8),
  })),
);

const days = cfg?.limits.autoPauseLookbackDays ?? 7;
const since = Date.now() - days * 86_400_000;
const sources = [...new Set([...(cfg?.wallets.map((w) => w.address) ?? []), ...store.recentClosed(1000).map((c) => c.source_wallet)])];
console.log(`\nPer-wallet copied results, last ${days} days:`);
console.table(
  sources.map((w) => {
    const s = store.walletStats(w, since);
    const label = cfg?.wallets.find((x) => x.address === w)?.label ?? '';
    return {
      wallet: w.slice(0, 8),
      label,
      closed: s.closed,
      wins: s.wins,
      pnlSol: Number(s.pnlSol.toFixed(4)),
      lossStreak: s.consecutiveLosses,
    };
  }),
);

console.log('\nLast 20 closed trades (whole round trip, PLN at close):');
const closed = store.recentClosed(20);
console.table(
  closed.map((c) => ({
    closed: new Date(c.closed_ts).toISOString().slice(5, 19).replace('T', ' '),
    mint: c.mint.slice(0, 8),
    heldMin: Number(((c.closed_ts - c.opened_ts) / 60000).toFixed(1)),
    inSol: Number(c.cost_sol.toFixed(4)),
    outSol: Number(c.proceeds_sol.toFixed(4)),
    pnlSol: Number(c.pnl_sol.toFixed(4)),
    pnlPln: c.sol_pln == null ? 'n/a' : Number((c.pnl_sol * c.sol_pln).toFixed(2)),
    pnlPct: Number(c.pnl_pct.toFixed(1)),
  })),
);
if (closed.length) {
  const wins = closed.filter((c) => c.pnl_sol > 0).length;
  const net = closed.reduce((s, c) => s + c.pnl_sol, 0);
  const netPln = closed.reduce((s, c) => s + (c.sol_pln == null ? 0 : c.pnl_sol * c.sol_pln), 0);
  console.log(`Shown: ${wins}/${closed.length} wins, net ${net.toFixed(4)} SOL (${netPln.toFixed(2)} PLN)`);
}

console.log('\nLast 20 trades:');
console.table(
  store.recentTrades(20).map((t) => {
    const r = t as Record<string, unknown>;
    return {
      time: new Date(Number(r.ts)).toISOString(),
      side: r.side,
      status: r.status,
      mint: String(r.mint).slice(0, 8),
      sol: r.sol_amount == null ? '' : Number(r.sol_amount).toFixed(4),
      pnl: r.pnl_sol == null ? '' : Number(r.pnl_sol).toFixed(4),
      reason: r.reason ?? '',
    };
  }),
);
store.close();
