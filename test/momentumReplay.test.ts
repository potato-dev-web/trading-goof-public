import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSignal, parseCheck, candleFeatures, compileFilter, stats, type Trade, type Candle } from '../src/tools/momentumReplay.js';

test('momentumReplay.parseSignal: burst and main signal lines', () => {
  const b = parseSignal(
    '2026-11-24T09:57:15.822Z INFO  momentum: signal FnRv..oy3u RUGSEM score 90: burst: buys 61% +20, buyers/sellers 2.4 +25, vol pace 12.0x +30, 556 trades/5m +15; age 4 min, mc $17396, liq $30607',
  )!;
  assert.equal(b.kind, 'burst');
  assert.equal(b.short, 'FnRv..oy3u');
  assert.deepEqual([b.f.score, b.f.buys, b.f.bsr, b.f.pace, b.f.tpm, b.f.age, b.f.mc, b.f.liq], [90, 61, 2.4, 12, 556, 4, 17396, 30607]);
  const m = parseSignal(
    '2026-11-24T10:00:44.276Z INFO  momentum: signal 5JWe..Loat Scamsem score 77: 5m 36% +10, 15m 2% +10, 6h 16% +10, buys 56% +10, buyers/sellers 1.3 +15, vol pace 1.3x +12, turnover 10.5x +10; mc $117644, liq $59580',
  )!;
  assert.equal(m.kind, 'main');
  assert.deepEqual([m.f.ch5, m.f.ch15, m.f.ch6h, m.f.turnover, m.f.mc], [36, 2, 16, 10.5, 117644]);
  assert.ok(Number.isNaN(m.f.age));
  assert.equal(parseSignal('2026-11-24T10:00:44.276Z INFO  something else'), null);
});

test('momentumReplay.parseCheck: rug check, sell probe, check time, holder baseline', () => {
  const r = parseCheck('2026-11-27T08:47:39.347Z INFO  RUGCHECK DCFi..pump ok: top10 5.5%, top1 0.7%, creator 0.0%, creator-funded 0.0% (0 wallets)')!;
  assert.deepEqual([r.short, r.f.top10, r.f.top1, r.f.creator, r.f.funded], ['DCFi..pump', 5.5, 0.7, 0, 0]);
  const old = parseCheck('2026-11-24T10:18:09.612Z INFO  RUGCHECK 2bA7..GApo ok: top10 3.4%, top1 0.4%, creator ?')!;
  assert.equal(old.f.top10, 3.4);
  assert.ok(Number.isNaN(old.f.creator) && Number.isNaN(old.f.funded));
  assert.equal(parseCheck('2026-11-27T07:05:52.494Z INFO  SELLPROBE 7XSY..pump: 0.0500 SOL in -> 0.0487 SOL back (round trip -2.5%)')!.f.probe, -2.5);
  assert.equal(parseCheck('2026-11-27T08:47:39.347Z INFO  CHECKTIME DCFi..pump: 3347 ms since the signal, steps (ms) wait 1286')!.f.checkMs, 3347);
  const h = parseCheck('2026-11-27T05:50:09.874Z INFO  holder watch BZUY..pump: baseline dev 0.0%, top5 9.3/4.4/2.2/1.0/0.6%')!;
  assert.deepEqual([h.short, h.f.dev, h.f.top5], ['BZUY..pump', 0, 9.3]);
});

test('momentumReplay.candleFeatures: uses only the minutes before the buy minute', () => {
  const t0 = 1_000 * 60_000;
  const cs: Candle[] = [];
  for (let i = 0; i < 20; i++) cs.push({ t: t0 + i * 60_000, o: 1 + i * 0.1, h: 1 + i * 0.1 + 0.05, l: 1 + i * 0.1 - 0.05, c: 1 + i * 0.1, v: i < 15 ? 10 : 30 });
  cs.push({ t: t0 + 20 * 60_000, o: 99, h: 99, l: 99, c: 99, v: 1 }); // the buy minute: ignored
  const f = candleFeatures(cs, t0 + 20 * 60_000 + 5_000, 2.9);
  assert.equal(f.run5!.toFixed(1), ((2.9 / 2.5 - 1) * 100).toFixed(1)); // last close 2.9 vs open 5 min earlier (2.5)
  assert.equal(f.offHigh15!.toFixed(1), ((2.9 / 2.95 - 1) * 100).toFixed(1));
  assert.equal(f.volx, 3);
  assert.ok(Number.isNaN(candleFeatures([], t0, 1).run5));
});

test('momentumReplay.compileFilter: expressions over features; unknown values compare false', () => {
  const t = (f: Record<string, number | string>, pnlSol = 0): Trade => ({ mint: 'M', opened: 0, pnlSol, pnlPct: pnlSol * 1000, reason: '', f });
  const keep = compileFilter("kind=='main' || age>=15");
  assert.equal(keep(t({ kind: 'main', age: NaN })), true);
  assert.equal(keep(t({ kind: 'burst', age: 4 })), false);
  assert.equal(keep(t({ kind: 'burst', age: 20 })), true);
  assert.equal(compileFilter('age < 15')(t({ age: NaN })), false);
  assert.equal(compileFilter('!(age < 15)')(t({ age: NaN })), true);
  const s = stats([t({}, 0.01), t({}, -0.06), t({}, -0.002)]);
  assert.equal(s.n, 3);
  assert.equal(s.tails, 1);
  assert.equal(s.win.toFixed(0), '33');
});
