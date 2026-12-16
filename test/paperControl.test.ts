import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { Gate, parseCommand, type Paths, type Sys } from '../src/paperControl/gate.js';
import { configProblems, diffKeys, flatten, parseDelayFloor, walletProblems } from '../src/paperControl/guard.js';
import { parse as parseYamlText } from 'yaml';

// ---- fixtures ---------------------------------------------------------------------------------------
const baseConfig = () => ({
  mode: 'dry-run',
  copyTrading: true,
  wallets: [
    { address: 'WalletOneAAAA', label: 'one' },
    { address: 'WalletTwoBBBB', label: 'two', enabled: false },
  ],
  defaults: { sizing: { mode: 'percent_of_balance', value: 6 } },
  limits: {
    requireLivePrice: true,
    rejectMintAuthority: true,
    rejectFreezeAuthority: true,
    maxDailyLossPercent: 25,
    maxPriceDriftPercent: 15,
    stopLossPercent: 50,
    minLiquidityUsd: 5000,
    minCurveLiquidityUsd: 1500,
    minTargetBuySol: 0.02,
    maxOpenPositions: 5,
    blocklist: [],
  },
  dryRun: {
    useJupiterQuotes: true,
    simulatedDelayMs: 1500,
    assumedSlippagePercent: 1,
    platformFeePercent: 1,
    feePerTradeSol: 0.0002,
    networkFeeSol: 0.000005,
    tokenAccountRentSol: 0.00203928,
    curveFeePercent: 1.25,
    dexFeePercent: 0.3,
    startingBalanceSol: 0.5,
  },
});
type Cfg = ReturnType<typeof baseConfig>;
const flat = (c: Cfg) => flatten(c);

class FakeSys implements Sys {
  active = false;
  startLine = '2026-11-21T12:00:01.000Z INFO  mode=dry-run, wallets=2';
  starts = 0;
  stops = 0;
  constructor(private logFile: string, public clock = new Date('2026-11-21T12:00:00Z')) {}
  isActive() { return this.active; }
  start() { this.starts++; this.active = true; fs.appendFileSync(this.logFile, `${this.startLine}\n`); }
  stop() { this.stops++; this.active = false; }
  activeSince() { return 'Fri 2026-11-21 12:00:01 UTC'; }
  sleep() {}
  now() { return this.clock; }
  http: { status: number; body: string } = { status: 200, body: '{}' };
  httpCalls: string[] = [];
  httpGet(url: string) { this.httpCalls.push(url); return this.http; }
}

function setup(opts: { pinned?: boolean; stopDate?: string; floor?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'goof-gate-'));
  const p: Paths = { app: path.join(root, 'app'), control: path.join(root, 'control'), state: path.join(root, 'app', 'state') };
  fs.mkdirSync(path.join(p.app, 'data'), { recursive: true });
  fs.mkdirSync(p.control, { recursive: true });
  fs.writeFileSync(path.join(p.app, 'config.yaml'), stringify(baseConfig()));
  fs.writeFileSync(path.join(p.app, 'bot.log'), '2026-11-20T08:51:21.380Z INFO  mode=dry-run, wallets=2\n');
  fs.writeFileSync(path.join(p.control, 'LATENCY_FLOOR_MS'), opts.floor ?? '1500\n# comment\n');
  fs.writeFileSync(path.join(p.control, 'STOP_DATE'), `${opts.stopDate ?? '2026-11-27'}\n`);
  if (opts.pinned !== false) {
    fs.writeFileSync(path.join(p.control, 'baseline.config.yaml'), stringify(baseConfig()));
    fs.writeFileSync(path.join(p.control, 'CHARTER.sha256'), `${'a'.repeat(64)}\n`);
  }
  const db = new DatabaseSync(path.join(p.app, 'data', 'bot.db'));
  db.exec(`CREATE TABLE positions (mint TEXT PRIMARY KEY, source_wallet TEXT NOT NULL, token_amount REAL NOT NULL, cost_sol REAL NOT NULL, opened_ts INTEGER NOT NULL);
    CREATE TABLE closed_positions (id INTEGER PRIMARY KEY AUTOINCREMENT, mode TEXT NOT NULL, mint TEXT NOT NULL, source_wallet TEXT NOT NULL, opened_ts INTEGER NOT NULL, closed_ts INTEGER NOT NULL, cost_sol REAL NOT NULL, proceeds_sol REAL NOT NULL, pnl_sol REAL NOT NULL, pnl_pct REAL NOT NULL, sol_pln REAL);`);
  db.close();
  const sys = new FakeSys(path.join(p.app, 'bot.log'));
  return { p, sys, gate: new Gate(p, sys) };
}
const withDb = (p: Paths, fn: (db: DatabaseSync) => void) => {
  const db = new DatabaseSync(path.join(p.app, 'data', 'bot.db'));
  try { fn(db); } finally { db.close(); }
};
const configWith = (edit: (c: Cfg) => void) => {
  const c = baseConfig();
  edit(c);
  return stringify(c);
};

// ---- guard ------------------------------------------------------------------------------------------
test('guard: baseline config has no problems; realism floors and the delay floor are enforced', () => {
  assert.deepEqual(configProblems(flat(baseConfig()), flat(baseConfig()), 1500), []);
  const c = baseConfig();
  c.dryRun.simulatedDelayMs = 1000;
  const p = configProblems(flat(c), flat(baseConfig()), 1500);
  assert.ok(p.some((x) => x.includes('floor: dryRun.simulatedDelayMs')), p.join('|'));
  c.dryRun.simulatedDelayMs = 1500;
  c.dryRun.platformFeePercent = 0.5;
  assert.ok(configProblems(flat(c), flat(baseConfig()), 1500).some((x) => x.includes('platformFeePercent')));
});

test('guard: the delay may be lowered only to the owner-set floor', () => {
  const c = baseConfig();
  c.dryRun.simulatedDelayMs = 600;
  assert.ok(configProblems(flat(c), flat(baseConfig()), 1500).length > 0, 'floor 1500: 600 is refused');
  assert.deepEqual(configProblems(flat(c), flat(baseConfig()), 600), [], 'floor 600: 600 is allowed');
  c.dryRun.simulatedDelayMs = 400;
  assert.ok(configProblems(flat(c), flat(baseConfig()), 600).length > 0, 'below the floor is refused');
  const gone = baseConfig() as unknown as { dryRun: Record<string, unknown> };
  delete gone.dryRun.simulatedDelayMs;
  assert.ok(configProblems(flatten(gone), flat(baseConfig()), 600).length > 0, 'removing the delay is refused');
  assert.equal(parseDelayFloor('abc'), 1500);
  assert.equal(parseDelayFloor(null), 1500);
  assert.equal(parseDelayFloor('600\n# why'), 600);
  assert.equal(parseDelayFloor('-5'), 1500);
});

test('guard: tunable keys need a range, everything else must equal the baseline', () => {
  const ok = (edit: (c: Cfg) => void) => { const c = baseConfig(); edit(c); return configProblems(flat(c), flat(baseConfig()), 1500); };
  assert.deepEqual(ok((c) => { c.limits.maxPriceDriftPercent = 12; }), []);
  assert.ok(ok((c) => { c.limits.maxPriceDriftPercent = 25; }).length > 0, 'drift out of range');
  assert.ok(ok((c) => { c.limits.stopLossPercent = 0; }).length > 0, 'stop loss off');
  assert.deepEqual(ok((c) => { c.limits.maxOpenPositions = 8; }), [], 'up to 8 open positions allowed');
  assert.ok(ok((c) => { c.limits.maxOpenPositions = 9; }).length > 0, 'more than 8 open positions');
  assert.deepEqual(ok((c) => { c.wallets[1] = { address: 'WalletTwoBBBB', label: 'two', enabled: true } as never; }), [], 'wallets are judged by walletProblems, not here');
  assert.ok(ok((c) => { c.mode = 'live'; }).length > 0, 'live mode');
  assert.deepEqual(ok((c) => { (c.dryRun as Record<string, unknown>).maxConcurrentFetches = 2; }), [], 'new tunable key');
  assert.ok(ok((c) => { (c.dryRun as Record<string, unknown>).maxConcurrentFetches = 9; }).length > 0);
  assert.equal(diffKeys(flat(baseConfig()), flat(baseConfig())).length, 0);
});

// ---- command parsing --------------------------------------------------------------------------------
test('parseCommand: fixed verbs only, no shell characters, validated arguments', () => {
  for (const good of ['status', 'log-tail 200', 'log-since 2026-11-20T08:51:00Z', 'db-by-wallet 2026-11-20', 'start tighten drift to 12', 'set-config drift 15 to 12', 'halt guard failed', 'stop', 'report', 'get-config']) {
    assert.equal(parseCommand(good).ok, true, good);
  }
  for (const evil of ['', 'status; rm -rf /', 'status | cat', 'status $(id)', 'status `id`', 'status\nstop', 'bash', 'ssh x', 'log-tail 0', 'log-tail 99999', 'log-tail abc', 'log-since yesterday', 'log-since 2026-13-45', 'status extra', 'start', 'halt', 'db-closed', "start it's", 'start a > b']) {
    assert.equal(parseCommand(evil).ok, false, JSON.stringify(evil));
  }
  assert.equal(parseCommand('x'.repeat(400)).ok, false);
});

// ---- gate: status and reads -------------------------------------------------------------------------
test('gate: status reports the guard as FAIL until the owner pins, OK after', () => {
  const a = setup({ pinned: false });
  assert.match(a.gate.run('status').out, /guard: FAIL[\s\S]*baseline.config.yaml is missing[\s\S]*CHARTER.sha256 is missing/);
  const b = setup();
  const s = b.gate.run('status').out;
  assert.match(s, /guard: OK/);
  assert.match(s, /service: inactive/);
  assert.match(s, /starts today \(UTC\): 0\/2/);
  assert.match(s, /charter pinned sha256: a{64}/);
  assert.match(s, /delay floor ms: 1500 \| simulatedDelayMs now: 1500/);
});

test('gate: log-since keeps untimestamped lines that follow a timestamp in range', () => {
  const { p, gate } = setup();
  fs.writeFileSync(path.join(p.app, 'bot.log'), [
    '2026-11-20T07:00:00.000Z INFO  old', 'Server responded with 429 Too Many Requests.',
    '2026-11-20T09:00:00.000Z INFO  new', 'Server responded with 429 Too Many Requests.',
  ].join('\n') + '\n');
  const out = gate.run('log-since 2026-11-20T08:00:00Z').out.split('\n');
  assert.deepEqual(out.filter(Boolean), ['2026-11-20T09:00:00.000Z INFO  new', 'Server responded with 429 Too Many Requests.']);
  assert.equal(gate.run('log-tail 1').out, 'Server responded with 429 Too Many Requests.');
  assert.equal(gate.run('log-tail 3').out.split('\n').length, 3);
});

test('gate: database views are read-only and use wallet labels', () => {
  const { p, gate } = setup();
  const t = Date.parse('2026-11-21T10:00:00Z');
  withDb(p, (db) => {
    db.prepare('INSERT INTO positions VALUES (?,?,?,?,?)').run('MintOpenXXXX', 'WalletOneAAAA', 1, 0.0134, t);
    const ins = db.prepare('INSERT INTO closed_positions (mode,mint,source_wallet,opened_ts,closed_ts,cost_sol,proceeds_sol,pnl_sol,pnl_pct) VALUES (?,?,?,?,?,?,?,?,?)');
    ins.run('dry-run', 'MintAAAAAA', 'WalletOneAAAA', t - 60_000, t, 0.03, 0.036, 0.006, 20);
    ins.run('dry-run', 'MintBBBBBB', 'WalletOneAAAA', t - 60_000, t + 1000, 0.03, 0.021, -0.009, -30);
  });
  assert.match(gate.run('db-open').out, /MintOp wallet one cost 0\.0134 SOL/);
  assert.match(gate.run('db-closed 2026-11-21').out, /MintAA one held 60s cost 0\.0300 pnl 0\.0060 SOL 20\.0%/);
  const by = gate.run('db-by-wallet 2026-11-21').out;
  assert.match(by, /ALL\s+2 closed, wins 1\/2, avg -5\.0%, PnL -0\.0030 SOL/);
  assert.match(by, /one\s+2 closed/);
  assert.equal(gate.run('db-closed 2030-01-01').out, 'no closed positions in that period');
});

// ---- gate: set-config -------------------------------------------------------------------------------
test('gate: set-config accepts exactly one allowed change, backs up, logs, and never restarts', () => {
  const { p, sys, gate } = setup();
  const r = gate.run('set-config loosen drift', configWith((c) => { c.limits.maxPriceDriftPercent = 12; }));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /limits\.maxPriceDriftPercent 15 -> 12/);
  assert.match(fs.readFileSync(path.join(p.app, 'config.yaml'), 'utf8'), /maxPriceDriftPercent: 12/);
  assert.equal(fs.readdirSync(p.state).filter((f) => f.startsWith('config.')).length, 1, 'backup of the old config');
  assert.match(fs.readFileSync(path.join(p.state, 'changes.log'), 'utf8'), /maxPriceDriftPercent 15 -> 12 \| loosen drift/);
  assert.equal(sys.starts + sys.stops, 0, 'set-config must not touch the service');
  assert.match(gate.run('set-config', configWith((c) => { c.limits.maxPriceDriftPercent = 12; })).out, /no change/);
});

test('gate: set-config refuses two changes, out-of-range values, bad YAML, and a delay below the floor', () => {
  const { p, gate } = setup();
  const before = fs.readFileSync(path.join(p.app, 'config.yaml'), 'utf8');
  const two = gate.run('set-config', configWith((c) => { c.limits.maxPriceDriftPercent = 12; c.limits.stopLossPercent = 40; }));
  assert.equal(two.code, 1);
  assert.match(two.out, /one change at a time/);
  assert.equal(gate.run('set-config', configWith((c) => { c.limits.maxPriceDriftPercent = 25; })).code, 1);
  assert.equal(gate.run('set-config', configWith((c) => { c.dryRun.simulatedDelayMs = 300; })).code, 1);
  assert.equal(gate.run('set-config', configWith((c) => { c.mode = 'live'; })).code, 1);
  assert.equal(gate.run('set-config', 'a: [unclosed').code, 1);
  assert.equal(gate.run('set-config', '').code, 1);
  assert.equal(gate.run('set-config', 'x'.repeat(200_000)).code, 1);
  assert.equal(fs.readFileSync(path.join(p.app, 'config.yaml'), 'utf8'), before, 'config untouched by every refusal');
});

test('gate: the delay can be set to the floor only after the owner lowers LATENCY_FLOOR_MS', () => {
  const edit = (c: Cfg) => { c.dryRun.simulatedDelayMs = 600; };
  assert.equal(setup().gate.run('set-config', configWith(edit)).code, 1);
  const lowered = setup({ floor: '600\n# measured live 2026-12-01' });
  assert.equal(lowered.gate.run('set-config env', configWith(edit)).code, 0);
  assert.equal(lowered.gate.run('set-config', configWith((c) => { c.dryRun.simulatedDelayMs = 400; })).code, 1);
});

test('gate: nothing can change before the owner pins, after HALT, or after the end date', () => {
  const cfg = configWith((c) => { c.limits.maxPriceDriftPercent = 12; });
  assert.match(setup({ pinned: false }).gate.run('set-config', cfg).out, /not ready/);
  assert.match(setup({ pinned: false }).gate.run('start x').out, /guard failed/);
  const h = setup();
  assert.equal(h.gate.run('halt something looks wrong').code, 0);
  assert.match(h.gate.run('set-config', cfg).out, /HALT is set: .*something looks wrong/);
  assert.match(h.gate.run('start x').out, /HALT is set/);
  assert.match(h.gate.run('status').out, /HALT: .*something looks wrong/);
  assert.match(setup({ stopDate: '2026-11-20' }).gate.run('set-config', cfg).out, /has ended/);
  assert.match(setup({ stopDate: '2026-11-20' }).gate.run('start x').out, /has ended/);
});

// ---- gate: start / stop -----------------------------------------------------------------------------
test('gate: start checks the startup line, records the restart, and enforces 2 starts per UTC day', () => {
  const { p, sys, gate } = setup();
  const r = gate.run('start after drift change');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /started: .*mode=dry-run/);
  assert.equal(sys.starts, 1);
  assert.match(fs.readFileSync(path.join(p.state, 'restarts.log'), 'utf8'), /after drift change/);
  assert.match(gate.run('start again').out, /already running/);
  sys.active = false;
  assert.equal(gate.run('start second').code, 0);
  sys.active = false;
  assert.match(gate.run('start third').out, /already 2 starts today/);
  assert.equal(sys.starts, 2);
});

test('gate: a startup line that is not dry-run stops the bot immediately', () => {
  const { sys, gate } = setup();
  sys.startLine = '2026-11-21T12:00:01.000Z INFO  mode=live, wallets=2';
  const r = gate.run('start oops');
  assert.equal(r.code, 1);
  assert.match(r.out, /did not say dry-run, bot stopped/);
  assert.equal(sys.stops, 1);
  assert.equal(sys.active, false);
});

test('gate: start refuses when the config on disk breaks the rules', () => {
  const { p, sys, gate } = setup();
  fs.writeFileSync(path.join(p.app, 'config.yaml'), configWith((c) => { c.dryRun.platformFeePercent = 0; }));
  assert.match(gate.run('start x').out, /guard failed[\s\S]*platformFeePercent/);
  assert.equal(sys.starts, 0);
});

test('gate: stop works only while flat and never forces', () => {
  const { p, sys, gate } = setup();
  assert.match(gate.run('stop').out, /not running/);
  sys.active = true;
  withDb(p, (db) => { db.prepare('INSERT INTO positions VALUES (?,?,?,?,?)').run('M', 'W', 1, 0.01, 1); });
  const refused = gate.run('stop');
  assert.equal(refused.code, 1);
  assert.match(refused.out, /1 open position/);
  assert.equal(sys.stops, 0);
  withDb(p, (db) => { db.exec('DELETE FROM positions'); });
  assert.equal(gate.run('stop').out, 'stopped');
  assert.equal(sys.stops, 1);
});

test('gate: run never throws and refuses malformed input without side effects', () => {
  const { sys, gate } = setup();
  for (const line of ['', 'rm -rf /', 'status; id', 'log-tail -1', 'unknown']) assert.equal(gate.run(line).code, 1, line);
  assert.equal(sys.starts + sys.stops, 0);
});

// ---- wallets, scouting, recap -----------------------------------------------------------------------
const ADDR_A = 'A'.repeat(44);
const ADDR_B = 'B'.repeat(43);
const board = (rows: object[]) => JSON.stringify({ traders: rows });
const trader = (wallet: string) => ({ wallet, winRate: 55, period: { realized: 12, tradingDays: 9 }, counts: { trades: 120 }, tokens: { closed: 80 } });
const summary = (over: { realized?: number; closed?: number; win?: number; hold?: number } = {}) =>
  JSON.stringify({
    summary: { pnl: { realized: over.realized ?? 5 }, timing: { avgHoldTimeSecs: over.hold ?? 90 } },
    analysis: { winRate: over.win ?? 55, tokens: { closed: over.closed ?? 40 } },
  });
const withKey = (p: Paths) => fs.writeFileSync(path.join(p.app, '.env'), 'RPC_URL=x\nSOLANATRACKER_DATA_KEY=secretkey123\n');
const parseYamlFile = (f: string) => parseYamlText(fs.readFileSync(f, 'utf8')) as Record<string, unknown>;
const cfgWallets = (p: Paths) => parseYamlFile(path.join(p.app, 'config.yaml')).wallets as Record<string, unknown>[];

test('guard: wallets can be toggled and resized but never removed, re-pointed or over the cap', () => {
  const base = baseConfig().wallets;
  const copy = () => JSON.parse(JSON.stringify(base)) as Record<string, unknown>[];
  assert.deepEqual(walletProblems(base, base, 40), []);
  const off = copy();
  off[0] = { ...off[0], enabled: false };
  assert.deepEqual(walletProblems(off, base, 40), []);
  assert.ok(walletProblems(copy().slice(1), base, 40).some((x) => /removed/.test(x)));
  const re = copy();
  re[0] = { ...re[0], label: 'zzz' };
  assert.ok(walletProblems(re, base, 40).some((x) => /label changed/.test(x)));
  const big = copy();
  big[0] = { ...big[0], sizing: { mode: 'percent_of_balance', value: 9 } };
  assert.ok(walletProblems(big, base, 40).some((x) => /1\.\.6/.test(x)));
  const extra = [...copy(), { address: ADDR_A, label: 'newa', region: 'na', enabled: true, sizing: { mode: 'percent_of_balance', value: 3 } }];
  assert.deepEqual(walletProblems(extra, base, 40), []);
  assert.ok(walletProblems(extra, base, 1).some((x) => /above the cap/.test(x)));
  assert.ok(walletProblems([...copy(), { address: 'short', label: 'Bad!', region: 'mars', hack: 1 }], base, 40).length >= 4);
});

test('gate: scouting needs the owner key, counts every request and obeys the budgets', () => {
  const { p, sys, gate } = setup();
  assert.match(gate.run('scout 30 realized').out, /no data API key/);
  withKey(p);
  sys.http = { status: 200, body: board([trader(ADDR_A), trader(ADDR_B)]) };
  const r = gate.run('scout 30 realized');
  assert.match(r.out, /2 candidates/);
  assert.equal(sys.httpCalls.length, 1);
  assert.match(sys.httpCalls[0] ?? '', /leaderboard\/top\?days=30&sort=realized/);
  assert.doesNotMatch(r.out, /secretkey123/);
  assert.match(gate.run('status').out, /data API requests: today 1\/40, this month 1\/2000/);
  fs.writeFileSync(path.join(p.control, 'SCOUT_MONTHLY_REQUESTS'), '1\n');
  assert.match(gate.run('scout 7 roi').out, /monthly data API budget used/);
  assert.equal(sys.httpCalls.length, 1);
  fs.writeFileSync(path.join(p.control, 'SCOUT_MONTHLY_REQUESTS'), '2000\n');
  sys.http = { status: 429, body: 'slow down' };
  assert.match(gate.run('scout 7 roi').out, /429/);
  assert.match(gate.run('scout 7 win_percentage').out, /429 earlier today/);
  assert.equal(sys.httpCalls.length, 2, 'no further calls after a 429');
});

test('gate: a wallet is added only after it passed vetting, with small sizing, and the list stays valid', () => {
  const { p, sys, gate } = setup();
  withKey(p);
  assert.match(gate.run(`wallet-add ${ADDR_A} newa na tried it`).out, /not a vetted candidate/);
  sys.http = { status: 200, body: board([trader(ADDR_A), trader(ADDR_B)]) };
  gate.run('scout 30 realized');
  assert.match(gate.run(`scout-wallet ${'C'.repeat(44)}`).out, /not in a scout result/);
  sys.http = { status: 200, body: summary({ hold: 3 }) };
  assert.match(gate.run(`scout-wallet ${ADDR_A}`).out, /NOT VETTED.*too fast/);
  assert.match(gate.run(`wallet-add ${ADDR_A} newa na tried it`).out, /not a vetted candidate/);
  sys.http = { status: 200, body: summary() };
  assert.match(gate.run(`scout-wallet ${ADDR_B}`).out, /VETTED: wallet-add is now allowed/);
  const added = gate.run(`wallet-add ${ADDR_B} newb eu strong win rate over 40 closed tokens`);
  assert.equal(added.code, 0, added.out);
  const w = cfgWallets(p).find((x) => x.label === 'newb');
  assert.deepEqual(w, { address: ADDR_B, label: 'newb', region: 'eu', enabled: true, sizing: { mode: 'percent_of_balance', value: 3 } });
  assert.equal(cfgWallets(p).length, 3);
  assert.match(fs.readFileSync(path.join(p.state, 'changes.log'), 'utf8'), /wallet-add newb .*\| strong win rate/);
  assert.match(gate.run(`wallet-add ${ADDR_B} newc eu again`).out, /already in the config/);
});

test('gate: wallet toggles, resizing, daily limits and the cap', () => {
  const { p, gate } = setup();
  assert.equal(gate.run('wallet-disable one losing money').code, 0);
  assert.equal(cfgWallets(p)[0]?.enabled, false);
  assert.equal(gate.run('wallet-enable one recovered').code, 0);
  assert.equal(gate.run('wallet-set-size one 4 a steady winner').code, 0);
  assert.deepEqual(cfgWallets(p)[0]?.sizing, { mode: 'percent_of_balance', value: 4 });
  assert.equal(parseCommand('wallet-set-size one 9 too big').ok, false);
  assert.match(gate.run('wallet-enable nope why').out, /no single wallet/);
  assert.match(gate.run('set-wallet-cap 10 too low').out, /20\.\.60/);
  assert.match(gate.run('set-wallet-cap 70 too high').out, /20\.\.60/);
  assert.equal(gate.run('set-wallet-cap 25 fewer is safer').code, 0);
  assert.match(gate.run('status').out, /wallets enabled: 1\/25/);
  for (let i = 0; i < 3; i++) gate.run(`wallet-set-size one 4 again ${i}`);
  assert.match(gate.run('wallet-disable one limit check').out, /already 6 wallet changes/);
  const sneaky = configWith((c) => {
    c.wallets.pop();
  });
  assert.match(gate.run('set-config sneaky', sneaky).out, /removed|wallet list cannot/);
});

test('gate: the owner ceiling bounds the wallet cap', () => {
  const { p, gate } = setup();
  fs.writeFileSync(path.join(p.control, 'WALLET_CAP_MAX'), '30\n');
  assert.match(gate.run('set-wallet-cap 31 more').out, /20\.\.30/);
  assert.equal(gate.run('set-wallet-cap 30 ok').code, 0);
});

test('gate: recap commands summarise a day, the recorded changes and the buy latency', () => {
  const { p, gate } = setup();
  const day = Date.parse('2026-11-21T10:00:00Z');
  withDb(p, (db) => {
    const ins = db.prepare('INSERT INTO closed_positions (mode,mint,source_wallet,opened_ts,closed_ts,cost_sol,proceeds_sol,pnl_sol,pnl_pct) VALUES (?,?,?,?,?,?,?,?,?)');
    ins.run('dry-run', 'M1', 'WalletOneAAAA', day - 60_000, day, 0.03, 0.036, 0.006, 20);
    ins.run('dry-run', 'M2', 'WalletOneAAAA', day - 60_000, day + 1000, 0.03, 0.021, -0.009, -30);
    ins.run('dry-run', 'M3', 'WalletTwoBBBB', day - 60_000, day + 2000, 0.03, 0.0285, -0.0015, -5);
    db.exec(`CREATE TABLE trades (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, mode TEXT, target_signature TEXT, wallet TEXT, mint TEXT, side TEXT, status TEXT, sol_amount REAL, token_amount REAL, pnl_sol REAL, our_signature TEXT, reason TEXT);
      CREATE TABLE target_swaps (signature TEXT PRIMARY KEY, wallet TEXT, mint TEXT, side TEXT, sol_amount REAL, fraction_sold REAL, ts INTEGER);`);
    for (const [i, d] of [1800, 2600, 4000].entries()) {
      db.prepare('INSERT INTO target_swaps VALUES (?,?,?,?,?,?,?)').run(`s${i}`, 'W', 'M', 'buy', 0.1, null, day);
      db.prepare('INSERT INTO trades (ts,mode,target_signature,wallet,mint,side,status) VALUES (?,?,?,?,?,?,?)').run(day + d, 'dry-run', `s${i}`, 'W', 'M', 'buy', 'filled');
    }
  });
  gate.run('wallet-disable two cutting a dud');
  const s = gate.run('day-stats 2026-11-21').out;
  assert.match(s, /closed trades: 3, wins 1\/3, avg -5\.0%, avg without best -17\.5%, PnL -0\.0045 SOL/);
  assert.match(s, /best 20\.0% \(one\), worst -30\.0% \(one\)/);
  assert.match(s, /changes recorded by the gate: 1[\s\S]*wallet-disable two/);
  assert.match(gate.run('day-stats 2026-11-22').out, /closed trades: 0/);
  assert.match(gate.run('changes-since 2026-11-21').out, /wallet-disable two/);
  assert.match(gate.run('changes-since 2026-11-22').out, /no changes/);
  assert.match(gate.run('latency 2026-11-21').out, /filled\s+n=\s+3 p50 2\.6s p90 4\.0s max 4\.0s/);
});

test('parseCommand: the new verbs validate their arguments', () => {
  for (const good of ['scout 30 realized', `scout-wallet ${ADDR_A}`, 'wallet-disable abcd why', `wallet-add ${ADDR_A} newa na reason here`, 'wallet-set-size abcd 3 why', 'set-wallet-cap 40 reason', 'day-stats 2026-11-21', 'changes-since 2026-11-21', 'latency 2026-11-21T00:00:00Z']) {
    assert.equal(parseCommand(good).ok, true, good);
  }
  for (const evil of ['scout 90 realized', 'scout 30 hack', 'scout', 'scout-wallet short', 'wallet-disable ABCD why', 'wallet-disable abcd', `wallet-add ${ADDR_A} newa mars why`, `wallet-add ${ADDR_A} newa na`, 'set-wallet-cap abc why', 'day-stats yesterday', 'latency']) {
    assert.equal(parseCommand(evil).ok, false, evil);
  }
});

test('gate: scout drops likely bots and thin wallets, and vetting rejects bot pace', () => {
  const { p, sys, gate } = setup();
  withKey(p);
  const bot = { ...trader('D'.repeat(44)), counts: { trades: 6_000_000 }, period: { realized: 9e7, tradingDays: 30 } };
  const thin = { ...trader('E'.repeat(44)), tokens: { closed: 3 } };
  sys.http = { status: 200, body: board([bot, thin, trader(ADDR_A)]) };
  const r = gate.run('scout 30 realized').out;
  assert.match(r, /1 candidates.*skipped 1 likely bots.*and 1 with under 30/);
  assert.doesNotMatch(r, /DDDD/);
  assert.match(gate.run(`scout-wallet ${'D'.repeat(44)}`).out, /not in a scout result/);
});
