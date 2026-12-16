import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSwap, tokenDecreases, WSOL_MINT } from '../src/parser.js';
import { fakeTx, MINT, MINT2, W1, W2 } from './helpers.js';

const RENT = 2_039_280;
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

test('buy: SOL spent excludes network fee and new token-account rent', () => {
  const tx = fakeTx({ wallet: W1, pre: [1e9, 0], post: [1e9 - 1e8 - RENT - 5000, RENT], postTok: [{ idx: 1, mint: MINT, amt: '1000' }] });
  const s = parseSwap(tx, 's', W1)!;
  assert.equal(s.side, 'buy');
  assert.ok(close(s.solAmount, 0.1), String(s.solAmount));
  assert.equal(s.tokenAmount, 1000);
  assert.ok(close(s.priceSol, 0.0001));
});

test('buy into an existing token account: no rent adjustment', () => {
  const tx = fakeTx({
    wallet: W1, pre: [1e9, RENT], post: [1e9 - 1e8 - 5000, RENT],
    preTok: [{ idx: 1, mint: MINT, amt: '500' }], postTok: [{ idx: 1, mint: MINT, amt: '1500' }],
  });
  const s = parseSwap(tx, 's', W1)!;
  assert.ok(close(s.solAmount, 0.1));
  assert.equal(s.preTokenBalance, 500);
});

test('full sell that closes the account: rent refund not counted as proceeds', () => {
  const tx = fakeTx({ wallet: W1, pre: [1e9, RENT], post: [1e9 + 1.2e8 + RENT - 5000, 0], preTok: [{ idx: 1, mint: MINT, amt: '1000' }] });
  const s = parseSwap(tx, 's', W1)!;
  assert.equal(s.side, 'sell');
  assert.ok(close(s.solAmount, 0.12));
  assert.equal(s.preTokenBalance, 1000);
});

test('WSOL leg counts as SOL', () => {
  const tx = fakeTx({
    wallet: W1, pre: [1e9, RENT, RENT], post: [1e9 - 5000, RENT, RENT],
    preTok: [{ idx: 1, mint: WSOL_MINT, amt: '0.5' }, { idx: 2, mint: MINT, amt: '0' }],
    postTok: [{ idx: 1, mint: WSOL_MINT, amt: '0.3' }, { idx: 2, mint: MINT, amt: '200' }],
  });
  const s = parseSwap(tx, 's', W1)!;
  assert.equal(s.side, 'buy');
  assert.ok(close(s.solAmount, 0.2));
});

test('not swaps: failed tx, wallet absent, token-to-token, pure transfer', () => {
  assert.equal(parseSwap(fakeTx({ wallet: W1, pre: [1e9], post: [1e9 - 5000], err: { x: 1 } }), 's', W1), null);
  assert.equal(parseSwap(fakeTx({ wallet: W2, pre: [1e9], post: [1e9] }), 's', W1), null);
  const tokToTok = fakeTx({
    wallet: W1, pre: [1e9, RENT, RENT], post: [1e9 - 5000, RENT, RENT],
    preTok: [{ idx: 1, mint: MINT, amt: '100' }, { idx: 2, mint: MINT2, amt: '0' }],
    postTok: [{ idx: 1, mint: MINT, amt: '0' }, { idx: 2, mint: MINT2, amt: '50' }],
  });
  assert.equal(parseSwap(tokToTok, 's', W1), null);
  assert.deepEqual(tokenDecreases(tokToTok, W1), [{ mint: MINT, fraction: 1 }]);
  const transfer = fakeTx({ wallet: W1, pre: [1e9, RENT], post: [1e9 - 5000, RENT], preTok: [{ idx: 1, mint: MINT, amt: '1000' }], postTok: [{ idx: 1, mint: MINT, amt: '250' }] });
  assert.equal(parseSwap(transfer, 's', W1), null);
  assert.deepEqual(tokenDecreases(transfer, W1), [{ mint: MINT, fraction: 0.75 }]);
});

test('token accounts owned by someone else are ignored', () => {
  const tx = fakeTx({ wallet: W1, pre: [1e9, RENT], post: [1e9 - 1e8 - 5000, RENT], preTok: [{ idx: 1, mint: MINT, amt: '0', owner: W2 }], postTok: [{ idx: 1, mint: MINT, amt: '1000', owner: W2 }] });
  assert.equal(parseSwap(tx, 's', W1), null);
});
