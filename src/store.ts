import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Position, Side, TargetSwap } from './types.js';

export interface TradeRecord {
  mode: string;
  targetSignature: string;
  wallet: string;
  mint: string;
  side: Side;
  status: 'filled' | 'rejected' | 'failed';
  solAmount?: number | null;
  tokenAmount?: number | null;
  pnlSol?: number | null;
  ourSignature?: string | null;
  reason?: string | null;
}

export interface ClosedPosition {
  mode: string;
  mint: string;
  sourceWallet: string;
  openedTs: number;
  closedTs: number;
  costSol: number;
  proceedsSol: number;
  pnlSol: number;
  pnlPct: number;
  /** SOL price in PLN at close; null if it could not be fetched. */
  solPln: number | null;
}

export interface ClosedRow {
  id: number;
  mode: string;
  mint: string;
  source_wallet: string;
  opened_ts: number;
  closed_ts: number;
  cost_sol: number;
  proceeds_sol: number;
  pnl_sol: number;
  pnl_pct: number;
  sol_pln: number | null;
}

/** Midnight UTC of the current day (ms). Unlike `dayStart()` it ignores manual resets. */
export const startOfUtcDay = () => {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

export class Store {
  private db: DatabaseSync;

  /** `strategy` tags every trade, position and closed position this book writes ('copy' | 'momentum' | 'dipbuy'). */
  constructor(file: string, startingBalanceSol: number, private strategy: string = 'copy') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS processed (signature TEXT PRIMARY KEY, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        mode TEXT NOT NULL,
        target_signature TEXT NOT NULL,
        wallet TEXT NOT NULL,
        mint TEXT NOT NULL,
        side TEXT NOT NULL,
        status TEXT NOT NULL,
        sol_amount REAL,
        token_amount REAL,
        pnl_sol REAL,
        our_signature TEXT,
        reason TEXT
      );
      CREATE TABLE IF NOT EXISTS positions (
        mint TEXT PRIMARY KEY,
        source_wallet TEXT NOT NULL,
        token_amount REAL NOT NULL,
        cost_sol REAL NOT NULL,
        opened_ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS target_swaps (
        signature TEXT PRIMARY KEY,
        wallet TEXT NOT NULL,
        mint TEXT NOT NULL,
        side TEXT NOT NULL,
        sol_amount REAL NOT NULL,
        fraction_sold REAL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS target_swaps_wallet_ts ON target_swaps (wallet, ts);
      CREATE TABLE IF NOT EXISTS closed_positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mode TEXT NOT NULL,
        mint TEXT NOT NULL,
        source_wallet TEXT NOT NULL,
        opened_ts INTEGER NOT NULL,
        closed_ts INTEGER NOT NULL,
        cost_sol REAL NOT NULL,
        proceeds_sol REAL NOT NULL,
        pnl_sol REAL NOT NULL,
        pnl_pct REAL NOT NULL,
        sol_pln REAL
      );
      CREATE TABLE IF NOT EXISTS roster (
        address TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        since_ts INTEGER NOT NULL,
        until_ts INTEGER,
        reason TEXT,
        score REAL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_ts INTEGER NOT NULL,
        stopped_ts INTEGER,
        started_by TEXT NOT NULL,
        stopped_by TEXT
      );
      CREATE TABLE IF NOT EXISTS cooldowns (mint TEXT PRIMARY KEY, until_ts INTEGER NOT NULL, reason TEXT);
      CREATE TABLE IF NOT EXISTS dev_blacklist (creator TEXT PRIMARY KEY, mint TEXT NOT NULL, reason TEXT NOT NULL, ts INTEGER NOT NULL);
    `);
    // Migration: lifetime totals per position, for the close summary.
    const cols = (this.db.prepare(`PRAGMA table_info(positions)`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('total_cost_sol')) {
      this.db.exec(`ALTER TABLE positions ADD COLUMN total_cost_sol REAL NOT NULL DEFAULT 0;
                    ALTER TABLE positions ADD COLUMN proceeds_sol REAL NOT NULL DEFAULT 0;
                    UPDATE positions SET total_cost_sol = cost_sol;`);
    }
    // Migration: price and token amount of each target swap, so wallets can be replayed offline (npm run replay).
    const swapCols = (this.db.prepare(`PRAGMA table_info(target_swaps)`).all() as { name: string }[]).map((c) => c.name);
    if (!swapCols.includes('price_sol')) this.db.exec(`ALTER TABLE target_swaps ADD COLUMN price_sol REAL`);
    if (!swapCols.includes('token_amount')) this.db.exec(`ALTER TABLE target_swaps ADD COLUMN token_amount REAL`);
    // Migration: average entry price per token (stop-losses are measured on price, not on net-of-fees value).
    if (!cols.includes('entry_price_sol')) {
      this.db.exec(`ALTER TABLE positions ADD COLUMN entry_price_sol REAL`);
    }
    // Migration: strategy tag (copy / momentum / dipbuy). Old rows are backfilled from their pseudo wallet.
    for (const t of ['trades', 'positions', 'closed_positions']) {
      const tc = (this.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
      if (tc.includes('strategy')) continue;
      this.db.exec(`ALTER TABLE ${t} ADD COLUMN strategy TEXT NOT NULL DEFAULT 'copy'`);
      const col = t === 'trades' ? 'wallet' : 'source_wallet';
      this.db.exec(`UPDATE ${t} SET strategy = 'momentum' WHERE ${col} LIKE 'momentum%'; UPDATE ${t} SET strategy = 'dipbuy' WHERE ${col} LIKE 'dipbuy%'`);
    }
    this.db
      .prepare(`INSERT OR IGNORE INTO kv (key, value) VALUES ('paper_balance', ?)`)
      .run(String(startingBalanceSol));
  }

  /** Returns false if the signature was already processed (dedup). */
  markProcessed(signature: string): boolean {
    const r = this.db
      .prepare(`INSERT OR IGNORE INTO processed (signature, ts) VALUES (?, ?)`)
      .run(signature, Date.now());
    return Number(r.changes) > 0;
  }

  recordTrade(t: TradeRecord): number {
    const r = this.db
      .prepare(
        `INSERT INTO trades (ts, mode, target_signature, wallet, mint, side, status, sol_amount,
           token_amount, pnl_sol, our_signature, reason, strategy)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        Date.now(),
        t.mode,
        t.targetSignature,
        t.wallet,
        t.mint,
        t.side,
        t.status,
        t.solAmount ?? null,
        t.tokenAmount ?? null,
        t.pnlSol ?? null,
        t.ourSignature ?? null,
        t.reason ?? null,
        this.strategy,
      );
    return Number(r.lastInsertRowid);
  }

  getPosition(mint: string): Position | undefined {
    return this.db.prepare(`SELECT * FROM positions WHERE mint = ?`).get(mint) as
      | Position
      | undefined;
  }

  listPositions(): Position[] {
    return this.db.prepare(`SELECT * FROM positions ORDER BY opened_ts`).all() as unknown as Position[];
  }

  /** Our own transaction signatures recorded for `mint` (so a manual-sell search can skip the bot's own trades). */
  signaturesFor(mint: string): Set<string> {
    const rows = this.db
      .prepare(`SELECT our_signature AS s FROM trades WHERE mint = ? AND our_signature IS NOT NULL`)
      .all(mint) as { s: string }[];
    return new Set(rows.map((r) => r.s));
  }

  openPositionCount(): number {
    const r = this.db.prepare(`SELECT COUNT(*) AS n FROM positions`).get() as { n: number };
    return Number(r.n);
  }

  addToPosition(mint: string, sourceWallet: string, tokens: number, costSol: number, priceSol?: number) {
    // In an upsert every right-hand side sees the OLD row, so the weighted average below uses the
    // token_amount from before this buy even though token_amount is updated in the same statement.
    this.db
      .prepare(
        `INSERT INTO positions (mint, source_wallet, token_amount, cost_sol, opened_ts, total_cost_sol, proceeds_sol, entry_price_sol, strategy)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(mint) DO UPDATE SET
           token_amount = token_amount + excluded.token_amount,
           cost_sol = cost_sol + excluded.cost_sol,
           total_cost_sol = total_cost_sol + excluded.total_cost_sol,
           entry_price_sol = CASE
             WHEN entry_price_sol IS NULL OR excluded.entry_price_sol IS NULL
               THEN COALESCE(entry_price_sol, excluded.entry_price_sol)
             ELSE (entry_price_sol * token_amount + excluded.entry_price_sol * excluded.token_amount)
                  / (token_amount + excluded.token_amount)
           END`,
      )
      .run(mint, sourceWallet, tokens, costSol, Date.now(), costSol, priceSol && priceSol > 0 ? priceSol : null, this.strategy);
  }

  /**
   * Removes sold tokens from a position. Returns a summary when this sell closed the position
   * (whole round trip: every buy and every sell of the token), otherwise null.
   */
  reducePosition(
    mint: string,
    tokens: number,
    costSol: number,
    proceedsSol: number,
    mode: string,
    solPln: number | null,
  ): ClosedPosition | null {
    const pos = this.getPosition(mint);
    if (!pos) return null;
    const left = pos.token_amount - tokens;
    const proceeds = pos.proceeds_sol + proceedsSol;
    if (left > pos.token_amount * 1e-6) {
      this.db
        .prepare(`UPDATE positions SET token_amount = ?, cost_sol = ?, proceeds_sol = ? WHERE mint = ?`)
        .run(left, Math.max(0, pos.cost_sol - costSol), proceeds, mint);
      return null;
    }
    this.db.prepare(`DELETE FROM positions WHERE mint = ?`).run(mint);
    const cost = pos.total_cost_sol;
    const closed: ClosedPosition = {
      mode,
      mint,
      sourceWallet: pos.source_wallet,
      openedTs: pos.opened_ts,
      closedTs: Date.now(),
      costSol: cost,
      proceedsSol: proceeds,
      pnlSol: proceeds - cost,
      pnlPct: cost > 0 ? ((proceeds - cost) / cost) * 100 : 0,
      solPln,
    };
    this.db
      .prepare(
        `INSERT INTO closed_positions (mode, mint, source_wallet, opened_ts, closed_ts, cost_sol,
           proceeds_sol, pnl_sol, pnl_pct, sol_pln, strategy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(mode, mint, closed.sourceWallet, closed.openedTs, closed.closedTs, cost, proceeds,
        closed.pnlSol, closed.pnlPct, solPln, this.strategy);
    return closed;
  }

  /**
   * Books a late correction of a sell's proceeds (the token-account close ran in the background and returned
   * a different rent than booked). Updates the sell's trade row and either the open position or, when the
   * position is closed, the newest closed_positions row of that mint. `deltaSol` may be negative.
   */
  adjustSellProceeds(mint: string, ourSignature: string | null, deltaSol: number): void {
    if (!Number.isFinite(deltaSol) || deltaSol === 0) return;
    if (ourSignature) {
      this.db
        .prepare(`UPDATE trades SET sol_amount = sol_amount + ?, pnl_sol = pnl_sol + ? WHERE our_signature = ? AND side = 'sell'`)
        .run(deltaSol, deltaSol, ourSignature);
    }
    if (this.getPosition(mint)) {
      this.db.prepare(`UPDATE positions SET proceeds_sol = proceeds_sol + ? WHERE mint = ?`).run(deltaSol, mint);
      return;
    }
    this.db
      .prepare(
        `UPDATE closed_positions SET proceeds_sol = proceeds_sol + ?1, pnl_sol = pnl_sol + ?1,
           pnl_pct = CASE WHEN cost_sol > 0 THEN (pnl_sol + ?1) / cost_sol * 100 ELSE pnl_pct END
         WHERE id = (SELECT MAX(id) FROM closed_positions WHERE mint = ?2)`,
      )
      .run(deltaSol, mint);
  }

  /**
   * Deletes dedup signatures and target swap history older than `days`. Trades, positions and
   * closed positions are kept (they are the bot's own record).
   */
  prune(days: number): { processed: number; targetSwaps: number } {
    const cutoff = Date.now() - days * 86_400_000;
    const a = this.db.prepare(`DELETE FROM processed WHERE ts < ?`).run(cutoff);
    const b = this.db.prepare(`DELETE FROM target_swaps WHERE ts < ?`).run(cutoff);
    this.db.prepare(`DELETE FROM cooldowns WHERE until_ts < ?`).run(Date.now());
    return { processed: Number(a.changes), targetSwaps: Number(b.changes) };
  }

  /** Remember a coin creator (dev wallet) whose coin rugged or lost us money: its next coins are skipped. */
  blacklistDev(creator: string, mint: string, reason: string): boolean {
    const r = this.db
      .prepare(`INSERT OR IGNORE INTO dev_blacklist (creator, mint, reason, ts) VALUES (?, ?, ?, ?)`)
      .run(creator, mint, reason, Date.now());
    return Number(r.changes) > 0;
  }

  /** Why this creator is blacklisted (its bad coin and the reason), or null. */
  devBlacklisted(creator: string): { mint: string; reason: string } | null {
    const r = this.db.prepare(`SELECT mint, reason FROM dev_blacklist WHERE creator = ?`).get(creator) as
      | { mint: string; reason: string }
      | undefined;
    return r ?? null;
  }

  devBlacklistCount(): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM dev_blacklist`).get() as { n: number }).n);
  }

  /** Closed positions since `sinceTs` that lost at least `lossPct` percent. */
  bigLossesSince(sinceTs: number, lossPct: number): { mint: string; pnl_pct: number }[] {
    return this.db
      .prepare(`SELECT mint, MIN(pnl_pct) AS pnl_pct FROM closed_positions WHERE closed_ts >= ? AND pnl_pct <= ? GROUP BY mint`)
      .all(sinceTs, -lossPct) as { mint: string; pnl_pct: number }[];
  }

  /** Block new positions in `mint` until `untilTs`. Never shortens an existing, longer cooldown. */
  setCooldown(mint: string, untilTs: number, reason: string): void {
    this.db
      .prepare(
        `INSERT INTO cooldowns (mint, until_ts, reason) VALUES (?, ?, ?)
         ON CONFLICT(mint) DO UPDATE SET until_ts = MAX(until_ts, excluded.until_ts), reason = excluded.reason`,
      )
      .run(mint, untilTs, reason);
  }

  /** End of the re-entry cooldown for `mint` (ms epoch), or 0 when there is none. */
  cooldownUntil(mint: string): number {
    const r = this.db.prepare(`SELECT until_ts FROM cooldowns WHERE mint = ?`).get(mint) as { until_ts: number } | undefined;
    return r ? Number(r.until_ts) : 0;
  }

  targetSwapCount(wallet: string): number {
    const r = this.db.prepare(`SELECT COUNT(*) AS n FROM target_swaps WHERE wallet = ?`).get(wallet) as { n: number };
    return Number(r.n);
  }

  /** Our copied results for one source wallet since `sinceTs`, newest trade first for the streak. */
  walletStats(wallet: string, sinceTs: number) {
    const rows = this.db
      .prepare(
        `SELECT pnl_sol FROM closed_positions WHERE source_wallet = ? AND closed_ts >= ? ORDER BY closed_ts DESC`,
      )
      .all(wallet, sinceTs) as { pnl_sol: number }[];
    let streak = 0;
    for (const r of rows) {
      if (r.pnl_sol < 0) streak++;
      else break;
    }
    return {
      closed: rows.length,
      wins: rows.filter((r) => r.pnl_sol > 0).length,
      pnlSol: rows.reduce((s, r) => s + r.pnl_sol, 0),
      consecutiveLosses: streak,
    };
  }

  recentClosed(limit: number) {
    return this.db
      .prepare(`SELECT * FROM closed_positions ORDER BY id DESC LIMIT ?`)
      .all(limit) as unknown as ClosedRow[];
  }

  solSpentToday(): number {
    const r = this.db
      .prepare(
        `SELECT COALESCE(SUM(sol_amount), 0) AS s FROM trades
         WHERE side = 'buy' AND status = 'filled' AND ts >= ?`,
      )
      .get(this.dayStart()) as { s: number };
    return Number(r.s);
  }

  /**
   * Start of the daily-limit window: midnight UTC, or a later manual reset (then the day's
   * earlier buys and losses no longer count toward maxSolPerDay / maxDailyLossSol).
   */
  dayStart(): number {
    const r = this.db.prepare(`SELECT value FROM kv WHERE key = 'daily_reset_ts'`).get() as { value: string } | undefined;
    return Math.max(startOfUtcDay(), r ? Number(r.value) : 0);
  }

  /**
   * Restart today's spend and loss counters from now. Trade history is kept. Nothing in the bot calls this
   * by itself (startup, sessions and mode switches never do); the only caller is the explicit CLI
   * `npm run mode -- --reset-daily-loss --book <book> --yes`. `RiskEngine` keeps a hard cap that ignores it.
   * Returns what was realized since midnight UTC at the moment of the reset.
   */
  resetDailyCounters(ts = Date.now()): { realizedToday: number } {
    const realizedToday = this.realizedPnlSince(startOfUtcDay());
    this.db.prepare(`INSERT INTO kv (key, value) VALUES ('daily_reset_ts', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(ts));
    return { realizedToday };
  }

  /** Realized PnL of filled sells since `ts` (ms). */
  realizedPnlSince(ts: number): number {
    const r = this.db
      .prepare(
        `SELECT COALESCE(SUM(pnl_sol), 0) AS s FROM trades
         WHERE side = 'sell' AND status = 'filled' AND ts >= ?`,
      )
      .get(ts) as { s: number };
    return Number(r.s);
  }

  realizedPnlToday(): number {
    return this.realizedPnlSince(this.dayStart());
  }

  realizedPnlTotal(): number {
    const r = this.db
      .prepare(`SELECT COALESCE(SUM(pnl_sol), 0) AS s FROM trades WHERE status = 'filled'`)
      .get() as { s: number };
    return Number(r.s);
  }

  recentTrades(limit: number) {
    return this.db.prepare(`SELECT * FROM trades ORDER BY id DESC LIMIT ?`).all(limit);
  }

  /** Every decoded target swap, copied or not. Feeds per-wallet stats like hold time. */
  recordTargetSwap(s: TargetSwap) {
    const fraction =
      s.side === 'sell' && s.preTokenBalance > 0 ? Math.min(1, s.tokenAmount / s.preTokenBalance) : null;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO target_swaps (signature, wallet, mint, side, sol_amount, fraction_sold, ts, price_sol, token_amount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.signature, s.wallet, s.mint, s.side, s.solAmount, fraction,
        s.blockTime ? s.blockTime * 1000 : Date.now(),
        Number.isFinite(s.priceSol) && s.priceSol > 0 ? s.priceSol : null,
        Number.isFinite(s.tokenAmount) ? s.tokenAmount : null,
      );
  }

  /**
   * Hold times (seconds) of a target wallet's recent round trips: time from its first buy of a
   * token to each sell of it. A sell of 98%+ closes the round trip.
   */
  targetHoldTimes(wallet: string, lookback = 300): number[] {
    const rows = this.db
      .prepare(
        `SELECT mint, side, fraction_sold, ts FROM (
           SELECT * FROM target_swaps WHERE wallet = ? ORDER BY ts DESC LIMIT ?
         ) ORDER BY ts ASC`,
      )
      .all(wallet, lookback) as { mint: string; side: string; fraction_sold: number | null; ts: number }[];
    const openSince = new Map<string, number>();
    const holds: number[] = [];
    for (const r of rows) {
      if (r.side === 'buy') {
        if (!openSince.has(r.mint)) openSince.set(r.mint, r.ts);
      } else {
        const since = openSince.get(r.mint);
        if (since === undefined) continue; // bought before we started watching
        holds.push((r.ts - since) / 1000);
        if ((r.fraction_sold ?? 1) >= 0.98) openSince.delete(r.mint);
      }
    }
    return holds;
  }

  getPaperBalance(): number {
    const r = this.db.prepare(`SELECT value FROM kv WHERE key = 'paper_balance'`).get() as {
      value: string;
    };
    return Number(r.value);
  }

  setPaperBalance(v: number) {
    this.db.prepare(`UPDATE kv SET value = ? WHERE key = 'paper_balance'`).run(String(v));
  }

  // --- Wallet roster: which target wallets are being copied right now ---

  rosterAll(): RosterRow[] {
    return this.db.prepare(`SELECT * FROM roster`).all() as unknown as RosterRow[];
  }

  rosterGet(address: string): RosterRow | undefined {
    return this.db.prepare(`SELECT * FROM roster WHERE address = ?`).get(address) as RosterRow | undefined;
  }

  rosterSet(r: RosterRow) {
    this.db
      .prepare(
        `INSERT INTO roster (address, source, status, since_ts, until_ts, reason, score) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(address) DO UPDATE SET source = excluded.source, status = excluded.status,
           since_ts = excluded.since_ts, until_ts = excluded.until_ts, reason = excluded.reason, score = excluded.score`,
      )
      .run(r.address, r.source, r.status, r.since_ts, r.until_ts, r.reason, r.score);
  }

  /** Newest swap we know of from a target wallet (watched live or loaded from history). */
  lastTargetSwapTs(wallet: string): number | null {
    const r = this.db.prepare(`SELECT MAX(ts) AS m FROM target_swaps WHERE wallet = ?`).get(wallet) as { m: number | null };
    return r.m == null ? null : Number(r.m);
  }

  targetSwapsSince(wallet: string, sinceTs: number): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM target_swaps WHERE wallet = ? AND ts >= ?`)
      .get(wallet, sinceTs) as { n: number };
    return Number(r.n);
  }

  /** Wallets we hold open positions from: they must stay watched so their sells get mirrored. */
  positionSources(): string[] {
    return (this.db.prepare(`SELECT DISTINCT source_wallet AS w FROM positions`).all() as { w: string }[]).map((r) => r.w);
  }

  // --- Trading sessions: the window between /start1 and /stop1 ---

  /** The running session, if any. */
  openSession(): SessionRow | undefined {
    return this.db.prepare(`SELECT * FROM sessions WHERE stopped_ts IS NULL ORDER BY id DESC LIMIT 1`).get() as
      | SessionRow
      | undefined;
  }

  lastSession(): SessionRow | undefined {
    return this.db.prepare(`SELECT * FROM sessions ORDER BY id DESC LIMIT 1`).get() as SessionRow | undefined;
  }

  /** Start a session (closing any still-open one first). */
  startSession(by: string, ts = Date.now()): SessionRow {
    this.stopSession(by, ts);
    const r = this.db.prepare(`INSERT INTO sessions (started_ts, started_by) VALUES (?, ?)`).run(ts, by);
    return { id: Number(r.lastInsertRowid), started_ts: ts, stopped_ts: null, started_by: by, stopped_by: null };
  }

  /** Close the running session. Returns it, or undefined if none was running. */
  stopSession(by: string, ts = Date.now()): SessionRow | undefined {
    const s = this.openSession();
    if (!s) return undefined;
    this.db.prepare(`UPDATE sessions SET stopped_ts = ?, stopped_by = ? WHERE id = ?`).run(ts, by, s.id);
    return { ...s, stopped_ts: ts, stopped_by: by };
  }

  tradesBetween(from: number, to: number): TradeRow[] {
    return this.db
      .prepare(`SELECT * FROM trades WHERE ts >= ? AND ts <= ? ORDER BY id`)
      .all(from, to) as unknown as TradeRow[];
  }

  closedBetween(from: number, to: number): ClosedRow[] {
    return this.db
      .prepare(`SELECT * FROM closed_positions WHERE closed_ts >= ? AND closed_ts <= ? ORDER BY id`)
      .all(from, to) as unknown as ClosedRow[];
  }

  close() {
    this.db.close();
  }
}

export interface RosterRow {
  address: string;
  /** 'config' = listed in the config file, 'scout' = found by the bot. */
  source: 'config' | 'scout';
  /** active = copied; benched = resting until `until_ts`; banned = lost money, out until `until_ts`. */
  status: 'active' | 'benched' | 'banned';
  since_ts: number;
  until_ts: number | null;
  reason: string | null;
  score: number | null;
}

export interface SessionRow {
  id: number;
  started_ts: number;
  stopped_ts: number | null;
  started_by: string;
  stopped_by: string | null;
}

export interface TradeRow {
  id: number;
  ts: number;
  mode: string;
  target_signature: string;
  wallet: string;
  mint: string;
  side: Side;
  status: 'filled' | 'rejected' | 'failed';
  sol_amount: number | null;
  token_amount: number | null;
  pnl_sol: number | null;
  our_signature: string | null;
  reason: string | null;
}
