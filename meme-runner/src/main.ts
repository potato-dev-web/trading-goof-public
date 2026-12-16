import 'dotenv/config';
import { loadConfig, loadEnv } from './config/index.js';
import { Notifier } from './slack/notifier.js';
import { TokenBucket } from './rpc/limiter.js';
import { RpcPool, buildProviders } from './rpc/pool.js';
import { LatencyModel } from './latency/model.js';
import { Db } from './state/db.js';
import { PumpPortalFeed } from './feed/pumpportal.js';
import { PoolPoller } from './feed/poolPoller.js';
import { CurvePoller, type Snapshot, type InferredTrade } from './feed/curvePoller.js';
import { bondingProgressPct, spotPrice } from './paper/curve.js';
import { curveAddress } from './feed/curveAccount.js';
import { killFilters } from './filters/kill.js';
import { computeFeatures, score, type TradeEv } from './scoring/score.js';
import { extractRaw, riskScore, bucketOf, type RiskResult } from './risk/score.js';
import { loadPools, medianOf } from './risk/pool.js';
import { LabelTracker } from './risk/label.js';
import { predict, vec } from './risk/model.js';
import { modelReport } from './risk/weekly.js';
import { swingPct } from './exits/swing.js';
import { Engine, insertCandidate } from './strategy/engine.js';
import { runWeekly } from './replay/weekly.js';
import type { BookEvent, Snap } from './strategy/book.js';
import { polledTradeLagMs, lagFromBlockTime } from './latency/measure.js';
import { pnlSince, rejectionCounts, formatReport, warsawHM, warsawDow, strategyBreakdown, skippedRisky, exitSlipBuffer, formatStrategyReport } from './report/daily.js';
import { SolPln } from './price/fx.js';
import { startCommands, type BotControl } from './slack/commands.js';

const cfg = loadConfig(process.env.CONFIG_PATH || 'config.yaml');
const env = loadEnv();
const notifier = new Notifier(env.slackWebhook, cfg.slack.minIntervalMs);
const db = new Db(process.env.DB_PATH || 'data/bot.db');
const lat = new LatencyModel(cfg.latency);
const started = Date.now();

let rl429Sent = 0;
const providers = buildProviders(env, cfg.rpc.limits, cfg.rpc.bucketFraction, (rps) => new TokenBucket(rps));
const pool = new RpcPool(providers, {
  backoffMs: cfg.rpc.backoffMs,
  onRtt: (_p, ms) => { lat.record('rtt', ms); },
  // only the first 5 per run go to Slack (a reminder, not spam); the full count stays in pool.stats
  onRateLimit: (p) => { if (++rl429Sent <= 5) notifier.notify('warn', `429 from ${p}${rl429Sent === 5 ? ' (further 429s are not posted)' : ''}`); },
});
if (!env.shyft && !env.alchemy && !env.helius) notifier.notify('warn', 'No RPC keys in .env: only the public RPC (very slow). See TODO_USER.md.');


// ---- saved admin choices (presets applied via /bot presets apply) are layered over config.yaml at boot ----
try {
  const ov = JSON.parse(db.kvGet('preset_overrides') || '{}') as Record<string, Partial<typeof cfg.presets.low>>;
  for (const b of ['low', 'medium', 'high'] as const) if (ov[b]) cfg.presets[b] = { ...cfg.presets[b], ...ov[b] };
} catch { /* ignore a broken override row */ }

interface Tracked {
  mint: string; created: number; state: string; snaps: Snapshot[]; events: TradeEv[]; peakProgress: number;
  hold?: { top10Pct: number; devPct: number };
  wouldKill?: string[];
  decided?: boolean; decidedAt?: number; fast?: boolean;   // fast = 1 s polling because a strategy holds it
}
const tracked = new Map<string, Tracked>();
const MAX_TRACKED = 1000;
let headSlot = 0;

// ---- risk plumbing ----
const meta = new Map<number, { risk: number; drivers: string[]; missing: string[]; usedModel: boolean }>();   // decision id -> why
let poolCache: { at: number; v: ReturnType<typeof loadPools> } | null = null;
const getPools = (now: number) => { if (!poolCache || now - poolCache.at > 60_000) poolCache = { at: now, v: loadPools(db, now, cfg.risk.poolDays) }; return poolCache.v; };
let bufferNow = exitSlipBuffer(db, Date.now(), cfg.beBuffer);   // recalculated daily, posted in the daily report

const labels = new LabelTracker(cfg.risk.model, (id, dumped, ts) => { db.d.prepare('UPDATE candidates SET dumped=?, label_ts=? WHERE id=?').run(dumped, ts, id); });

const fx = new SolPln(fetch, (s) => console.log(s)); fx.start();
const short = (m: string) => m.slice(0, 6);
/** Slack link: short mint text -> DexScreener chart, plus a pump.fun link. Plain URLs, no API, no cost. */
const link = (m: string) => `<https://dexscreener.com/solana/${m}|${short(m)}> (<https://pump.fun/coin/${m}|pump.fun>)`;
const sol = (n: number) => n.toFixed(4);

/** One handler for everything the strategy books do. Only the real `presets` strategy talks to Slack; the others are measured silently. */
function onBook(e: BookEvent) {
  const lead = e.strategy === 'presets';
  const now = Date.now();
  switch (e.type) {
    case 'reject':
      db.decision(e.mint, now, 'reject', e.reason, { strategy: e.strategy, risk: e.d.risk, bucket: e.d.bucket });
      if (lead) console.log(`[skip] ${e.reason} ${short(e.mint)} risk ${e.d.risk.toFixed(0)}`);   // not sent to Slack: it is in the database
      break;
    case 'missed':
      db.decision(e.mint, now, lead ? 'missed' : 'missed_shadow', e.reason, { strategy: e.strategy });
      if (lead) console.log(`[missed] ${short(e.mint)}: ${e.reason}`);
      break;
    case 'enter': {
      const m = meta.get(e.d.id);
      db.decision(e.mint, now, lead ? 'enter' : 'enter_shadow', `risk ${e.d.risk.toFixed(0)} ${e.bucket}`, { strategy: e.strategy, fill: e.fillPrice, size: e.sizeSol, stopPrice: e.stopPrice, stopPct: e.stopPct, plan: e.plan, drivers: m?.drivers });
      const t = tracked.get(e.mint);
      if (t) { t.fast = true; fastPoller.add(e.mint); t.state = 'ENTERED'; }
      if (lead) notifier.notify('buy', `ENTER ${link(e.mint)} | ${e.sizeSol.toFixed(2)} SOL | risk ${e.d.risk.toFixed(0)} ${e.bucket}${e.stopPct ? ` | stop -${e.stopPct.toFixed(0)}%` : ''}`);
      break;
    }
    case 'reset':
      db.decision('-', now, 'reset', `${e.strategy} paper balance ${e.was.toFixed(4)} -> ${e.to}`, { strategy: e.strategy });
      if (lead) notifier.notify('info', `paper balance too low (${e.was.toFixed(4)} SOL), reset to ${e.to} SOL`);
      break;
    case 'leg':
      if (e.strategy !== 'zero_delay') db.d.prepare('INSERT INTO exit_fills(ts,strategy,mint,slip) VALUES(?,?,?,?)').run(e.ts, e.strategy, e.mint, e.slip);
      if (lead && e.left > 1e-6) notifier.notify(e.win ? 'win' : 'loss', `${e.reason} ${link(e.mint)}: ${e.pnl >= 0 ? '+' : ''}${sol(e.pnl)} SOL${fx.pln(e.pnl)}`);   // the last leg is reported by CLOSED
      break;
    case 'closed':
      db.d.prepare('INSERT INTO positions(mint,strategy,open_ts,close_ts,entry_price,tokens,cost_sol,pnl_sol,pnl_zero_delay_sol,status,json) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(e.mint, e.strategy, e.openTs, e.closeTs, e.entryPrice, 0, e.sizeSol, e.net, null, 'CLOSED', JSON.stringify({ bucket: e.bucket, lastReason: e.reason, legs: e.legs, risk: e.d.risk, decisionId: e.d.id }));
      if (lead) notifier.notify(e.net > 0 ? 'win' : 'loss', `CLOSED ${link(e.mint)}: ${e.net >= 0 ? '+' : ''}${sol(e.net)} SOL${fx.pln(e.net)} | ${e.reason} | ${e.bucket}`);
      break;
  }
}
const eng = new Engine(cfg, db, onBook);

const onSnap = (s: Snapshot) => {
    const t = tracked.get(s.mint); if (!t) return;
    t.snaps.push(s); if (t.snaps.length > 600) t.snaps.shift();
    const prog = bondingProgressPct(s.s.realToken, BigInt(cfg.curve.initialRealToken));
    t.peakProgress = Math.max(t.peakProgress, prog);
    if (!t.fast && !t.decided && prog >= cfg.feed.fastProgressPct) { t.fast = true; fastPoller.add(s.mint); }   // close to 85%: read every 1 s
    if (!t.decided) {
      if (t.state === 'NEW' && prog >= cfg.feed.watchProgressPct) { t.state = 'WATCH'; db.upsertToken(s.mint, 'WATCH', s.ts); }
      if (t.state === 'WATCH' && prog >= cfg.filters.candidateProgressPct) void onCandidate(t, prog);
      if (s.s.complete && t.state !== 'MIGRATED') { t.state = 'MIGRATED'; db.upsertToken(s.mint, 'MIGRATED', s.ts); poller.remove(s.mint); fastPoller.remove(s.mint); }
    }
    const snap: Snap = { mint: s.mint, ts: s.ts, vSol: s.s.vSol, vToken: s.s.vToken, complete: s.s.complete };
    // a held coin that migrated keeps running: its price now comes from the PumpSwap pool
    if (s.s.complete && eng.busy(s.mint)) poolPoller.add(s.mint);
    // everything a replay needs is stored: candidates, decided coins, and coins whose label is still open
    const persist = t.state === 'CANDIDATE' || t.state === 'ENTERED' || !!t.decided || labels.has(s.mint);
    eng.snapshot(snap, persist);
    labels.onPrice(s.mint, spotPrice(s.s), s.ts);
  };
const onPoolSnap = (snap: Snap) => {
  const t = tracked.get(snap.mint); if (!t) return;
  eng.snapshot(snap, true);
  labels.onPrice(snap.mint, (Number(snap.vSol) / 1e9) / (Number(snap.vToken) / 1e6), snap.ts);
};
const poolPoller = new PoolPoller(pool, cfg.pool.tiers, cfg.pool.feeBpsTotal, onPoolSnap, (s) => console.log(s));
const onSnapSlow = (s: Snapshot) => { if (tracked.get(s.mint)?.fast) return; onSnap(s); };   // a held coin is read by the fast poller only
const onTradeFrom = (fast: boolean) => (tr: InferredTrade) => {
    const t = tracked.get(tr.mint); if (!t || !!t.fast !== fast) return;   // each coin has ONE trade source: the 1 s poller once it is fast, else the 3 s one
    t.events.push({ ts: tr.ts, side: tr.side, sol: tr.sol, trader: 'unknown' });
    const prev = t.snaps.length > 1 ? t.snaps[t.snaps.length - 2].ts : undefined;
    const lagMs = polledTradeLagMs(prev, tr.ts, headSlot || tr.slot, tr.slot);
    const part = fast ? 'feed' : 'feedSlow'; lat.record(part, lagMs); if (Math.random() < 0.05) db.latency(tr.ts, part, lagMs);
    if (t.events.length > 5000) t.events.splice(0, 1000);
    if (t.state !== 'NEW') db.addEvent({ mint: tr.mint, ts: tr.ts, slot: tr.slot, side: tr.side, sol: tr.sol, tokens: tr.tokens, trader: 'unknown', vSol: tr.s.vSol, vToken: tr.s.vToken });
  };
const poller = new CurvePoller(pool, onSnapSlow, onTradeFrom(false));
const fastPoller = new CurvePoller(pool, onSnap, onTradeFrom(true)); // 1 s: coins near 85% and held coins

async function holders(mint: string, curveAddr: string, creator: string) {
  const largest: any = await pool.call('getTokenLargestAccounts', [mint], { cacheKey: `h:${mint}`, ttlMs: cfg.rpc.cacheTtlSec.holders * 1000 });
  const accts: any[] = largest.value.slice(0, 20);
  const info: any = await pool.call('getMultipleAccounts', [accts.map((a) => a.address), { encoding: 'jsonParsed' }]);
  const rows = accts.map((a, i) => ({ owner: info.value[i]?.data?.parsed?.info?.owner as string, amt: Number(a.uiAmount) }));
  const supply = 1_000_000_000;
  const real = rows.filter((r) => r.owner && r.owner !== curveAddr);
  return {
    top10Pct: (real.slice(0, 10).reduce((a, r) => a + r.amt, 0) / supply) * 100,
    devPct: (real.filter((r) => r.owner === creator).reduce((a, r) => a + r.amt, 0) / supply) * 100,
  };
}

async function onCandidate(t: Tracked, prog: number) {
  t.state = 'CANDIDATE';
  const now = Date.now();
  const t0 = performance.now();
  try {
    const last = t.snaps[t.snaps.length - 1];
    const curveAddr = curveAddress(t.mint);   // derived, the feed does not always send it: the curve's own token account must not count as a holder
    if (last.s.mayhem) { t.state = 'REJECTED'; db.upsertToken(t.mint, 'REJECTED', now, { reason: 'Mayhem-mode coin' }); db.decision(t.mint, now, 'reject', 'Mayhem-mode coin (zero fees, 191/200 died in the old bot data)', { prog }); poller.remove(t.mint); fastPoller.remove(t.mint); return; }
    const h = await holders(t.mint, curveAddr, last.s.creator);
    t.hold = h;
    const minutesTo85 = (now - t.created) / 60_000;
    // Inputs we cannot get yet (need per-wallet trade data): recorded as not evaluated, NOT assumed good.
    const real = killFilters({ devPct: h.devPct, top10Pct: h.top10Pct, sniperPct: 0, maxSameFundingBuysInSlot: 0,
      devFundingHitsBlacklist: false, minutesTo85, sameSizeBuyPct: 0 }, cfg.filters);
    // soft kills: top10 only feeds the risk score; what they WOULD have rejected is kept for the later check
    const isSoft = (w: string) => w.startsWith('top10');   // speed-to-85 is a HARD kill again (2026-12-10: all 5 soft-killed fast coins lost)
    const why = cfg.filters.softKills ? real.filter((w) => !isSoft(w)) : real;
    t.wouldKill = cfg.filters.softKills ? real.filter(isSoft) : [];
    lat.record('decision', performance.now() - t0);
    if (why.length) {
      t.state = 'REJECTED'; db.upsertToken(t.mint, 'REJECTED', now, { reason: why.join('; ') });
      db.decision(t.mint, now, 'reject', why.join('; '), { ...h, prog });
      poller.remove(t.mint); fastPoller.remove(t.mint);
      return;
    }
    db.upsertToken(t.mint, 'CANDIDATE', now);
    db.decision(t.mint, now, 'candidate', t.wouldKill?.length ? 'passed (soft kills: ' + t.wouldKill.join('; ') + ')' : 'passed evaluated filters', { ...h, prog, wouldKill: t.wouldKill, minutesTo85, notEvaluated: ['sniper', 'bundle', 'blacklist', 'sameSize'] });
  } catch (e) {
    t.state = 'WATCH'; // retry on next snapshot
    notifier.notify('warn', `candidate check failed for ${t.mint.slice(0, 6)}: ${(e as Error).message}`);
  }
}

/** Raw features -> risk score (hand weights, or the trained model if the admin switched it on) -> stored candidate -> every strategy decides. */
function riskFor(t: Tracked, now: number): { res: RiskResult; risk: number; raw: ReturnType<typeof extractRaw>; usedModel: boolean } | null {
  const last = t.snaps[t.snaps.length - 1]; if (!last) return null;
  const raw = extractRaw({ top10Pct: t.hold?.top10Pct ?? null, devPct: t.hold?.devPct ?? null, vSol: last.s.vSol, vToken: last.s.vToken, realSol: last.s.realSol,
    supply: last.s.supply, events: t.events, prices: t.snaps.map((x) => ({ ts: x.ts, price: spotPrice(x.s) })), now, windowMin: cfg.scoring.windowMin, createdTs: t.created });
  const res = riskScore(raw, getPools(now).pools, cfg.risk);
  const modelJson = db.kvGet('risk_model');
  const useModel = (db.kvGet('risk_use_model') ?? (cfg.risk.model.useByDefault ? '1' : '0')) === '1';
  if (useModel && modelJson) return { res, raw, risk: 100 * predict(JSON.parse(modelJson), vec(raw)), usedModel: true };
  return { res, raw, risk: res.risk, usedModel: false };
}

function decide(t: Tracked, sc: number) {
  const now = Date.now();
  const rk = riskFor(t, now); if (!rk) return;
  const last = t.snaps[t.snaps.length - 1];
  t.decided = true; t.decidedAt = now;
  const bucket = bucketOf(rk.risk, cfg.risk.buckets);
  const swing = swingPct(t.snaps.map((s) => ({ ts: s.ts, price: spotPrice(s.s) })), cfg.swing.candles, cfg.swing.minCandles, medianOf(getPools(now).swings, cfg.swing.defaultPct / 100));
  const d = insertCandidate(db, { mint: t.mint, ts: now, afterSnap: eng.lastSnapId, snap: { mint: t.mint, ts: last.ts, vSol: last.s.vSol, vToken: last.s.vToken, complete: last.s.complete },
    risk: rk.risk, riskHand: rk.res.risk, bucket, swing, buffer: bufferNow.pct, delays: { entry: lat.entryDelayMs(), exit: lat.exitDelayMs(), panic: lat.panicExitDelayMs() },
    score: sc, raw: rk.raw, drivers: rk.res.drivers, missing: rk.res.missing });
  meta.set(d.id, { risk: rk.risk, drivers: rk.res.drivers, missing: rk.res.missing, usedModel: rk.usedModel });
  if (meta.size > 500) meta.delete(meta.keys().next().value!);
  labels.add(d.id, t.mint, spotPrice(last.s), now);
  db.decision(t.mint, now, 'risk', `risk ${rk.risk.toFixed(1)} ${bucket}${rk.usedModel ? ' (model)' : ''}`, { drivers: rk.res.drivers, missing: rk.res.missing, swing, wouldKill: t.wouldKill ?? [] });
  eng.decision(d);
}

const ctl: BotControl = {
  paused: false,
  status: () => `mode paper | ${ctl.paused ? 'PAUSED' : 'running'} | uptime ${Math.round((Date.now() - started) / 60000)} min | tracked ${tracked.size} | open ${eng.totalOpen()} (all strategies) | balance ${eng.books.map((b) => b.def.id + ' ' + b.balance.toFixed(3)).join(', ')} | events/min ${feed.rate()} | delay ${Math.round(lat.entryDelayMs())}ms | exit buffer ${(bufferNow.pct * 100).toFixed(1)}%`,
  positions: () => { const l: string[] = []; for (const b of eng.books) for (const [m, o] of b.open) l.push(`${b.def.id} ${link(m)} ${o.bucket} size ${o.sizeSol.toFixed(3)} entry ${o.entryPrice.toExponential(3)}`); return l.length ? l.join('\n') : 'no open positions'; },
  pnl: (r) => { const since = Date.now() - (r === '7d' ? 7 * 86400_000 : 86400_000); return strategyBreakdown(db, since).map((x) => `${x.strategy}/${x.bucket}: ${x.trades} trades, win ${(x.winRate * 100).toFixed(0)}%, PnL ${x.pnl.toFixed(4)} SOL`).join('\n') || `${r}: no closed trades`; },
  latency: () => JSON.stringify(lat.report()),
  config: () => `entry threshold ${cfg.scoring.entryThreshold}, size ${cfg.paper.sizeSol} SOL, max open ${cfg.scoring.maxOpenPositions}/strategy, exposure cap ${cfg.exposure.maxSol} SOL, fail rate ${cfg.latency.failRate}, land ${cfg.latency.landMsWorst}ms, strategies ${cfg.strategies.join(',')}`,
  presets: () => {
    const rows = (['low', 'medium', 'high'] as const).map((b) => { const p = cfg.presets[b];
      return `${b}: size x${p.sizeMult}, stop ${p.stopK}x swing (${p.stopMinPct}-${p.stopMaxPct}%), TP1 ${(p.tp1Fraction * 100).toFixed(0)}%@${p.tp1X}x, TP2 ${p.tp2Pct}%@${p.tp2X}x, TP3 ${p.tp3Pct}%@${p.tp3X}x, trail ${p.trailPct}%, time ${p.timeStopMin}m / pre-TP1 ${p.preTp1TimeStopMin}m`; });
    const sug = Object.keys(JSON.parse(db.kvGet('preset_suggestions') || '{}'));
    return [`buckets: low < ${cfg.risk.buckets.low} <= medium < ${cfg.risk.buckets.medium} <= high < ${cfg.risk.buckets.high} <= skip`, ...rows, sug.length ? `pending suggestions: ${sug.join(', ')}` : 'no pending suggestions'].join('\n');
  },
  applyPreset: (id) => {
    const sug = JSON.parse(db.kvGet('preset_suggestions') || '{}') as Record<string, { bucket: 'low' | 'medium' | 'high'; params: Record<string, number> }>;
    const s = sug[id]; if (!s) return `unknown suggestion id: ${id}`;
    const before = { ...cfg.presets[s.bucket] };
    cfg.presets[s.bucket] = { ...before, ...s.params };   // new object: positions already open keep the preset they entered with
    const ov = JSON.parse(db.kvGet('preset_overrides') || '{}'); ov[s.bucket] = { ...(ov[s.bucket] || {}), ...s.params };
    db.kvSet('preset_overrides', JSON.stringify(ov));
    db.d.prepare('INSERT INTO preset_changes(ts,suggestion,by_user,change) VALUES(?,?,?,?)').run(Date.now(), id, 'admin', JSON.stringify({ before, after: cfg.presets[s.bucket] }));
    delete sug[id]; db.kvSet('preset_suggestions', JSON.stringify(sug));
    return `applied ${id} to ${s.bucket}: ${JSON.stringify(s.params)} (logged ${new Date().toISOString()})`;
  },
  risk: (mint) => {
    const t = tracked.get(mint) ?? [...tracked.values()].find((x) => x.mint.startsWith(mint));
    if (t && t.snaps.length) {
      const rk = riskFor(t, Date.now())!;
      return `risk ${rk.risk.toFixed(1)} -> ${bucketOf(rk.risk, cfg.risk.buckets)}${rk.usedModel ? ' (model)' : ' (hand weights)'}\ndrivers: ${rk.res.drivers.join('; ') || 'none'}\nnot measurable yet (dropped, weights re-scaled): ${rk.res.missing.join(', ') || 'none'}`;
    }
    const r = db.d.prepare('SELECT risk,bucket,drivers,missing,ts FROM candidates WHERE mint LIKE ? ORDER BY id DESC LIMIT 1').get(mint + '%') as any;
    return r ? `last stored: risk ${r.risk.toFixed(1)} -> ${r.bucket} at ${new Date(r.ts).toISOString()}\ndrivers: ${JSON.parse(r.drivers).join('; ')}\nnot measurable: ${JSON.parse(r.missing).join(', ') || 'none'}` : 'coin not tracked and no stored candidate';
  },
  riskModel: (on) => {
    if (on && !db.kvGet('risk_model')) return 'no trained model yet (needs 300+ labeled candidates, trained by the Sunday job)';
    db.kvSet('risk_use_model', on ? '1' : '0'); return `risk score now uses ${on ? 'the trained model' : 'hand weights'}`;
  },
};

function scoreTick() {
  if (ctl.paused) return;
  const now = Date.now();
  for (const t of tracked.values()) {
    if (t.state !== 'CANDIDATE' || t.decided) continue;
    const f = computeFeatures(t.events, now, cfg.scoring.windowMin, new Set(), t.created);
    const sc = score(f, cfg.scoring.weights);
    db.features(t.mint, now, sc, f);
    if (sc >= cfg.scoring.entryThreshold) decide(t, sc);
  }
}

function retire(m: string, t: Tracked, state: 'CLOSED') {
  tracked.delete(m); poller.remove(m); fastPoller.remove(m); poolPoller.remove(m); db.upsertToken(m, state, Date.now());
}

function housekeeping() {
  const now = Date.now();
  for (const [m, t] of tracked) {
    if (t.state === 'NEW' && now - t.created > cfg.feed.watchDropAfterMin * 60_000) { tracked.delete(m); poller.remove(m); fastPoller.remove(m); db.upsertToken(m, 'REJECTED', now, { reason: 'never reached watch progress' }); }
    else if (!t.decided && (t.state === 'REJECTED' || t.state === 'MIGRATED' || t.state === 'CLOSED')) { tracked.delete(m); poller.remove(m); fastPoller.remove(m); }
    // decided coin: keep until no strategy holds it and its dump label is settled
    else if (t.decided && now - (t.decidedAt ?? now) > 60_000 && !eng.busy(m) && !labels.has(m)) retire(m, t, 'CLOSED');
  }
}

const feed = new PumpPortalFeed({
  silentAlertSec: cfg.feed.silentAlertSec,
  onAlert: (l, m) => notifier.notify(l, m),
  onEvent: (e) => {
    const now = Date.now();
    if (e.kind === 'new') {
      if (tracked.size >= MAX_TRACKED) return;
      if (e.ev.signature) lastSig = { sig: e.ev.signature, rx: now };
      tracked.set(e.ev.mint, { mint: e.ev.mint, created: now, state: 'NEW', snaps: [], events: [], peakProgress: 0 });
      db.upsertToken(e.ev.mint, 'NEW', now, { symbol: e.ev.symbol, creator: e.ev.traderPublicKey, curve: e.ev.bondingCurve });
      poller.add(e.ev.mint, e.ev.bondingCurve);
    } else {
      const t = tracked.get(e.ev.mint);
      db.upsertToken(e.ev.mint, 'MIGRATED', now);
      if (t && !t.decided) { tracked.delete(e.ev.mint); poller.remove(e.ev.mint); fastPoller.remove(e.ev.mint); }
    }
  },
});

let lastSig: { sig: string; rx: number } | null = null;
async function pollHeadSlot() { try { headSlot = await pool.call<number>('getSlot', [{ commitment: 'confirmed' }]); } catch { /* ignore */ } }
/** Once a minute: real on-chain confirmation -> receipt lag using blockTime (1 s resolution). */
async function measureFeedLag() {
  if (!lastSig) return;
  const { sig, rx } = lastSig; lastSig = null;
  try {
    const tx: any = await pool.call('getTransaction', [sig, { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }], { cacheKey: 'tx:' + sig });
    if (tx?.blockTime) { const ms = lagFromBlockTime(rx, tx.blockTime) + 1000; /* +1s: blockTime is floored */ lat.record('feed', ms); db.latency(rx, 'feed_blocktime', ms); }
  } catch { /* ignore */ }
}

function dailyReport(): string {
  const since = Date.now() - 86400_000;
  bufferNow = exitSlipBuffer(db, Date.now(), cfg.beBuffer);            // recalculated daily
  const lead = pnlSince(db, since, 'presets'); lead.pnlZeroDelay = pnlSince(db, since, 'zero_delay').pnl;
  return formatReport('Daily report (24h): presets strategy', lead, rejectionCounts(db, since), lat.report()) + '\n' +
    formatStrategyReport('Per strategy and risk bucket (24h)', strategyBreakdown(db, since), skippedRisky(db, since), bufferNow);
}

let lastReportDay = '', lastWeeklyDay = '';
setInterval(() => {
  const d = new Date(); const { h, m } = warsawHM(d); const day = d.toISOString().slice(0, 10);
  if (h === 9 && m === 0 && lastReportDay !== day) { lastReportDay = day; notifier.notify('info', dailyReport()); }
  if (warsawDow(d) === 0 && h === 5 && m === 0 && lastWeeklyDay !== day) {
    lastWeeklyDay = day;
    const mr = modelReport(db, cfg, Date.now());
    runWeekly(db, cfg, Date.now()).then((txt) => notifier.notify('info', txt + '\n' + mr.text)).catch((e) => notifier.notify('error', `weekly job failed: ${e.message}`));
  }
}, 20_000);
startCommands(env.slackBotToken, env.slackAppToken, env.slackAdmins, ctl, (m) => notifier.notify('info', m)).catch((e) => notifier.notify('error', `Slack commands failed: ${e.message}`));
feed.start();
let polling = false;
setInterval(async () => { if (polling) return; polling = true; try { await poller.pollOnce(); } catch (e) { notifier.notify('warn', `poll failed: ${(e as Error).message}`); } polling = false; }, 3000);
let fastBusy = false;
setInterval(async () => { if (fastBusy || !fastPoller.size()) return; fastBusy = true; try { await fastPoller.pollOnce(); } catch { /* ignore */ } fastBusy = false; }, 1000);
let poolBusy = false;
setInterval(async () => { if (poolBusy || !poolPoller.size()) return; poolBusy = true; try { await poolPoller.pollOnce(); } catch { /* ignore */ } poolBusy = false; }, 1000);
setInterval(scoreTick, cfg.scoring.tickSec * 1000);
setInterval(housekeeping, 60_000);
setInterval(measureFeedLag, 60_000);
setInterval(pollHeadSlot, 2000);
setInterval(() => {
  const r = lat.report();
  notifier.notify('info', 'heartbeat', { uptimeMin: Math.round((Date.now() - started) / 60000), 'events/min': feed.rate(), tracked: tracked.size, open: eng.totalOpen(), 'entryDelayMs': Math.round(r.entryDelayMs) });
}, cfg.slack.heartbeatHours * 3600_000);
notifier.notify('info', 'meme-runner started (paper mode)', { providers: providers.map((p) => p.name).join(','), strategies: cfg.strategies.join(',') });

/** Save open paper positions on shutdown, restore on boot (token reserves are re-read by the poller). */
function savePositions() {
  const data: Record<string, string> = {};
  for (const b of eng.books) data[b.def.id] = b.save();
  db.kvSet('books_v2', JSON.stringify(data));
}
function restorePositions() {
  const row = db.kvGet('books_v2');
  if (!row) return;
  const data = JSON.parse(row) as Record<string, string>;
  for (const b of eng.books) if (data[b.def.id]) b.restore(data[b.def.id]);
  const mints = new Set<string>(); for (const b of eng.books) for (const m of b.open.keys()) mints.add(m);
  for (const mint of mints) {
    tracked.set(mint, { mint, created: Date.now(), state: 'ENTERED', snaps: [], events: [], peakProgress: 0, decided: true, decidedAt: Date.now(), fast: true });
    fastPoller.add(mint);
  }
  if (mints.size) notifier.notify('info', `restored ${mints.size} open paper coin(s)`);
  db.d.prepare('DELETE FROM kv WHERE k=?').run('books_v2');
}
restorePositions();
const shutdown = () => { savePositions(); feed.stop(); db.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
