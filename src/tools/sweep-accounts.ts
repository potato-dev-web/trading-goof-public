// Closes the bot wallet's EMPTY token accounts and gets the rent (about 0.00204 SOL each) back.
// Lists first; closes only with --yes. Only zero-balance accounts are touched; rent goes to the wallet itself.
// Usage (on the machine that has WALLET_PRIVATE_KEY in .env):
//   npm run sweep-accounts            list what would be closed
//   npm run sweep-accounts -- --yes   close them
import 'dotenv/config';
import { Connection } from '@solana/web3.js';
import { rpcEndpoints } from '../config.js';
import { loadKeypair } from '../jupiter.js';
import { TokenAccountCloser } from '../closeAccounts.js';

const secret = process.env.WALLET_PRIVATE_KEY?.trim();
if (!secret) {
  console.error('WALLET_PRIVATE_KEY is not set in .env');
  process.exit(1);
}
const kp = loadKeypair(secret);
const { http } = rpcEndpoints();
const conn = new Connection(http, { commitment: 'confirmed' });
const closer = new TokenAccountCloser(conn, kp);

const accounts = await closer.listEmpty();
const rent = accounts.reduce((s, a) => s + a.lamports, 0) / 1e9;
console.log(`Wallet ${kp.publicKey.toBase58()}: ${accounts.length} empty token accounts, ${rent.toFixed(6)} SOL of rent locked.`);
for (const a of accounts) console.log(`  ${a.address.toBase58()}  mint ${a.mint}  ${(a.lamports / 1e9).toFixed(6)} SOL`);
if (!accounts.length) process.exit(0);
if (!process.argv.includes('--yes')) {
  console.log('Dry run. Add --yes to close them.');
  process.exit(0);
}
const before = (await conn.getBalance(kp.publicKey)) / 1e9;
const res = await closer.close(accounts);
const after = (await conn.getBalance(kp.publicKey)) / 1e9;
console.log(`Closed ${res.closed} accounts. Balance ${before.toFixed(6)} -> ${after.toFixed(6)} SOL (gained ${(after - before).toFixed(6)}).`);
