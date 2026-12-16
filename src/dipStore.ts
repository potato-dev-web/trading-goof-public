import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Dip-buy tables, in the dip-buy book's own sqlite file (a second connection next to Store's; WAL allows it).
 *   dip_watchlist       coins we poll (survives a restart)
 *   dip_price_samples   price / liquidity series per watchlist coin, pruned after 24 h
 *   dip_holder_snaps    holder baselines (JSON), pruned after 24 h
 *   dip_signals         shadow log: every dip that passed rules A-D, traded or not, with forward returns
 *   dip_entries         one row per (coin, dip event): at most one entry per dip
 *   dip_positions       per-position exit levels and trailing state
 */
export interface WatchRow {
  mint: string;
  symbol: string;
  pair: string | null;
  creator: string | null;
  grad_ts: number;
  added_ts: number;
  last_ohlcv_ts: number;
  last_snapshot_ts: number;
}

export interface SampleRow {
  ts: number;
  price_sol: number;
  liq_usd: number;
  mc_usd: number;
}

export interface SignalRow {
  id: number;
  ts: number;
  mint: string;
  symbol: string;
  status: string;
  reason: string | null;
  trade_id: number | null;
  price_sol: number;
  dip_pct: number;
  bounce_pct: number;
  liq_retention_pct: number | null;
  buy_share: number;
  score: number | null;
  recent_high_sol: number;
  local_low_sol: number;
  fwd_15: number | null;
  fwd_30: number | null;
  fwd_60: number | null;
  fwd_120: number | null;
}

export interface DipPositionRow {
  mint: string;
  signal_id: number | null;
  recent_high_sol: number;
  local_low_sol: number;
  peak_sol: number;
  best_pct: number;
  opened_ts: number;
}

const FWD = [15, 30, 60, 120] as const;

export class DipStore {
  private db: DatabaseSync;

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS dip_watchlist (
        mint TEXT PRIMARY KEY, symbol TEXT NOT NULL, pair TEXT, creator TEXT,
        grad_ts INTEGER NOT NULL, added_ts INTEGER NOT NULL,
        last_ohlcv_ts INTEGER NOT NULL DEFAULT 0, last_snapshot_ts INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS dip_price_samples (
        mint TEXT NOT NULL, ts INTEGER NOT NULL, priceUsd REAL, liqUsd REAL, mcUsd REAL, buysM5 INTEGER, sellsM5 INTEGER,
        priceSol REAL
      );
      CREATE INDEX IF NOT EXISTS dip_price_samples_mint_ts ON dip_price_samples (mint, ts);
      CREATE TABLE IF NOT EXISTS dip_holder_snaps (mint TEXT NOT NULL, ts INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS dip_holder_snaps_mint_ts ON dip_holder_snaps (mint, ts);
      CREATE TABLE IF NOT EXISTS dip_signals (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, mint TEXT NOT NULL, symbol TEXT NOT NULL,
        status TEXT NOT NULL, reason TEXT, trade_id INTEGER, price_sol REAL NOT NULL,
        dip_pct REAL NOT NULL, bounce_pct REAL NOT NULL, liq_retention_pct REAL, buy_share REAL NOT NULL, score REAL,
        recent_high_sol REAL NOT NULL, local_low_sol REAL NOT NULL, high_ts INTEGER NOT NULL,
        fwd_15 REAL, fwd_30 REAL, fwd_60 REAL, fwd_120 REAL
      );
      CREATE INDEX IF NOT EXISTS dip_signals_mint ON dip_signals (mint, high_ts);
      CREATE TABLE IF NOT EXISTS dip_entries (mint TEXT NOT NULL, high_ts INTEGER NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (mint, high_ts));
      CREATE TABLE IF NOT EXISTS dip_positions (
        mint TEXT PRIMARY KEY, signal_id INTEGER, recent_high_sol REAL NOT NULL, local_low_sol REAL NOT NULL,
        peak_sol REAL NOT NULL DEFAULT 0, best_pct REAL NOT NULL DEFAULT 0, opened_ts INTEGER NOT NULL
      );
    `);
  }

  // --- watchlist ---
  watchlist(): WatchRow[] {
    return this.db.prepare(`SELECT * FROM dip_watchlist`).all() as unknown as WatchRow[];
  }
  addWatch(w: { mint: string; symbol: string; pair: string | null; creator: string | null; gradTs: number }, now: number) {
    this.db
      .prepare(
        `INSERT INTO dip_watchlist (mint, symbol, pair, creator, grad_ts, added_ts) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(mint) DO UPDATE SET pair = excluded.pair, symbol = excluded.symbol`,
      )
      .run(w.mint, w.symbol, w.pair, w.creator, w.gradTs, now);
  }
  removeWatch(mint: string) {
    this.db.prepare(`DELETE FROM dip_watchlist WHERE mint = ?`).run(mint);
  }
  touchWatch(mint: string, field: 'last_ohlcv_ts' | 'last_snapshot_ts', ts: number) {
    this.db.prepare(`UPDATE dip_watchlist SET ${field} = ? WHERE mint = ?`).run(ts, mint);
  }

  // --- samples ---
  addSample(mint: string, s: { ts: number; priceUsd: number; priceSol: number; liqUsd: number; mcUsd: number; buysM5: number; sellsM5: number }) {
    this.db
      .prepare(`INSERT INTO dip_price_samples (mint, ts, priceUsd, liqUsd, mcUsd, buysM5, sellsM5, priceSol) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(mint, s.ts, s.priceUsd, s.liqUsd, s.mcUsd, s.buysM5, s.sellsM5, s.priceSol);
  }
  samplesSince(mint: string, sinceTs: number): SampleRow[] {
    return this.db
      .prepare(`SELECT ts, priceSol AS price_sol, liqUsd AS liq_usd, mcUsd AS mc_usd FROM dip_price_samples WHERE mint = ? AND ts >= ? ORDER BY ts`)
      .all(mint, sinceTs) as unknown as SampleRow[];
  }
  prune(now: number, keepMs = 24 * 3_600_000) {
    this.db.prepare(`DELETE FROM dip_price_samples WHERE ts < ?`).run(now - keepMs);
    this.db.prepare(`DELETE FROM dip_holder_snaps WHERE ts < ?`).run(now - keepMs);
  }

  // --- holder baselines ---
  addHolderSnap(mint: string, ts: number, json: string) {
    this.db.prepare(`INSERT INTO dip_holder_snaps (mint, ts, json) VALUES (?, ?, ?)`).run(mint, ts, json);
  }
  /** Newest snapshot taken at or before `ts`, or null. */
  holderSnapAtOrBefore(mint: string, ts: number): { ts: number; json: string } | null {
    const r = this.db
      .prepare(`SELECT ts, json FROM dip_holder_snaps WHERE mint = ? AND ts <= ? ORDER BY ts DESC LIMIT 1`)
      .get(mint, ts) as { ts: number; json: string } | undefined;
    return r ?? null;
  }

  // --- signals ---
  hasSignalForDip(mint: string, highTs: number): boolean {
    return this.db.prepare(`SELECT 1 AS x FROM dip_signals WHERE mint = ? AND high_ts = ? LIMIT 1`).get(mint, highTs) !== undefined;
  }
  addSignal(s: {
    ts: number; mint: string; symbol: string; status: string; reason: string | null; priceSol: number; dipPct: number;
    bouncePct: number; liqRetentionPct: number | null; buyShare: number; score: number | null; recentHighSol: number;
    localLowSol: number; highTs: number;
  }): number {
    const r = this.db
      .prepare(
        `INSERT INTO dip_signals (ts, mint, symbol, status, reason, price_sol, dip_pct, bounce_pct, liq_retention_pct, buy_share, score,
           recent_high_sol, local_low_sol, high_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(s.ts, s.mint, s.symbol, s.status, s.reason, s.priceSol, s.dipPct, s.bouncePct, s.liqRetentionPct, s.buyShare, s.score,
        s.recentHighSol, s.localLowSol, s.highTs);
    return Number(r.lastInsertRowid);
  }
  setSignalStatus(id: number, status: string, reason: string | null, tradeId: number | null = null) {
    this.db.prepare(`UPDATE dip_signals SET status = ?, reason = ?, trade_id = COALESCE(?, trade_id) WHERE id = ?`).run(status, reason, tradeId, id);
  }
  setSignalScore(id: number, score: number) {
    this.db.prepare(`UPDATE dip_signals SET score = ? WHERE id = ?`).run(score, id);
  }
  getSignalHighTs(id: number): number {
    const r = this.db.prepare(`SELECT high_ts FROM dip_signals WHERE id = ?`).get(id) as { high_ts: number } | undefined;
    return r ? Number(r.high_ts) : 0;
  }
  getSignal(id: number): SignalRow | undefined {
    return this.db.prepare(`SELECT * FROM dip_signals WHERE id = ?`).get(id) as SignalRow | undefined;
  }
  /** Signals with at least one forward horizon still empty and already due. */
  dueForward(now: number): { id: number; mint: string; ts: number; price_sol: number; due: number[] }[] {
    const rows = this.db
      .prepare(`SELECT id, mint, ts, price_sol, fwd_15, fwd_30, fwd_60, fwd_120 FROM dip_signals WHERE ts >= ? AND (fwd_15 IS NULL OR fwd_30 IS NULL OR fwd_60 IS NULL OR fwd_120 IS NULL)`)
      .all(now - 3 * 3_600_000) as unknown as SignalRow[];
    const out: { id: number; mint: string; ts: number; price_sol: number; due: number[] }[] = [];
    for (const r of rows) {
      const due = FWD.filter((m) => (r as unknown as Record<string, number | null>)[`fwd_${m}`] === null && now - r.ts >= m * 60_000);
      if (due.length) out.push({ id: r.id, mint: r.mint, ts: r.ts, price_sol: r.price_sol, due: [...due] });
    }
    return out;
  }
  setForward(id: number, minutes: number, ret: number) {
    if (!(FWD as readonly number[]).includes(minutes)) return;
    this.db.prepare(`UPDATE dip_signals SET fwd_${minutes} = ? WHERE id = ?`).run(ret, id);
  }

  // --- one entry per dip event ---
  hasEntry(mint: string, highTs: number): boolean {
    return this.db.prepare(`SELECT 1 AS x FROM dip_entries WHERE mint = ? AND high_ts = ?`).get(mint, highTs) !== undefined;
  }
  addEntry(mint: string, highTs: number, ts: number) {
    this.db.prepare(`INSERT OR IGNORE INTO dip_entries (mint, high_ts, ts) VALUES (?, ?, ?)`).run(mint, highTs, ts);
  }

  // --- positions ---
  openPosition(p: { mint: string; signalId: number | null; recentHighSol: number; localLowSol: number; entryPriceSol: number; ts: number }) {
    this.db
      .prepare(
        `INSERT INTO dip_positions (mint, signal_id, recent_high_sol, local_low_sol, peak_sol, best_pct, opened_ts) VALUES (?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(mint) DO UPDATE SET signal_id = excluded.signal_id, recent_high_sol = excluded.recent_high_sol,
           local_low_sol = excluded.local_low_sol, peak_sol = excluded.peak_sol, best_pct = 0, opened_ts = excluded.opened_ts`,
      )
      .run(p.mint, p.signalId, p.recentHighSol, p.localLowSol, p.entryPriceSol, p.ts);
  }
  getPosition(mint: string): DipPositionRow | undefined {
    return this.db.prepare(`SELECT * FROM dip_positions WHERE mint = ?`).get(mint) as DipPositionRow | undefined;
  }
  updatePosition(mint: string, peakSol: number, bestPct: number) {
    this.db.prepare(`UPDATE dip_positions SET peak_sol = ?, best_pct = ? WHERE mint = ?`).run(peakSol, bestPct, mint);
  }
  closePosition(mint: string) {
    this.db.prepare(`DELETE FROM dip_positions WHERE mint = ?`).run(mint);
  }

  close() {
    this.db.close();
  }
}
