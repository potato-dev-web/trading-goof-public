import type { Config } from '../config/index.js';
import type { Db } from '../state/db.js';
import { StrategyBook, STRATEGY_DEFS, type BookEvent, type Decision, type Snap } from './book.js';

/** The ONE code path for live paper trading and for replay. Live persists what it sees; replay feeds the stored rows back in. */
export class Engine {
  readonly books: StrategyBook[];
  lastSnapId = 0;
  constructor(cfg: Config, private db: Db | null, emit: (e: BookEvent) => void, opts: { bareBreakEven?: boolean } = {}) {
    this.books = cfg.strategies.map((id) => new StrategyBook(STRATEGY_DEFS[id], cfg, emit, opts));
  }
  snapshot(s: Snap, persist: boolean) {
    if (persist && this.db) this.lastSnapId = this.db.addSnap(s);
    for (const b of this.books) b.onSnapshot(s);
  }
  decision(d: Decision) { for (const b of this.books) b.decide(d); }
  busy(mint: string): boolean { return this.books.some((b) => b.busy(mint)); }
  totalOpen(): number { return this.books.reduce((a, b) => a + b.open.size, 0); }
}

export interface CandidateRow {
  mint: string; ts: number; afterSnap: number; snap: Snap; risk: number; riskHand: number; bucket: string; swing: number; buffer: number;
  delays: { entry: number; exit: number; panic: number }; score: number; raw: unknown; drivers: string[]; missing: string[];
}

export function insertCandidate(db: Db, r: CandidateRow): Decision {
  const res = db.d.prepare(`INSERT INTO candidates(mint,ts,after_snap,snap_ts,v_sol,v_token,complete,risk,risk_hand,bucket,swing,buffer,delay_entry,delay_exit,delay_panic,score,raw,drivers,missing)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(r.mint, r.ts, r.afterSnap, r.snap.ts, r.snap.vSol.toString(), r.snap.vToken.toString(), r.snap.complete ? 1 : 0,
    r.risk, r.riskHand, r.bucket, r.swing, r.buffer, r.delays.entry, r.delays.exit, r.delays.panic, r.score, JSON.stringify(r.raw), JSON.stringify(r.drivers), JSON.stringify(r.missing));
  return rowToDecision({ id: Number(res.lastInsertRowid), mint: r.mint, ts: r.ts, snap_ts: r.snap.ts, v_sol: r.snap.vSol.toString(), v_token: r.snap.vToken.toString(),
    complete: r.snap.complete ? 1 : 0, risk: r.risk, bucket: r.bucket, swing: r.swing, buffer: r.buffer, delay_entry: r.delays.entry, delay_exit: r.delays.exit, delay_panic: r.delays.panic });
}

export function rowToDecision(r: any): Decision {
  return { id: r.id, mint: r.mint, ts: r.ts, snap: { mint: r.mint, ts: r.snap_ts, vSol: BigInt(r.v_sol), vToken: BigInt(r.v_token), complete: !!r.complete },
    risk: r.risk, bucket: r.bucket, swingPct: r.swing, delays: { entry: r.delay_entry, exit: r.delay_exit, panic: r.delay_panic }, bufferPct: r.buffer };
}
