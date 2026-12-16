import { createRequire } from 'node:module';
// createRequire: vite strips the node: prefix and cannot resolve bare "sqlite" in tests
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
type DatabaseSync = import('node:sqlite').DatabaseSync;

export type TokenState = 'NEW' | 'WATCH' | 'CANDIDATE' | 'ENTERED' | 'REJECTED' | 'CLOSED' | 'MIGRATED' | 'SECOND_LEG_WATCH';

export class Db {
  readonly d: DatabaseSync;
  constructor(file = 'data/bot.db') {
    this.d = new DatabaseSync(file);
    this.d.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS tokens(mint TEXT PRIMARY KEY, symbol TEXT, creator TEXT, curve TEXT, state TEXT NOT NULL,
        created_ts INTEGER, state_ts INTEGER, reason TEXT);
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT, ts_received INTEGER, slot INTEGER,
        sig TEXT, side TEXT, sol REAL, tokens REAL, trader TEXT, mcap_sol REAL, v_sol TEXT, v_token TEXT);
      CREATE INDEX IF NOT EXISTS ev_mint ON events(mint, ts_received);
      CREATE TABLE IF NOT EXISTS features(id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT, ts INTEGER, score REAL, json TEXT);
      CREATE TABLE IF NOT EXISTS decisions(id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT, ts INTEGER, kind TEXT, reason TEXT, json TEXT);
      CREATE TABLE IF NOT EXISTS positions(id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT, strategy TEXT, open_ts INTEGER, close_ts INTEGER,
        entry_price REAL, tokens REAL, cost_sol REAL, pnl_sol REAL, pnl_zero_delay_sol REAL, json TEXT, status TEXT);
      CREATE TABLE IF NOT EXISTS latency(ts INTEGER, part TEXT, ms REAL);
      CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS snaps(id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT, ts INTEGER, v_sol TEXT, v_token TEXT, complete INTEGER);
      CREATE INDEX IF NOT EXISTS snaps_ts ON snaps(ts);
      CREATE TABLE IF NOT EXISTS candidates(id INTEGER PRIMARY KEY AUTOINCREMENT, mint TEXT, ts INTEGER, after_snap INTEGER,
        snap_ts INTEGER, v_sol TEXT, v_token TEXT, complete INTEGER, risk REAL, risk_hand REAL, bucket TEXT, swing REAL, buffer REAL,
        delay_entry REAL, delay_exit REAL, delay_panic REAL, score REAL, raw TEXT, drivers TEXT, missing TEXT, dumped INTEGER, label_ts INTEGER);
      CREATE INDEX IF NOT EXISTS cand_ts ON candidates(ts);
      CREATE TABLE IF NOT EXISTS exit_fills(ts INTEGER, strategy TEXT, mint TEXT, slip REAL);
      CREATE TABLE IF NOT EXISTS preset_changes(ts INTEGER, suggestion TEXT, by_user TEXT, change TEXT);
    `);
    try { this.d.exec('ALTER TABLE snaps ADD COLUMN fee_bps INTEGER'); } catch { /* column already there */ }
  }
  upsertToken(mint: string, state: TokenState, now: number, extra: { symbol?: string; creator?: string; curve?: string; created_ts?: number; reason?: string } = {}) {
    this.d.prepare(`INSERT INTO tokens(mint,symbol,creator,curve,state,created_ts,state_ts,reason) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(mint) DO UPDATE SET state=excluded.state,state_ts=excluded.state_ts,reason=COALESCE(excluded.reason,tokens.reason),
      symbol=COALESCE(excluded.symbol,tokens.symbol),creator=COALESCE(excluded.creator,tokens.creator),curve=COALESCE(excluded.curve,tokens.curve)`)
      .run(mint, extra.symbol ?? null, extra.creator ?? null, extra.curve ?? null, state, extra.created_ts ?? now, now, extra.reason ?? null);
  }
  addEvent(e: { mint: string; ts: number; slot?: number; sig?: string; side: string; sol: number; tokens: number; trader: string; mcap?: number; vSol?: bigint; vToken?: bigint }) {
    this.d.prepare('INSERT INTO events(mint,ts_received,slot,sig,side,sol,tokens,trader,mcap_sol,v_sol,v_token) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(e.mint, e.ts, e.slot ?? null, e.sig ?? null, e.side, e.sol, e.tokens, e.trader, e.mcap ?? null, e.vSol?.toString() ?? null, e.vToken?.toString() ?? null);
  }
  decision(mint: string, ts: number, kind: string, reason: string, json: unknown = {}) {
    this.d.prepare('INSERT INTO decisions(mint,ts,kind,reason,json) VALUES(?,?,?,?,?)').run(mint, ts, kind, reason, JSON.stringify(json));
  }
  features(mint: string, ts: number, score: number, f: unknown) {
    this.d.prepare('INSERT INTO features(mint,ts,score,json) VALUES(?,?,?,?)').run(mint, ts, score, JSON.stringify(f));
  }
  addSnap(s: { mint: string; ts: number; vSol: bigint; vToken: bigint; complete: boolean; feeBps?: number }): number {
    const r = this.d.prepare('INSERT INTO snaps(mint,ts,v_sol,v_token,complete,fee_bps) VALUES(?,?,?,?,?,?)').run(s.mint, s.ts, s.vSol.toString(), s.vToken.toString(), s.complete ? 1 : 0, s.feeBps ?? null);
    return Number(r.lastInsertRowid);
  }
  kvGet(k: string): string | undefined { return (this.d.prepare('SELECT v FROM kv WHERE k=?').get(k) as { v: string } | undefined)?.v; }
  kvSet(k: string, v: string) { this.d.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v); }
  latency(ts: number, part: string, ms: number) { this.d.prepare('INSERT INTO latency VALUES(?,?,?)').run(ts, part, ms); }
  count(table: string, where = '1=1'): number { return (this.d.prepare(`SELECT COUNT(*) c FROM ${table} WHERE ${where}`).get() as any).c; }
  close() { this.d.close(); }
}
