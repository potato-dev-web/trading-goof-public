import { describe, it, expect } from 'vitest';
import { Db } from '../src/state/db.js';
import { pnlSince, rejectionCounts, formatReport, warsawHM } from '../src/report/daily.js';

describe('reports', () => {
  it('sums pnl with real vs zero-delay', () => {
    const db = new Db(':memory:');
    const ins = db.d.prepare("INSERT INTO positions(mint,strategy,open_ts,close_ts,entry_price,tokens,cost_sol,pnl_sol,pnl_zero_delay_sol,status) VALUES(?,?,?,?,?,?,?,?,?,'CLOSED')");
    ins.run('a', 'main', 0, 100, 1, 0, 0.1, 0.05, 0.08); ins.run('b', 'main', 0, 100, 1, 0, 0.1, -0.03, -0.02);
    db.decision('c', 100, 'missed', 'MISSED_FAIL'); db.decision('d', 100, 'reject', 'dev holds 9.0% > 5%; top10 hold 40.0% > 30%');
    const s = pnlSince(db, 0);
    expect(s.trades).toBe(2); expect(s.wins).toBe(1); expect(s.missed).toBe(1);
    expect(s.pnl).toBeCloseTo(0.02); expect(s.pnlZeroDelay).toBeCloseTo(0.06);
    const rej = rejectionCounts(db, 0);
    expect(Object.keys(rej).length).toBe(2);
    expect(formatReport('t', s, rej, { entryDelayMs: 6900, parts: {} })).toContain('delay costs 0.0400 SOL');
  });
  it('warsaw time', () => {
    expect(warsawHM(new Date('2026-12-10T08:00:00Z'))).toEqual({ h: 9, m: 0 }); // CET = UTC+1
    expect(warsawHM(new Date('2026-07-10T07:00:00Z'))).toEqual({ h: 9, m: 0 }); // CEST = UTC+2
  });
});
