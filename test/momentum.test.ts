import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  burstScore, exitSignal, MomentumStrategy, momentumScore, parseGeckoPool, trailingStop,
  type MarketCoin, type MomentumCfg, type MomentumDeps,
} from '../src/momentum.js';
import type { TargetSwap } from '../src/types.js';
import { config } from './helpers.js';

const cfg: MomentumCfg = { ...config().strategy.momentum, minScore: 70, confirmations: 2, maxBuysPerPoll: 1, maxOpenPositions: 2, trailActivatePct: 25, trailPct: 15, breakM5Pct: 6, cooldownMinutes: 180 };

const good = (over: Partial<MarketCoin> = {}): MarketCoin => ({
  mint: 'MintGood', symbol: 'GOOD', priceSol: 0.00001, mcUsd: 800_000, liqUsd: 80_000, ageMin: 600,
  m5: 3, m15: 6, h1: 25, h6: 80, volM5: 40_000, volH1: 250_000, buysM5: 120, sellsM5: 70, buyersM5: 80, sellersM5: 45,
  ...over,
});

test('momentumScore: a healthy trending coin scores high; each hard filter is named', () => {
  const r = momentumScore(good(), cfg);
  assert.equal(r.reject, null);
  assert.ok(r.score >= 90, `score ${r.score}: ${r.why}`);
  const why = (o: Partial<MarketCoin>) => momentumScore(good(o), cfg).reject ?? '';
  assert.match(why({ mcUsd: 40_000, liqUsd: 25_000 }), /market cap .* below/);
  assert.match(why({ mcUsd: 12_000_000, liqUsd: 900_000 }), /market cap .* above/);
  assert.match(why({ liqUsd: 10_000 }), /liquidity 10000 below/);
  assert.match(why({ liqUsd: 22_000 }), /of market cap/);
  assert.match(why({ ageMin: 10 }), /min old|only 10 min/);
  assert.match(why({ buysM5: 5, sellsM5: 5 }), /trades in 5 min/);
  assert.match(why({ volH1: 20_000 }), /1 h volume/);
  assert.match(why({ h1: -5 }), /not trending up/);
  assert.match(why({ h1: 400 }), /already up 400% in 1 h/);
  assert.match(why({ m5: 45 }), /already up 45% in 5 min/);
  assert.match(why({ m5: -8 }), /falling/);
});

test('momentumScore: weak buying and no volume acceleration score low', () => {
  const weak = momentumScore(good({ buysM5: 60, sellsM5: 90, buyersM5: 30, sellersM5: 60, volM5: 5_000, m5: 0.5, m15: -1, h6: -5 }), cfg);
  assert.equal(weak.reject, null);
  assert.ok(weak.score < 50, `score ${weak.score}`);
});

test('trailingStop: inactive until up enough, then sells a fixed fall from the peak', () => {
  assert.equal(trailingStop(1.1, 0.9, 1, 25, 15), null, 'never reached +25%');
  assert.equal(trailingStop(1.5, 1.4, 1, 25, 15), null, 'still within 15% of peak');
  assert.match(trailingStop(1.5, 1.25, 1, 25, 15)!, /trailing stop/);
  assert.equal(trailingStop(2, 1, 1, 25, 0), null, 'trail 0 = off');
});

test('exitSignal: only a falling price with sellers in control, and enough trades', () => {
  assert.match(exitSignal({ m5: -9, buys: 20, sells: 40 }, 6)!, /momentum broke/);
  assert.equal(exitSignal({ m5: -9, buys: 40, sells: 30 }, 6), null, 'buyers still ahead');
  assert.equal(exitSignal({ m5: -2, buys: 20, sells: 40 }, 6), null, 'drop too small');
  assert.equal(exitSignal({ m5: -20, buys: 2, sells: 5 }, 6), null, 'too few trades');
});

test('parseGeckoPool: SOL-quoted pool is parsed; other quotes are skipped', () => {
  const pool = (quote: string) => ({
    attributes: {
      name: 'Snoopy / SOL', pool_created_at: '2026-11-14T10:00:00Z', fdv_usd: '905559.8', market_cap_usd: null,
      reserve_in_usd: '78225.6', base_token_price_native_currency: '0.0000125',
      price_change_percentage: { m5: '1.4', m15: '5.1', h1: '12', h6: '60' },
      transactions: { m5: { buys: 390, sells: 267, buyers: 228, sellers: 172 } },
      volume_usd: { m5: '20926', h1: '260763' },
    },
    relationships: { base_token: { data: { id: 'solana_MintX' } }, quote_token: { data: { id: quote } } },
  });
  const c = parseGeckoPool(pool('solana_So11111111111111111111111111111111111111112'), Date.parse('2026-11-14T12:00:00Z'))!;
  assert.equal(c.mint, 'MintX');
  assert.equal(c.symbol, 'Snoopy');
  assert.equal(c.mcUsd, 905559.8); // falls back to fdv when market cap is missing
  assert.equal(c.liqUsd, 78225.6);
  assert.equal(c.ageMin, 120);
  assert.equal(c.buysM5, 390);
  assert.equal(c.buyersM5, 228);
  assert.equal(parseGeckoPool(pool('solana_EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')), null);
});

function strategy(coins: () => MarketCoin[], over: Partial<MomentumDeps> = {}) {
  const bought: { swap: TargetSwap; why: string }[] = [];
  const exits: { mint: string; reason: string; fraction?: number }[] = [];
  const positions: { mint: string; cost_sol: number; source_wallet: string; opened_ts: number; token_amount?: number; entry_price_sol?: number | null }[] = [];
  const values = new Map<string, number>();
  let now = 1_000_000;
  const s = new MomentumStrategy({
    cfg,
    coins: async () => coins(),
    live: async () => null,
    positions: () => positions,
    values: () => values,
    buy: (swap, why) => bought.push({ swap, why }),
    exit: (mint, reason, fraction) => exits.push({ mint, reason, fraction }),
    now: () => now,
    ...over,
  });
  return { s, bought, exits, positions, values, advance: (ms: number) => (now += ms) };
}

test('strategy: buys only after enough polls in a row; a gap resets the count', async () => {
  let list = [good()];
  const t = strategy(() => list);
  await t.s.poll();
  assert.equal(t.bought.length, 0, 'first sighting is not enough');
  list = [];
  await t.s.poll(); // dropped off the list: streak resets
  list = [good()];
  await t.s.poll();
  assert.equal(t.bought.length, 0, 'streak restarted');
  await t.s.poll();
  assert.equal(t.bought.length, 1);
  const { swap } = t.bought[0]!;
  assert.equal(swap.mint, 'MintGood');
  assert.equal(swap.side, 'buy');
  assert.equal(swap.wallet, 'momentum');
  assert.ok(swap.signature.startsWith('signal:'));
  assert.equal(swap.priceSol, 0.00001);
});

test('strategy: cooldown, one buy per poll, open-position cap, already held', async () => {
  const list = [good({ mint: 'A' }), good({ mint: 'B' }), good({ mint: 'C' })];
  const t = strategy(() => list);
  await t.s.poll();
  await t.s.poll();
  assert.equal(t.bought.length, 1, 'maxBuysPerPoll = 1');
  await t.s.poll();
  assert.equal(t.bought.length, 2, 'next coin on the next poll; the first is on cooldown');
  t.positions.push({ mint: 'A', cost_sol: 0.03, source_wallet: 'momentum', opened_ts: 0 }, { mint: 'B', cost_sol: 0.03, source_wallet: 'momentum', opened_ts: 0 });
  await t.s.poll();
  assert.equal(t.bought.length, 2, 'maxOpenPositions (2) reached');
  t.positions.length = 0;
  await t.s.poll();
  assert.equal(t.bought.length, 3, 'C is next once a slot is free');
  t.advance(181 * 60_000);
  t.positions.push({ mint: 'A', cost_sol: 0.03, source_wallet: 'momentum', opened_ts: 0 });
  await t.s.poll();
  assert.equal(t.bought.filter((b) => b.swap.mint === 'A').length, 1, 'held coin is not bought again after cooldown');
});

test('strategy: a coin below the score is never bought', async () => {
  const t = strategy(() => [good({ buysM5: 60, sellsM5: 90, buyersM5: 30, sellersM5: 60, volM5: 5_000 })]);
  await t.s.poll();
  await t.s.poll();
  await t.s.poll();
  assert.equal(t.bought.length, 0);
});

test('strategy.manage: trailing stop from the peak, and momentum-broke exit', async () => {
  const t = strategy(() => []);
  t.positions.push({ mint: 'T', cost_sol: 0.03, source_wallet: 'momentum', opened_ts: 0 });
  t.values.set('T', 0.045); // +50%
  await t.s.manage();
  assert.equal(t.exits.length, 0);
  t.values.set('T', 0.0372); // 17% under the peak
  await t.s.manage();
  assert.equal(t.exits.length, 1);
  assert.match(t.exits[0]!.reason, /trailing stop/);
  await t.s.manage();
  assert.equal(t.exits.length, 1, 'no duplicate exit request while one is pending');

  const b = strategy(() => [], { live: async () => ({ m5: -10, buys: 10, sells: 40 }) });
  b.positions.push({ mint: 'B', cost_sol: 0.03, source_wallet: 'momentum', opened_ts: 0 });
  await b.s.manage();
  assert.match(b.exits[0]!.reason, /momentum broke/);
});

test('strategy.manage: a position that is flat after staleMinutes is sold; one that moved is kept', async () => {
  const stale = { ...cfg, staleMinutes: 15, staleMinGainPct: 3 };
  // now = 1_000_000 ms in the helper, so opened_ts 0 means held ~16.7 min.
  const flat = strategy(() => [], { cfg: stale });
  flat.positions.push({ mint: 'F', cost_sol: 0.03, source_wallet: 'momentum', opened_ts: 0 });
  flat.values.set('F', 0.0295); // -1.7%
  await flat.s.manage();
  assert.match(flat.exits[0]!.reason, /stale/);

  const moving = strategy(() => [], { cfg: stale });
  moving.positions.push({ mint: 'M', cost_sol: 0.03, source_wallet: 'momentum', opened_ts: 0 });
  moving.values.set('M', 0.0315); // +5%
  await moving.s.manage();
  assert.equal(moving.exits.length, 0);

  const young = strategy(() => [], { cfg: stale });
  young.positions.push({ mint: 'Y', cost_sol: 0.03, source_wallet: 'momentum', opened_ts: 900_000 }); // 1.7 min old
  young.values.set('Y', 0.0295);
  await young.s.manage();
  assert.equal(young.exits.length, 0);
});

const fresh = (over: Partial<MarketCoin> = {}): MarketCoin => ({
  mint: 'MintFresh', symbol: 'FRESH', priceSol: 0.000002, mcUsd: 60_000, liqUsd: 15_000, ageMin: 40,
  m5: 12, m15: 20, h1: 60, h6: 60, volM5: 30_000, volH1: 120_000, buysM5: 130, sellsM5: 60, buyersM5: 80, sellersM5: 40,
  ...over,
});

test('burstScore: a fresh coin with a surge of broad buying scores high; each filter is named', () => {
  const b = cfg.burst;
  const r = burstScore(fresh(), b);
  assert.equal(r.reject, null);
  assert.ok(r.score >= 80, `score ${r.score}: ${r.why}`);
  const why = (o: Partial<MarketCoin>) => burstScore(fresh(o), b).reject ?? '';
  assert.match(why({ ageMin: 3 }), /min old/);
  assert.match(why({ ageMin: 900 }), /older than/);
  assert.match(why({ mcUsd: 5_000 }), /market cap/);
  assert.match(why({ liqUsd: 2_000 }), /liquidity/);
  assert.match(why({ buysM5: 10, sellsM5: 10 }), /trades in 5 min/);
  assert.match(why({ buyersM5: 5 }), /buyers in 5 min/);
  assert.match(why({ buysM5: 70, sellsM5: 120 }), /buys \d+%/);
  assert.match(why({ m5: 0 }), /5 min 0%/);
  assert.match(why({ m5: 90 }), /already up 90% in 5 min/);
  assert.match(why({ h1: 2 }), /1 h/);
  assert.match(why({ m15: -4 }), /fading/);
});

test('strategy: burst buys a fresh coin once, under its own wallet, and respects its cap', async () => {
  const t = strategy(() => [fresh({ mint: 'F1' }), fresh({ mint: 'F2' })]);
  await t.s.poll();
  assert.equal(t.bought.length, 1, 'one burst entry per poll');
  assert.equal(t.bought[0]!.swap.wallet, 'momentum-burst');
  await t.s.poll();
  assert.equal(t.bought.length, 2, 'next coin on the next poll');
  for (const m of ['F1', 'F2', 'F3']) t.positions.push({ mint: m, cost_sol: 0.02, source_wallet: 'momentum-burst', opened_ts: 0 });
  const t2 = strategy(() => [fresh({ mint: 'F9' })]);
  for (const m of ['A', 'B', 'C']) t2.positions.push({ mint: m, cost_sol: 0.02, source_wallet: 'momentum-burst', opened_ts: 0 });
  await t2.s.poll();
  assert.equal(t2.bought.length, 0, 'burst cap (3) reached');
});

test('strategy.manage: burst positions use the tighter stop and the short max hold', async () => {
  const t = strategy(() => []);
  t.positions.push({ mint: 'S', cost_sol: 0.02, source_wallet: 'momentum-burst', opened_ts: 1_000_000 });
  t.values.set('S', 0.016); // -20%, burst stop is 15%
  await t.s.manage();
  assert.match(t.exits[0]!.reason, /burst stop-loss/);

  const h = strategy(() => []);
  h.positions.push({ mint: 'H', cost_sol: 0.02, source_wallet: 'momentum-burst', opened_ts: 1_000_000 - 31 * 60_000 });
  await h.s.manage();
  assert.match(h.exits[0]!.reason, /burst max hold/);

  const m = strategy(() => []);
  m.positions.push({ mint: 'M', cost_sol: 0.03, source_wallet: 'momentum', opened_ts: 0 });
  m.values.set('M', 0.0225); // -25%: the main book leaves stops to the position monitor
  await m.s.manage();
  assert.equal(m.exits.length, 0);
});

test('strategy.manage: the burst stop uses the tape price vs the entry price, not the net-of-fees value', async () => {
  const tapeAt = (t: ReturnType<typeof strategy>, mint: string, price: number) =>
    (t.s as any).tape.set(mint, [{ t: 1_000_000, price, buys: 60, sells: 40 }]);
  const t = strategy(() => []);
  t.positions.push({ mint: 'P', cost_sol: 0.02, source_wallet: 'momentum-burst', opened_ts: 1_000_000, entry_price_sol: 1 });
  t.values.set('P', 0.017); // -15% net value only because of fixed costs
  tapeAt(t, 'P', 0.97); // price is down just 3%
  await t.s.manage();
  assert.equal(t.exits.length, 0, 'a 3% price dip is not a 15% stop');
  tapeAt(t, 'P', 0.84); // price down 16%
  await t.s.manage();
  assert.equal(t.exits.length, 1);
  assert.match(t.exits[0]!.reason, /burst stop-loss \(-16%\)/);

  // No entry price (old row) or no tape sample: the old net-value formula still applies.
  const old = strategy(() => []);
  old.positions.push({ mint: 'O', cost_sol: 0.02, source_wallet: 'momentum-burst', opened_ts: 1_000_000, entry_price_sol: null });
  old.values.set('O', 0.016);
  await old.s.manage();
  assert.match(old.exits[0]!.reason, /burst stop-loss/);
  const noTape = strategy(() => []);
  noTape.positions.push({ mint: 'N', cost_sol: 0.02, source_wallet: 'momentum-burst', opened_ts: 1_000_000, entry_price_sol: 1 });
  noTape.values.set('N', 0.016);
  await noTape.s.manage();
  assert.match(noTape.exits[0]!.reason, /burst stop-loss/);
});

test('parseGeckoPool: a new pump.fun pool with no market cap gets price x 1B supply; other dexes stay 0', () => {
  const pool = (dex: string) => ({
    attributes: {
      name: 'New / SOL', pool_created_at: '2026-11-14T10:00:00Z', fdv_usd: null, market_cap_usd: null, reserve_in_usd: '9000',
      base_token_price_native_currency: '0.00000003', base_token_price_usd: '0.00000555',
    },
    relationships: { base_token: { data: { id: 'solana_MintN' } }, quote_token: { data: { id: 'solana_So11111111111111111111111111111111111111112' } }, dex: { data: { id: dex } } },
  });
  assert.equal(parseGeckoPool(pool('pump-fun'))!.mcUsd, 5550);
  assert.equal(parseGeckoPool(pool('pumpswap'))!.mcUsd, 5550);
  assert.equal(parseGeckoPool(pool('raydium'))!.mcUsd, 0);
});

test('parseDexPair: SOL-quoted pair is mapped; other quotes and unpriced pairs are skipped', async () => {
  const { parseDexPair } = await import('../src/momentum.js');
  const WSOL = 'So11111111111111111111111111111111111111112';
  const pair = {
    baseToken: { address: 'MintD', symbol: 'DEXY' }, quoteToken: { address: WSOL }, priceNative: '0.000002',
    liquidity: { usd: 6000 }, marketCap: 9000, pairCreatedAt: 1_000_000 - 20 * 60_000,
    txns: { m5: { buys: 70, sells: 30 } }, volume: { m5: 5000, h1: 20000 },
    priceChange: { m5: 8, h1: 40, h6: 90 },
  };
  const c = parseDexPair(pair, 1_000_000)!;
  assert.equal(c.mint, 'MintD');
  assert.equal(c.mcUsd, 9000);
  assert.equal(Math.round(c.ageMin), 20);
  assert.equal(c.buysM5, 70);
  assert.equal(c.m15, 8);
  assert.equal(parseDexPair({ ...pair, quoteToken: { address: 'USDC' } }), null);
  assert.equal(parseDexPair({ ...pair, priceNative: '0' }), null);
});

test('momentumScore: entry confirmation rejects coins not rising now, fading, or without buyers ahead', () => {
  const strict = { ...cfg, minM5Pct: 1, minBuyShare: 0.55, minBuyerRatio: 1.2, requireM15Up: true };
  const why = (o: Partial<MarketCoin>) => momentumScore(good(o), strict).reject ?? '';
  assert.equal(why({}), '', 'the healthy coin still passes');
  assert.match(why({ m5: 0.2 }), /not rising now/);
  assert.match(why({ m15: -4 }), /fading/);
  assert.match(why({ buysM5: 50, sellsM5: 70 }), /buys only/);
  assert.match(why({ buyersM5: 50, sellersM5: 60 }), /buyers\/sellers/);
});

test('strategy: a signal hands the coin\'s market numbers to the safety check before the buy', async () => {
  const hints: { mint: string; liq: number; mc: number }[] = [];
  const t = strategy(() => [good()], { cfg: { ...cfg, confirmations: 1 }, hint: (c) => hints.push({ mint: c.mint, liq: c.liqUsd, mc: c.mcUsd }) });
  await t.s.poll();
  assert.equal(t.bought.length, 1);
  assert.deepEqual(hints, [{ mint: 'MintGood', liq: 80_000, mc: 800_000 }]);
});

test('parseDexPair: launchpad pools without a market cap get price x 1B; other dexes stay unknown', async () => {
  const { parseDexPair } = await import('../src/momentum.js');
  const WSOL = 'So11111111111111111111111111111111111111112';
  const pair = { baseToken: { address: 'MintL', symbol: 'L' }, quoteToken: { address: WSOL }, priceNative: '0.0000002', priceUsd: '0.00003' };
  assert.equal(parseDexPair({ ...pair, dexId: 'meteoradbc' })!.mcUsd, 30_000);
  assert.equal(parseDexPair({ ...pair, dexId: 'pumpswap' })!.mcUsd, 30_000);
  assert.equal(parseDexPair({ ...pair, dexId: 'raydium' })!.mcUsd, 0);
  assert.equal(parseDexPair({ ...pair, dexId: 'meteoradbc', marketCap: 12_345 })!.mcUsd, 12_345, 'a reported cap wins');
});

test('strategy.sample: the fast tape sells a position when price rolls over, once', async () => {
  const dump = { ...cfg.dump, enabled: true };
  let price = 1;
  const t = strategy(() => [], {
    cfg: { ...cfg, dump },
    quotes: async (mints) => new Map(mints.map((m) => [m, { t: 0, price, buys: 60, sells: 40 }])),
  });
  // entry price = cost / tokens = 1.0
  t.positions.push({ mint: 'D', cost_sol: 100, source_wallet: 'momentum', opened_ts: 0, token_amount: 100 });
  for (const p of [1.02, 1.05, 1.08, 1.09, 1.095]) {
    price = p;
    t.advance(4_000);
    await t.s.sample();
  }
  assert.equal(t.exits.length, 0, 'still climbing: hold');
  price = 1.05; // 4.1% off the +9.5% peak: tier-1 trail is 2.5%
  t.advance(4_000);
  await t.s.sample();
  assert.equal(t.exits.length, 1);
  assert.match(t.exits[0]!.reason, /small-profit trail/);
  price = 1.0;
  t.advance(4_000);
  await t.s.sample();
  assert.equal(t.exits.length, 1, 'no duplicate exit request');
});

test('strategy.sample: dump rules and small trails use the real entry price, not cost / tokens (rent inflated)', async () => {
  const dump = { ...cfg.dump, enabled: true };
  let price = 1;
  const t = strategy(() => [], {
    cfg: { ...cfg, dump },
    quotes: async (mints) => new Map(mints.map((m) => [m, { t: 0, price, buys: 60, sells: 40 }])),
  });
  // cost / tokens = 1.1 (rent and fees included), real fill price 1.0
  t.positions.push({ mint: 'R', cost_sol: 110, source_wallet: 'momentum', opened_ts: 0, token_amount: 100, entry_price_sol: 1 });
  for (const p of [1.02, 1.05, 1.08, 1.09, 1.095]) {
    price = p;
    t.advance(4_000);
    await t.s.sample();
  }
  assert.equal(t.exits.length, 0, 'still climbing: hold');
  price = 1.05; // +9.5% peak vs the real entry, now 4.1% off it: the tier-1 trail fires
  t.advance(4_000);
  await t.s.sample();
  assert.equal(t.exits.length, 1, 'with the cost-based entry (1.1) the coin would still look under water and no trail would arm');
  assert.match(t.exits[0]!.reason, /small-profit trail/);
});

/** Tape strategy whose quotes follow `feed.price` / `feed.liq`. */
function tape(over: Partial<MomentumCfg['dump']> = {}) {
  const feed = { price: 1, liq: 80_000 as number | undefined };
  const t = strategy(() => [], {
    cfg: { ...cfg, dump: { ...cfg.dump, enabled: true, ...over } },
    quotes: async (mints) => new Map(mints.map((m) => [m, { t: 0, price: feed.price, buys: 60, sells: 40, liqUsd: feed.liq }])),
  });
  const sample = async (price: number, liq = 80_000) => {
    feed.price = price;
    feed.liq = liq;
    t.advance(4_000);
    await t.s.sample();
  };
  return { t, sample };
}

test('strategy.sample: the fast tape applies the stop-loss on price, once', async () => {
  const { t, sample } = tape();
  // entry price 1 (real entry price), cost-based entry would be 1.1: the real one must be used
  t.positions.push({ mint: 'F', cost_sol: 110, source_wallet: 'momentum', opened_ts: 0, token_amount: 100, entry_price_sol: 1 });
  await sample(1);
  await sample(0.8);
  assert.equal(t.exits.length, 0, '-20% is inside the 25% stop');
  await sample(0.7); // -30%: one bad quote is not enough
  assert.equal(t.exits.length, 0, 'a single sample under the stop does not sell');
  await sample(0.7); // second one in a row
  assert.equal(t.exits.length, 1);
  assert.match(t.exits[0]!.reason, /^fast stop-loss \(price -30%\)$/);
  await sample(0.6);
  assert.equal(t.exits.length, 1, 'not requested again while the exit is in flight');

  // burst entries use the burst stop (15%)
  const b = tape();
  b.t.positions.push({ mint: 'B', cost_sol: 110, source_wallet: 'momentum-burst', opened_ts: 0, token_amount: 100, entry_price_sol: 1 });
  await b.sample(1);
  await b.sample(0.84);
  await b.sample(0.84);
  assert.equal(b.t.exits.length, 1);
  assert.match(b.t.exits[0]!.reason, /fast stop-loss \(price -16%\)/);

  // no recorded entry price: falls back to cost / tokens
  const o = tape();
  o.t.positions.push({ mint: 'O', cost_sol: 100, source_wallet: 'momentum', opened_ts: 0, token_amount: 100, entry_price_sol: null });
  await o.sample(1);
  await o.sample(0.7);
  await o.sample(0.7);
  assert.match(o.t.exits[0]!.reason, /fast stop-loss/);
});

test('strategy.sample: a tape far from the fill (other pool) is judged against its own first sample', async () => {
  const { t, sample } = tape();
  t.positions.push({ mint: 'X', cost_sol: 100, source_wallet: 'momentum', opened_ts: 0, token_amount: 100, entry_price_sol: 1 });
  await sample(0.05); // tape pool is priced 95% under the fill: not a -95% loss
  await sample(0.05);
  await sample(0.049);
  assert.equal(t.exits.length, 0, 'no stop from the pool offset');
  await sample(0.03); // -40% from the tape's own baseline
  await sample(0.03);
  assert.equal(t.exits.length, 1);
  assert.match(t.exits[0]!.reason, /fast stop-loss/);
});

test('strategy.sample: pool liquidity pulled sells at once; 0 switches the rule off', async () => {
  const { t, sample } = tape();
  t.positions.push({ mint: 'L', cost_sol: 100, source_wallet: 'momentum', opened_ts: 0, token_amount: 100, entry_price_sol: 1 });
  await sample(1, 80_000);
  await sample(1, 60_000);
  assert.equal(t.exits.length, 0, '25% less liquidity is tolerated');
  await sample(1, 40_000); // half gone, price untouched
  assert.equal(t.exits.length, 1);
  assert.match(t.exits[0]!.reason, /^liquidity pulled: \$80000 -> \$40000$/);

  const off = tape({ liquidityDropPct: 0 });
  off.t.positions.push({ mint: 'L', cost_sol: 100, source_wallet: 'momentum', opened_ts: 0, token_amount: 100, entry_price_sol: 1 });
  await off.sample(1, 80_000);
  await off.sample(1, 1_000);
  assert.equal(off.t.exits.length, 0);

  // a feed that reports no liquidity never triggers it
  const none = tape();
  none.t.positions.push({ mint: 'L', cost_sol: 100, source_wallet: 'momentum', opened_ts: 0, token_amount: 100, entry_price_sol: 1 });
  await none.sample(1, 80_000);
  const quotes = async (mints: string[]) => new Map(mints.map((m) => [m, { t: 0, price: 1, buys: 60, sells: 40 }]));
  (none.t.s as any).d.quotes = quotes;
  none.t.advance(4_000);
  await none.t.s.sample();
  assert.equal(none.t.exits.length, 0);
});

test('strategy.poll: with entries disabled (copy mode) nothing is read or bought; exits still run', async () => {
  let reads = 0;
  let on = false;
  const t = strategy(() => (reads++, [good()]), { cfg: { ...cfg, confirmations: 1 }, entriesEnabled: () => on });
  await t.s.poll();
  assert.equal(reads, 0, 'the market is not even read');
  assert.equal(t.bought.length, 0);
  // exits are independent of the mode
  t.positions.push({ mint: 'X', cost_sol: 0.03, source_wallet: 'momentum', opened_ts: 0 });
  t.values.set('X', 0.0225); // -25%: the position monitor owns stop-loss, but the trailing / break logic is still live
  t.values.set('X', 0.045);
  await t.s.manage();
  t.values.set('X', 0.0372);
  await t.s.manage();
  assert.equal(t.exits.length, 1, 'trailing stop still fires while entries are off');
  on = true;
  await t.s.poll();
  assert.equal(reads, 1);
  assert.equal(t.bought.length, 1, 'back in analytic mode it buys again');
});

test('pumpOnly: pump.fun launches checked on the chain; non-pump coins only above the floors', async () => {
  const { isPumpCoin, nonPumpOk, liqAboveMc, parseDexPair, parseGeckoPool } = await import('../src/momentum.js');
  assert.equal(isPumpCoin(good({ dex: 'pumpswap' })), true);
  assert.equal(isPumpCoin(good({ mint: 'Abcpump', dex: 'raydium' })), true, 'pump suffix');
  assert.equal(isPumpCoin(good({ dex: 'meteora' })), false);
  const floors = { minMarketCapUsd: 100_000, minLiquidityUsd: 50_000, minAgeMinutes: 60 };
  assert.equal(nonPumpOk(good({ mcUsd: 150_000, liqUsd: 60_000, ageMin: 90 }), floors), true);
  assert.equal(nonPumpOk(good({ mcUsd: 60_000, liqUsd: 60_000, ageMin: 90 }), floors), false);
  assert.equal(nonPumpOk(good({ ageMin: 5 }), floors), false);
  assert.equal(nonPumpOk(good(), undefined), false);
  assert.equal(liqAboveMc(good({ mcUsd: 53_000, liqUsd: 97_000 }), 100_000), true);
  assert.equal(liqAboveMc(good({ mcUsd: 300_000, liqUsd: 400_000 }), 100_000), false);
  assert.equal(liqAboveMc(good({ mcUsd: 53_000, liqUsd: 97_000 }), 0), false);
  const pair = { baseToken: { address: 'M', symbol: 'M' }, quoteToken: { address: 'So11111111111111111111111111111111111111112' }, priceNative: '0.1', dexId: 'PumpSwap' };
  assert.equal(parseDexPair(pair as any)!.dex, 'pumpswap');
  const pool = {
    attributes: { base_token_price_native_currency: '0.1' },
    relationships: { base_token: { data: { id: 'solana_M' } }, quote_token: { data: { id: 'solana_So11111111111111111111111111111111111111112' } }, dex: { data: { id: 'meteora-damm-v2' } } },
  };
  assert.equal(parseGeckoPool(pool)!.dex, 'meteora-damm-v2');

  const pc = { ...cfg, pumpOnly: true, nonPump: floors };
  const run = async (coin: MarketCoin, launch: boolean) => {
    const asked: string[] = [];
    const t = strategy(() => [coin], { cfg: pc, isPumpLaunch: async (m) => (asked.push(m), launch) });
    await t.s.poll();
    await t.s.poll();
    return { bought: t.bought.length, asked: asked.length };
  };
  // Fake PumpSwap pool (no bonding curve), small: refused after the chain check.
  assert.deepEqual(await run(good({ mint: 'Fake', dex: 'pumpswap', mcUsd: 60_000, liqUsd: 40_000, ageMin: 50 }), false), { bought: 0, asked: 1 });
  // Real pump.fun launch: bought.
  assert.equal((await run(good({ mint: 'Realpump', dex: 'pumpswap', mcUsd: 60_000, liqUsd: 40_000, ageMin: 50 }), true)).bought, 1);
  // Big, old non-pump coin: bought without a chain check.
  assert.deepEqual(await run(good({ mint: 'Big', dex: 'meteora' }), false), { bought: 1, asked: 0 });
  // Small non-pump coin on another dex: dropped before scoring.
  assert.deepEqual(await run(good({ mint: 'Small', dex: 'meteora', mcUsd: 60_000, liqUsd: 40_000, ageMin: 50 }), true), { bought: 0, asked: 0 });
  // pumpOnly off: anything.
  assert.equal((await (async () => { const t = strategy(() => [good({ mint: 'Any', dex: 'meteora', mcUsd: 60_000, liqUsd: 40_000, ageMin: 50 })]); await t.s.poll(); await t.s.poll(); return t.bought.length; })()), 1);
});

test('momentumScore: big pools only need bigLiqMinPctOfMc', async () => {
  const { momentumScore } = await import('../src/momentum.js');
  const r = { ...cfg, minLiquidityPctOfMc: 8, bigLiqUsd: 200_000, bigLiqMinPctOfMc: 3 };
  const big = good({ mcUsd: 10_000_000, liqUsd: 400_000 }); // 4%
  assert.equal(momentumScore(big, { ...r, bigLiqUsd: 0 }).reject?.startsWith('liquidity only 4.0%'), true);
  assert.equal(momentumScore(big, { ...r, maxMarketCapUsd: 0 }).reject?.startsWith('liquidity only') ?? false, false);
  const small = good({ mcUsd: 2_000_000, liqUsd: 100_000 }); // 5%, under the big-pool size
  assert.match(momentumScore(small, { ...r, maxMarketCapUsd: 0 }).reject ?? '', /liquidity only 5.0% of market cap \(min 8%\)/);
});

test('strategy.manage: a burst winner is not sold at max hold, until the winner cap', async () => {
  const run = { ...cfg, runWinnersPct: 20, runWinnersMaxMinutes: 120 };
  const w = strategy(() => [], { cfg: run });
  w.positions.push({ mint: 'W', cost_sol: 0.02, source_wallet: 'momentum-burst', opened_ts: 1_000_000 - 31 * 60_000 });
  w.values.set('W', 0.03); // +50% net
  await w.s.manage();
  assert.equal(w.exits.filter((e) => /max hold/.test(e.reason)).length, 0, 'winner keeps running');

  const capped = strategy(() => [], { cfg: run });
  capped.positions.push({ mint: 'C', cost_sol: 0.02, source_wallet: 'momentum-burst', opened_ts: 1_000_000 - 121 * 60_000 });
  capped.values.set('C', 0.03);
  await capped.s.manage();
  assert.match(capped.exits[0]!.reason, /burst max hold 30 min \(winner cap\)/);

  const small = strategy(() => [], { cfg: run });
  small.positions.push({ mint: 'S', cost_sol: 0.02, source_wallet: 'momentum-burst', opened_ts: 1_000_000 - 31 * 60_000 });
  small.values.set('S', 0.021); // +5%: not a runner
  await small.s.manage();
  assert.match(small.exits[0]!.reason, /burst max hold/);
});

test('partial take-profit: sells the set fraction once at the tier, then the trails keep the rest', async () => {
  const { t, sample } = tape();
  t.s = new MomentumStrategy({
    ...(t.s as any).d,
    cfg: { ...(t.s as any).d.cfg, sizeSol: 100, partialTakeProfit: { pct: 50, fraction: 0.5 } },
  });
  t.positions.push({ mint: 'P', cost_sol: 100, source_wallet: 'momentum', opened_ts: 0, token_amount: 100, entry_price_sol: 1 });
  await sample(1);
  await sample(1.3);
  assert.equal(t.exits.length, 0, '+30% is under the tier');
  await sample(1.55);
  assert.equal(t.exits.length, 1);
  assert.equal(t.exits[0]!.fraction, 0.5);
  assert.match(t.exits[0]!.reason, /^take profit 50% at \+55% \(tier \+50%\)$/);
  await sample(1.6);
  assert.equal(t.exits.filter((e) => e.fraction === 0.5).length, 1, 'only once');
  // after a restart: a position whose cost already shrank to half a buy is not sold again
  const r = tape();
  r.t.s = new MomentumStrategy({ ...(r.t.s as any).d, cfg: { ...(r.t.s as any).d.cfg, sizeSol: 100, partialTakeProfit: { pct: 50, fraction: 0.5 } } });
  r.t.positions.push({ mint: 'H', cost_sol: 50, source_wallet: 'momentum', opened_ts: 0, token_amount: 50, entry_price_sol: 1 });
  await r.sample(1);
  await r.sample(1.7);
  assert.equal(r.t.exits.filter((e) => e.fraction === 0.5).length, 0);
});

test('holderDump: dev or a big top wallet dumping is caught; small wallets and the pool are ignored', async () => {
  const { holderDump } = await import('../src/momentum.js');
  const rules = { devMinPct: 0.5, minHolderPct: 2, sellPct: 50 };
  const base = { creator: 'Dev', creatorPct: 3, top: [{ owner: 'W1', pct: 6 }, { owner: 'W2', pct: 1.5 }] };
  assert.equal(holderDump(base, { ...base }, rules), null);
  assert.match(holderDump(base, { ...base, creatorPct: 1 }, rules)!.reason, /^dev sold: creator 3.0% -> 1.0%/);
  assert.equal(holderDump(base, { ...base, creatorPct: 1 }, rules)!.dev, true);
  const w1 = holderDump(base, { ...base, top: [{ owner: 'W2', pct: 1.5 }] }, rules)!;
  assert.match(w1.reason, /top holder W1.*sold: 6.0% -> 0.0%/);
  assert.equal(w1.dev, false);
  assert.equal(holderDump(base, { ...base, top: [{ owner: 'W1', pct: 4 }] }, rules), null, 'W1 sold a third, W2 is small');
  assert.equal(holderDump({ ...base, creatorPct: 0.2 }, { ...base, creatorPct: 0 }, rules), null, 'dev held too little to matter');
});

test('strategy.watchHolders: first read is the baseline, a dump sells everything and reports the dev', async () => {
  let snap = { creator: 'Dev', creatorPct: 4, top: [{ owner: 'W1', pct: 5 }] };
  const dumps: string[] = [];
  const t = strategy(() => [], {
    cfg: { ...cfg, holderWatch: { enabled: true, everySeconds: 30, devMinPct: 0.5, minHolderPct: 2, sellPct: 50 } },
    holderSnapshot: async () => snap,
    onDevDump: (m, c) => dumps.push(`${m}:${c}`),
  });
  t.positions.push({ mint: 'X', cost_sol: 1, source_wallet: 'momentum', opened_ts: 0 });
  await t.s.watchHolders();
  await t.s.watchHolders();
  assert.equal(t.exits.length, 0);
  snap = { ...snap, creatorPct: 0 };
  await t.s.watchHolders();
  assert.equal(t.exits.length, 1);
  assert.equal(t.exits[0]!.fraction, undefined, 'sells everything');
  assert.match(t.exits[0]!.reason, /dev sold/);
  assert.deepEqual(dumps, ['X:Dev']);
  await t.s.watchHolders();
  assert.equal(t.exits.length, 1, 'once');
});

test('dev blacklist: a coin whose creator is blacklisted is not bought', async () => {
  const t = strategy(() => [good({ mint: 'Bad' })], { devBlocked: async (m) => (m === 'Bad' ? 'dev D blacklisted' : null) });
  await t.s.poll();
  await t.s.poll();
  assert.equal(t.bought.length, 0);
  const ok = strategy(() => [good({ mint: 'Fine' })], { devBlocked: async () => null });
  await ok.s.poll();
  await ok.s.poll();
  assert.equal(ok.bought.length, 1);
});

test('graduations: mints come from the migration tx balances; coins get DexScreener numbers', async () => {
  const { migratedMints, GraduationFeed } = await import('../src/graduations.js');
  const WSOL = 'So11111111111111111111111111111111111111112';
  assert.deepEqual(migratedMints({ meta: { postTokenBalances: [{ mint: 'Apump' }, { mint: WSOL }, { mint: 'Apump' }] } }), ['Apump']);
  assert.deepEqual(migratedMints(null), []);
  let now = 0;
  const conn = {
    getSignaturesForAddress: async () => [{ signature: 's1', err: null }, { signature: 's2', err: {} }],
    getParsedTransaction: async () => ({ meta: { postTokenBalances: [{ mint: 'Gpump' }, { mint: WSOL }] } }),
  };
  const pair = { baseToken: { address: 'Gpump', symbol: 'G' }, quoteToken: { address: WSOL }, priceNative: '0.1', dexId: 'pumpswap', liquidity: { usd: 30_000 } };
  const g = new GraduationFeed(conn as any, 60, 10, async () => [pair], () => now);
  await g.refresh();
  assert.deepEqual(g.mints(), ['Gpump']);
  assert.equal((await g.coins())[0]!.mint, 'Gpump');
  assert.equal(g.countSince(60), null, 'unknown before the feed ran an hour');
  now = 61 * 60_000;
  assert.deepEqual(g.mints(), [], 'forgotten after keepMinutes');
  assert.equal(g.countSince(60), 0);
  const g2 = new GraduationFeed(conn as any, 360, 10, async () => [pair], () => now);
  now += 60 * 60_000;
  await g2.refresh();
  assert.equal(g2.countSince(60), 1);
  now += 30 * 60_000;
  assert.equal(g2.countSince(60), 1);
  now += 31 * 60_000;
  assert.equal(g2.countSince(60), 0, 'older than an hour');
});

test('parseDexPair: free extras (socials, websites, boosts, image, 1 h / 6 h buys and sells) and their log text', async () => {
  const { parseDexPair, extrasText } = await import('../src/momentum.js');
  const WSOL = 'So11111111111111111111111111111111111111112';
  const pair = {
    baseToken: { address: 'MintX', symbol: 'X' }, quoteToken: { address: WSOL }, priceNative: '0.000002', liquidity: { usd: 6000 },
    txns: { m5: { buys: 7, sells: 3 }, h1: { buys: 100, sells: 80 }, h6: { buys: 500, sells: 450 } },
    info: { imageUrl: 'https://x/i.png', websites: [{ url: 'a' }], socials: [{ type: 'twitter' }, { type: 'telegram' }] },
    boosts: { active: 10 },
  };
  const c = parseDexPair(pair as any)!;
  assert.deepEqual([c.socials, c.websites, c.boosts, c.hasImage, c.buysH1, c.sellsH1, c.buysH6, c.sellsH6], [2, 1, 10, 1, 100, 80, 500, 450]);
  assert.equal(extrasText(c), '; dx soc 2 web 1 boost 10 img 1 h1 b/s 100/80 h6 b/s 500/450');
  const bare = parseDexPair({ ...pair, info: undefined, boosts: undefined } as any)!;
  assert.deepEqual([bare.socials, bare.websites, bare.boosts, bare.hasImage], [0, 0, 0, 0]);
  assert.equal(extrasText({ ...c, socials: undefined }), '', 'GeckoTerminal coins: nothing added');
});

test('fetchDexExtras: deepest SOL pair wins; a dead pair (no liquidity) gives token fields but no trade counts', async () => {
  const { fetchDexExtras } = await import('../src/momentum.js');
  const WSOL = 'So11111111111111111111111111111111111111112';
  const p = (mint: string, liq: number | undefined, buys: number, soc: number) => ({
    baseToken: { address: mint }, quoteToken: { address: WSOL }, priceNative: '1', liquidity: liq === undefined ? undefined : { usd: liq },
    txns: { h1: { buys, sells: 1 }, h6: { buys, sells: 1 } }, info: { socials: Array(soc).fill({}) },
  });
  const urls: string[] = [];
  const x = await fetchDexExtras(['A', 'B'], async (u) => {
    urls.push(u);
    return [p('A', 5_000, 10, 0), p('A', 90_000, 900, 2), p('B', undefined, 1, 3)];
  });
  assert.equal(urls.length, 1);
  assert.deepEqual([x.get('A')!.buysH1, x.get('A')!.socials], [900, 2]);
  assert.equal(x.get('B')!.socials, 3);
  assert.equal(x.get('B')!.buysH1, undefined, 'dead pair: no trade counts');
});

test('strategy: the recorder hook sees every polled coin, including ones the pre-filters drop; a throwing hook does not stop the poll', async () => {
  const seen: string[][] = [];
  const tmpl = good({ mint: 'Tmpl', mcUsd: 50_000, liqUsd: 70_000 }); // liquidity > market cap: dropped before scoring
  const t = strategy(() => [good(), tmpl], { observe: (cs) => seen.push(cs.map((c) => c.mint)) });
  await t.s.poll();
  assert.deepEqual(seen, [['MintGood', 'Tmpl']]);
  const u = strategy(() => [good()], { observe: () => { throw new Error('disk full'); } });
  await u.s.poll();
  await u.s.poll();
  assert.equal(u.bought.length, 1);
});
