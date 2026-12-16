// Generates a fresh, dedicated hot wallet for the bot.
// The secret key is written straight to a file (Solana CLI id.json format) and never printed.
// Usage: npm run keygen [-- <path>]   (default: keys/bot-wallet.json)
import { Keypair } from '@solana/web3.js';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const outPath = resolve(process.argv[2] ?? 'keys/bot-wallet.json');

if (existsSync(outPath)) {
  console.error(`Refusing to overwrite existing keypair: ${outPath}`);
  console.error('Move or delete it yourself first if you really want a new wallet.');
  process.exit(1);
}

const kp = Keypair.generate();
mkdirSync(dirname(outPath), { recursive: true });
// flag 'wx' = fail if the file appeared in the meantime; mode 0o600 = owner-only on Unix.
writeFileSync(outPath, JSON.stringify(Array.from(kp.secretKey)), { flag: 'wx', mode: 0o600 });

console.log(`Keypair saved to: ${outPath}`);
console.log(`Public address:   ${kp.publicKey.toBase58()}`);
console.log('Back this file up somewhere safe and offline. Fund it with small amounts only.');
