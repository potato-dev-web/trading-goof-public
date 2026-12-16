import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { crossCheck, loadConfig } from '../src/config.js';
import { Notifier } from '../src/notifier.js';
import { PriceService } from '../src/pricing.js';
import { Store } from '../src/store.js';
import { TokenInfoService } from '../src/tokenInfo.js';
import { Keypair } from '@solana/web3.js';
import { groupWallets, Watcher } from '../src/watcher.js';
import { config, MINT, swap, tempStore, W1, W2 } from './helpers.js';

test('config: example file is valid once a real wallet is filled in', () => {
  const example = fs.readFileSync(path.join(import.meta.dirname, '..', 'config.example.yaml'), 'utf8');
  assert.throws(() => loadConfig(writeTemp(example)), /invalid Solana address/, 'placeholder must be replaced');
  const c = loadConfig(writeTemp(example.replace('REPLACE_WITH_TARGET_WALLET_ADDRESS', W1)));
  assert.equal(c.mode, 'dry-run');
  assert.deepEqual(crossCheck(c), []);
});

test('config: dryRun.maxConcurrentFetches is optional and bounded 1..8', () => {
  const example = fs
    .readFileSync(path.join(import.meta.dirname, '..', 'config.example.yaml'), 'utf8')
    .replace('REPLACE_WITH_TARGET_WALLET_ADDRESS', W1);
  assert.equal(loadConfig(writeTemp(example)).dryRun.maxConcurrentFetches, undefined);
  assert.match(example, /^dryRun:/m, 'example config must have a dryRun section for this test');
  const withValue = (n: number) =>
    writeTemp(example.replace(/^dryRun:/m, `dryRun:\n  maxConcurrentFetches: ${n}`));
  assert.equal(loadConfig(withValue(2)).dryRun.maxConcurrentFetches, 2);
  assert.throws(() => loadConfig(withValue(0)));
  assert.throws(() => loadConfig(withValue(9)));
});

function writeTemp(content: string) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'goof-ex-')), 'c.yaml');
  fs.writeFileSync(f, content);
  return f;
}

test('config: cross-field problems are reported', () => {
  const c = config({
    wallets: [{ address: W1, enabled: true }, { address: W1, enabled: true }],
    limits: { minSolPerTrade: 1, maxSolPerTrade: 0.5, blocklist: [MINT], allowlist: [MINT] },
    sizing: { mode: 'percent_of_balance', value: 150 },
  });
  const p = crossCheck(c).join('\n');
  assert.match(p, /listed twice/);
  assert.match(p, /minSolPerTrade is above/);
  assert.match(p, /allowlist and blocklist/);
  assert.match(p, /above 100%/);
  assert.deepEqual(crossCheck(config()), []);
});

test('crossCheck: no wallets is fine only with discovery or paper momentum', () => {
  const none = config({ wallets: [] });
  none.discovery = { ...none.discovery, enabled: false };
  assert.match(crossCheck(none).join('\n'), /list at least one wallet/);
  const mom = { ...none, strategy: { ...none.strategy, momentum: { ...none.strategy.momentum, enabled: true } } };
  assert.deepEqual(crossCheck(mom), []);
  assert.match(crossCheck({ ...mom, mode: 'live' }).join('\n'), /list at least one wallet/);
});

test('config: bad values are rejected with readable errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goof-cfg-'));
  const f = path.join(dir, 'c.yaml');
  fs.writeFileSync(f, 'wallets:\n  - address: notanaddress\ndefaults:\n  sizing: { mode: fixed, value: -1 }\n');
  assert.throws(() => loadConfig(f), /invalid Solana address[\s\S]*value/);
  assert.throws(() => loadConfig(path.join(dir, 'missing.yaml')), /not found/);
});

test('store: migrates a positions table from before the totals columns', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goof-mig-'));
  const file = path.join(dir, 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE positions (mint TEXT PRIMARY KEY, source_wallet TEXT NOT NULL, token_amount REAL NOT NULL, cost_sol REAL NOT NULL, opened_ts INTEGER NOT NULL);
            INSERT INTO positions VALUES ('${MINT}', '${W1}', 100, 0.2, 1);`);
  old.close();
  const s = new Store(file, 10);
  const p = s.getPosition(MINT)!;
  assert.equal(p.total_cost_sol, 0.2);
  assert.equal(p.proceeds_sol, 0);
  const closed = s.reducePosition(MINT, 100, 0.2, 0.3, 'dry-run', 300)!;
  assert.ok(Math.abs(closed.pnlSol - 0.1) < 1e-12);
  s.close();
});

test('store: dedup, prune, hold times with partial sells', () => {
  const s = tempStore();
  assert.equal(s.markProcessed('a'), true);
  assert.equal(s.markProcessed('a'), false);
  const t = (sig: string, side: 'buy' | 'sell', sec: number, pre = 0, amt = 1) =>
    s.recordTargetSwap(swap({ signature: sig, wallet: W2, side, blockTime: sec, preTokenBalance: pre, tokenAmount: amt }));
  t('b1', 'buy', 1000);
  t('s1', 'sell', 1030, 100, 50); // 50% sell after 30 s
  t('s2', 'sell', 1090, 50, 50); // rest after 90 s
  t('s3', 'sell', 2000, 10, 10); // sell with no tracked buy: ignored
  assert.deepEqual(s.targetHoldTimes(W2), [30, 90]);
  (s as any).db.prepare('UPDATE processed SET ts = 0').run();
  assert.equal(s.prune(30).processed, 1);
  assert.equal(s.markProcessed('a'), true, 'pruned signature can be seen again');
});

test('notifier: Slack errors never throw, queue is bounded, 429 is retried', async () => {
  const realFetch = globalThis.fetch;
  const calls: number[] = [];
  let mode: 'ok' | '500' | '429-once' | 'throw' = '500';
  globalThis.fetch = (async () => {
    calls.push(Date.now());
    if (mode === 'throw') throw new Error('network down');
    if (mode === '429-once') {
      mode = 'ok';
      return new Response('', { status: 429, headers: { 'retry-after': '0' } });
    }
    return new Response(mode === 'ok' ? 'ok' : 'err', { status: mode === 'ok' ? 200 : 500 });
  }) as typeof fetch;
  try {
    const n = new Notifier('https://hooks.example/x');
    n.send('a');
    await n.flush(3000);
    mode = 'throw';
    n.send('b');
    await n.flush(3000);
    mode = '429-once';
    const before = calls.length;
    n.send('c');
    await n.flush(5000);
    assert.equal(calls.length - before, 2, '429 then success');

    const big = new Notifier('https://hooks.example/x');
    (big as any).sending = true; // freeze sending to fill the queue
    for (let i = 0; i < Notifier.MAX_QUEUE + 50; i++) big.send(String(i));
    assert.equal((big as any).queue.length, Notifier.MAX_QUEUE);
    assert.equal(big.dropped, 50);
    assert.equal((big as any).queue[0], '50', 'oldest dropped first');
    assert.doesNotThrow(() => new Notifier(undefined).send('ignored'));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('pricing: DexScreener pairs where our token is the QUOTE are not used for its price', async () => {
  const realFetch = globalThis.fetch;
  const WSOL = 'So11111111111111111111111111111111111111112';
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith(WSOL)) {
      return Response.json([{ baseToken: { address: WSOL }, quoteToken: { address: 'USDC' }, priceUsd: '80', liquidity: { usd: 1e8 } }]);
    }
    return Response.json([
      // our token as quote, huge liquidity, other token's price: must be ignored for price/mcap
      { baseToken: { address: 'OTHER', symbol: 'OTH' }, quoteToken: { address: MINT }, priceUsd: '999', priceNative: '5', liquidity: { usd: 5e6 }, marketCap: 9e9 },
      { baseToken: { address: MINT, symbol: 'OUR' }, quoteToken: { address: WSOL }, priceUsd: '0.008', priceNative: '0.0001', liquidity: { usd: 20000 }, marketCap: 8e5 },
    ]);
  }) as typeof fetch;
  try {
    const conn: any = { getAccountInfo: async () => null, getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: {} } } } }) };
    const tokens = new TokenInfoService(conn);
    const q = (await new PriceService(conn, tokens).quote(MINT))!;
    assert.equal(q.priceSol, 0.0001);
    assert.equal(q.source, 'dex');
    assert.ok(Math.abs(q.solReserve - 20000 / 2 / 80) < 1e-9);
    const info = await tokens.get(MINT);
    assert.equal(info.marketCapUsd, 8e5);
    assert.equal(info.symbol, 'OUR');
    assert.equal(info.liquidityUsd, 5e6, 'liquidity of the deepest pair is still real liquidity');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('pricing: concurrent quotes share one request, a repeat within 1 s is cached, misses are retried', async () => {
  const realFetch = globalThis.fetch;
  const WSOL = 'So11111111111111111111111111111111111111112';
  let dexCalls = 0;
  let empty = false;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith(WSOL)) return Response.json([{ baseToken: { address: WSOL }, quoteToken: { address: 'USDC' }, priceUsd: '80', liquidity: { usd: 1e8 } }]);
    dexCalls++;
    await new Promise((r) => setTimeout(r, 20));
    if (empty) return Response.json([]);
    return Response.json([{ baseToken: { address: MINT }, quoteToken: { address: WSOL }, priceUsd: '0.008', priceNative: '0.0001', liquidity: { usd: 20000 } }]);
  }) as typeof fetch;
  try {
    const conn: any = { getAccountInfo: async () => null, getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: {} } } } }) };
    const prices = new PriceService(conn, new TokenInfoService(conn));
    const [a, b] = await Promise.all([prices.quote(MINT), prices.quote(MINT)]);
    assert.equal(a!.priceSol, 0.0001);
    assert.equal(b!.priceSol, 0.0001);
    assert.equal(dexCalls, 1, 'two simultaneous callers, one request');
    await prices.quote(MINT);
    assert.equal(dexCalls, 1, 'repeat within the TTL is served from the cache');
    await new Promise((r) => setTimeout(r, PriceService.QUOTE_TTL_MS + 50));
    await prices.quote(MINT);
    assert.equal(dexCalls, 2, 'after the TTL it asks again');

    empty = true;
    const other = new PriceService(conn, new TokenInfoService(conn));
    assert.equal(await other.quote(MINT), null);
    const callsBefore = dexCalls;
    empty = false;
    assert.ok(await other.quote(MINT), 'an empty result is not cached');
    assert.equal(dexCalls, callsBefore + 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('watcher: silent websocket alerts, re-subscribes, then reports recovery', async () => {
  let slotCb: (() => void) | null = null;
  let subs = 0;
  const conn: any = {
    onLogs: () => 1,
    removeOnLogsListener: async () => {},
    onSlotChange: (cb: () => void) => {
      slotCb = cb;
      subs++;
      return 2;
    },
    removeSlotChangeListener: async () => {},
  };
  const events: boolean[] = [];
  const w = new Watcher(conn, [W1], () => {}, (h) => events.push(h));
  (w as any).subscribe();
  await (w as any).checkHealth();
  assert.deepEqual(events, [], 'healthy: nothing reported');
  (w as any).subs[0].lastSlotAt = Date.now() - 60_000;
  await (w as any).checkHealth();
  assert.deepEqual(events, [false]);
  assert.equal(subs, 2);
  slotCb!();
  await (w as any).checkHealth();
  assert.deepEqual(events, [false, true]);
});

test('watcher: groupWallets splits into groups of at most N', () => {
  const ws = Array.from({ length: 45 }, (_, i) => `w${i}`);
  assert.deepEqual(groupWallets(ws, 20).map((g) => g.length), [20, 20, 5]);
  assert.deepEqual(groupWallets(ws.slice(0, 20), 20).map((g) => g.length), [20]);
  assert.deepEqual(groupWallets(ws, undefined).map((g) => g.length), [45]);
  assert.deepEqual(groupWallets([], 20), []);
});

test('watcher: more wallets than the per-connection cap go to extra websockets, each with its own heartbeat', async () => {
  const mk = () => {
    const c: any = {
      logs: [] as string[],
      slotCbs: [] as (() => void)[],
      removed: 0,
      onLogs: (pk: { toBase58(): string }) => (c.logs.push(pk.toBase58()), c.logs.length),
      removeOnLogsListener: async () => { c.removed++; },
      onSlotChange: (cb: () => void) => (c.slotCbs.push(cb), 99),
      removeSlotChangeListener: async () => {},
    };
    return c;
  };
  const main = mk();
  const extras: any[] = [];
  const wallets = Array.from({ length: 37 }, () => Keypair.generate().publicKey.toBase58());
  const events: string[] = [];
  const w = new Watcher(main, wallets, () => {}, (h, d) => events.push(`${h} ${d}`), {
    maxPerConnection: 20,
    extraConnection: () => { const c = mk(); extras.push(c); return c; },
  });
  w.start();
  assert.equal(w.connections, 2);
  assert.equal(extras.length, 1);
  assert.equal(main.logs.length, 20);
  assert.equal(extras[0].logs.length, 17);
  assert.deepEqual([...main.logs, ...extras[0].logs], wallets, 'every wallet subscribed exactly once, in order');
  assert.equal(main.slotCbs.length, 1);
  assert.equal(extras[0].slotCbs.length, 1, 'extra websocket has its own heartbeat');

  // only the extra websocket goes silent: alert names it, everything re-subscribes, the extra connection is reused
  (w as any).subs[1].lastSlotAt = Date.now() - 60_000;
  await (w as any).checkHealth();
  assert.equal(events.length, 1);
  assert.match(events[0]!, /^false .*\(ws 2 of 2\)/);
  assert.equal(main.removed, 20);
  assert.equal(extras[0].removed, 17);
  assert.equal(extras.length, 1, 'no new connection on re-subscribe');
  assert.equal(extras[0].logs.length, 34);

  // roster shrinks to 10: one websocket is enough
  await w.setWallets(wallets.slice(0, 10));
  assert.equal(w.connections, 1);
  await w.stop();

  // without extraConnection the cap is ignored (old behaviour: everything on the main connection)
  const solo = mk();
  const w2 = new Watcher(solo, wallets, () => {}, () => {}, { maxPerConnection: 20 });
  (w2 as any).subscribe();
  assert.equal(solo.logs.length, 37);
  assert.equal(w2.connections, 1);
});
