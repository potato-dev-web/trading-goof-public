import 'dotenv/config';
import { Connection, PublicKey } from '@solana/web3.js';
import { loadConfig, rpcEndpoints } from '../config.js';

/**
 * When does each wallet trade? Reads a wallet's last transactions (one RPC request per wallet, no
 * parsing) and prints its activity by UTC hour, plus which region window from discovery.regions
 * holds most of it. Use it to decide a wallet's `region:` instead of guessing.
 *   npm run wallet-hours                    every wallet in config.yaml
 *   npm run wallet-hours -- <addr> <addr>   specific wallets
 * Caveat: a very busy wallet's last 1000 transactions can cover under a day, which hides its
 * sleep pattern; the tool says so instead of guessing.
 */
const cfgPath = process.env.CONFIG_PATH ?? 'config.yaml';
const cfg = loadConfig(cfgPath);
const conn = new Connection(rpcEndpoints().http, 'confirmed');
const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const targets = args.length ? args.map((address) => ({ address, label: address.slice(0, 4) })) : cfg.wallets.map((w) => ({ address: w.address, label: w.label ?? w.address.slice(0, 4) }));

export function hourHistogram(times: number[]): number[] {
  const h = new Array<number>(24).fill(0);
  for (const t of times) h[new Date(t * 1000).getUTCHours()]!++;
  return h;
}

/** Share of activity inside a UTC window (end < start wraps; equal = all day). */
export function shareInWindow(h: number[], start: number, end: number): number {
  const total = h.reduce((a, b) => a + b, 0);
  if (!total) return 0;
  let inside = 0;
  for (let i = 0; i < 24; i++) {
    const on = start === end || (start < end ? i >= start && i < end : i >= start || i < end);
    if (on) inside += h[i]!;
  }
  return inside / total;
}

for (const t of targets) {
  let key: PublicKey;
  try {
    key = new PublicKey(t.address);
  } catch {
    console.log(`\n${t.label}  ${t.address}\n  not a valid Solana address, skipped`);
    continue;
  }
  const sigs = (await conn.getSignaturesForAddress(key, { limit: 1000 })).filter((s) => !s.err && s.blockTime);
  const times = sigs.map((s) => s.blockTime!);
  const spanH = times.length > 1 ? (Math.max(...times) - Math.min(...times)) / 3600 : 0;
  console.log(`\n${t.label}  ${t.address}`);
  if (times.length < 50 || spanH < 48) {
    console.log(`  not enough history to tell (${times.length} txs over ${spanH.toFixed(0)} h; need 50+ txs over 48+ h)`);
    continue;
  }
  const h = hourHistogram(times);
  const max = Math.max(...h);
  for (let i = 0; i < 24; i++) {
    console.log(`  ${String(i).padStart(2, '0')}h ${'#'.repeat(Math.round((h[i]! / max) * 30)).padEnd(30)} ${h[i]}`);
  }
  const regions = Object.entries(cfg.discovery.regions);
  if (regions.length) {
    const shares = regions
      .map(([name, w]) => ({ name, share: shareInWindow(h, w.startHourUtc, w.endHourUtc) }))
      .sort((a, b) => b.share - a.share);
    console.log(`  window share: ${shares.map((s) => `${s.name} ${(s.share * 100).toFixed(0)}%`).join(', ')}`);
  }
  console.log(`  based on ${times.length} txs over ${(spanH / 24).toFixed(1)} days`);
}
