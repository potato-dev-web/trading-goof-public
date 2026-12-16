import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RpcStats } from '../src/rpcStats.js';

test('rpcStats: counts single and batch JSON-RPC bodies by method, odd bodies do not throw', () => {
  const s = new RpcStats(() => 0);
  s.countRequestBody(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getParsedTransaction', params: [] }));
  s.countRequestBody(JSON.stringify([{ method: 'getAccountInfo' }, { method: 'getAccountInfo' }]));
  s.countRequestBody('not json');
  s.countRequestBody(undefined);
  const line = s.report();
  assert.match(line, /http=5 /);
  assert.match(line, /getAccountInfo=2/);
  assert.match(line, /getParsedTransaction=1/);
  assert.match(line, /\(unreadable\)=2/);
});

test('rpcStats: middleware passes the request on unchanged and counts it', () => {
  const s = new RpcStats(() => 0);
  const body = JSON.stringify({ method: 'getBalance' });
  const init = { method: 'POST', body };
  let passed: unknown[] = [];
  s.middleware()('https://rpc.example', init as never, (...a: unknown[]) => {
    passed = a;
  });
  assert.equal(passed[0], 'https://rpc.example');
  assert.equal(passed[1], init);
  assert.match(s.report(), /getBalance=1/);
});

test('rpcStats: instrument counts websocket notifications per wallet and keeps callbacks and return values', () => {
  let t = 0;
  const s = new RpcStats(() => t);
  const cbs: Record<string, (...a: unknown[]) => unknown> = {};
  const fake = {
    onLogs(filter: unknown, cb: (...a: unknown[]) => unknown) {
      cbs.logs = cb;
      return 7;
    },
    onSlotChange(cb: (...a: unknown[]) => unknown) {
      cbs.slot = cb;
      return 8;
    },
  };
  s.instrument(fake as never);
  const got: unknown[] = [];
  const wallet = { toBase58: () => 'WALLETAAAA' };
  assert.equal(fake.onLogs(wallet, (x: unknown) => got.push(x)), 7);
  assert.equal(fake.onSlotChange(() => got.push('slot')), 8);
  cbs.logs!({ signature: 'sig1' });
  cbs.logs!({ signature: 'sig2' });
  cbs.slot!({});
  assert.deepEqual(got, [{ signature: 'sig1' }, { signature: 'sig2' }, 'slot']);
  t = 10 * 60_000;
  const line = s.report();
  assert.match(line, /^rpc stats 10m: http=0 /);
  assert.match(line, /ws=3 \[onLogs=2 onSlotChange=1\]/);
  assert.match(line, /logs by wallet \[WALL=2\]/);
  // window resets, totals keep going
  t = 20 * 60_000;
  assert.match(s.report(), /ws=0 .*since start: http=0 ws=3/);
});
