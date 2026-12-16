import 'dotenv/config';
import fs from 'node:fs';
const u = `https://rpc.shyft.to?api_key=${process.env.SHYFT_API_KEY}`;
const rpc = async (method, params) => { for (let t = 0; t < 4; t++) { const j = await (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json(); if (j.result !== undefined) return j.result; console.error('rpc err', method, JSON.stringify(j.error).slice(0, 100)); await new Promise((r) => setTimeout(r, 600 * (t + 1))); } return null; };
const target = Number(process.argv[2] || 60);
const progs = ['6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'];
const out = []; const seen = new Set();
const tradeNames = ['TradeEvent', 'BuyEvent', 'SellEvent'];
for (const p of progs) {
  let before;
  for (let page = 0; page < 6; page++) {
    const sigs = await rpc('getSignaturesForAddress', [p, { limit: 200, before }]);
    if (!sigs?.length) break; before = sigs[sigs.length - 1].signature;
    const todo = sigs.filter((s) => !s.err && !seen.has(s.signature));
    for (let i = 0; i < todo.length; i += 4) {
      await Promise.all(todo.slice(i, i + 4).map(async (s) => {
        seen.add(s.signature);
        const tx = await rpc('getTransaction', [s.signature, { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
        const stack = []; for (const l of tx?.meta?.logMessages ?? []) { let m; if ((m = l.match(/^Program (\w+) invoke/))) stack.push(m[1]); else if (/^Program \w+ (success|failed)/.test(l)) stack.pop(); else if (l.startsWith('Program data: ')) out.push({ sig: s.signature, prog: p === progs[0] ? 'pump' : 'amm', emitter: stack[stack.length - 1], raw: l.slice(14) }); }
      }));
    }
    console.error(p.slice(0, 4), 'page', page, 'events', out.length);
    if (out.filter((x) => x.prog === (p === progs[0] ? 'pump' : 'amm')).length >= target * 4) break;
  }
}
fs.writeFileSync('data/events-raw.json', JSON.stringify(out));
console.log('saved', out.length);
process.exit(0);
