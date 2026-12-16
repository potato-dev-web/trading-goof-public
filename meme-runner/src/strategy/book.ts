import type { Config, PresetCfg } from '../config/index.js';
import { curveBuy, curveSell } from '../paper/curve.js';
import { simulateBuy } from '../paper/broker.js';
import { evaluateExit, newPosition, type Position } from '../exits/engine.js';
import { evaluatePreset, newPresetPos, tp1FractionFor, roundTripFeesPct, type PresetPos, type ExitCosts } from '../exits/preset.js';
import { stopDistance } from '../exits/swing.js';
import type { Bucket } from '../risk/score.js';

export type StrategyId = Config['strategies'][number];
export interface StrategyDef {
  id: StrategyId;
  exit: 'preset' | 'baseline';
  /** which preset a coin gets: by risk bucket, or Medium for everything */
  presetMode: 'bucket' | 'medium' | 'none';
  skipHighRisk: boolean;       // skip risk >= buckets.high
  zeroDelay: boolean;          // fills at the decision snapshot, no fail, no slippage cap
}
export const STRATEGY_DEFS: Record<StrategyId, StrategyDef> = {
  presets:        { id: 'presets',        exit: 'preset',   presetMode: 'bucket', skipHighRisk: true,  zeroDelay: false },
  baseline:       { id: 'baseline',       exit: 'baseline', presetMode: 'none',   skipHighRisk: false, zeroDelay: false },
  medium_for_all: { id: 'medium_for_all', exit: 'preset',   presetMode: 'medium', skipHighRisk: false, zeroDelay: false },
  zero_delay:     { id: 'zero_delay',     exit: 'preset',   presetMode: 'bucket', skipHighRisk: true,  zeroDelay: true },
};

/** What the book needs from a stored price snapshot. */
export interface Snap { mint: string; ts: number; vSol: bigint; vToken: bigint; complete: boolean; feeBps?: number; /* pool snapshots carry the pool fee tier; curve ones use curve.feeBpsTotal */ }
/** A migrated coin keeps running on the pool feed. If no real price arrives for this long after the curve completed, the position is closed at the last price seen. */
export const MIGRATION_STALE_MS = 120_000;

/** Everything a decision depends on is IN this record, so live and replay cannot diverge. */
export interface Decision {
  id: number; mint: string; ts: number; snap: Snap;
  risk: number; bucket: Bucket; swingPct: number;            // swingPct as a fraction
  delays: { entry: number; exit: number; panic: number };
  bufferPct: number;                                         // exit slippage buffer (fraction, already clamped)
}

export type BookEvent =
  | { type: 'reject'; strategy: StrategyId; mint: string; reason: string; d: Decision }
  | { type: 'missed'; strategy: StrategyId; mint: string; reason: string; d: Decision }
  | { type: 'enter'; strategy: StrategyId; mint: string; d: Decision; fillPrice: number; sizeSol: number; bucket: string; stopPrice: number | null; stopPct: number | null; plan: string; slippagePct: number }
  | { type: 'reset'; strategy: StrategyId; was: number; to: number; ts: number }
  | { type: 'leg'; strategy: StrategyId; mint: string; reason: string; sol: number; left: number; slip: number; panic: boolean; ts: number; win: boolean; pnl: number }
  | { type: 'closed'; strategy: StrategyId; mint: string; d: Decision; net: number; openTs: number; closeTs: number; reason: string; entryPrice: number; sizeSol: number; bucket: string; legs: string[] };

interface PendingSell { fillAt: number; decTs: number; raw: bigint; reason: string; panic: boolean; trigPx: number; }
interface OpenPos {
  d: Decision; bucket: string; sizeSol: number; entryPrice: number; openTs: number;
  rawLeft: bigint; initRaw?: bigint;                 // raw tokens not yet reserved for a sell
  pp?: PresetPos; bp?: Position;
  pending: PendingSell[]; hist: { ts: number; vSol: bigint; vToken: bigint; feeBps?: number }[];
  pnl: number; legs: string[]; lastReason: string; migQueued: boolean;
}
interface PendingBuy { d: Decision; fillAt: number; sizeSol: number; preset: PresetCfg | null; bucket: string; seed: number; }

export function mulberry32(a: number): () => number {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function hashSeed(s: string): number { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

const HIST_MAX = 4000;
const price = (vSol: bigint, vToken: bigint) => (Number(vSol) / 1e9) / (Number(vToken) / 1e6);
const bigReplacer = (_: string, v: unknown) => (typeof v === 'bigint' ? { __b: v.toString() } : v);
const bigReviver = (_: string, v: any) => (v && typeof v === 'object' && '__b' in v ? BigInt(v.__b) : v);

export class StrategyBook {
  readonly open = new Map<string, OpenPos>();
  private buys = new Map<string, PendingBuy>();
  /** free paper cash: buys take it at decision time, sells give it back */
  balance: number;
  constructor(readonly def: StrategyDef, private cfg: Config, private emit: (e: BookEvent) => void, private opts: { bareBreakEven?: boolean } = {}) { this.balance = cfg.paper.startBalanceSol; }

  private exitCosts(bufferPct: number): ExitCosts {
    const f = this.cfg.curve.feeBpsTotal / 1e4;
    return { buyFeePct: f, sellFeePct: f, exitCostsSol: this.cfg.paper.priorityFeeSol + this.cfg.paper.tipEntrySol, bufferPct };
  }
  /** Costs used for the break-even stop only. Shadow test: "bare" = stop at the raw entry price, no fees, no buffer. */
  private beCosts(bufferPct: number): ExitCosts {
    return this.opts.bareBreakEven ? { buyFeePct: 0, sellFeePct: 0, exitCostsSol: 0, bufferPct: 0 } : this.exitCosts(bufferPct);
  }
  private entryCosts() { return this.cfg.paper.priorityFeeSol + this.cfg.paper.tipEntrySol; }
  private exposure(): number {
    let s = 0; for (const o of this.open.values()) s += o.sizeSol; for (const b of this.buys.values()) s += b.sizeSol; return s;
  }
  count() { return this.open.size + this.buys.size; }
  busy(mint: string) { return this.open.has(mint) || this.buys.has(mint); }

  /** New entry decision, same for every strategy. Applies the strategy's own skip / size / cap rules. */
  decide(d: Decision) {
    const id = this.def.id; const c = this.cfg;
    if (this.open.has(d.mint) || this.buys.has(d.mint)) return;
    if (this.def.skipHighRisk && d.bucket === 'skip') { this.emit({ type: 'reject', strategy: id, mint: d.mint, reason: 'REJECTED: risk_too_high', d }); return; }
    let preset: PresetCfg | null = null; let bucket = 'flat'; let sizeSol = c.paper.sizeSol;
    if (this.def.presetMode === 'bucket') { bucket = d.bucket === 'skip' ? 'high' : d.bucket; preset = c.presets[bucket as 'low' | 'medium' | 'high']; sizeSol = c.paper.sizeSol * preset.sizeMult; }
    else if (this.def.presetMode === 'medium') { bucket = 'medium'; preset = c.presets.medium; sizeSol = c.paper.sizeSol * preset.sizeMult; }
    if (this.count() >= c.scoring.maxOpenPositions) { this.emit({ type: 'reject', strategy: id, mint: d.mint, reason: 'REJECTED: max_open', d }); return; }
    if (this.exposure() + sizeSol > c.exposure.maxSol + 1e-9) { this.emit({ type: 'reject', strategy: id, mint: d.mint, reason: 'REJECTED: exposure_cap', d }); return; }
    if (this.balance < sizeSol - 1e-9) {
      this.maybeReset(d.ts);
      if (this.balance < sizeSol - 1e-9) { this.emit({ type: 'reject', strategy: id, mint: d.mint, reason: 'REJECTED: no_balance', d }); return; }
    }
    this.balance -= sizeSol;
    const pb: PendingBuy = { d, fillAt: this.def.zeroDelay ? d.ts : d.ts + d.delays.entry, sizeSol, preset, bucket, seed: hashSeed(`${id}|${d.id}|${d.mint}`) };
    this.buys.set(d.mint, pb);
    if (this.def.zeroDelay) this.fillBuy(pb, d.snap);
  }

  /** Smallest buy any preset could make. */
  private minTrade(): number {
    const c = this.cfg; if (this.def.presetMode === 'none') return c.paper.sizeSol;
    const m = this.def.presetMode === 'medium' ? [c.presets.medium.sizeMult] : [c.presets.low.sizeMult, c.presets.medium.sizeMult, c.presets.high.sizeMult];
    return c.paper.sizeSol * Math.min(...m);
  }
  /** Nothing open or pending and too little cash for the smallest possible trade: paper wallet starts over. */
  private maybeReset(ts: number) {
    if (this.open.size || this.buys.size || this.balance >= this.minTrade() - 1e-9) return;
    const was = this.balance; this.balance = this.cfg.paper.startBalanceSol;
    this.emit({ type: 'reset', strategy: this.def.id, was, to: this.balance, ts });
  }

  private fillBuy(pb: PendingBuy, snap: Snap) {
    this.buys.delete(pb.d.mint);
    const c = this.cfg; const d = pb.d; const costs = this.entryCosts();
    let tokensRaw: bigint; let avg: number; let slipPct = 0;
    if (this.def.zeroDelay) {
      const r = curveBuy({ vSol: snap.vSol, vToken: snap.vToken }, BigInt(Math.round((pb.sizeSol - costs) * 1e9)), c.curve.feeBpsTotal);
      tokensRaw = r.tokensOut; avg = (Number(BigInt(Math.round((pb.sizeSol - costs) * 1e9))) / 1e9) / (Number(tokensRaw) / 1e6);
    } else {
      const r = simulateBuy({ reservesAtFill: { vSol: snap.vSol, vToken: snap.vToken }, spotAtDecision: price(d.snap.vSol, d.snap.vToken), sizeSol: pb.sizeSol,
        feeBps: c.curve.feeBpsTotal, slippageCapPct: c.paper.slippageEntryPct, costsSol: costs, failRate: c.latency.failRate, landMs: c.latency.landMsWorst,
        baseDelayMs: d.delays.entry, roll: mulberry32(pb.seed) });
      if (!r.ok) { this.balance += pb.sizeSol; this.emit({ type: 'missed', strategy: this.def.id, mint: d.mint, reason: r.reason, d }); return; }
      tokensRaw = r.tokens; avg = r.avgPrice; slipPct = r.slippagePct;
    }
    if (tokensRaw <= 0n) { this.balance += pb.sizeSol; return; }
    const tokens = Number(tokensRaw) / 1e6;
    const o: OpenPos = { d, bucket: pb.bucket, sizeSol: pb.sizeSol, entryPrice: avg, openTs: snap.ts, rawLeft: tokensRaw, initRaw: tokensRaw, pending: [],
      hist: [{ ts: snap.ts, vSol: snap.vSol, vToken: snap.vToken, feeBps: snap.feeBps }], pnl: 0, legs: [], lastReason: '', migQueued: false };
    let stopPrice: number | null = null, stopPct: number | null = null, plan = 'old fixed ladder';
    if (this.def.exit === 'preset' && pb.preset) {
      const pr = pb.preset;
      const dist = stopDistance(d.swingPct, pr.stopK, pr.stopMinPct, pr.stopMaxPct);
      const fees = roundTripFeesPct(this.exitCosts(d.bufferPct), costs, pb.sizeSol);
      o.pp = newPresetPos(pr, avg, tokens, pb.sizeSol, snap.ts, dist, tp1FractionFor(pr, fees));
      stopPrice = o.pp.stopPrice; stopPct = dist * 100;
      plan = `${(o.pp.tp1Fraction * 100).toFixed(0)}% @${pr.tp1X}x -> ${pr.tp2Pct}% @${pr.tp2X}x -> ${pr.tp3Pct}% @${pr.tp3X}x -> trail ${pr.trailPct}%`;
    } else o.bp = newPosition(avg, tokens, pb.sizeSol, snap.ts);
    this.open.set(d.mint, o);
    this.emit({ type: 'enter', strategy: this.def.id, mint: d.mint, d, fillPrice: avg, sizeSol: pb.sizeSol, bucket: pb.bucket, stopPrice, stopPct, plan, slippagePct: slipPct });
  }

  /** Feed every stored snapshot of a watched mint, in order. */
  onSnapshot(s: Snap) {
    const pb = this.buys.get(s.mint);
    // When a curve completes, pump.fun zeroes its reserves. Such a snapshot has NO price: it must never be used to fill or price anything.
    const valid = s.vSol > 0n && s.vToken > 0n;
    if (pb && valid && s.ts >= pb.fillAt) this.fillBuy(pb, s);
    const o = this.open.get(s.mint);
    if (!o) return;
    if (!valid) {
      // curve completed and zeroed: the pool feed (PoolPoller) carries the price from here. Only if it stays silent do we close at the last real price.
      const last = o.hist[o.hist.length - 1]; const held = o.pp ? o.pp.tokens : o.bp!.tokens;
      if (s.complete && !o.migQueued && held > 1e-6 && last && s.ts - last.ts >= MIGRATION_STALE_MS) {
        o.migQueued = true; this.queueSell(o, held, 'migrated, no pool price: closed at last price', true, s, price(last.vSol, last.vToken));
      }
      this.fillSells(o, s);
      return;
    }
    o.hist.push({ ts: s.ts, vSol: s.vSol, vToken: s.vToken, feeBps: s.feeBps }); if (o.hist.length > HIST_MAX) o.hist.shift();
    this.fillSells(o, s);
    if (!this.open.has(s.mint)) return;
    const px = price(s.vSol, s.vToken);
    const tokens = o.pp ? o.pp.tokens : o.bp!.tokens;
    if (tokens > 1e-6) {
      const a = o.pp ? evaluatePreset(o.pp, { ts: s.ts, price: px }, this.beCosts(o.d.bufferPct), this.cfg.exits)
                     : evaluateExit(o.bp!, { ts: s.ts, price: px }, this.cfg.exits);
      if (a) this.queueSell(o, a.tokens, a.reason, a.panic, s, px);
    }
    this.fillSells(o, s);
  }

  private queueSell(o: OpenPos, tokenCount: number, reason: string, panic: boolean, s: Snap, trigPx: number) {
    const held = o.pp ? o.pp.tokens : o.bp!.tokens;
    const all = tokenCount >= held - 1e-9;
    let raw = all ? o.rawLeft : BigInt(Math.floor(tokenCount * 1e6));
    if (raw > o.rawLeft) raw = o.rawLeft;
    if (raw <= 0n) return;
    o.rawLeft -= raw;
    if (o.pp) o.pp.tokens -= tokenCount; else o.bp!.tokens -= tokenCount;   // reserve now so a second tick cannot sell them twice
    if (all) { if (o.pp) o.pp.tokens = 0; else o.bp!.tokens = 0; }
    const delay = this.def.zeroDelay ? 0 : panic ? o.d.delays.panic : o.d.delays.exit;
    o.pending.push({ fillAt: s.ts + delay, decTs: s.ts, raw, reason, panic, trigPx });
  }

  private fillSells(o: OpenPos, s: Snap) {
    const c = this.cfg;
    const due = o.pending.filter((p) => s.ts >= p.fillAt);
    if (!due.length) return;
    o.pending = o.pending.filter((p) => s.ts < p.fillAt);
    for (const p of due) {
      // real fill = WORST proceeds seen between the decision and the fill (a fast dump does not wait for us)
      let worst = Infinity, worstGross = 0;
      for (const h of o.hist) {
        if (h.ts < p.decTs || h.ts > s.ts) continue;
        const r = curveSell({ vSol: h.vSol, vToken: h.vToken }, p.raw, h.feeBps ?? c.curve.feeBpsTotal);
        const out = Number(r.solOut); if (out < worst) { worst = out; worstGross = Number(r.solOut + r.fee); }
      }
      if (!isFinite(worst)) { const lh = o.hist[o.hist.length - 1] ?? { vSol: s.vSol, vToken: s.vToken }; const r = curveSell({ vSol: lh.vSol, vToken: lh.vToken }, p.raw, (lh as { feeBps?: number }).feeBps ?? c.curve.feeBpsTotal); worst = Number(r.solOut); worstGross = Number(r.solOut + r.fee); }
      const costs = c.paper.priorityFeeSol + (p.panic ? c.paper.tipPanicSol : c.paper.tipEntrySol);
      const sol = worst / 1e9 - costs;
      this.balance += sol; o.pnl += sol; o.lastReason = p.reason; o.legs.push(p.reason);
      const fillPx = worstGross / 1e9 / (Number(p.raw) / 1e6);
      const slip = Math.max(0, 1 - fillPx / p.trigPx);
      const left = o.pp ? o.pp.tokens : o.bp!.tokens;
      const basis = o.initRaw ? o.sizeSol * Number(p.raw) / Number(o.initRaw) : 0;   // cost of the part just sold
      this.emit({ type: 'leg', strategy: this.def.id, mint: s.mint, reason: p.reason, sol, left, slip, panic: p.panic, ts: s.ts, win: sol > basis, pnl: sol - basis });
    }
    const left = o.pp ? o.pp.tokens : o.bp!.tokens;
    if (left <= 1e-6 && o.pending.length === 0) {
      this.open.delete(s.mint);
      this.emit({ type: 'closed', strategy: this.def.id, mint: s.mint, d: o.d, net: o.pnl - o.sizeSol, openTs: o.openTs, closeTs: s.ts, reason: o.lastReason,
        entryPrice: o.entryPrice, sizeSol: o.sizeSol, bucket: o.bucket, legs: o.legs });
    }
  }

  /** Persist across restarts. Pending buys are dropped (they are just orders in flight). */
  save(): string { return JSON.stringify({ open: [...this.open.entries()], balance: this.balance }, bigReplacer); }
  restore(json: string) {
    const v = JSON.parse(json, bigReviver);
    const entries = Array.isArray(v) ? v : v.open;
    for (const [m, o] of entries) this.open.set(m, o);
    if (!Array.isArray(v) && Number.isFinite(v.balance)) this.balance = v.balance;
    else for (const [, o] of entries) this.balance -= o.sizeSol;   // old state: money in open positions is not free
  }
}
