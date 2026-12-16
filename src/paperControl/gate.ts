// Gate for the paper experiment, runs ON THE PAPER VM as the service user `goofpaper`.
// The agents' restricted SSH key can only run this program (forced command -> gate.sh -> sudo -u goofpaper),
// with ONE command line from a fixed list. Everything the agents may do to the paper bot goes through here,
// so the rules cannot be skipped: no arbitrary shell, no arbitrary SQL, one config change at a time,
// restart budget, stop date, HALT switch, stop only while flat.
//
// Rules files (root-owned, in the control dir, agents cannot write them): baseline.config.yaml,
// CHARTER.sha256, STOP_DATE, LATENCY_FLOOR_MS. State files (goofpaper-owned): restarts.log, changes.log, HALT, config backups.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isMap, isSeq, parse, parseDocument, type Document, type YAMLMap, type YAMLSeq } from 'yaml';
import {
  configProblems,
  diffKeys,
  flatten,
  isRegion,
  isWalletAddress,
  isWalletLabel,
  MAX_WALLET_SIZE_PCT,
  NEW_WALLET_SIZE_PCT,
  parseDelayFloor,
  tunable,
  walletProblems,
  WALLET_CAP_CEILING,
  WALLET_CAP_DEFAULT,
  WALLET_CAP_MIN,
  type Flat,
} from './guard.js';

export const UNIT = 'trading-goof-paper';
export const MAX_STARTS_PER_DAY = 2;
export const MAX_WALLET_CHANGES_PER_DAY = 6;
export const MAX_WALLET_ADDS_PER_DAY = 2;
// Solana Tracker Data API (separate product from the RPC plan, own key). The owner sets the monthly budget in
// SCOUT_MONTHLY_REQUESTS (control dir); the daily cap and the 429 stop protect the rest of the month.
export const DATA_API = 'https://data.solanatracker.io';
export const DEFAULT_SCOUT_MONTHLY = 2000;
export const MAX_SCOUT_PER_DAY = 40;
export const VET = { minClosedTokens: 30, minWinRatePct: 40, minAvgHoldSec: 15, maxTradesPerDay: 300 };

export interface Paths {
  app: string;
  control: string;
  state: string;
}
export const DEFAULT_PATHS: Paths = {
  app: '/opt/trading-goof-paper',
  control: '/opt/trading-goof-paper-control',
  state: '/opt/trading-goof-paper/experiment-state',
};

export interface Sys {
  isActive(): boolean;
  start(): void;
  stop(): void;
  activeSince(): string;
  sleep(ms: number): void;
  now(): Date;
  /** One GET to the data API with the key in a header. The key never appears in output. */
  httpGet(url: string, apiKey: string): { status: number; body: string };
}
function realHttpGet(url: string, apiKey: string): { status: number; body: string } {
  const script =
    "fetch(process.env.GATE_URL,{headers:{'x-api-key':process.env.GATE_KEY,accept:'application/json'},signal:AbortSignal.timeout(20000)})" +
    ".then(async r=>{process.stdout.write(JSON.stringify({status:r.status,body:(await r.text()).slice(0,2000000)}))})" +
    ".catch(e=>{process.stdout.write(JSON.stringify({status:0,body:String(e)}))})";
  const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, GATE_URL: url, GATE_KEY: apiKey }, encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  try {
    return JSON.parse(r.stdout) as { status: number; body: string };
  } catch {
    return { status: 0, body: 'no response' };
  }
}
const sysctl = (verb: 'start' | 'stop') => execFileSync('sudo', ['-n', '/usr/bin/systemctl', verb, UNIT], { stdio: 'ignore' });
export const realSys: Sys = {
  isActive: () => {
    try {
      execFileSync('systemctl', ['is-active', '--quiet', UNIT], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  },
  start: () => void sysctl('start'),
  stop: () => void sysctl('stop'),
  activeSince: () => {
    try {
      return execFileSync('systemctl', ['show', UNIT, '-p', 'ActiveEnterTimestamp', '--value'], { encoding: 'utf8' }).trim();
    } catch {
      return '';
    }
  },
  sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  now: () => new Date(),
  httpGet: realHttpGet,
};

// ---------------------------------------------------------------------------------------------------------
// Command line parsing: one line, fixed verbs, conservative characters, no shell anywhere.
export type Parsed = { ok: true; verb: string; args: string[] } | { ok: false; error: string };

const SAFE = /^[A-Za-z0-9 _:.,+\-/=@]+$/;
const ISO = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?)?Z?$/;
const bad = (error: string): Parsed => ({ ok: false, error });

export function parseCommand(line: string): Parsed {
  const s = line.trim();
  if (!s) return bad('no command');
  if (s.length > 300 || !SAFE.test(s)) return bad('command contains characters that are not allowed');
  const [verb = '', ...args] = s.split(/\s+/);
  const none = (): Parsed => (args.length === 0 ? { ok: true, verb, args } : bad(`${verb} takes no arguments`));
  const oneIso = (): Parsed => {
    const [a, ...rest] = args;
    return a !== undefined && rest.length === 0 && ISO.test(a) && !Number.isNaN(toMs(a))
      ? { ok: true, verb, args }
      : bad(`${verb} needs one UTC date or time like 2026-11-20T08:51:00Z`);
  };
  switch (verb) {
    case 'status':
    case 'report':
    case 'db-open':
    case 'get-config':
    case 'stop':
      return none();
    case 'log-tail': {
      const n = Number(args[0]);
      return args.length === 1 && Number.isInteger(n) && n >= 1 && n <= 3000 ? { ok: true, verb, args } : bad('log-tail needs a number 1..3000');
    }
    case 'log-since':
    case 'db-closed':
    case 'db-by-wallet':
      return oneIso();
    case 'start':
    case 'halt':
      return args.length >= 1 ? { ok: true, verb, args } : bad(`${verb} needs a reason`);
    case 'set-config':
      return { ok: true, verb, args };
    case 'day-stats':
      return args.length === 1 && /^\d{4}-\d{2}-\d{2}$/.test(args[0] ?? '') && !Number.isNaN(toMs(args[0] ?? '')) ? { ok: true, verb, args } : bad('day-stats needs one UTC date like 2026-11-20');
    case 'changes-since':
    case 'latency':
      return oneIso();
    case 'scout': {
      const [days, sort, ...more] = args;
      return more.length === 0 && ['7', '30'].includes(days ?? '') && ['realized', 'win_percentage', 'roi'].includes(sort ?? '')
        ? { ok: true, verb, args }
        : bad('scout needs: <7|30> <realized|win_percentage|roi>');
    }
    case 'scout-wallet':
      return args.length === 1 && isWalletAddress(args[0] ?? '') ? { ok: true, verb, args } : bad('scout-wallet needs one wallet address from the last scout');
    case 'wallet-enable':
    case 'wallet-disable':
      return isWalletLabel(args[0] ?? '') && args.length >= 2 ? { ok: true, verb, args } : bad(`${verb} needs: <label> <reason>`);
    case 'wallet-add':
      return isWalletAddress(args[0] ?? '') && isWalletLabel(args[1] ?? '') && isRegion(args[2] ?? '') && args.length >= 4
        ? { ok: true, verb, args }
        : bad('wallet-add needs: <address> <label 3-8 lowercase> <na|eu|asia> <reason>');
    case 'wallet-set-size': {
      const pct = Number(args[1]);
      return isWalletLabel(args[0] ?? '') && Number.isFinite(pct) && pct >= 1 && pct <= MAX_WALLET_SIZE_PCT && args.length >= 3
        ? { ok: true, verb, args }
        : bad(`wallet-set-size needs: <label> <percent 1..${MAX_WALLET_SIZE_PCT}> <reason>`);
    }
    case 'set-wallet-cap': {
      const n = Number(args[0]);
      return Number.isInteger(n) && args.length >= 2 ? { ok: true, verb, args } : bad('set-wallet-cap needs: <number> <reason>');
    }
    default:
      return bad(`unknown command: ${verb}`);
  }
}

export function toMs(iso: string): number {
  const full = iso.length === 10 ? `${iso}T00:00:00Z` : /Z$/.test(iso) ? iso : `${iso}Z`;
  return Date.parse(full);
}

// ---------------------------------------------------------------------------------------------------------
export interface Result {
  code: number;
  out: string;
}
const ok = (out: string): Result => ({ code: 0, out });
const refuse = (why: string): Result => ({ code: 1, out: `REFUSED: ${why}` });
const OUT_CAP = 3_000_000;
const MAX_CONFIG_BYTES = 100_000;
const STARTUP_LINE = /INFO\s+mode=/;

interface PositionRow {
  mint: string;
  source_wallet: string;
  cost_sol: number;
  opened_ts: number;
}
interface ClosedRow {
  id: number;
  mint: string;
  source_wallet: string;
  opened_ts: number;
  closed_ts: number;
  cost_sol: number;
  pnl_sol: number;
  pnl_pct: number;
}

export class Gate {
  constructor(
    private readonly p: Paths = DEFAULT_PATHS,
    private readonly sys: Sys = realSys,
  ) {}

  private get configFile() { return path.join(this.p.app, 'config.yaml'); }
  private get dbFile() { return path.join(this.p.app, 'data', 'bot.db'); }
  private get logFile() { return path.join(this.p.app, 'bot.log'); }
  private ctl(name: string) { return path.join(this.p.control, name); }
  private st(name: string) { return path.join(this.p.state, name); }

  private read(file: string): string | null {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }
  private utcDay() { return this.sys.now().toISOString().slice(0, 10); }
  private delayFloor() { return parseDelayFloor(this.read(this.ctl('LATENCY_FLOOR_MS'))); }
  private stopDate(): string | null {
    const t = (this.read(this.ctl('STOP_DATE')) ?? '').trim().split(/\s+/)[0] ?? '';
    return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null;
  }
  private charterHash(): string | null {
    const t = (this.read(this.ctl('CHARTER.sha256')) ?? '').trim().split(/\s+/)[0] ?? '';
    return /^[0-9a-f]{64}$/.test(t) ? t : null;
  }
  private haltText(): string | null {
    const t = this.read(this.st('HALT'));
    return t === null ? null : t.trim() || '(no reason given)';
  }
  private parseYaml(text: string): Record<string, unknown> {
    const v: unknown = parse(text);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('config is not a YAML mapping');
    return v as Record<string, unknown>;
  }
  private currentConfig(): Record<string, unknown> | null {
    const t = this.read(this.configFile);
    if (t === null) return null;
    try {
      return this.parseYaml(t);
    } catch {
      return null;
    }
  }
  private baselineFlat(): Flat | null {
    const t = this.read(this.ctl('baseline.config.yaml'));
    if (t === null) return null;
    try {
      return flatten(this.parseYaml(t));
    } catch {
      return null;
    }
  }

  /** Things the owner must have set up before agents may change anything. */
  private pinProblems(): string[] {
    const out: string[] = [];
    if (this.baselineFlat() === null) out.push('baseline.config.yaml is missing: the owner must pin the baseline');
    if (this.charterHash() === null) out.push('CHARTER.sha256 is missing: the owner must pin the charter');
    if (this.stopDate() === null) out.push('STOP_DATE is missing or invalid');
    return out;
  }
  /** Pin problems plus anything wrong with the config currently on disk. */
  private allProblems(): string[] {
    const out = this.pinProblems();
    const cfg = this.currentConfig();
    const base = this.baselineFlat();
    if (cfg === null) out.push('config.yaml is missing or not valid YAML');
    else if (base !== null) {
      out.push(...configProblems(flatten(cfg), base, this.delayFloor()));
      out.push(...walletProblems(cfg.wallets, this.baselineWallets(), this.walletCap()));
    }
    return out;
  }
  private baselineWallets(): unknown {
    const t = this.read(this.ctl('baseline.config.yaml'));
    if (t === null) return [];
    try {
      return this.parseYaml(t).wallets;
    } catch {
      return [];
    }
  }
  private walletCapMax(): number {
    const n = Number.parseInt((this.read(this.ctl('WALLET_CAP_MAX')) ?? '').split('\n')[0] ?? '', 10);
    return Number.isInteger(n) && n >= WALLET_CAP_MIN ? n : WALLET_CAP_CEILING;
  }
  /** Agents may change the cap inside WALLET_CAP_MIN..walletCapMax(); default 40. */
  private walletCap(): number {
    const n = Number.parseInt((this.read(this.st('wallet-cap')) ?? '').trim(), 10);
    const v = Number.isInteger(n) ? n : WALLET_CAP_DEFAULT;
    return Math.min(this.walletCapMax(), Math.max(WALLET_CAP_MIN, v));
  }
  private enabledCount(cfg: Record<string, unknown> | null): number {
    const w = cfg?.wallets;
    return Array.isArray(w) ? w.filter((x) => (x as { enabled?: unknown } | null)?.enabled !== false).length : 0;
  }
  private scoutMonthly(): number {
    const n = Number.parseInt((this.read(this.ctl('SCOUT_MONTHLY_REQUESTS')) ?? '').split('\n')[0] ?? '', 10);
    return Number.isInteger(n) && n >= 0 ? n : DEFAULT_SCOUT_MONTHLY;
  }
  private scoutUsed(prefix: string): number {
    return (this.read(this.st('scout-requests.log')) ?? '').split('\n').filter((l) => l.startsWith(prefix)).length;
  }
  private walletChangesToday(kind?: string): number {
    const today = this.utcDay();
    return (this.read(this.st('changes.log')) ?? '')
      .split('\n')
      .filter((l) => l.startsWith(today) && (kind ? l.includes(` ${kind} `) : /\swallet-/.test(l))).length;
  }
  private ended(): boolean {
    const sd = this.stopDate();
    return sd === null || this.utcDay() > sd;
  }
  private startsToday(): number {
    const today = this.utcDay();
    return (this.read(this.st('restarts.log')) ?? '').split('\n').filter((l) => l.startsWith(today)).length;
  }
  private appendState(name: string, line: string) {
    fs.mkdirSync(this.p.state, { recursive: true, mode: 0o700 });
    fs.appendFileSync(this.st(name), `${line}\n`, { mode: 0o600 });
  }
  private withDb<T>(fn: (db: DatabaseSync) => T, fallback: T): T {
    if (!fs.existsSync(this.dbFile)) return fallback;
    const db = new DatabaseSync(this.dbFile, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }
  private openPositions(): PositionRow[] {
    return this.withDb(
      (db) => db.prepare('SELECT mint, source_wallet, cost_sol, opened_ts FROM positions ORDER BY opened_ts').all() as unknown as PositionRow[],
      [],
    );
  }
  private labels(): Map<string, string> {
    const m = new Map<string, string>();
    const wallets = this.currentConfig()?.wallets;
    if (Array.isArray(wallets)) {
      for (const w of wallets as { address?: unknown; label?: unknown }[]) {
        if (typeof w.address === 'string') m.set(w.address, typeof w.label === 'string' ? w.label : w.address.slice(0, 4));
      }
    }
    return m;
  }
  private who(labels: Map<string, string>, wallet: string) { return labels.get(wallet) ?? wallet.slice(0, 4); }
  private iso(ms: number) { return new Date(ms).toISOString().slice(0, 19) + 'Z'; }
  private logLines(): string[] { return (this.read(this.logFile) ?? '').split('\n'); }

  // -------------------------------------------------------------------------------------------------------
  run(line: string, stdin = ''): Result {
    const parsed = parseCommand(line);
    if (!parsed.ok) return refuse(parsed.error);
    try {
      const { verb, args } = parsed;
      switch (verb) {
        case 'status': return this.status();
        case 'log-tail': return this.logTail(Number(args[0]));
        case 'log-since': return this.logSince(toMs(args[0] ?? ''));
        case 'report': return this.report();
        case 'db-open': return this.dbOpen();
        case 'db-closed': return this.dbClosed(toMs(args[0] ?? ''));
        case 'db-by-wallet': return this.dbByWallet(toMs(args[0] ?? ''));
        case 'get-config': return ok(this.read(this.configFile) ?? '(config.yaml missing)');
        case 'set-config': return this.setConfig(stdin, args.join(' '));
        case 'start': return this.start(args.join(' '));
        case 'stop': return this.stop();
        case 'halt': return this.halt(args.join(' '));
        case 'day-stats': return this.dayStats(args[0] ?? '');
        case 'changes-since': return this.changesSince(toMs(args[0] ?? ''));
        case 'latency': return this.latency(toMs(args[0] ?? ''));
        case 'scout': return this.scout(args[0] ?? '30', args[1] ?? 'realized');
        case 'scout-wallet': return this.scoutWallet(args[0] ?? '');
        case 'wallet-enable': return this.walletToggle(args[0] ?? '', true, args.slice(1).join(' '));
        case 'wallet-disable': return this.walletToggle(args[0] ?? '', false, args.slice(1).join(' '));
        case 'wallet-add': return this.walletAdd(args[0] ?? '', args[1] ?? '', args[2] ?? '', args.slice(3).join(' '));
        case 'wallet-set-size': return this.walletSetSize(args[0] ?? '', Number(args[1]), args.slice(2).join(' '));
        case 'set-wallet-cap': return this.setWalletCap(Number(args[0]), args.slice(1).join(' '));
        default: return refuse(`unknown command: ${verb}`);
      }
    } catch (e) {
      return { code: 1, out: `ERROR: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  private status(): Result {
    const lines = this.logLines();
    const lastStart = lines.reduce((acc, l, i) => (STARTUP_LINE.test(l) ? i : acc), -1);
    const since = lastStart >= 0 ? lines.slice(lastStart) : lines;
    const pos = this.openPositions();
    const cfg = this.currentConfig();
    const delay = cfg ? (cfg.dryRun as Record<string, unknown> | undefined)?.simulatedDelayMs : undefined;
    const problems = this.allProblems();
    const sd = this.stopDate();
    const halt = this.haltText();
    const active = this.sys.isActive();
    const lastStatus = [...lines].reverse().find((l) => /INFO\s+status:/.test(l));
    return ok(
      [
        `service: ${active ? 'active' : 'inactive'}${active ? ` (since ${this.sys.activeSince()})` : ''}`,
        `open positions: ${pos.length}${pos.length ? ` (${pos.map((x) => x.mint.slice(0, 4)).join(', ')})` : ''}`,
        `starts today (UTC): ${this.startsToday()}/${MAX_STARTS_PER_DAY}`,
        `experiment ends after: ${sd ?? 'NOT SET'}${this.ended() ? '  -> ENDED (no changes or starts allowed)' : ''}`,
        `HALT: ${halt ?? 'none'}`,
        `delay floor ms: ${this.delayFloor()} | simulatedDelayMs now: ${JSON.stringify(delay)}`,
        `wallets enabled: ${this.enabledCount(cfg)}/${this.walletCap()} (cap range ${WALLET_CAP_MIN}..${this.walletCapMax()}) | wallet changes today: ${this.walletChangesToday()}/${MAX_WALLET_CHANGES_PER_DAY}, adds ${this.walletChangesToday('wallet-add')}/${MAX_WALLET_ADDS_PER_DAY}`,
        `data API requests: today ${this.scoutUsed(this.utcDay())}/${MAX_SCOUT_PER_DAY}, this month ${this.scoutUsed(this.utcDay().slice(0, 7))}/${this.scoutMonthly()}`,
        `charter pinned sha256: ${this.charterHash() ?? 'NOT PINNED'}`,
        `guard: ${problems.length ? 'FAIL\n  - ' + problems.join('\n  - ') : 'OK'}`,
        `last start line: ${lastStart >= 0 ? (lines[lastStart] ?? '').slice(0, 140) : '-'}`,
        `429 retries since last start: ${since.filter((l) => /429 Too Many Requests/.test(l)).length}`,
        `ERROR lines since last start: ${since.filter((l) => /\sERROR\s/.test(l)).length}`,
        `last status line: ${(lastStatus ?? '-').slice(0, 220)}`,
        `server time utc: ${this.sys.now().toISOString()}`,
      ].join('\n'),
    );
  }

  private logTail(n: number): Result {
    const lines = this.logLines();
    if (lines[lines.length - 1] === '') lines.pop();
    return ok(lines.slice(-n).join('\n'));
  }

  private logSince(sinceMs: number): Result {
    const kept: string[] = [];
    let inRange = false;
    let size = 0;
    for (const l of this.logLines()) {
      if (/^\d{4}-\d{2}-\d{2}T/.test(l)) inRange = Date.parse(l.slice(0, 24)) >= sinceMs;
      if (!inRange) continue;
      size += l.length + 1;
      if (size > OUT_CAP) {
        kept.push('... output truncated, ask for a later start time');
        break;
      }
      kept.push(l);
    }
    return ok(kept.join('\n'));
  }

  private report(): Result {
    const r = spawnSync(process.execPath, ['loose-report.mjs', 'bot.log'], { cwd: this.p.app, encoding: 'utf8', timeout: 30_000 });
    return ok(`${r.stdout ?? ''}${r.stderr ?? ''}`.trim() || '(no report output)');
  }

  private dbOpen(): Result {
    const labels = this.labels();
    const rows = this.openPositions();
    return ok(
      rows.length
        ? rows.map((r) => `${r.mint.slice(0, 6)} wallet ${this.who(labels, r.source_wallet)} cost ${r.cost_sol.toFixed(4)} SOL opened ${this.iso(r.opened_ts)}`).join('\n')
        : 'no open positions',
    );
  }

  private closedSince(sinceMs: number): ClosedRow[] {
    return this.withDb(
      (db) =>
        db
          .prepare(
            'SELECT id, mint, source_wallet, opened_ts, closed_ts, cost_sol, pnl_sol, pnl_pct FROM closed_positions WHERE closed_ts >= ? ORDER BY closed_ts LIMIT 2000',
          )
          .all(sinceMs) as unknown as ClosedRow[],
      [],
    );
  }

  private dbClosed(sinceMs: number): Result {
    const labels = this.labels();
    const rows = this.closedSince(sinceMs).slice(-500);
    return ok(
      rows.length
        ? rows
            .map((r) => `${this.iso(r.closed_ts)} ${r.mint.slice(0, 6)} ${this.who(labels, r.source_wallet)} held ${Math.round((r.closed_ts - r.opened_ts) / 1000)}s cost ${r.cost_sol.toFixed(4)} pnl ${r.pnl_sol.toFixed(4)} SOL ${r.pnl_pct.toFixed(1)}%`)
            .join('\n')
        : 'no closed positions in that period',
    );
  }

  private dbByWallet(sinceMs: number): Result {
    const labels = this.labels();
    const by = new Map<string, ClosedRow[]>();
    for (const r of this.closedSince(sinceMs)) by.set(r.source_wallet, [...(by.get(r.source_wallet) ?? []), r]);
    if (!by.size) return ok('no closed positions in that period');
    const all = [...by.values()].flat();
    const fmt = (name: string, rows: ClosedRow[]) => {
      const wins = rows.filter((r) => r.pnl_sol > 0).length;
      const avg = rows.reduce((a, r) => a + r.pnl_pct, 0) / rows.length;
      const sum = rows.reduce((a, r) => a + r.pnl_sol, 0);
      return `${name.padEnd(10)} ${String(rows.length).padStart(3)} closed, wins ${wins}/${rows.length}, avg ${avg.toFixed(1)}%, PnL ${sum.toFixed(4)} SOL`;
    };
    return ok(
      [fmt('ALL', all), ...[...by.entries()].sort((a, b) => b[1].length - a[1].length).map(([w, rows]) => fmt(this.who(labels, w), rows))].join('\n'),
    );
  }

  private setConfig(stdin: string, reason: string): Result {
    const halt = this.haltText();
    if (halt) return refuse(`HALT is set: ${halt}`);
    if (this.ended()) return refuse('the experiment has ended (or STOP_DATE is not set)');
    const pins = this.pinProblems();
    if (pins.length) return refuse(`not ready: ${pins.join('; ')}`);
    if (!stdin.trim()) return refuse('no config received on stdin');
    if (Buffer.byteLength(stdin) > MAX_CONFIG_BYTES) return refuse('config is too large');
    const baseline = this.baselineFlat();
    const current = this.currentConfig();
    if (baseline === null || current === null) return refuse('baseline or current config is unreadable');
    let next: Record<string, unknown>;
    try {
      next = this.parseYaml(stdin);
    } catch (e) {
      return refuse(`config is not valid YAML: ${e instanceof Error ? e.message : String(e)}`);
    }
    const nextFlat = flatten(next);
    const problems = [...configProblems(nextFlat, baseline, this.delayFloor()), ...walletProblems(next.wallets, this.baselineWallets(), this.walletCap())];
    if (problems.length) return refuse(`the new config breaks the rules:\n  - ${problems.join('\n  - ')}`);
    const changes = diffKeys(flatten(current), nextFlat);
    if (changes.some((c) => c.key === 'wallets' || c.key.startsWith('wallets.'))) {
      return refuse('the wallet list cannot be changed with set-config: use wallet-enable, wallet-disable, wallet-add or wallet-set-size');
    }
    if (changes.length === 0) return ok('no change: the new config equals the current one');
    if (changes.length > 1) {
      return refuse(`one change at a time, but ${changes.length} settings differ: ${changes.map((c) => c.key).join(', ')}`);
    }
    const only = changes[0];
    if (!only || !(only.key in tunable(this.delayFloor()))) return refuse('that setting is not on the tunable list');

    const stamp = this.sys.now().toISOString().replace(/[:.]/g, '-');
    fs.mkdirSync(this.p.state, { recursive: true, mode: 0o700 });
    fs.copyFileSync(this.configFile, this.st(`config.${stamp}.yaml`));
    const tmp = `${this.configFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, stdin, { mode: 0o600 });
    fs.renameSync(tmp, this.configFile);
    this.appendState('changes.log', `${this.sys.now().toISOString()} ${only.key} ${JSON.stringify(only.from)} -> ${JSON.stringify(only.to)} | ${reason || 'no reason given'}`);
    return ok(`config updated: ${only.key} ${JSON.stringify(only.from)} -> ${JSON.stringify(only.to)}. A restart is needed for it to take effect: stop (only works while flat), then start "<reason>".`);
  }

  // ----- recap and latency (read only) ---------------------------------------------------------------------
  private inDay(day: string): string[] {
    const start = toMs(day);
    const end = start + 86_400_000;
    const kept: string[] = [];
    let inRange = false;
    for (const l of this.logLines()) {
      if (/^\d{4}-\d{2}-\d{2}T/.test(l)) {
        const t = Date.parse(l.slice(0, 24));
        inRange = t >= start && t < end;
      }
      if (inRange) kept.push(l);
    }
    return kept;
  }

  private dayStats(day: string): Result {
    const start = toMs(day);
    const rows = this.closedSince(start).filter((r) => r.closed_ts < start + 86_400_000);
    const labels = this.labels();
    const lines: string[] = [`DAY ${day} (UTC)`];
    if (rows.length === 0) lines.push('closed trades: 0');
    else {
      const avg = (rs: ClosedRow[]) => (rs.length ? rs.reduce((a, r) => a + r.pnl_pct, 0) / rs.length : 0);
      const best = rows.reduce((a, r) => (r.pnl_pct > a.pnl_pct ? r : a));
      const worst = rows.reduce((a, r) => (r.pnl_pct < a.pnl_pct ? r : a));
      const rest = rows.filter((r) => r !== best);
      const wins = rows.filter((r) => r.pnl_sol > 0).length;
      lines.push(
        `closed trades: ${rows.length}, wins ${wins}/${rows.length}, avg ${avg(rows).toFixed(1)}%, avg without best ${avg(rest).toFixed(1)}%, PnL ${rows.reduce((a, r) => a + r.pnl_sol, 0).toFixed(4)} SOL`,
        `best ${best.pnl_pct.toFixed(1)}% (${this.who(labels, best.source_wallet)}), worst ${worst.pnl_pct.toFixed(1)}% (${this.who(labels, worst.source_wallet)})`,
      );
      const by = new Map<string, number>();
      for (const r of rows) by.set(r.source_wallet, (by.get(r.source_wallet) ?? 0) + r.pnl_sol);
      const ranked = [...by.entries()].sort((a, b) => b[1] - a[1]);
      const f = ([w, p]: [string, number]) => `${this.who(labels, w)} ${p.toFixed(4)}`;
      lines.push(`best wallets (SOL): ${ranked.slice(0, 3).map(f).join(', ')}`, `worst wallets (SOL): ${ranked.slice(-3).reverse().map(f).join(', ')}`);
    }
    const dayLog = this.inDay(day);
    const starts = (this.read(this.st('restarts.log')) ?? '').split('\n').filter((l) => l.startsWith(day));
    lines.push(
      `bot starts: ${starts.length} | 429 retries in log: ${dayLog.filter((l) => /429 Too Many Requests/.test(l)).length} | ERROR lines: ${dayLog.filter((l) => /\sERROR\s/.test(l)).length} | log lines: ${dayLog.length}`,
      `data API requests that day: ${this.scoutUsed(day)}`,
    );
    const changes = (this.read(this.st('changes.log')) ?? '').split('\n').filter((l) => l.startsWith(day));
    lines.push(`changes recorded by the gate: ${changes.length}`, ...changes.map((c) => `  ${c}`));
    return ok(lines.join('\n'));
  }

  private changesSince(sinceMs: number): Result {
    const kept = (this.read(this.st('changes.log')) ?? '').split('\n').filter((l) => l && Date.parse(l.slice(0, 24)) >= sinceMs);
    return ok(kept.length ? kept.join('\n') : 'no changes recorded in that period');
  }

  /** Detection-to-fill delay of copied buys (our trade time minus the target's swap time), from the database. */
  private latency(sinceMs: number): Result {
    const rows = this.withDb(
      (db) =>
        db
          .prepare(
            "SELECT t.status AS status, t.ts AS ts, s.ts AS sts FROM trades t JOIN target_swaps s ON s.signature = t.target_signature WHERE lower(t.side) = 'buy' AND t.ts >= ? LIMIT 20000",
          )
          .all(sinceMs) as unknown as { status: string; ts: number; sts: number }[],
      [],
    );
    if (!rows.length) return ok('no copied buys with a matching target swap in that period');
    const ms = (v: number) => (v < 1e12 ? v * 1000 : v);
    const by = new Map<string, number[]>();
    for (const r of rows) by.set(r.status, [...(by.get(r.status) ?? []), ms(r.ts) - ms(r.sts)]);
    const q = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor(p * a.length))] ?? 0;
    const cfg = this.currentConfig();
    const sim = (cfg?.dryRun as Record<string, unknown> | undefined)?.simulatedDelayMs;
    const out = [`target swap -> our trade record, seconds (simulatedDelayMs now ${JSON.stringify(sim)}; it is part of the filled numbers)`];
    for (const [status, v] of by) {
      v.sort((a, b) => a - b);
      out.push(`${status.padEnd(9)} n=${String(v.length).padStart(4)} p50 ${(q(v, 0.5) / 1000).toFixed(1)}s p90 ${(q(v, 0.9) / 1000).toFixed(1)}s max ${((v[v.length - 1] ?? 0) / 1000).toFixed(1)}s`);
    }
    return ok(out.join('\n'));
  }

  // ----- wallet scouting (data API, budgeted) ----------------------------------------------------------------
  private dataKey(): string | null {
    const m = /^SOLANATRACKER_DATA_KEY=(.+)$/m.exec(this.read(path.join(this.p.app, '.env')) ?? '');
    const v = m?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
    return v || null;
  }

  private dataGet(kind: string, pathAndQuery: string): { err: string } | { json: unknown } {
    const key = this.dataKey();
    if (!key) return { err: 'no data API key: the owner must add SOLANATRACKER_DATA_KEY to the paper VM .env' };
    const day = this.utcDay();
    if ((this.read(this.st('scout-429.log')) ?? '').split('\n').some((l) => l.startsWith(day))) return { err: 'the data API answered 429 earlier today: no more requests until tomorrow (UTC)' };
    if (this.scoutUsed(day) >= MAX_SCOUT_PER_DAY) return { err: `daily data API budget used (${MAX_SCOUT_PER_DAY} requests)` };
    if (this.scoutUsed(day.slice(0, 7)) >= this.scoutMonthly()) return { err: `monthly data API budget used (${this.scoutMonthly()} requests, set by the owner)` };
    this.appendState('scout-requests.log', `${this.sys.now().toISOString()} ${kind}`);
    const r = this.sys.httpGet(`${DATA_API}${pathAndQuery}`, key);
    if (r.status === 429) {
      this.appendState('scout-429.log', `${this.sys.now().toISOString()} ${kind}`);
      return { err: 'data API answered 429 (quota or rate limit): scouting stopped for today' };
    }
    if (r.status !== 200) return { err: `data API answered ${r.status}: ${r.body.slice(0, 120).replace(/[\r\n]+/g, ' ')}` };
    try {
      return { json: JSON.parse(r.body) as unknown };
    } catch {
      return { err: 'data API reply was not JSON' };
    }
  }

  private candidates(): Record<string, Record<string, unknown>> {
    try {
      return JSON.parse(this.read(this.st('scout-candidates.json')) ?? '{}') as Record<string, Record<string, unknown>>;
    } catch {
      return {};
    }
  }
  private saveCandidates(c: Record<string, Record<string, unknown>>) {
    fs.mkdirSync(this.p.state, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.st('scout-candidates.json'), JSON.stringify(c), { mode: 0o600 });
  }
  private configuredAddresses(): Set<string> {
    const w = this.currentConfig()?.wallets;
    return new Set(Array.isArray(w) ? (w as { address?: unknown }[]).map((x) => String(x.address)) : []);
  }

  private scout(days: string, sort: string): Result {
    const halt = this.haltText();
    if (halt) return refuse(`HALT is set: ${halt}`);
    if (this.ended()) return refuse('the experiment has ended');
    const r = this.dataGet('leaderboard', `/v2/pnl/leaderboard/top?days=${days}&sort=${sort}&direction=desc&limit=30&minTrades=50&minDays=3&minClosedTokens=${VET.minClosedTokens}`);
    if ('err' in r) return refuse(r.err);
    const list = ((r.json as { traders?: unknown }).traders ?? []) as Record<string, unknown>[];
    const have = this.configuredAddresses();
    const store = this.candidates();
    const lines: string[] = [];
    let bots = 0;
    let thin = 0;
    const n = (v: unknown) => (typeof v === 'number' ? v : Number(v));
    for (const t of Array.isArray(list) ? list : []) {
      const w = String(t.wallet ?? '');
      if (!isWalletAddress(w) || have.has(w)) continue;
      const period = (t.period ?? {}) as Record<string, unknown>;
      const counts = (t.counts ?? {}) as Record<string, unknown>;
      const tokens = (t.tokens ?? {}) as Record<string, unknown>;
      const row = { winRate: n(t.winRate), realized: n(period.realized), trades: n(counts.trades), closed: n(tokens.closed), days: n(period.tradingDays), seen: this.sys.now().toISOString() };
      // The top of a profit leaderboard is mostly bots with millions of trades: not copyable by us.
      if (row.trades / Math.max(1, row.days) > VET.maxTradesPerDay) {
        bots++;
        continue;
      }
      if (!(row.closed >= VET.minClosedTokens)) {
        thin++;
        continue;
      }
      store[w] = { ...(store[w] ?? {}), ...row };
      lines.push(`${w} winRate ${row.winRate} realized ${row.realized} trades ${row.trades} closedTokens ${row.closed} tradingDays ${row.days}`);
    }
    this.saveCandidates(store);
    const skipped = `skipped ${bots} likely bots (over ${VET.maxTradesPerDay} trades/day) and ${thin} with under ${VET.minClosedTokens} closed tokens`;
    return ok(
      lines.length
        ? `${lines.length} candidates not in the roster (stored; vet one with scout-wallet <address>); ${skipped}:\n${lines.join('\n')}`
        : `no usable new candidates; ${skipped}`,
    );
  }

  private scoutWallet(address: string): Result {
    const halt = this.haltText();
    if (halt) return refuse(`HALT is set: ${halt}`);
    if (this.ended()) return refuse('the experiment has ended');
    const store = this.candidates();
    if (!store[address]) return refuse('that address was not in a scout result: run scout first');
    const r = this.dataGet('wallet', `/v2/pnl/wallets/${address}`);
    if ('err' in r) return refuse(r.err);
    const j = r.json as { summary?: Record<string, unknown>; analysis?: Record<string, unknown> };
    const sum = j.summary ?? {};
    const ana = j.analysis ?? {};
    const num = (v: unknown) => (typeof v === 'number' ? v : Number(v));
    const rawWin = num(ana.winRate);
    const winPct = rawWin > 0 && rawWin <= 1 ? rawWin * 100 : rawWin;
    const closed = num((ana.tokens as Record<string, unknown> | undefined)?.closed);
    const hold = num((sum.timing as Record<string, unknown> | undefined)?.avgHoldTimeSecs);
    const realized = num((sum.pnl as Record<string, unknown> | undefined)?.realized);
    const fails: string[] = [];
    const pace = num(store[address]?.trades) / Math.max(1, num(store[address]?.days));
    if (pace > VET.maxTradesPerDay) fails.push(`${pace.toFixed(0)} trades/day looks like a bot (max ${VET.maxTradesPerDay})`);
    if (!(realized > 0)) fails.push(`realized PnL not positive (${realized})`);
    if (!(closed >= VET.minClosedTokens)) fails.push(`closed tokens ${closed} < ${VET.minClosedTokens}`);
    if (!(winPct >= VET.minWinRatePct)) fails.push(`win rate ${winPct.toFixed(1)}% < ${VET.minWinRatePct}%`);
    if (!(hold >= VET.minAvgHoldSec)) fails.push(`average hold ${hold}s < ${VET.minAvgHoldSec}s (too fast to copy)`);
    store[address] = { ...store[address], vetted: fails.length === 0, vettedAt: this.sys.now().toISOString(), winPct, closed, hold, realized };
    this.saveCandidates(store);
    return ok(`${address}: winRate ${winPct.toFixed(1)}%, closed tokens ${closed}, avg hold ${hold}s, realized ${realized}\n${fails.length ? `NOT VETTED: ${fails.join('; ')}` : 'VETTED: wallet-add is now allowed for this address'}`);
  }

  // ----- wallet list changes (the only way the wallet list changes) ---------------------------------------------
  private walletPrecheck(kind: string): Result | null {
    const halt = this.haltText();
    if (halt) return refuse(`HALT is set: ${halt}`);
    if (this.ended()) return refuse('the experiment has ended (or STOP_DATE is not set)');
    const pins = this.pinProblems();
    if (pins.length) return refuse(`not ready: ${pins.join('; ')}`);
    if (this.walletChangesToday() >= MAX_WALLET_CHANGES_PER_DAY) return refuse(`already ${MAX_WALLET_CHANGES_PER_DAY} wallet changes today (UTC)`);
    if (kind === 'wallet-add' && this.walletChangesToday('wallet-add') >= MAX_WALLET_ADDS_PER_DAY) return refuse(`already ${MAX_WALLET_ADDS_PER_DAY} wallets added today (UTC)`);
    return null;
  }

  /** Edits the wallet list in place (comments kept), re-checks every rule, backs up and writes the file. */
  private editWallets(kind: string, desc: string, reason: string, edit: (doc: Document, seq: YAMLSeq) => string | null): Result {
    const text = this.read(this.configFile);
    if (text === null) return refuse('config.yaml is missing');
    const doc = parseDocument(text);
    const seq = doc.get('wallets', true);
    if (!isSeq(seq)) return refuse('config has no wallets list');
    const err = edit(doc, seq);
    if (err) return refuse(err);
    const next = String(doc);
    const baseline = this.baselineFlat();
    let nextObj: Record<string, unknown>;
    try {
      nextObj = this.parseYaml(next);
    } catch (e) {
      return refuse(`edit produced invalid YAML: ${e instanceof Error ? e.message : String(e)}`);
    }
    const problems = [...configProblems(flatten(nextObj), baseline ?? {}, this.delayFloor()), ...walletProblems(nextObj.wallets, this.baselineWallets(), this.walletCap())];
    if (problems.length) return refuse(`the change breaks the rules:\n  - ${problems.join('\n  - ')}`);
    fs.mkdirSync(this.p.state, { recursive: true, mode: 0o700 });
    fs.copyFileSync(this.configFile, this.st(`config.${this.sys.now().toISOString().replace(/[:.]/g, '-')}.yaml`));
    const tmp = `${this.configFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, next, { mode: 0o600 });
    fs.renameSync(tmp, this.configFile);
    this.appendState('changes.log', `${this.sys.now().toISOString()} ${kind} ${desc} | ${reason}`);
    return ok(`done: ${kind} ${desc}. The bot loads wallets at start: it takes effect after stop (flat) and start.`);
  }

  private findWallet(seq: YAMLSeq, label: string): YAMLMap | null {
    const hits = seq.items.filter((i): i is YAMLMap => isMap(i) && i.get('label') === label);
    return hits.length === 1 ? (hits[0] ?? null) : null;
  }

  private walletToggle(label: string, enable: boolean, reason: string): Result {
    const kind = enable ? 'wallet-enable' : 'wallet-disable';
    const pre = this.walletPrecheck(kind);
    if (pre) return pre;
    return this.editWallets(kind, label, reason, (_doc, seq) => {
      const w = this.findWallet(seq, label);
      if (!w) return `no single wallet with label ${label}`;
      w.set('enabled', enable);
      return null;
    });
  }

  private walletSetSize(label: string, pct: number, reason: string): Result {
    const pre = this.walletPrecheck('wallet-set-size');
    if (pre) return pre;
    return this.editWallets('wallet-set-size', `${label} ${pct}%`, reason, (doc, seq) => {
      const w = this.findWallet(seq, label);
      if (!w) return `no single wallet with label ${label}`;
      const node = doc.createNode({ mode: 'percent_of_balance', value: pct }) as YAMLMap;
      node.flow = true;
      w.set('sizing', node);
      return null;
    });
  }

  private walletAdd(address: string, label: string, region: string, reason: string): Result {
    const pre = this.walletPrecheck('wallet-add');
    if (pre) return pre;
    const c = this.candidates()[address];
    if (!c || c.vetted !== true) return refuse('that address is not a vetted candidate: scout, then scout-wallet it, and it must pass the vetting');
    if (this.sys.now().getTime() - Date.parse(String(c.vettedAt)) > 7 * 86_400_000) return refuse('the vetting is older than 7 days: vet it again');
    if (this.configuredAddresses().has(address)) return refuse('that wallet is already in the config');
    if (this.enabledCount(this.currentConfig()) + 1 > this.walletCap()) return refuse(`wallet cap reached (${this.walletCap()} enabled): disable a loser first or raise the cap with set-wallet-cap`);
    return this.editWallets('wallet-add', `${label} ${address}`, reason, (doc, seq) => {
      if (this.findWallet(seq, label)) return `label ${label} is already used`;
      const node = doc.createNode({ address, label, region, enabled: true, sizing: { mode: 'percent_of_balance', value: NEW_WALLET_SIZE_PCT } }) as YAMLMap;
      node.flow = true;
      seq.add(node);
      return null;
    });
  }

  private setWalletCap(n: number, reason: string): Result {
    const halt = this.haltText();
    if (halt) return refuse(`HALT is set: ${halt}`);
    if (this.ended()) return refuse('the experiment has ended');
    if (this.pinProblems().length) return refuse('not ready: the owner must pin first');
    const max = this.walletCapMax();
    if (n < WALLET_CAP_MIN || n > max) return refuse(`the cap must be ${WALLET_CAP_MIN}..${max} (the top is set by the owner in WALLET_CAP_MAX)`);
    const before = this.walletCap();
    fs.mkdirSync(this.p.state, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.st('wallet-cap'), `${n}\n`, { mode: 0o600 });
    this.appendState('changes.log', `${this.sys.now().toISOString()} set-wallet-cap ${before} -> ${n} | ${reason}`);
    return ok(`wallet cap ${before} -> ${n}`);
  }

  private start(reason: string): Result {
    const halt = this.haltText();
    if (halt) return refuse(`HALT is set: ${halt}`);
    if (this.ended()) return refuse('the experiment has ended (or STOP_DATE is not set)');
    const problems = this.allProblems();
    if (problems.length) return refuse(`guard failed:\n  - ${problems.join('\n  - ')}`);
    if (this.sys.isActive()) return refuse('the bot is already running (stop it first, while flat)');
    if (this.startsToday() >= MAX_STARTS_PER_DAY) return refuse(`already ${MAX_STARTS_PER_DAY} starts today (UTC)`);

    const before = fs.existsSync(this.logFile) ? fs.statSync(this.logFile).size : 0;
    this.appendState('restarts.log', `${this.sys.now().toISOString()} ${reason}`);
    this.sys.start();
    for (let i = 0; i < 30; i++) {
      this.sys.sleep(1000);
      const fresh = (fs.existsSync(this.logFile) ? fs.readFileSync(this.logFile).subarray(before).toString('utf8') : '').split('\n');
      const line = fresh.find((l) => STARTUP_LINE.test(l));
      if (!line) continue;
      if (!/mode=dry-run/.test(line)) {
        this.sys.stop();
        return refuse(`startup line did not say dry-run, bot stopped: ${line.slice(0, 120)}`);
      }
      return ok(`started: ${line.slice(0, 160)}`);
    }
    return { code: 1, out: 'no startup line within 30 s: run status and read the end of the log' };
  }

  private stop(): Result {
    if (!this.sys.isActive()) return ok('the bot is not running');
    const pos = this.openPositions();
    if (pos.length) return refuse(`${pos.length} open position(s): stop only when flat, a stop leaves exits unmanaged`);
    this.sys.stop();
    for (let i = 0; i < 20 && this.sys.isActive(); i++) this.sys.sleep(1000);
    return this.sys.isActive() ? { code: 1, out: 'stop was requested but the service is still active' } : ok('stopped');
  }

  private halt(reason: string): Result {
    this.appendState('HALT', `${this.sys.now().toISOString()} ${reason}`);
    return ok('HALT set: no changes or starts are possible until the owner removes the HALT file');
  }
}

// ---------------------------------------------------------------------------------------------------------
const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const line = process.argv[2] ?? '';
  const parsed = parseCommand(line);
  const stdin = parsed.ok && parsed.verb === 'set-config' ? fs.readFileSync(0, 'utf8') : '';
  const r = new Gate().run(line, stdin);
  process.stdout.write(`${r.out}\n`);
  process.exit(r.code);
}
