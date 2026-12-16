import fs from 'node:fs';
import { loadIdl } from './idl.mjs';
const P = loadIdl('scripts/idl/pump.json'), A = loadIdl('scripts/idl/pump_amm.json');
const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const ev = JSON.parse(fs.readFileSync('data/events-raw.json'));
const pick = { curveBuy: [], curveSell: [], poolBuy: [], poolSell: [] }; const N = { curveBuy: 8, curveSell: 8, poolBuy: 6, poolSell: 6 };
for (const e of ev) {
  const b = Buffer.from(e.raw, 'base64'); const d = e.emitter === PUMP ? P.decode(b) : e.emitter === AMM ? A.decode(b) : null; if (!d || d._error) continue;
  let k = null;
  if (d._event === 'TradeEvent' && d.fee_basis_points > 0n && d.sol_amount > 0n && !d.mayhem_mode && d.ix_name !== 'multi_hop_swap') k = d.is_buy ? 'curveBuy' : 'curveSell';
  else if (d._event === 'BuyEvent') k = 'poolBuy'; else if (d._event === 'SellEvent') k = 'poolSell';
  if (k && pick[k].length < N[k]) pick[k].push({ sig: e.sig, emitter: e.emitter, raw: e.raw });
}
fs.writeFileSync('tests/fixtures/events.json', JSON.stringify(pick));
console.log(Object.fromEntries(Object.entries(pick).map(([k, v]) => [k, v.length])));
