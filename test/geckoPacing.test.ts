import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { fetchTrendingCoins, geckoPacing } from '../src/momentum.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const pool = (mint: string, ageMin: number, now: number) => ({
  attributes: {
    address: `pool-${mint}`, name: `${mint} / SOL`, base_token_price_native_currency: '0.000001', base_token_price_usd: '0.0002',
    market_cap_usd: '100000', reserve_in_usd: '20000', pool_created_at: new Date(now - ageMin * 60_000).toISOString(),
    price_change_percentage: {}, volume_usd: {}, transactions: {},
  },
  relationships: { base_token: { data: { id: `solana_${mint}` } }, quote_token: { data: { id: `solana_${WSOL}` } }, dex: { data: { id: 'pumpswap' } } },
});

test('fetchTrendingCoins: never more than 3 GeckoTerminal requests per poll; every list still refreshes; no 5-request burst', async () => {
  geckoPacing.gapMs = 0;
  let t = 10_000_000;
  mock.method(Date, 'now', () => t);
  const perPoll: string[][] = [];
  let cur: string[] = [];
  mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url.includes('geckoterminal')) {
      cur.push(url.replace(/^.*networks\/solana\//, '').split('?')[0]! + (url.includes('sort=') ? `?${url.split('sort=')[1]!.split('&')[0]}` : ''));
      // new_pools returns a young coin, so the watch list has something to re-read from then on.
      const data = url.includes('new_pools') ? [pool('YoungMint', 10, t)] : [];
      return new Response(JSON.stringify({ data }), { status: 200 });
    }
    return new Response(url.includes('latest/dex/pairs') ? JSON.stringify({ pairs: [] }) : '[]', { status: 200 });
  });
  for (let i = 0; i < 16; i++) {
    cur = [];
    await fetchTrendingCoins(360, true);
    perPoll.push(cur);
    t += 50_000; // pollSeconds 50
  }
  mock.restoreAll();
  const max = Math.max(...perPoll.map((p) => p.length));
  assert.ok(max <= 3, `a poll made ${max} requests: ${JSON.stringify(perPoll)}`);
  const all = perPoll.flat();
  for (const name of ['trending_pools', 'pools?h24_volume_usd_desc', 'new_pools', 'pools/multi', 'dexes/pumpswap/pools?h24_tx_count_desc', 'dexes/pumpswap/pools?h24_volume_usd_desc', 'dexes/pump-fun/pools?h24_tx_count_desc']) {
    assert.ok(all.some((u) => u.startsWith(name)), `${name} never read: ${JSON.stringify(perPoll)}`);
  }
  // The trending lists stay inside their 5-minute keep window (refreshed at least every 300 s = 6 polls).
  for (const name of ['trending_pools', 'new_pools']) {
    const at = perPoll.flatMap((p, i) => (p.some((u) => u.startsWith(name)) ? [i] : []));
    for (let k = 1; k < at.length; k++) assert.ok(at[k]! - at[k - 1]! <= 6, `${name} gap ${at[k]! - at[k - 1]!} polls`);
  }
});
