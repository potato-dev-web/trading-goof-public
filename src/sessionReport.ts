import { short } from './logger.js';
import type { SessionRow, Store } from './store.js';

export interface SessionExtras {
  mode: string;
  /** Open positions right now and their unrealized PnL (after exit fees). */
  openPositions: number;
  unrealizedPnl: number;
  /** PLN per SOL, if known. */
  solPln: number | null;
  label: (wallet: string) => string;
}

const signed = (v: number, d = 4) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;
const pln = (sol: number, rate: number | null) => (rate ? ` (${signed(sol * rate, 2)} PLN)` : '');
const when = (ts: number) => new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

export function formatDuration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Group similar reasons ("size 0.004 SOL below..." and "size 0.002 SOL below..." count as one). */
function topReasons(reasons: (string | null)[], n = 3): string {
  const counts = new Map<string, number>();
  for (const r of reasons) {
    const key = (r ?? 'unknown').replace(/\d+(\.\d+)?/g, '#').slice(0, 80);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, c]) => `${c}x ${k}`)
    .join('; ');
}

/** Everything that happened in one /start1 → /stop1 window, as Slack-ready text. */
export function sessionReport(store: Store, s: SessionRow, x: SessionExtras, now = Date.now()): string {
  const end = s.stopped_ts ?? now;
  const trades = store.tradesBetween(s.started_ts, end);
  const closed = store.closedBetween(s.started_ts, end);
  const filled = trades.filter((t) => t.status === 'filled');
  const buys = filled.filter((t) => t.side === 'buy');
  const sells = filled.filter((t) => t.side === 'sell');
  const rejected = trades.filter((t) => t.status === 'rejected');
  const failed = trades.filter((t) => t.status === 'failed');
  const sum = (rows: { sol_amount: number | null }[]) => rows.reduce((a, t) => a + (t.sol_amount ?? 0), 0);
  const spent = sum(buys);
  const received = sum(sells);
  const realized = sells.reduce((a, t) => a + (t.pnl_sol ?? 0), 0);

  const lines: string[] = [];
  lines.push(`:clipboard: *Session report #${s.id}* [${x.mode}]`);
  lines.push(
    `${when(s.started_ts)} (${s.started_by}) → ${s.stopped_ts ? `${when(s.stopped_ts)} (${s.stopped_by})` : 'still running'}` +
      ` · ${formatDuration(end - s.started_ts)}`,
  );
  lines.push(
    `Buys: ${buys.length} · ${spent.toFixed(4)} SOL spent   Sells: ${sells.length} · ${received.toFixed(4)} SOL received`,
  );
  lines.push(`*Realized PnL: ${signed(realized)} SOL*${pln(realized, x.solPln)} (all fees included)`);

  if (closed.length) {
    const wins = closed.filter((c) => c.pnl_sol > 0);
    const best = closed.reduce((a, b) => (b.pnl_sol > a.pnl_sol ? b : a));
    const worst = closed.reduce((a, b) => (b.pnl_sol < a.pnl_sol ? b : a));
    lines.push(
      `Closed positions: ${closed.length} · ${wins.length} won / ${closed.length - wins.length} lost` +
        ` (${((wins.length / closed.length) * 100).toFixed(0)}% win rate)`,
    );
    lines.push(
      `Best: ${short(best.mint)} ${signed(best.pnl_sol)} SOL (${signed(best.pnl_pct, 1)}%)` +
        `   Worst: ${short(worst.mint)} ${signed(worst.pnl_sol)} SOL (${signed(worst.pnl_pct, 1)}%)`,
    );
  } else {
    lines.push('Closed positions: none');
  }

  if (x.openPositions > 0) {
    lines.push(
      `Still open: ${x.openPositions} position(s), open PnL ${signed(x.unrealizedPnl)} SOL${pln(x.unrealizedPnl, x.solPln)}` +
        ` → if sold now, total ${signed(realized + x.unrealizedPnl)} SOL`,
    );
  }

  const byWallet = new Map<string, { n: number; pnl: number }>();
  for (const t of sells) {
    const w = byWallet.get(t.wallet) ?? { n: 0, pnl: 0 };
    w.n++;
    w.pnl += t.pnl_sol ?? 0;
    byWallet.set(t.wallet, w);
  }
  if (byWallet.size) {
    lines.push(
      'Per wallet: ' +
        [...byWallet.entries()]
          .sort((a, b) => b[1].pnl - a[1].pnl)
          .map(([w, v]) => `${x.label(w)} ${signed(v.pnl)} SOL (${v.n} sells)`)
          .join(', '),
    );
  }
  if (rejected.length) lines.push(`Skipped: ${rejected.length} (${topReasons(rejected.map((t) => t.reason))})`);
  if (failed.length) lines.push(`:warning: Failed: ${failed.length} (${topReasons(failed.map((t) => t.reason))})`);
  if (!trades.length) lines.push('No trades in this session.');
  return lines.join('\n');
}
