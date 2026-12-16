import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CandidateRecorder, relaxedCandidate, volumeRanks, type RecorderCfg } from '../src/candidateRecorder.js';
import { candFeatures, load, outcome, strategyTable, summary, type PathRow, type Rec } from '../src/tools/candidateReport.js';
import type { MarketCoin, MomentumCfg } from '../src/momentum.js';
import type { Tick } from '../src/dumpWatch.js';
import { config } from './helpers.js';

const cfg: MomentumCfg = { ...config().strategy.momentum, minScore: 70, burst: { ...config().strategy.momentum.burst, minAgeMinutes: 15, minScore: 60 } };

const fresh = (over: Partial<MarketCoin> = {}): MarketCoin => ({
  mint: 'MintFreshpump', dex: 'pumpswap', symbol: 'FRESH', priceSol: 0.000002, mcUsd: 60_000, liqUsd: 15_000, ageMin: 40,
  m5: 12, m15: 20, h1: 60, h6: 60, volM5: 30_000, volH1: 120_000, buysM5: 130, sellsM5: 60, buyersM5: 80, sellersM5: 40,
  ...over,
});
const dull = (over: Partial<MarketCoin> = {}): MarketCoin => fresh({ mint: 'MintDull', buysM5: 2, sellsM5: 2, buyersM5: 1, sellersM5: 1, ...over });

test('relaxedCandidate: a young burst under the age floor is recorded with the real rule that skips it', () => {
  const young = relaxedCandidate(fresh({ ageMin: 4 }), cfg)!;
  assert.equal(young.kind, 'burst');
  assert.match(young.realReject ?? '', /only 4 min old \(min 15\)/);
  const ok = relaxedCandidate(fresh(), cfg)!;
  assert.equal(ok.kind, 'burst');
  assert.equal(ok.realReject, null);
  assert.equal(relaxedCandidate(dull(), cfg), null);
  // Pre-filters are named: liquidity above market cap on a small coin.
  const tmpl = relaxedCandidate(fresh({ ageMin: 4, liqUsd: 70_000 }), cfg)!;
  assert.deepEqual(tmpl.flags, ['liq>mc']);
  assert.match(tmpl.realReject ?? '', /pre-filter: liq>mc/);
});

test('relaxedCandidate: a main coin under the market-cap floor (but above $15K) is recorded', () => {
  const main = (o: Partial<MarketCoin>) =>
    fresh({ ageMin: 600, mcUsd: 800_000, liqUsd: 80_000, m5: 3, m15: 6, h1: 25, h6: 80, volM5: 40_000, volH1: 250_000, buysM5: 120, sellsM5: 70, buyersM5: 80, sellersM5: 45, ...o });
  const c2 = { ...cfg, burst: { ...cfg.burst, enabled: false } };
  assert.equal(relaxedCandidate(main({}), c2)!.realReject, null);
  const small = relaxedCandidate(main({ mcUsd: 30_000, liqUsd: 25_000 }), { ...c2, minLiquidityUsd: 10_000, minLiquidityPctOfMc: 3, liqAboveMcUnderUsd: 0 })!;
  assert.equal(small.kind, 'main');
  assert.match(small.realReject ?? '', /market cap 30000 below/);
  assert.equal(relaxedCandidate(main({ mcUsd: 10_000, liqUsd: 9_000 }), { ...c2, minLiquidityUsd: 0, liqAboveMcUnderUsd: 0 }), null);
});

test('CandidateRecorder: records once per tracking window, samples the path, marks a missing pair, expires', async () => {
  let t = 1_000_000;
  const quotes = new Map<string, Tick>();
  const rc: RecorderCfg = { enabled: true, trackMinutes: 10, everySeconds: 60, maxTracked: 2, dbFile: ':memory:' };
  const rec = new CandidateRecorder(rc, cfg, { quotes: async () => quotes, now: () => t });
  rec.observeNow([fresh(), fresh({ mint: 'M2', ageMin: 3 }), fresh({ mint: 'M3' }), dull()]);
  assert.equal(rec.size(), 2); // maxTracked
  rec.observeNow([fresh()]); // already tracked: no second row
  quotes.set('MintFreshpump', { t, price: 0.000003, buys: 10, sells: 5, liqUsd: 14_000 });
  t += 60_000;
  await rec.tick();
  t += 11 * 60_000;
  await rec.tick(); // both expired: nothing sampled
  assert.equal(rec.size(), 0);
  assert.match(rec.statusLine(), /\+2 candidates, 0 tracked, 1 samples, 1 without a pair, 1 skipped \(full\)/);
  rec.close();
});

test('CandidateRecorder: free indicators: grads1h stored, bare coins enriched later, coins with extras left alone', async () => {
  const rc: RecorderCfg = { enabled: true, trackMinutes: 10, everySeconds: 60, maxTracked: 10, dbFile: ':memory:' };
  const asked: string[][] = [];
  const rec = new CandidateRecorder(rc, cfg, {
    quotes: async () => new Map(),
    now: () => 1_000_000,
    grads1h: () => 37,
    extras: async (mints) => {
      asked.push(mints);
      return new Map([['MintFreshpump', { socials: 2, websites: 1, boosts: 0, hasImage: 1, buysH1: 900, sellsH1: 600, buysH6: 4000, sellsH6: 3500 }]]);
    },
  });
  const withX = fresh({ mint: 'M2', socials: 0, websites: 0, boosts: 3, hasImage: 0, buysH1: 10, sellsH1: 20, buysH6: 30, sellsH6: 40 });
  await rec.observeNow([fresh(), withX]);
  assert.deepEqual(asked, [['MintFreshpump']], 'only the coin without extras is looked up');
  const db = (rec as unknown as { db: DatabaseSync }).db;
  const rows = db.prepare('SELECT mint, ts, kind, real_reject, f FROM cand ORDER BY id').all() as { mint: string; ts: number; f: string }[];
  const a = JSON.parse(rows[0]!.f);
  assert.equal(a.grads1h, 37);
  assert.equal(a.socials, 2);
  assert.equal(a.xLate, 1);
  const b = JSON.parse(rows[1]!.f);
  assert.equal(b.boosts, 3);
  assert.equal(b.xLate, undefined);
  const f = candFeatures({ ...(rows[0] as any), id: 1, symbol: null, price_sol: 1, score: 0, why: '', flags: null });
  assert.equal(f.soc, 2);
  assert.equal(f.bs1h, 1.5);
  assert.equal(f.grads1h, 37);
  assert.equal(f.hour, new Date(1_000_000).getUTCHours());
  rec.close();
});

test('CandidateRecorder: a restart resumes candidates still inside their window; the report reads the file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cand-'));
  const file = path.join(dir, 'c.db');
  let t = 5_000_000;
  const rc: RecorderCfg = { enabled: true, trackMinutes: 60, everySeconds: 60, maxTracked: 10, dbFile: file };
  const q = new Map<string, Tick>();
  const a = new CandidateRecorder(rc, cfg, { quotes: async () => q, now: () => t });
  a.observeNow([fresh({ ageMin: 5 })]);
  a.close();
  t += 5 * 60_000;
  const b = new CandidateRecorder(rc, cfg, { quotes: async () => q, now: () => t });
  assert.equal(b.size(), 1);
  for (const r of [1.1, 0.4, 0.2]) {
    q.set('MintFreshpump', { t, price: 0.000002 * r, buys: 1, sells: 9 });
    await b.tick();
    t += 60_000;
  }
  b.close();
  const rs = load(file);
  assert.equal(rs.length, 1);
  assert.equal(rs[0]!.f.kind, 'burst');
  assert.equal(rs[0]!.f.real, 0);
  assert.equal(rs[0]!.o.min30.toFixed(0), '-80');
  assert.equal(summary(rs).tails, 1);
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal((db.prepare('SELECT COUNT(*) n FROM cand_path').get() as { n: number }).n, 3);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('candidateReport.outcome: horizons, min/max, a pulled pool and the rough stop simulation', () => {
  const c = { ts: 0, price_sol: 1 };
  const p = (min: number, price: number | null): PathRow => ({ ts: min * 60_000, price_sol: price, liq_usd: null });
  const up = outcome(c, [p(1, 1.1), p(5, 1.3), p(10, 1.2), p(30, 1.05), p(60, 0.9)]);
  assert.deepEqual([up.r10, up.max30].map((x) => x.toFixed(0)), ['20', '30']);
  assert.equal(up.sim.toFixed(0), '5'); // held 30 min
  assert.equal(up.r60.toFixed(0), '-10');
  const stop = outcome(c, [p(1, 0.9), p(2, 0.7), p(3, 0.2)], 25);
  assert.equal(stop.sim.toFixed(0), '-30'); // sold at the first sample under -25%
  assert.equal(stop.min30.toFixed(0), '-80');
  assert.ok(stop.done);
  const pulled = outcome(c, [p(1, 1.05), p(2, null), p(3, null)]);
  assert.equal(pulled.min30, -100);
  assert.equal(pulled.sim, -100);
  const open = outcome(c, [p(1, 1.02)]);
  assert.ok(!open.done && Number.isNaN(open.r30));
});

test('candidateReport.candFeatures: ratios from the stored coin; unknowns are NaN', () => {
  const f = candFeatures({ id: 1, mint: 'Xpump', symbol: 'X', kind: 'burst', ts: 0, price_sol: 1, score: 85, real_reject: 'burst: only 4 min old (min 15)', f: JSON.stringify(fresh()) });
  assert.equal(f.real, 0);
  assert.equal(f.rej, 'burst: only # min old (min #)');
  assert.equal((f.liqMc as number).toFixed(1), '25.0');
  assert.equal((f.pace as number).toFixed(1), '3.0');
  assert.equal(f.pump, 1);
  assert.ok(Number.isNaN(candFeatures({ id: 2, mint: 'Y', symbol: null, kind: 'main', ts: 0, price_sol: 1, score: null, real_reject: null, f: null }).age as number));
});

test('volume rank: top coins by 1 h volume are recorded as kind vol, every row carries its rank', () => {
  const ranks = volumeRanks([dull({ mint: 'A', volH1: 5 }), dull({ mint: 'B', volH1: 50 }), dull({ mint: 'C', volH1: 9, priceSol: 0 })]);
  assert.deepEqual([...ranks.entries()], [['B', 1], ['A', 2]]);
  const rc: RecorderCfg = { enabled: true, trackMinutes: 10, everySeconds: 60, maxTracked: 10, dbFile: ':memory:' };
  const rec = new CandidateRecorder(rc, cfg, { quotes: async () => new Map(), now: () => 1 });
  const coins = [fresh({ volH1: 10 }), ...[1, 2, 3, 4].map((i) => dull({ mint: `D${i}`, volH1: 1000 - i }))];
  rec.observeNow(coins);
  // fresh = relaxed candidate (rank 5); D1..D3 = top 3 by volume -> 'vol'; D4 rank 4 -> not recorded
  assert.equal(rec.size(), 4);
  const db = (rec as unknown as { db: DatabaseSync }).db;
  const rows = db.prepare('SELECT mint, kind, f FROM cand ORDER BY id').all() as { mint: string; kind: string; f: string }[];
  assert.deepEqual(rows.map((r) => `${r.mint}:${r.kind}`), ['MintFreshpump:burst', 'D1:vol', 'D2:vol', 'D3:vol']);
  const f0 = candFeatures({ id: 1, mint: 'MintFreshpump', symbol: 'F', kind: 'burst', ts: 0, price_sol: 1, score: 1, real_reject: null, f: rows[0]!.f });
  assert.equal(f0.vrank, 5);
  assert.equal(f0.vol1h, 10);
  rec.close();
});

test('observe defers its work off the poll', async () => {
  const rc: RecorderCfg = { enabled: true, trackMinutes: 10, everySeconds: 60, maxTracked: 10, dbFile: ':memory:' };
  const rec = new CandidateRecorder(rc, cfg, { quotes: async () => new Map(), now: () => 1 });
  rec.observe([fresh()]);
  assert.equal(rec.size(), 0);
  await new Promise((r) => setImmediate(r));
  assert.equal(rec.size(), 1);
  rec.close();
});

test('strategyTable: ranks by in-sample sim and shows held-out rows apart', () => {
  const mk = (ts: number, sim: number): Rec => ({
    c: { id: ts, mint: `M${ts}`, symbol: null, kind: 'main', ts, price_sol: 1, score: null, real_reject: null, f: null },
    o: { r10: NaN, r30: sim, r60: NaN, min30: sim, max30: sim, sim, done: true },
    f: {},
  });
  const a = [mk(1, 10), mk(2, 10), mk(100, -20)];
  const b = [mk(1, 2), mk(100, 5)];
  const t = strategyTable([{ name: 'b', kept: b }, { name: 'a', kept: a }], 50);
  const lines = t.split('\n');
  assert.match(lines[1]!, /^ {2}a .*in: n {4}2 sim {3}10\.0%.*held-out: n {4}1 sim {2}-20\.0%/);
  assert.match(lines[2]!, /^ {2}b /);
});
