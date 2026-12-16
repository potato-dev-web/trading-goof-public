import 'dotenv/config';
import { Connection } from '@solana/web3.js';
import { rpcEndpoints } from '../config.js';
import { PUMP_FUN_PROGRAM } from '../pumpCurve.js';
import { parseSwap } from '../parser.js';
import { TokenInfoService } from '../tokenInfo.js';

// Shows what the risk check sees for a token: curve state, liquidity, market cap.
//   npm run curve -- <mint> [<mint> ...]   specific mints
//   npm run curve                          mints from recent pump.fun swaps
const conn = new Connection(rpcEndpoints().http, 'confirmed');
const tokens = new TokenInfoService(conn);

let mints = process.argv.slice(2);
if (mints.length === 0) {
  const sigs = (await conn.getSignaturesForAddress(PUMP_FUN_PROGRAM, { limit: 60 })).filter((s) => !s.err);
  const found = new Set<string>();
  for (const s of sigs) {
    const tx = await conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 1 });
    const payer = tx?.transaction.message.accountKeys[0]?.pubkey.toBase58();
    const swap = tx && payer ? parseSwap(tx, s.signature, payer) : null;
    if (swap) found.add(swap.mint);
    if (found.size >= 6) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  mints = [...found];
}

console.log('SOL/USD:', await tokens.solPrice());
for (const mint of mints) {
  const i = await tokens.get(mint);
  console.log(
    mint,
    i.onCurve
      ? `curve ${i.curve!.progressPct.toFixed(1)}%, ${i.curve!.realQuote.toFixed(2)} ${i.curve!.quoteIsSol ? 'SOL' : `of quote token ${i.curve!.quoteMint.slice(0, 6)}`} in curve`
      : i.curve
        ? 'migrated (curve complete)'
        : 'no pump.fun curve',
    `| liq ${i.liquidityUsd == null ? '?' : Math.round(i.liquidityUsd)} USD`,
    `| mcap ${i.marketCapUsd == null ? '?' : Math.round(i.marketCapUsd)} USD`,
    `| mintAuth ${i.mintAuthority ? 'ACTIVE' : 'none'} freezeAuth ${i.freezeAuthority ? 'ACTIVE' : 'none'}`,
  );
}
