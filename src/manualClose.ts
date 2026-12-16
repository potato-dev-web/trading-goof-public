import { log, short } from './logger.js';
import type { Copier } from './copier.js';
import type { Store } from './store.js';

/** A wallet transaction in which our wallet's balance of the mint went down (a manual sell). */
export interface WalletSell {
  signature: string;
  /** SOL the wallet received for the tokens (network fee and token-account rent excluded). */
  sol: number;
  /** Tokens that left the wallet, UI units. */
  tokens: number;
}

export interface HoldingsReader {
  tokenBalance(mint: string): Promise<{ raw: bigint; decimals: number }>;
  /** Sells of `mint` in our wallet since `sinceTs` (ms), skipping signatures in `skip`. Best effort. */
  findSells(mint: string, sinceTs: number, skip: Set<string>): Promise<WalletSell[]>;
  /** Token-account rent of `mint` that came back to the wallet since `sinceTs`, or still sits in its empty account (SOL). */
  rentBack?(mint: string, sinceTs: number): Promise<number>;
}

export interface ManualCloseOptions {
  /** A position younger than this is never checked (a fresh buy may not be visible on a lagging RPC). */
  minAgeMs?: number;
  /** Pause between the two zero-balance reads. */
  recheckMs?: number;
  /** Last exit value the monitor saw for a mint (SOL, after fees); used when the sell tx cannot be found. */
  lastValue?: (mint: string) => number | undefined;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Live mode only. Compares every open position with what the wallet really holds. A position whose
 * token is gone from the wallet (sold by hand, moved) is closed in the database WITHOUT trading, the
 * trade is recorded and the usual SELL line and TRADE SUMMARY are sent, marked as manual.
 *
 * Safety: a position is closed only when the on-chain balance is exactly zero on two reads a few
 * seconds apart, and never when the read throws. Partial manual sells are not detected here; the next
 * bot sell of that token clamps to the real balance.
 * Returns the mints that were closed.
 */
export async function reconcileHoldings(
  store: Store,
  copier: Copier,
  chain: HoldingsReader,
  opts: ManualCloseOptions = {},
): Promise<string[]> {
  const minAge = opts.minAgeMs ?? 3 * 60_000;
  const recheck = opts.recheckMs ?? 3_000;
  const sleep = opts.sleep ?? realSleep;
  const closed: string[] = [];

  for (const pos of store.listPositions()) {
    if (Date.now() - pos.opened_ts < minAge) continue;
    try {
      if ((await chain.tokenBalance(pos.mint)).raw !== 0n) continue;
      await sleep(recheck);
      if ((await chain.tokenBalance(pos.mint)).raw !== 0n) continue;
      // The bot may have just closed it itself while we were reading.
      if (!store.getPosition(pos.mint)) continue;

      const known = store.signaturesFor(pos.mint);
      let sells: WalletSell[] = [];
      try {
        sells = await chain.findSells(pos.mint, pos.opened_ts, known);
      } catch (e) {
        log.warn(`manual close ${short(pos.mint)}: could not read wallet history: ${e instanceof Error ? e.message : e}`);
      }

      let proceedsSol: number;
      let source: 'on-chain' | 'estimate' | 'unknown';
      let rentSol = 0;
      if (sells.length > 0) {
        proceedsSol = sells.reduce((s, x) => s + x.sol, 0);
        source = 'on-chain';
        // The sell figure leaves out the token-account rent, but the buy's cost included it: count it back.
        try {
          rentSol = (await chain.rentBack?.(pos.mint, pos.opened_ts)) ?? 0;
        } catch (e) {
          log.warn(`manual close ${short(pos.mint)}: could not read the token-account rent: ${e instanceof Error ? e.message : e}`);
        }
        if (Number.isFinite(rentSol) && rentSol > 0) proceedsSol += rentSol;
        else rentSol = 0;
      } else {
        const v = opts.lastValue?.(pos.mint);
        if (v !== undefined && Number.isFinite(v)) {
          proceedsSol = v;
          source = 'estimate';
        } else {
          proceedsSol = pos.cost_sol; // neutral, so a missing figure cannot trip a loss limit
          source = 'unknown';
        }
      }
      log.warn(`position ${short(pos.mint)} is not in the wallet any more: closing it as a manual sell (${source})`);
      await copier.recordManualClose(pos.mint, {
        proceedsSol,
        source,
        signatures: sells.map((s) => s.signature),
        note: rentSol > 0 ? `includes ${rentSol.toFixed(5)} SOL of token-account rent` : undefined,
      });
      closed.push(pos.mint);
    } catch (e) {
      log.warn(`manual close check ${short(pos.mint)}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return closed;
}
