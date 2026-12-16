import 'dotenv/config';
import { Connection, PublicKey } from '@solana/web3.js';
import { fetchSwap } from '../parser.js';

/**
 * Parser check.
 *   npm run parse -- <signature> <wallet>   decode one transaction for one wallet
 *   npm run parse                           decode recent pump.fun txs (fee payer as wallet)
 * Uses Helius if HELIUS_API_KEY is set, else the public Solana RPC (rate limited).
 */
const key = process.env.HELIUS_API_KEY?.trim();
const url =
  process.env.RPC_URL?.trim() ||
  (key ? `https://mainnet.helius-rpc.com/?api-key=${key}` : 'https://api.mainnet-beta.solana.com');
const conn = new Connection(url, 'confirmed');

const [sig, wallet] = process.argv.slice(2);

if (sig && wallet) {
  console.log(await fetchSwap(conn, sig, wallet));
} else {
  const PUMP_FUN = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
  const all = await conn.getSignaturesForAddress(PUMP_FUN, { limit: 40 });
  const sigs = all.filter((s) => !s.err).slice(0, 8);
  console.log(`${all.length} recent txs, ${all.length - sigs.length} failed/skipped`);
  for (const s of sigs) {
    const tx = await conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 1 });
    const payer = tx?.transaction.message.accountKeys[0]?.pubkey.toBase58();
    if (!payer) continue;
    const swap = await fetchSwap(conn, s.signature, payer);
    console.log(
      s.signature.slice(0, 16),
      swap
        ? `${swap.side} mint=${swap.mint} sol=${swap.solAmount.toFixed(4)} tokens=${swap.tokenAmount.toFixed(2)} price=${swap.priceSol.toExponential(3)}`
        : 'not a SOL<->token swap',
    );
    await new Promise((r) => setTimeout(r, 300));
  }
}
