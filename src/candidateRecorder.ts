import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { log } from './logger.js';
import type { Tick } from './dumpWatch.js';
import { burstScore, momentumScore, liqAboveMc, isPumpCoin, nonPumpOk, fetchDexExtras, type MarketCoin, type MomentumCfg } from './momentum.js';

/**
 * Candidate recorder (momentum paper bot, log/record only, never trades).
 *
 * Every poll it looks at ALL coins the strategy saw and records the ones that would qualify under RELAXED
 * rules (burst without the age floor, main with the market-cap floor at $15K), whether the real rules
 * took them or not. Each recorded coin then gets its price, liquidity and 5 min buy / sell counts read
 * every `everySeconds` for `trackMinutes` (one batched DexScreener request per 30 coins; no RPC, no
 * GeckoTerminal). Purpose: test entry filters (e.g. against young-burst rugs) on coins the bot SKIPPED,
 * not only on the ones it bought. Report: `npm run candreport`.
 *
 * Volume rank (added 2026-11-29): every stored coin JSON also carries `volRank` (1 = highest 1 h volume
 * among all coins of that poll) and `pollCoins`. The top `VOL_TOP_N` coins by 1 h volume are recorded as
 * kind 'vol' even when no relaxed rule takes them, so "buy the #1 coin by volume" can be tested too.
 * `observe()` defers its work with setImmediate, so the poll's own scoring and buys never wait for it.
 *
 * Free indicators (added 2026-11-30, record only): the coin JSON also carries DexScreener's socials / websites /
 * boosts / image flag and 1 h + 6 h buy / sell counts (GeckoTerminal-sourced coins get them a few seconds later,
 * `xLate: 1`), and `grads1h` = pump.fun graduations in the last hour (null in the first hour after a restart).
 *
 * Tables (own sqlite file, default data/candidates.db):
 *   cand(id, mint, symbol, kind, ts, price_sol, score, why, real_reject, flags, f)   f = MarketCoin JSON
 *   cand_path(cand_id, ts, price_sol, liq_usd, buys_m5, sells_m5)
 */
export interface RecorderCfg {
  enabled: boolean;
  trackMinutes: number;
  everySeconds: number;
  maxTracked: number;
  dbFile: string;
}

/** Market-cap floor of the relaxed main rules (the floor the book used before 2026-11-25). */
export const RELAXED_MC_FROM = 15_000;

/** The top N coins by 1 h volume in each poll are recorded as kind 'vol' (when not already a candidate). */
export const VOL_TOP_N = 3;

/** 1-based rank of each coin by 1 h volume (highest first) among the coins with a price. */
export function volumeRanks(coins: MarketCoin[]): Map<string, number> {
  const ranked = coins.filter((c) => c.priceSol > 0 && Number.isFinite(c.volH1)).sort((a, b) => b.volH1 - a.volH1);
  const m = new Map<string, number>();
  ranked.forEach((c, i) => {
    if (!m.has(c.mint)) m.set(c.mint, i + 1);
  });
  return m;
}

export interface Candidate {
  kind: 'burst' | 'main' | 'vol';
  score: number;
  why: string;
  /** Why the REAL rules would not take it (score level only; later checks like the rug check are not known here). Null = real rules pass. */
  realReject: string | null;
  /** Pre-filters the strategy applies before scoring: liq>mc rug template, non-pump under the floors. */
  flags: string[];
}

/** Would this coin be a candidate under the relaxed rules? Burst is checked first (one row per coin and poll). */
export function relaxedCandidate(coin: MarketCoin, c: MomentumCfg): Candidate | null {
  const flags: string[] = [];
  if (liqAboveMc(coin, c.liqAboveMcUnderUsd)) flags.push('liq>mc');
  if (c.pumpOnly && !isPumpCoin(coin) && !nonPumpOk(coin, c.nonPump)) flags.push('nonpump');
  const pre = flags.length ? `pre-filter: ${flags.join(', ')}` : null;
  if (c.burst.enabled) {
    const relaxed = burstScore(coin, { ...c.burst, minAgeMinutes: 0 });
    if (!relaxed.reject && relaxed.score >= c.burst.minScore) {
      const real = burstScore(coin, c.burst);
      return { kind: 'burst', score: relaxed.score, why: relaxed.why, realReject: pre ?? real.reject, flags };
    }
  }
  const relaxed = momentumScore(coin, { ...c, minMarketCapUsd: Math.min(c.minMarketCapUsd, RELAXED_MC_FROM) });
  if (!relaxed.reject && relaxed.score >= c.minScore) {
    const real = momentumScore(coin, c);
    return { kind: 'main', score: relaxed.score, why: relaxed.why, realReject: pre ?? real.reject ?? (real.score < c.minScore ? `score ${real.score} < ${c.minScore}` : null), flags };
  }
  return null;
}

/** A top-volume coin that no relaxed rule takes: recorded as kind 'vol' with what the real main rules say. */
export function volumeCandidate(coin: MarketCoin, rank: number, c: MomentumCfg): Candidate {
  const flags: string[] = [];
  if (liqAboveMc(coin, c.liqAboveMcUnderUsd)) flags.push('liq>mc');
  if (c.pumpOnly && !isPumpCoin(coin) && !nonPumpOk(coin, c.nonPump)) flags.push('nonpump');
  const real = momentumScore(coin, c);
  const reject = flags.length ? `pre-filter: ${flags.join(', ')}` : (real.reject ?? (real.score < c.minScore ? `score ${real.score} < ${c.minScore}` : null));
  return { kind: 'vol', score: real.score, why: `volume rank ${rank}${real.why ? '; ' + real.why : ''}`, realReject: reject, flags };
}

interface Tracked {
  id: number;
  mint: string;
  until: number;
}

export interface RecorderDeps {
  quotes: (mints: string[]) => Promise<Map<string, Tick>>;
  /** Graduations in the last 60 min (market heat), null when unknown. Stored as `grads1h`. */
  grads1h?: () => number | null;
  /** DexScreener extras for coins that came without them (GeckoTerminal). startRecorder defaults it to fetchDexExtras; absent = no enrichment. */
  extras?: (mints: string[]) => Promise<Map<string, Partial<MarketCoin>>>;
  now?: () => number;
}

export class CandidateRecorder {
  private db: DatabaseSync;
  private tracked = new Map<string, Tracked>();
  private now: () => number;
  private ticking = false;
  private stats = { recorded: 0, samples: 0, missed: 0, full: 0 };

  constructor(
    private cfg: RecorderCfg,
    private momentum: MomentumCfg,
    private d: RecorderDeps,
  ) {
    this.now = d.now ?? Date.now;
    if (cfg.dbFile !== ':memory:') fs.mkdirSync(path.dirname(cfg.dbFile), { recursive: true });
    this.db = new DatabaseSync(cfg.dbFile);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS cand (
        id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT NOT NULL, symbol TEXT, kind TEXT NOT NULL, ts INTEGER NOT NULL,
        price_sol REAL NOT NULL, score INTEGER, why TEXT, real_reject TEXT, flags TEXT, f TEXT
      );
      CREATE INDEX IF NOT EXISTS cand_mint_ts ON cand (mint, ts);
      CREATE TABLE IF NOT EXISTS cand_path (
        cand_id INTEGER NOT NULL, ts INTEGER NOT NULL, price_sol REAL, liq_usd REAL, buys_m5 INTEGER, sells_m5 INTEGER
      );
      CREATE INDEX IF NOT EXISTS cand_path_id_ts ON cand_path (cand_id, ts);
    `);
    // Resume tracking after a restart: candidates still inside their window keep getting samples.
    const since = this.now() - cfg.trackMinutes * 60_000;
    const rows = this.db.prepare('SELECT id, mint, ts FROM cand WHERE ts >= ? ORDER BY ts').all(since) as { id: number; mint: string; ts: number }[];
    for (const r of rows) this.tracked.set(r.mint, { id: r.id, mint: r.mint, until: r.ts + cfg.trackMinutes * 60_000 });
  }

  size() {
    return this.tracked.size;
  }

  /** Call once per poll with every coin the strategy saw (before its own pre-filters). Runs on the next turn of the event loop. */
  observe(coins: MarketCoin[]) {
    setImmediate(() => {
      try {
        void this.observeNow(coins).catch((e) => log.warn('recorder extras failed:', e instanceof Error ? e.message : e));
      } catch (e) {
        log.warn('recorder observe failed:', e instanceof Error ? e.message : e);
      }
    });
  }

  /**
   * observe() without the deferral (tests). Returns the enrichment of the rows just stored that came without
   * DexScreener extras (one free request per 30 coins; the poll never waits for it).
   */
  observeNow(coins: MarketCoin[]): Promise<void> {
    const t = this.now();
    const ranks = volumeRanks(coins);
    let grads1h: number | null = null;
    try {
      grads1h = this.d.grads1h?.() ?? null;
    } catch {
      /* unknown */
    }
    const bare: { id: number; mint: string; f: Record<string, unknown> }[] = [];
    const ins = this.db.prepare(
      'INSERT INTO cand (mint, symbol, kind, ts, price_sol, score, why, real_reject, flags, f) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const coin of coins) {
      if (this.tracked.has(coin.mint) || !(coin.priceSol > 0)) continue;
      const rank = ranks.get(coin.mint);
      const cand = relaxedCandidate(coin, this.momentum) ?? (rank != null && rank <= VOL_TOP_N ? volumeCandidate(coin, rank, this.momentum) : null);
      if (!cand) continue;
      if (this.tracked.size >= this.cfg.maxTracked) {
        this.stats.full++;
        continue;
      }
      const f = { ...coin, volRank: rank ?? null, pollCoins: ranks.size, grads1h };
      const r = ins.run(coin.mint, coin.symbol, cand.kind, t, coin.priceSol, cand.score, cand.why, cand.realReject, cand.flags.join(',') || null, JSON.stringify(f));
      const id = Number(r.lastInsertRowid);
      this.tracked.set(coin.mint, { id, mint: coin.mint, until: t + this.cfg.trackMinutes * 60_000 });
      this.stats.recorded++;
      if (coin.socials === undefined) bare.push({ id, mint: coin.mint, f });
    }
    return bare.length && this.d.extras ? this.enrich(bare, this.d.extras) : Promise.resolve();
  }

  /** Add DexScreener extras to rows stored without them (`xLate: 1` marks extras read a few seconds after the poll). */
  private async enrich(rows: { id: number; mint: string; f: Record<string, unknown> }[], get: NonNullable<RecorderDeps['extras']>) {
    const x = await get(rows.map((r) => r.mint)).catch(() => new Map<string, Partial<MarketCoin>>());
    const upd = this.db.prepare('UPDATE cand SET f = ? WHERE id = ?');
    for (const r of rows) {
      const e = x.get(r.mint);
      if (e) upd.run(JSON.stringify({ ...r.f, ...e, xLate: 1 }), r.id);
    }
  }

  /** Read the price path of every tracked candidate once (call every `everySeconds`), drop finished ones. */
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const t = this.now();
      for (const [m, x] of this.tracked) if (t > x.until) this.tracked.delete(m);
      const list = [...this.tracked.values()];
      if (!list.length) return;
      const q = await this.d.quotes(list.map((x) => x.mint)).catch(() => new Map<string, Tick>());
      const ins = this.db.prepare('INSERT INTO cand_path (cand_id, ts, price_sol, liq_usd, buys_m5, sells_m5) VALUES (?, ?, ?, ?, ?, ?)');
      for (const x of list) {
        const k = q.get(x.mint);
        if (!k) {
          // No pair at all (pulled pool / delisted): a row with no price, so a rug shows as a gap, not as silence.
          ins.run(x.id, t, null, null, null, null);
          this.stats.missed++;
          continue;
        }
        ins.run(x.id, k.t || t, k.price, k.liqUsd ?? null, k.buys, k.sells);
        this.stats.samples++;
      }
    } finally {
      this.ticking = false;
    }
  }

  /** One status line (call every 10 min) and reset the counters. */
  statusLine(): string {
    const s = this.stats;
    this.stats = { recorded: 0, samples: 0, missed: 0, full: 0 };
    return `recorder 10m: +${s.recorded} candidates, ${this.tracked.size} tracked, ${s.samples} samples, ${s.missed} without a pair` + (s.full ? `, ${s.full} skipped (full)` : '');
  }

  close() {
    this.db.close();
  }
}

/** Build and start the recorder (timers unref'd). Returns null when off. */
export function startRecorder(cfg: RecorderCfg, momentum: MomentumCfg, d: RecorderDeps): CandidateRecorder | null {
  if (!cfg.enabled) return null;
  const rec = new CandidateRecorder(cfg, momentum, { ...d, extras: d.extras ?? fetchDexExtras });
  setInterval(() => void rec.tick().catch((e) => log.warn('recorder tick failed:', e instanceof Error ? e.message : e)), cfg.everySeconds * 1000).unref();
  setInterval(() => log.info(rec.statusLine()), 600_000).unref();
  log.info(`recorder: ON (${cfg.dbFile}), track ${cfg.trackMinutes} min every ${cfg.everySeconds} s, max ${cfg.maxTracked}; resumed ${rec.size()}`);
  return rec;
}
