import 'dotenv/config';
import { Connection, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { loadConfig } from '../config.js';
import { SOL_MINT } from '../executor.js';
import { JupiterHttp } from '../jupiter.js';

/**
 * Jupiter dry run: a REAL quote + swap transaction from Jupiter (uses JUPITER_API_KEY), then an
 * RPC simulation of that transaction. Nothing is signed or sent: this tool has no private key
 * and never calls /execute.
 *
 *   npm run jup-dryrun -- --mint <token mint> [--sol 0.05] [--wallet <pubkey>] [--slippage 5]
 *   npm run jup-dryrun -- --mint <token mint> --side sell --raw <raw token units> [--wallet <pubkey>]
 *
 * --wallet defaults to live.walletAddress from the config. It must be a PUBLIC key that holds
 * enough SOL / tokens, or the simulation will (correctly) fail. Without any wallet only the quote
 * is shown.
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const mint = arg('mint');
if (!mint) {
  console.error('Usage: npm run jup-dryrun -- --mint <token mint> [--sol 0.05] [--wallet <pubkey>] [--slippage 5]');
  process.exit(1);
}
new PublicKey(mint); // validates

const side = arg('side') ?? 'buy';
if (side !== 'buy' && side !== 'sell') throw new Error('--side must be buy or sell');
const slippagePct = Number(arg('slippage') ?? 5);

let cfg: ReturnType<typeof loadConfig> | undefined;
try {
  cfg = loadConfig(process.env.CONFIG_PATH ?? 'config.yaml');
} catch {
  cfg = undefined;
}
const wallet = arg('wallet') ?? cfg?.live.walletAddress;
if (wallet) new PublicKey(wallet);

let amountRaw: bigint;
if (side === 'buy') {
  amountRaw = BigInt(Math.floor(Number(arg('sol') ?? 0.05) * 1e9));
} else {
  const raw = arg('raw');
  if (!raw || !/^\d+$/.test(raw)) throw new Error('--side sell needs --raw <integer token units>');
  amountRaw = BigInt(raw);
}
if (amountRaw <= 0n) throw new Error('amount must be > 0');

const input = side === 'buy' ? SOL_MINT : mint;
const output = side === 'buy' ? mint : SOL_MINT;

const key = process.env.HELIUS_API_KEY?.trim();
const rpc =
  process.env.RPC_URL?.trim() ||
  (key ? `https://mainnet.helius-rpc.com/?api-key=${key}` : 'https://api.mainnet-beta.solana.com');
const conn = new Connection(rpc, 'confirmed');

const jup = new JupiterHttp(cfg?.live.jupiterBaseUrl ?? 'https://api.jup.ag/swap/v2', process.env.JUPITER_API_KEY?.trim() || undefined);
console.log(`Jupiter API key: ${process.env.JUPITER_API_KEY?.trim() ? 'set' : 'NOT set (keyless tier)'}`);
console.log(`${side} ${mint}  amount(raw)=${amountRaw}  wallet=${wallet ?? '(none: quote only)'}  slippage=${slippagePct}%`);

const params: Record<string, string> = {
  inputMint: input,
  outputMint: output,
  amount: amountRaw.toString(),
  slippageBps: String(Math.round(slippagePct * 100)),
};
if (wallet) params.taker = wallet;

const order = await jup.order(params);
console.log('\n--- Jupiter quote ---');
console.log({ inAmount: order.inAmount, outAmount: order.outAmount, requestId: order.requestId });
if (order.errorMessage || order.error || order.errorCode) {
  console.log('Jupiter note:', order.errorMessage ?? order.error ?? order.errorCode);
}

if (!order.transaction) {
  console.log('\nNo transaction returned' + (wallet ? ' (wallet may lack balance for this swap).' : ' (no wallet given: quote only).'));
  process.exit(0);
}

// Same sanity checks the live executor does before it would sign.
if (order.inputMint && order.inputMint !== input) throw new Error('order has the wrong input token');
if (order.outputMint && order.outputMint !== output) throw new Error('order has the wrong output token');
if (order.inAmount && BigInt(order.inAmount) > amountRaw) throw new Error('order spends more than asked');

const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, 'base64'));
console.log('\n--- RPC simulation (unsigned, sigVerify off) ---');
const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: 'processed' });
const v = sim.value;
console.log(v.err ? `FAILED: ${JSON.stringify(v.err)}` : 'OK: the swap would succeed right now');
console.log('compute units:', v.unitsConsumed ?? '?');
const logs = v.logs ?? [];
console.log(logs.slice(-12).join('\n'));
console.log('\nNothing was signed or sent.');
process.exit(v.err ? 2 : 0);
