import { Connection, PublicKey } from '@solana/web3.js';
import { log, short } from './logger.js';
import { parseSwap } from './parser.js';
import type { Store } from './store.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Loads each target wallet's recent swaps into `target_swaps`, so per-wallet stats such as the
 * hold-time filter work right after startup instead of after minutes of watching.
 * History only: nothing here is copied or marked as processed. Runs slowly in the background
 * (one request at a time) to stay under the Helius free-tier rate limit.
 */
export async function backfillTargets(
  conn: Connection,
  store: Store,
  wallets: string[],
  maxTransactions: number,
): Promise<void> {
  if (maxTransactions <= 0) return;
  for (const wallet of wallets) {
    if (store.targetSwapCount(wallet) >= maxTransactions / 3) continue; // already have history
    try {
      const sigs = (await conn.getSignaturesForAddress(new PublicKey(wallet), { limit: maxTransactions })).filter(
        (s) => !s.err,
      );
      let swaps = 0;
      for (const s of sigs) {
        const tx = await conn
          .getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 1, commitment: 'confirmed' })
          .catch(() => null);
        const swap = tx ? parseSwap(tx, s.signature, wallet) : null;
        if (swap) {
          store.recordTargetSwap(swap);
          swaps++;
        }
        await sleep(200);
      }
      const holds = store.targetHoldTimes(wallet);
      const median = holds.length ? [...holds].sort((a, b) => a - b)[Math.floor(holds.length / 2)]! : null;
      log.info(
        `backfill ${short(wallet)}: ${swaps} swaps from ${sigs.length} txs, ${holds.length} round trips` +
          (median == null ? '' : `, median hold ${Math.round(median)}s`),
      );
    } catch (e) {
      log.warn(`backfill ${short(wallet)} failed:`, e instanceof Error ? e.message : e);
    }
  }
}
