import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawdownLine } from '../src/monitor.js';
import { JournalIndex, gapBucket, parseJournalLine, scorePosition, type JournalEvent } from '../src/tools/scoreboard.js';

const MINT = 'AbCd1111111111111111111111111111111111pump';
const J = (iso: string, body: string) => `Nov 22 14:30:00 trading-goof node[1]: ${iso} INFO  ${body}`;

test('scoreboard parses cost and timing lines', () => {
  const b = parseJournalLine(J('2026-11-22T14:30:00.100Z', 'cost AbCd..pump buy: swap 0.02000 SOL, wallet paid 0.02210 SOL, extra 0.0021 SOL (x)'));
  assert.deepEqual(b, { kind: 'costBuy', ts: Date.parse('2026-11-22T14:30:00.100Z'), mint: 'AbCd..pump', swapSol: 0.02, paidSol: 0.0221 });
  const s = parseJournalLine(J('2026-11-22T14:31:00.000Z', 'cost AbCd..pump sell: swap returned 0.01800 SOL, wallet received 0.01799 SOL (fees)'));
  assert.equal(s?.kind, 'costSell');
  const t = parseJournalLine(J('2026-11-22T14:30:00.200Z', 'timing BUY AbCd..pump: detect 900 fetch 150 queue 0 check 300 order 1200 total 2550'));
  assert.deepEqual(t, { kind: 'timingBuy', ts: Date.parse('2026-11-22T14:30:00.200Z'), mint: 'AbCd..pump', detect: 900, queue: 0, total: 2550 });
  const ts = parseJournalLine(J('2026-11-22T14:31:00.100Z', 'timing SELL AbCd..pump: detect ? fetch 150 queue 40 check 1 sell 2000 total ?'));
  assert.equal(ts?.kind, 'timingSell');
  assert.equal((ts as { total: number | null }).total, null);
  const ex = parseJournalLine(J('2026-11-22T14:31:00.050Z', 'timing exec SELL AbCd..pump: balance 80 order 300 execute 900 amounts 200 close 0'));
  assert.deepEqual(ex, { kind: 'execSell', ts: Date.parse('2026-11-22T14:31:00.050Z'), mint: 'AbCd..pump', balance: 80, order: 300, execute: 900 });
  assert.equal(parseJournalLine(J('2026-11-22T14:31:00.050Z', 'TRADE something else')), null);
  assert.equal(parseJournalLine('garbage'), null);
  const dd = parseJournalLine(J('2026-11-23T18:00:15.000Z', drawdownLine(MINT, { worst: -42.25, worstMin: 3, best: 12, bestMin: 1, ticks: 20, last: -40 })));
  assert.deepEqual(dd, { kind: 'drawdown', ts: Date.parse('2026-11-23T18:00:15.000Z'), mint: 'AbCd..pump', worst: -42.3, best: 12 });
});

test('scoreboard computes entry/exit gap, delay and exit type for one position', () => {
  const t0 = Date.parse('2026-11-22T14:30:00.000Z');
  const ev = [
    J('2026-11-22T14:30:00.100Z', 'cost AbCd..pump buy: swap 0.02060 SOL, wallet paid 0.02270 SOL, extra 0.0021 SOL'),
    J('2026-11-22T14:30:00.200Z', 'timing BUY AbCd..pump: detect 900 fetch 150 queue 0 check 300 order 1200 total 2500'),
    J('2026-11-22T14:40:00.100Z', 'cost AbCd..pump sell: swap returned 0.01900 SOL, wallet received 0.01899 SOL'),
    J('2026-11-22T14:40:00.200Z', 'timing SELL AbCd..pump: detect 900 fetch 150 queue 0 check 1 sell 2000 total 3100'),
  ]
    .map(parseJournalLine)
    .filter((e): e is JournalEvent => e !== null);
  const j = new JournalIndex(ev);
  // Target bought at 0.000001 SOL/token, we got 20000 tokens for 0.0206 SOL: entry gap +3%.
  // Target sold at 0.000001, we got 0.019 for 20000 tokens: exit gap +5% (worse for us).
  const s = scorePosition(
    { mint: MINT, source_wallet: 'Wa11et', opened_ts: t0 + 50, closed_ts: t0 + 600_150, cost_sol: 0.0227, pnl_sol: -0.0017, pnl_pct: -7.5 },
    [
      { ts: t0 + 60, mint: MINT, side: 'buy', token_amount: 20000, target_signature: 'sigA', reason: null, target_price: 0.000001 },
      { ts: t0 + 600_150, mint: MINT, side: 'sell', token_amount: 20000, target_signature: 'sigB', reason: null, target_price: 0.000001 },
    ],
    j,
  );
  assert.ok(Math.abs(s.entryGapPct! - 3) < 1e-9);
  assert.ok(Math.abs(s.exitGapPct! - 5) < 1e-9);
  assert.equal(s.buyDelayMs, 2500);
  assert.equal(s.sellDelayMs, 3100);
  assert.equal(s.exit, 'copy');
  assert.ok(Math.abs(s.holdMin - 10.0016667) < 1e-3);
});

test('scoreboard labels own exits and leaves gaps empty without a target price or cost line', () => {
  const j = new JournalIndex([]);
  const s = scorePosition(
    { mint: MINT, source_wallet: 'W', opened_ts: 0, closed_ts: 1000, cost_sol: 0.02, pnl_sol: -0.01, pnl_pct: -50 },
    [
      { ts: 10, mint: MINT, side: 'buy', token_amount: 1, target_signature: 'sigA', reason: null, target_price: null },
      { ts: 990, mint: MINT, side: 'sell', token_amount: 1, target_signature: 'exit:stop-loss -52%', reason: 'stop-loss -52%', target_price: null },
    ],
    j,
  );
  assert.equal(s.exit, 'stop-loss');
  assert.equal(s.entryGapPct, null);
  assert.equal(s.exitGapPct, null);
  assert.equal(gapBucket(null), 'unknown');
  assert.equal(gapBucket(2.9), '0-3%');
  assert.equal(gapBucket(6), '6-10%');
});
