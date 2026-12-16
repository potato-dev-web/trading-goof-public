import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { parseConfig } from '../src/config/index.js';
import { curveBuy, curveSell, bondingProgressPct, spotPrice } from '../src/paper/curve.js';
import { LatencyModel, percentile } from '../src/latency/model.js';
import { TokenBucket } from '../src/rpc/limiter.js';
import { Notifier } from '../src/slack/notifier.js';
import { killFilters, sameSizePct } from '../src/filters/kill.js';
import { computeFeatures, score } from '../src/scoring/score.js';
import { evaluateExit, newPosition } from '../src/exits/engine.js';
import { simulateBuy } from '../src/paper/broker.js';

const cfg = parseConfig(fs.readFileSync('config.yaml', 'utf8'));
const R0 = { vSol: 30_000_000_000n, vToken: 1_073_000_000_000_000n };

describe('config', () => {
  it('loads and rejects bad', () => {
    expect(cfg.latency.floorEntryMs).toBe(3000);
    expect(() => parseConfig('mode: live')).toThrow(/invalid/);
  });
});

describe('curve', () => {
  it('buy then sell back loses only fees + impact', () => {
    const b = curveBuy(R0, 1_000_000_000n, 125);
    expect(b.tokensOut).toBeGreaterThan(0n);
    const s = curveSell(b.next, b.tokensOut, 125);
    expect(Number(s.solOut)).toBeLessThan(1e9);
    expect(Number(s.solOut)).toBeGreaterThan(0.95e9);
  });
  it('constant product holds (k never decreases)', () => {
    const b = curveBuy(R0, 5_000_000_000n, 125);
    expect(b.next.vSol * b.next.vToken).toBeGreaterThanOrEqual(R0.vSol * R0.vToken);
  });
  it('progress and spot', () => {
    expect(bondingProgressPct(793_100_000_000_000n, 793_100_000_000_000n)).toBe(0);
    expect(bondingProgressPct(0n, 793_100_000_000_000n)).toBe(100);
    expect(spotPrice(R0)).toBeCloseTo(2.796e-8, 10);
  });
});

describe('latency', () => {
  it('percentile math', () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 99)).toBe(10);
    expect(percentile([], 50)).toBeNaN();
  });
  it('defaults give ~6.9s and never below floor', () => {
    const m = new LatencyModel(cfg.latency);
    expect(m.entryDelayMs()).toBe(6900);
    const tiny = new LatencyModel({ ...cfg.latency, landMsWorst: 0, defaults: { feedMs: 1, decisionMs: 1, rttMs: 1 } });
    expect(tiny.entryDelayMs()).toBe(3000);
    expect(m.panicExitDelayMs()).toBeCloseTo(6900 * 1.5);
  });
  it('uses rolling p99 and drops old data', () => {
    let t = 0;
    const m = new LatencyModel(cfg.latency, () => t);
    m.record('feed', 5000);
    t = 25 * 3600_000;
    m.record('feed', 100);
    expect(m.p99('feed')).toBe(100);
  });
});

describe('limiter', () => {
  it('queues and never exceeds rate', async () => {
    let t = 0; const timers: [number, () => void][] = [];
    const b = new TokenBucket(8, () => t, (ms, cb) => { timers.push([t + ms, cb]); return 0 as any; });
    let done = 0;
    for (let i = 0; i < 50; i++) b.acquire().then(() => done++);
    await Promise.resolve();
    expect(done).toBeLessThanOrEqual(8);
    for (let step = 0; step < 200 && done < 50; step++) {
      timers.sort((a, c) => a[0] - c[0]);
      const nx = timers.shift(); if (!nx) break;
      t = nx[0]; nx[1](); await Promise.resolve();
    }
    expect(done).toBe(50);
    expect(t).toBeGreaterThanOrEqual(5000); // 50 calls at 8/s with 8 burst => >= ~5.2s
  });
});

describe('notifier', () => {
  it('rate-limits and batches', async () => {
    let t = 0; const sent: any[] = [];
    const n = new Notifier('http://x', 1000, () => t, async (b) => { sent.push(b); }, () => {});
    n.notify('info', 'a'); n.notify('info', 'b'); n.notify('warn', 'c');
    expect(sent.length).toBe(1);
  });
  it('no webhook = log only', () => {
    const logs: string[] = [];
    new Notifier('', 1000, Date.now, async () => { throw new Error('no'); }, (s) => logs.push(s)).notify('error', 'x');
    expect(logs.length).toBe(1);
  });
});

describe('kill filters', () => {
  const ok = { devPct: 1, top10Pct: 20, sniperPct: 5, maxSameFundingBuysInSlot: 1, devFundingHitsBlacklist: false, minutesTo85: 30, sameSizeBuyPct: 10 };
  it('passes clean token', () => expect(killFilters(ok, cfg.filters)).toEqual([]));
  it.each([
    [{ devPct: 6 }, 'dev'], [{ top10Pct: 31 }, 'top10'], [{ sniperPct: 16 }, 'snipers'],
    [{ maxSameFundingBuysInSlot: 4 }, 'bundle'], [{ devFundingHitsBlacklist: true }, 'blacklist'],
    [{ minutesTo85: 4 }, '85%'], [{ sameSizeBuyPct: 50 }, 'same-size'],
  ])('rejects %j', (patch, word) => {
    const r = killFilters({ ...ok, ...patch }, cfg.filters);
    expect(r.length).toBe(1); expect(r[0]).toContain(word);
  });
  it('same size pct', () => expect(sameSizePct([1, 1, 1, 2])).toBe(75));
});

describe('scoring', () => {
  const ev = Array.from({ length: 30 }, (_, i) => ({ ts: 1000 + i * 5000, side: (i % 5 === 0 ? 'sell' : 'buy') as 'buy' | 'sell', sol: 0.1 + (i % 3) * 0.05, trader: 'w' + (i % 12) }));
  it('is deterministic', () => {
    const f1 = computeFeatures(ev, 160_000, 5, new Set(['w1']), 0);
    const f2 = computeFeatures(ev, 160_000, 5, new Set(['w1']), 0);
    expect(f1).toEqual(f2);
    expect(score(f1, cfg.scoring.weights)).toBe(score(f2, cfg.scoring.weights));
    expect(f1.smartHits).toBe(1);
  });
});

describe('exits', () => {
  it('replays pump and dump', () => {
    const p = newPosition(1, 100, 100, 0);
    const out: string[] = [];
    const prices = [1.2, 2.0, 3.1, 5.2, 4.0, 3.0, 2.0];
    prices.forEach((px, i) => { const a = evaluateExit(p, { ts: (i + 1) * 1000, price: px }, cfg.exits); if (a) { p.tokens -= a.tokens; out.push(a.reason); } });
    expect(out[0]).toContain('take initial');
    expect(out).toContain('3x ladder');
    expect(out).toContain('5x ladder');
    expect(out).toContain('trailing stop');
  });
  it('hard stop and panic', () => {
    const p = newPosition(1, 100, 100, 0);
    expect(evaluateExit(p, { ts: 1, price: 0.49 }, cfg.exits)?.reason).toBe('hard stop');
    const q = newPosition(1, 100, 100, 0);
    const a = evaluateExit(q, { ts: 1, price: 1, devSold: true }, cfg.exits);
    expect(a?.panic).toBe(true);
  });
  it('time stop', () => {
    const p = newPosition(1, 100, 100, 0);
    expect(evaluateExit(p, { ts: 11 * 60_000, price: 1.0 }, cfg.exits)?.reason).toContain('time stop');
  });
});

describe('broker', () => {
  const base = { reservesAtFill: R0, spotAtDecision: spotPrice(R0) * 1e0, sizeSol: 0.1, feeBps: 125, slippageCapPct: 25, costsSol: 0.0011, failRate: 0.15, landMs: 4000, baseDelayMs: 6900 };
  it('fills when no fail', () => {
    const r = simulateBuy({ ...base, roll: () => 0.9 });
    expect(r.ok).toBe(true);
  });
  it('retry then miss', () => {
    const r = simulateBuy({ ...base, roll: () => 0.0 });
    expect(r).toEqual({ ok: false, reason: 'MISSED_FAIL', retried: true });
  });
  it('slippage cap miss', () => {
    const r = simulateBuy({ ...base, spotAtDecision: spotPrice(R0) / 2, roll: () => 0.9 });
    expect(r.ok).toBe(false);
  });
  it('retry adds landMs', () => {
    let n = 0;
    const r = simulateBuy({ ...base, roll: () => (n++ === 0 ? 0 : 0.9) });
    expect(r.ok && r.delayMs).toBe(10900);
  });
});

import { lagFromBlockTime, slotLagMs, polledTradeLagMs } from '../src/latency/measure.js';
describe('feed lag helpers', () => {
  it('blockTime lag', () => { expect(lagFromBlockTime(10_500, 10)).toBe(500); expect(lagFromBlockTime(9_000, 10)).toBe(0); });
  it('slot lag', () => { expect(slotLagMs(110, 100)).toBe(4000); expect(slotLagMs(100, 110)).toBe(0); });
  it('polled lag = snapshot gap + slot lag', () => { expect(polledTradeLagMs(1000, 4000, 105, 103)).toBe(3800); expect(polledTradeLagMs(undefined, 4000, 103, 103)).toBe(0); });
});

import { parsePln, SolPln } from '../src/price/fx.js';
describe('PLN rate for Slack', () => {
  it('parses the answer and formats amounts', () => {
    expect(parsePln({ solana: { pln: 245.5 } })).toBe(245.5); expect(parsePln({})).toBeNull(); expect(parsePln({ solana: { pln: 'x' } })).toBeNull();
    const f = new SolPln(async () => new Response(JSON.stringify({ solana: { pln: 200 } })));
    expect(f.pln(0.1)).toBe('');                      // no rate yet: nothing shown
    f.rate = 200; expect(f.pln(0.1)).toBe(' (+20 zł)'); expect(f.pln(-0.0315)).toBe(' (-6.3 zł)');
  });
});
