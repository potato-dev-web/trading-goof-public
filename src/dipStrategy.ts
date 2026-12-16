import type { DipbuyConfig } from './config.js';
import { dipExit } from './dipExits.js';
import type { DipStore } from './dipStore.js';
import { evalEntry, insiderReject, scoreEntry, universeReject, type Candle, type EntryFeatures, type PairSnap } from './dipbuy.js';
import { log, short } from './logger.js';
import { holderDump, type HolderSnap } from './momentum.js';
import type { ExitProfile, ProfileDecision } from './monitor.js';
import { rugReasons, type RugRules } from './rugCheck.js';
import type { TargetSwap, Position } from './types.js';
import type { Quote } from './pricing.js';

/** The pseudo wallet that opens dip-buy positions (tells the book which pseudo-source a position has). */
export const DIPBUY_WALLET = 'dipbuy';

export interface DipDeps {
  cfg: DipbuyConfig;
  store: DipStore;
  feed: {
    pairsFor(mints: string[]): Promise<Map<string, PairSnap>>;
    ohlcv(pair: string, kind: '5m' | '1m'): Promise<Candle[] | null>;
  };
  /** Mints from the shared discovery feeds (already cheap-filtered), and when a coin graduated if a feed knows. */
  discover: () => Promise<{ mint: string; gradMs?: number }[]>;
  /** Chain check at watchlist entry: a pump.fun launch that completed its curve, not Mayhem. Null = unreadable. */
  verify: (mint: string) => Promise<{ creator: string | null; complete: boolean; mayhem: boolean } | null>;
  /** Holder snapshot (creator and top wallets, percent of supply). 4 RPC calls. */
  holders: (mint: string, creator: string | null) => Promise<HolderSnap | null>;
  devBlocked?: (mint: string) => Promise<string | null>;
  /** Mints with an open position, and the count of open dip-buy positions. */
  held: () => Set<string>;
  onCooldown: (mint: string) => boolean;
  /** Queue the buy through the book (risk.ts and all). */
  buy: (swap: TargetSwap, signalId: number) => void;
  exit: (mint: string, reason: string) => void;
  onDevDump?: (mint: string, creator: string, reason: string) => void;
  /** SOL prices for forward returns. */
  prices: (mints: string[]) => Promise<Map<string, number | null>>;
  /** RPC calls made so far (RpcStats.httpCalls), to log what one signal cost. */
  rpcCalls: () => number;
  /** Rug-check rules (block mode). Null = no rug check. */
  rug: RugRules | null;
  entriesEnabled?: () => boolean;
  positions: () => Position[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Counts of what the strategy saw, for the run summary. */
export interface DipStats {
  discovered: number;
  universeRejects: Map<string, number>;
  verifyRejects: number;
  evaluations: number;
  entryRejects: Map<string, number>;
  signals: number;
  signalRejects: Map<string, number>;
  bought: number;
  snapshots: number;
}

const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
const cat = (s: string) => s.replace(/[\d.,]+/g, '#').slice(0, 70);

export class DipStrategy {
  stats: DipStats = {
    discovered: 0, universeRejects: new Map(), verifyRejects: 0, evaluations: 0,
    entryRejects: new Map(), signals: 0, signalRejects: new Map(), bought: 0, snapshots: 0,
  };
  private misses = new Map<string, number>();
  private verifyFailedAt = new Map<string, number>();
  private pendingSignal = new Map<string, number>(); // swap signature -> signal id
  private base = new Map<string, HolderSnap>();
  private busy = { discover: false, watch: false, holders: false, forward: false };

  constructor(private d: DipDeps) {}

  private now() {
    return this.d.now ? this.d.now() : Date.now();
  }
  private sleep(ms: number) {
    return this.d.sleep ? this.d.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms));
  }
  private enabled() {
    return !this.d.entriesEnabled || this.d.entriesEnabled();
  }

  /** Read the shared feeds and add coins that pass the universe filter and the chain check to the watchlist. */
  async discoverTick(): Promise<void> {
    if (this.busy.discover) return;
    this.busy.discover = true;
    try {
      const c = this.d.cfg;
      const have = new Set(this.d.store.watchlist().map((w) => w.mint));
      const found = await this.d.discover();
      const fresh = found.filter((x) => !have.has(x.mint) && this.now() - (this.verifyFailedAt.get(x.mint) ?? 0) > 6 * 3_600_000);
      this.stats.discovered += fresh.length;
      if (!fresh.length || have.size >= c.maxWatchlist) return;
      const grad = new Map(fresh.map((x) => [x.mint, x.gradMs]));
      const pairs = await this.d.feed.pairsFor(fresh.map((x) => x.mint));
      let added = 0;
      for (const [mint, s] of pairs) {
        if (have.size + added >= c.maxWatchlist) break;
        const gradMs = [s.createdMs, grad.get(mint) ?? 0].filter((x) => x > 0).sort((a, b) => a - b)[0] ?? 0;
        if (!gradMs) {
          bump(this.stats.universeRejects, 'graduation time unknown');
          continue;
        }
        const why = universeReject(s, (this.now() - gradMs) / 60_000, c);
        if (why) {
          bump(this.stats.universeRejects, cat(why));
          continue;
        }
        const v = await this.d.verify(mint).catch(() => null);
        if (!v || !v.complete || !v.creator || v.mayhem) {
          this.stats.verifyRejects++;
          this.verifyFailedAt.set(mint, this.now());
          continue;
        }
        const blocked = await this.d.devBlocked?.(mint).catch(() => null);
        if (blocked) {
          this.verifyFailedAt.set(mint, this.now());
          bump(this.stats.universeRejects, 'dev blacklisted');
          continue;
        }
        this.d.store.addWatch({ mint, symbol: s.symbol, pair: s.pair, creator: v.creator, gradTs: gradMs }, this.now());
        added++;
        log.info(`dipbuy: watching ${short(mint)} ${s.symbol} (mc $${Math.round(s.mcUsd)}, liq $${Math.round(s.liqUsd)}, graduated ${Math.round((this.now() - gradMs) / 3_600_000)} h ago)`);
      }
      if (added) log.info(`dipbuy: +${added} on the watchlist (${have.size + added})`);
    } catch (e) {
      log.warn('dipbuy discover failed:', e instanceof Error ? e.message : e);
    } finally {
      this.busy.discover = false;
    }
  }

  /** Re-poll every watchlist coin (one batched call per 30), store samples, take holder baselines, evaluate shortlisted dips. */
  async watchTick(): Promise<void> {
    if (this.busy.watch) return;
    this.busy.watch = true;
    try {
      const c = this.d.cfg;
      const now = this.now();
      const wl = this.d.store.watchlist();
      if (!wl.length) return;
      const pairs = await this.d.feed.pairsFor(wl.map((w) => w.mint));
      const live: { w: (typeof wl)[number]; s: PairSnap }[] = [];
      for (const w of wl) {
        const s = pairs.get(w.mint);
        if (!s) {
          const n = (this.misses.get(w.mint) ?? 0) + 1;
          this.misses.set(w.mint, n);
          if (n >= 10) (this.d.store.removeWatch(w.mint), this.misses.delete(w.mint));
          continue;
        }
        this.misses.delete(w.mint);
        // Hysteresis: a coin leaves the watchlist only when it is clearly out (80% of the entry floors, or past the age ceiling).
        const loose = { ...c, minAgeSinceGradMin: 0, minMcUsd: c.minMcUsd * 0.8, minLiqUsd: c.minLiqUsd * 0.8, minVol24hUsd: c.minVol24hUsd * 0.5, minVol1hUsd: 0, minLiqPctOfMc: c.minLiqPctOfMc * 0.8 };
        const why = universeReject(s, (now - w.grad_ts) / 60_000, loose);
        if (why) {
          this.d.store.removeWatch(w.mint);
          log.info(`dipbuy: dropped ${short(w.mint)} ${w.symbol}: ${why}`);
          continue;
        }
        this.d.store.addSample(w.mint, { ts: now, priceUsd: s.priceUsd, priceSol: s.priceSol, liqUsd: s.liqUsd, mcUsd: s.mcUsd, buysM5: s.buysM5, sellsM5: s.sellsM5 });
        live.push({ w, s });
      }

      // Holder baselines, a couple per tick: a snapshot from before any future high is what the insider check compares with.
      let snaps = 0;
      for (const { w } of live.sort((a, b) => a.w.last_snapshot_ts - b.w.last_snapshot_ts)) {
        if (snaps >= 2 || now - w.last_snapshot_ts < c.snapshotEveryMin * 60_000) break;
        const h = await this.d.holders(w.mint, w.creator).catch(() => null);
        this.d.store.touchWatch(w.mint, 'last_snapshot_ts', now);
        if (h) {
          this.d.store.addHolderSnap(w.mint, now, JSON.stringify(h));
          this.stats.snapshots++;
        }
        snaps++;
      }

      // Shortlist: our own samples (or DexScreener's 1 h change) show a dip in range, and buyers are not behind.
      if (!this.enabled()) return;
      const held = this.d.held();
      const short3h = now - c.maxHighAgeMin * 60_000;
      const list = live
        .map(({ w, s }) => {
          const samples = this.d.store.samplesSince(w.mint, short3h);
          const hi = Math.max(s.priceSol, ...samples.map((x) => x.price_sol));
          return { w, s, proxy: hi > 0 ? ((hi - s.priceSol) / hi) * 100 : 0 };
        })
        .filter(({ w, s, proxy }) => {
          if (held.has(w.mint) || this.d.onCooldown(w.mint)) return false;
          if (now - w.last_ohlcv_ts < c.ohlcvCooldownSec * 1000) return false;
          if (s.buysM5 < s.sellsM5 || !(s.volM5 > 0)) return false;
          return proxy >= c.minDipPct * 0.7 || s.h1 <= -c.minDipPct * 0.5;
        })
        .sort((a, b) => b.proxy - a.proxy)
        .slice(0, 3);
      for (const { w, s } of list) await this.evaluate(w, s);
    } catch (e) {
      log.warn('dipbuy watch failed:', e instanceof Error ? e.message : e);
    } finally {
      this.busy.watch = false;
    }
  }

  /** Full evaluation of one shortlisted coin: OHLCV, rules A-D, then E, F and the confirmation poll. */
  private async evaluate(w: { mint: string; symbol: string; pair: string | null; creator: string | null }, s: PairSnap): Promise<void> {
    const c = this.d.cfg;
    const st = this.d.store;
    const pair = w.pair ?? s.pair;
    this.stats.evaluations++;
    st.touchWatch(w.mint, 'last_ohlcv_ts', this.now());
    const c5 = await this.d.feed.ohlcv(pair, '5m');
    if (!c5) return;
    const c1 = await this.d.feed.ohlcv(pair, '1m');
    if (!c1) return;
    const input = (snap: PairSnap, one: Candle[]) => ({
      now: this.now(), price: snap.priceSol, liqUsd: snap.liqUsd, buysM5: snap.buysM5, sellsM5: snap.sellsM5, volM5: snap.volM5,
      c5, c1: one, liq: st.samplesSince(w.mint, this.now() - 7 * 3_600_000).map((x) => ({ ts: x.ts, liqUsd: x.liq_usd })),
    });
    const ev = evalEntry(input(s, c1), c);
    if (!ev.ok) {
      bump(this.stats.entryRejects, `${ev.stage}: ${cat(ev.reason)}`);
      return;
    }
    const f = ev.f;
    if (st.hasSignalForDip(w.mint, f.highTs) || st.hasEntry(w.mint, f.highTs)) return; // one entry per dip event
    this.stats.signals++;
    const id = st.addSignal({
      ts: this.now(), mint: w.mint, symbol: w.symbol, status: 'candidate', reason: null, priceSol: s.priceSol, dipPct: f.dipPct,
      bouncePct: f.bouncePct, liqRetentionPct: f.liqRetentionPct, buyShare: f.buyShare, score: null, recentHighSol: f.recentHigh,
      localLowSol: f.localLow, highTs: f.highTs,
    });
    const drop = (reason: string, score: number | null = null) => {
      st.setSignalStatus(id, 'rejected', reason);
      if (score !== null) st.setSignalScore(id, score);
      bump(this.stats.signalRejects, cat(reason));
      log.info(`dipbuy: signal ${short(w.mint)} ${w.symbol} rejected: ${reason} (dip ${f.dipPct.toFixed(0)}%, bounce ${f.bouncePct.toFixed(1)}%)`);
    };
    // Cheap gates first, no RPC.
    if (this.d.held().has(w.mint)) return drop('already held');
    if (this.d.positions().length >= c.maxOpenPositions) return drop(`max ${c.maxOpenPositions} open positions`);
    if (this.d.onCooldown(w.mint)) return drop('coin on cooldown');

    // E. insiders: compare the creator's and the top holders' bags with the baseline taken before the high.
    const rpc0 = this.d.rpcCalls();
    const baseRow = st.holderSnapAtOrBefore(w.mint, f.highTs);
    if (!baseRow) return drop('no holder baseline from before the high');
    const nowSnap = await this.d.holders(w.mint, w.creator).catch(() => null);
    const rpcUsed = this.d.rpcCalls() - rpc0;
    log.info(`dipbuy: ${short(w.mint)} holder check used ${rpcUsed} RPC calls`);
    if (!nowSnap) return drop('holders unreadable');
    const insider = insiderReject(JSON.parse(baseRow.json) as HolderSnap, nowSnap, c);
    if (insider) return drop(insider);
    if (this.d.rug) {
      const why = rugReasons(
        { top10Pct: nowSnap.top.slice(0, 10).reduce((a, x) => a + x.pct, 0), top1Pct: nowSnap.top[0]?.pct ?? 0, creatorPct: nowSnap.creatorPct },
        this.d.rug,
      );
      if (why.length) return drop(`rug check: ${why.join('; ')}`);
    }

    // F. score, then one confirmation poll that must still pass A, C and D.
    const { score, why } = scoreEntry(f, true);
    if (score < c.minScore) return drop(`score ${score} below ${c.minScore} (${why})`, score);
    if (c.confirmWaitSec > 0) await this.sleep(c.confirmWaitSec * 1000);
    const again = (await this.d.feed.pairsFor([w.mint])).get(w.mint);
    const c1b = await this.d.feed.ohlcv(pair, '1m');
    if (!again || !c1b) return drop('confirmation poll unreadable');
    const ev2 = evalEntry(input(again, c1b), c);
    if (!ev2.ok) return drop(`confirmation failed: ${ev2.stage}: ${ev2.reason}`, score);
    if (ev2.f.highTs !== f.highTs) return drop('confirmation: the dip high changed', score);
    st.setSignalStatus(id, 'queued', why);
    st.setSignalScore(id, score);
    const now = this.now();
    const swap: TargetSwap = {
      signature: `signal:${DIPBUY_WALLET}:${w.mint}:${now}`,
      wallet: DIPBUY_WALLET,
      mint: w.mint,
      side: 'buy',
      solAmount: 1,
      tokenAmount: 0,
      preTokenBalance: 0,
      priceSol: again.priceSol,
      slot: 0,
      blockTime: Math.floor(now / 1000),
    };
    this.pendingSignal.set(swap.signature, id);
    log.info(
      `dipbuy: SIGNAL ${short(w.mint)} ${w.symbol} score ${score}: dip ${ev2.f.dipPct.toFixed(0)}% from the high, ${ev2.f.bouncePct.toFixed(1)}% above the low, ` +
        `liq kept ${ev2.f.liqRetentionPct.toFixed(0)}%, buys ${(ev2.f.buyShare * 100).toFixed(0)}% (${why})`,
    );
    this.d.buy(swap, id);
  }

  /** The book refused the buy (risk.ts said no, or the executor failed). */
  onRejected(swap: TargetSwap, reason: string): void {
    const id = this.pendingSignal.get(swap.signature);
    if (id === undefined) return;
    this.pendingSignal.delete(swap.signature);
    this.d.store.setSignalStatus(id, 'rejected', `risk: ${reason}`);
    bump(this.stats.signalRejects, cat(`risk: ${reason}`));
  }

  /** The buy filled: link the trade, remember the dip's levels for the exit profile, close the dip event. */
  onFilled(swap: TargetSwap, tradeId: number | null): void {
    const id = this.pendingSignal.get(swap.signature);
    if (id === undefined) return;
    this.pendingSignal.delete(swap.signature);
    const sig = this.d.store.getSignal(id);
    if (!sig) return;
    this.d.store.setSignalStatus(id, 'traded', null, tradeId);
    const pos = this.d.positions().find((p) => p.mint === swap.mint);
    this.d.store.openPosition({
      mint: swap.mint, signalId: id, recentHighSol: sig.recent_high_sol, localLowSol: sig.local_low_sol,
      entryPriceSol: pos?.entry_price_sol ?? swap.priceSol, ts: this.now(),
    });
    this.d.store.addEntry(swap.mint, this.d.store.getSignalHighTs(id), this.now());
    this.stats.bought++;
  }

  /** Fill the forward returns (+15/+30/+60/+120 min) of shadow signals that came due. */
  async forwardTick(): Promise<void> {
    if (this.busy.forward) return;
    this.busy.forward = true;
    try {
      const now = this.now();
      const due = this.d.store.dueForward(now).filter((x) => this.d.cfg.forwardMinutes.some((m) => x.due.includes(m)));
      if (!due.length) return;
      const prices = new Map<string, number | null>();
      const mints = [...new Set(due.map((x) => x.mint))];
      for (let i = 0; i < mints.length; i += 30) {
        for (const [m, v] of await this.d.prices(mints.slice(i, i + 30)).catch(() => new Map<string, number | null>())) prices.set(m, v);
      }
      for (const x of due) {
        const p = prices.get(x.mint);
        if (!p || !(x.price_sol > 0)) continue;
        for (const m of x.due) this.d.store.setForward(x.id, m, (p / x.price_sol - 1) * 100);
      }
    } catch (e) {
      log.warn('dipbuy forward returns failed:', e instanceof Error ? e.message : e);
    } finally {
      this.busy.forward = false;
    }
  }

  /** While we hold: sell everything when the creator or a top holder dumps its bag (same rule as momentum's holderWatch). */
  async watchHolders(): Promise<void> {
    const w = this.d.cfg.holderWatch;
    if (!w.enabled || this.busy.holders) return;
    this.busy.holders = true;
    try {
      const open = this.d.positions();
      for (const m of [...this.base.keys()]) if (!open.some((p) => p.mint === m)) this.base.delete(m);
      for (const pos of open) {
        const snap = await this.d.holders(pos.mint, this.d.store.watchlist().find((x) => x.mint === pos.mint)?.creator ?? null).catch(() => null);
        if (!snap) continue;
        const b = this.base.get(pos.mint);
        if (!b) {
          this.base.set(pos.mint, snap);
          continue;
        }
        const hit = holderDump(b, snap, w);
        if (!hit) continue;
        log.info(`dipbuy holder watch ${short(pos.mint)}: ${hit.reason}`);
        if (hit.dev && b.creator) this.d.onDevDump?.(pos.mint, b.creator, hit.reason);
        this.d.exit(pos.mint, `dip:holder-watch ${hit.reason}`);
      }
    } catch (e) {
      log.warn('dipbuy holder watch failed:', e instanceof Error ? e.message : e);
    } finally {
      this.busy.holders = false;
    }
  }

  summary(): string {
    const top = (m: Map<string, number>, n = 4) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${v}x ${k}`).join('; ') || 'none';
    const s = this.stats;
    return (
      `dipbuy: ${this.d.store.watchlist().length} on the watchlist, ${s.discovered} discovered, ${s.evaluations} evaluated, ${s.signals} signals ` +
      `(${s.bought} bought), ${s.snapshots} holder baselines | entry rejects: ${top(s.entryRejects)} | signal rejects: ${top(s.signalRejects)}`
    );
  }
}

/** Exit profile for dip-buy positions (see dipExits.ts), driven by PositionMonitor. */
export class DipExitProfile implements ExitProfile {
  constructor(private cfg: DipbuyConfig, private store: DipStore) {}

  evaluate(pos: Position, q: Quote, ctx: { pricePct: number; heldMin: number }): ProfileDecision | null {
    const row = this.store.getPosition(pos.mint);
    if (!row || !(pos.entry_price_sol && pos.entry_price_sol > 0)) return null;
    const price = q.priceSol;
    const tp1Done = pos.cost_sol <= pos.total_cost_sol * (1 - this.cfg.tp1SellFraction * 0.5);
    const peak = Math.max(row.peak_sol, price);
    const best = Math.max(row.best_pct, ctx.pricePct);
    if (peak !== row.peak_sol || best !== row.best_pct) this.store.updatePosition(pos.mint, peak, best);
    const d = dipExit(
      price,
      { entryPrice: pos.entry_price_sol, recentHigh: row.recent_high_sol, localLow: row.local_low_sol, peakSol: tp1Done ? peak : 0, bestPct: best, heldMin: ctx.heldMin, tp1Done },
      this.cfg,
    );
    if (!d) return null;
    return d.action === 'stop' ? d : { action: 'sell', fraction: d.fraction, reason: d.reason };
  }
}
