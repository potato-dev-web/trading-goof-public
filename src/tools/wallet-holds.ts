import 'dotenv/config';
import { Connection, PublicKey } from '@solana/web3.js';
import { loadConfig, rpcEndpoints } from '../config.js';
import { parseSwap } from '../parser.js';
import { copyCostPct, evaluateHistory } from '../scout.js';
import type { TargetSwap } from '../types.js';

/**
 * How long does each wallet hold a token? Reads the wallet's last transactions, pairs buys with
 * sells and prints the median hold time, so you can pick wallets the bot can actually copy
 * (the bot skips wallets whose median hold is under limits.minTargetMedianHoldSec).
 *   npm run wallet-holds -- <addr> <addr> ...
 */
const cfg = loadConfig(process.env.CONFIG_PATH ?? 'config.yaml');
const conn = new Connection(rpcEndpoints().http, 'confirmed');
const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LIMIT = 150;
// Our typical buy size, same rule index.ts uses for the discovery screen.
const tradeSol = Math.min(cfg.limits.maxSolPerTrade, cfg.defaults.sizing.mode === 'fixed' ? cfg.defaults.sizing.value : cfg.limits.maxSolPerTrade);
const st0 = cfg.discovery.stress;
const costPct = copyCostPct(
  {
    dryRun: {
      ...cfg.dryRun,
      platformFeePercent: st0.platformFeePercent,
      assumedSlippagePercent: st0.slippagePercent,
      feePerTradeSol: st0.feePerTradeSol,
      rentRefundedOnClose: st0.rentRefundedOnClose,
    },
  },
  tradeSol,
);

for (const address of args) {
  let key: PublicKey;
  try {
    key = new PublicKey(address);
  } catch {
    console.log(`\n${address}\n  not a valid Solana address, skipped`);
    continue;
  }
  const sigs = (await conn.getSignaturesForAddress(key, { limit: LIMIT })).filter((s) => !s.err && s.blockTime);
  const times = sigs.map((s) => s.blockTime!);
  const spanH = times.length > 1 ? (Math.max(...times) - Math.min(...times)) / 3600 : 0;
  const swaps: TargetSwap[] = [];
  for (const s of sigs) {
    const tx = await conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 1, commitment: 'confirmed' }).catch(() => null);
    const swap = tx ? parseSwap(tx, s.signature, address) : null;
    if (swap) swaps.push(swap);
    await sleep(cfg.discovery.rpcPauseMs);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const st = evaluateHistory(swaps, times, { nowSec });
  console.log(
    `\n${address.slice(0, 4)}  ${address}\n  ${sigs.length} txs over ${spanH.toFixed(1)} h, ${swaps.length} swaps, ` +
      `${st.closedTrades} round trips, median hold ${st.medianHoldSec == null ? '?' : Math.round(st.medianHoldSec) + 's'}, ` +
      `${st.swapsPerHour.toFixed(1)} swaps/h, win ${(st.winRate * 100).toFixed(0)}%, PF ${st.profitFactor.toFixed(2)}`,
  );
  // Stress test (config discovery.stress): our copy costs, then a worse entry on top.
  const pf = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : 'inf');
  const stressFor = (entryPenaltyPct: number) =>
    evaluateHistory(swaps, times, { nowSec, costPct, entryPenaltyPct, staleOpenSec: cfg.discovery.screen.staleOpenMinutes * 60 });
  const rows = [0, ...cfg.discovery.stress.entryPenaltiesPercent].map((pen) => ({ pen, s: stressFor(pen) }));
  const lines = rows.map(({ pen, s }) => {
    const ok = s.profitFactor >= cfg.discovery.stress.minProfitFactor && s.netSol > 0;
    return `    entry +${pen}%: net ${s.netSol.toFixed(3)} SOL (without best ${s.netSolExBest.toFixed(3)}), PF ${pf(s.profitFactor)}  ${ok ? 'survives' : 'FAILS'}`;
  });
  console.log(`  copy costs ${costPct.toFixed(1)}% of a ${tradeSol} SOL buy, ${rows[0]!.s.closedTrades} trades (${rows[0]!.s.staleBags} stale bags):\n${lines.join('\n')}`);
}
