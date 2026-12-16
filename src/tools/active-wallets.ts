import 'dotenv/config';
import { Connection, PublicKey } from '@solana/web3.js';
import { rpcEndpoints } from '../config.js';
import { parseSwap } from '../parser.js';

/**
 * Finds wallets that recently swapped on pump.fun, with their transaction rate.
 * Meant for picking a TEST wallet for the dry-run pipeline, not wallets worth copying.
 * Wallets doing more than a few transactions per minute are usually bots or relayers.
 *   npm run active-wallets
 */
const conn = new Connection(rpcEndpoints().http, 'confirmed');
const PUMP_FUN = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const sigs = (await conn.getSignaturesForAddress(PUMP_FUN, { limit: 200 })).filter((s) => !s.err);
const swaps = new Map<string, number>();
// One request at a time with a pause: Helius free tier allows ~10 requests/second.
for (const s of sigs) {
  const tx = await conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 1 });
  const payer = tx?.transaction.message.accountKeys[0]?.pubkey.toBase58();
  if (tx && payer && parseSwap(tx, s.signature, payer)) swaps.set(payer, (swaps.get(payer) ?? 0) + 1);
  await sleep(150);
}

console.log(`Scanned ${sigs.length} recent pump.fun txs, ${swaps.size} wallets made SOL<->token swaps.`);
console.log('tx/hour = all transactions by that wallet, from its last 100.\n');
const candidates = [...swaps.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
for (const [addr, n] of candidates) {
  const recent = await conn.getSignaturesForAddress(new PublicKey(addr), { limit: 100 });
  const times = recent.map((r) => r.blockTime ?? 0).filter(Boolean);
  const spanH = times.length > 1 ? (times[0]! - times[times.length - 1]!) / 3600 : 0;
  const rate = spanH > 0 ? Math.round(times.length / spanH) : Infinity;
  const tag = rate > 600 ? 'too busy (bot?)' : rate < 2 ? 'quiet' : 'ok for testing';
  console.log(`${String(rate).padStart(7)} tx/h  ${addr}  ${tag}`);
  await sleep(150);
}
