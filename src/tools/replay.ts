import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../config.js';
import { paperCosts } from '../executor.js';
import { rankWallets, type ReplaySwap } from '../replay.js';

/**
 * Replay the target wallets we have recorded, with OUR delay and costs, and rank them.
 *   npm run replay                          size = limits.maxSolPerTrade, drift 5%
 *   npm run replay -- --size 0.05 --drift 8
 *   npm run replay -- --db data/bot.db --min-trips 10
 *   npm run replay -- --skip-short 40       old behaviour: leave out round trips held under 40 s
 * Every round trip counts by default, short flips included: the live bot copies them too (limits.minTargetMedianHoldSec
 * only blocks a wallet whose MEDIAN hold is under the limit, it does not skip single short trades). Wallets whose
 * median hold is under that limit are marked "!" (live would block many of their buys).
 * Read-only on the database (it is opened read-only; the bot can keep running). Only swaps recorded since the
 * price column was added have prices, so results become meaningful after a few days of collection.
 * Reads config.yaml (or $CONFIG_PATH) for the cost model and limits; no .env, no network.
 */
const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const num = (name: string, fallback: number) => {
  const v = opt(name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) {
    console.error(`${name} must be a non-negative number, got "${v}"`);
    process.exit(1);
  }
  return n;
};

const cfg = loadConfig(process.env.CONFIG_PATH ?? 'config.yaml');
const file = opt('--db') ?? 'data/bot.db';
const size = num('--size', cfg.limits.maxSolPerTrade);
const drift = num('--drift', 5);
const minTrips = Math.floor(num('--min-trips', 10));
const skipShortSec = num('--skip-short', 0);
const liveMedianHoldSec = cfg.limits.minTargetMedianHoldSec;
if (!(size > 0)) {
  console.error('--size must be above 0');
  process.exit(1);
}
if (!fs.existsSync(file)) {
  console.error(`No database at ${file}.`);
  process.exit(1);
}

const db = new DatabaseSync(file, { readOnly: true });
const cols = (db.prepare(`PRAGMA table_info(target_swaps)`).all() as { name: string }[]).map((c) => c.name);
if (!cols.includes('price_sol')) {
  console.log('This database has no swap prices yet. Start the bot once with this version (it adds the columns), then let it run for a few days.');
  process.exit(0);
}
const rows = db
  .prepare(
    `SELECT wallet, mint, side, fraction_sold, ts, price_sol FROM target_swaps
     WHERE wallet IN (SELECT DISTINCT wallet FROM target_swaps WHERE price_sol IS NOT NULL)
     ORDER BY wallet, ts, rowid`,
  )
  .all() as { wallet: string; mint: string; side: 'buy' | 'sell'; fraction_sold: number | null; ts: number; price_sol: number | null }[];
db.close();

const byWallet = new Map<string, ReplaySwap[]>();
for (const r of rows) {
  const list = byWallet.get(r.wallet) ?? [];
  list.push({ mint: r.mint, side: r.side, ts: r.ts, priceSol: r.price_sol, fractionSold: r.fraction_sold });
  byWallet.set(r.wallet, list);
}

const d = cfg.dryRun;
const opts = {
  sizeSol: size,
  driftPct: drift,
  minHoldSec: skipShortSec,
  costs: paperCosts(d),
  poolFeePct: Math.max(d.curveFeePercent, d.dexFeePercent),
};
const ranked = rankWallets(byWallet, opts, minTrips);

console.log(
  `Replay of ${byWallet.size} wallet(s) with prices from ${file}: size ${size} SOL, drift ${drift}%, ` +
    (opts.minHoldSec > 0 ? `skipping round trips under ${opts.minHoldSec}s, ` : 'all round trips counted (short flips too), ') +
    `pool fee ${opts.poolFeePct}%, ` +
    `fixed costs ${(2 * (d.feePerTradeSol + d.networkFeeSol) + d.tokenAccountRentSol).toFixed(4)} SOL per round trip.`,
);
if (ranked.length === 0) {
  console.log(`No wallet has ${minTrips}+ closed round trips with prices yet. Keep the bot running and try again in a few days.`);
  process.exit(0);
}
const pad = (s: string | number, n: number) => String(s).padStart(n);
console.log(`\n${'wallet'.padEnd(12)}${pad('trips', 6)}${pad('short', 6)}${pad('win%', 6)}${pad('PF', 7)}${pad('net SOL', 10)}${pad('w/o best', 10)}${pad('hold s', 8)}`);
for (const r of ranked) {
  console.log(
    `${(r.wallet.slice(0, 4) + '..' + r.wallet.slice(-4)).padEnd(12)}${pad(r.roundTrips, 6)}${pad(r.skippedShort, 6)}` +
      `${pad((r.winRate * 100).toFixed(0), 6)}${pad(Number.isFinite(r.profitFactor) ? r.profitFactor.toFixed(2) : 'inf', 7)}` +
      `${pad(r.netSol.toFixed(4), 10)}${pad(r.netSolWithoutBest.toFixed(4), 10)}${pad(Math.round(r.medianHoldSec), 8)}` +
      (liveMedianHoldSec > 0 && r.medianHoldSec < liveMedianHoldSec ? ' !' : ''),
  );
}
console.log(
  '\ntrips = simulated round trips, short = skipped by --skip-short, PF = profit factor, ' +
    'w/o best = net SOL without the single best trade (sort key), hold s = median hold.' +
    (liveMedianHoldSec > 0 ? `\n! = median hold under limits.minTargetMedianHoldSec (${liveMedianHoldSec}s): live blocks many of its buys.` : ''),
);
