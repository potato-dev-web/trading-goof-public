import 'dotenv/config';
import { PublicKey } from '@solana/web3.js';
import { loadIdl } from './idl.mjs';
const F = loadIdl('scripts/idl/pump_fees.json');
const FEES = new PublicKey('pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ');
const u = `https://rpc.shyft.to?api_key=${process.env.SHYFT_API_KEY}`;
const rpc = async (m, p) => (await (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) })).json()).result;
const out = {};
for (const [name, prog] of [['pump', '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'], ['amm', 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA']]) {
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from('fee_config'), new PublicKey(prog).toBuffer()], FEES);
  const acc = await rpc('getAccountInfo', [pda.toBase58(), { encoding: 'base64' }]);
  if (!acc?.value) { console.log(name, 'no account at', pda.toBase58()); continue; }
  const cfg = F.decodeType('FeeConfig', Buffer.from(acc.value.data[0], 'base64'));
  const f = (x) => ({ lp: Number(x.lp_fee_bps), protocol: Number(x.protocol_fee_bps), creator: Number(x.creator_fee_bps) });
  out[name] = { pda: pda.toBase58(), flat: f(cfg.flat_fees), tiers: cfg.fee_tiers.map((t) => ({ mcapSolFrom: Number(t.market_cap_lamports_threshold) / 1e9, ...f(t.fees) })) };
  console.log(name, pda.toBase58(), 'flat', JSON.stringify(out[name].flat), 'tiers', out[name].tiers.length);
  for (const t of out[name].tiers) console.log(' >=', t.mcapSolFrom.toFixed(0), 'SOL:', t.lp, '+', t.protocol, '+', t.creator, '=', t.lp + t.protocol + t.creator);
}
import fs from 'node:fs'; fs.writeFileSync('tests/fixtures/feeconfig.json', JSON.stringify({ fetched: new Date().toISOString(), ...out }, null, 1));
process.exit(0);
