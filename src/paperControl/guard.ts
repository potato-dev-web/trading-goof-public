// Rules for the paper self-improvement experiment. Pure functions only (no files, no clock), so the same
// code runs on the paper VM (gate.ts) and in the tests.
//
//   1. FLOORS     realism and safety settings that may never be weakened, whatever the baseline says.
//   2. tunable()  the only settings the agents may change, each inside a range.
//   3. EVERYTHING ELSE in config.yaml must equal the baseline the owner pinned (wallets, fees, modes, ...).
//
// This is a safety net against mistakes and prompt injection, not a security boundary against the bot
// itself: the real boundary is that the paper VM has no wallet key and runs dry-run only.

export type Flat = Record<string, unknown>;
type Check = (v: unknown) => boolean;

export const DEFAULT_DELAY_MS = 1500;

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const atLeast = (n: number): Check => (v) => num(v) && v >= n;
const between = (lo: number, hi: number): Check => (v) => num(v) && v >= lo && v <= hi;

/** [dotted path in config.yaml, test, message]. The simulated delay has its own owner-set floor (see below). */
export const FLOORS: ReadonlyArray<readonly [string, Check, string]> = [
  ['mode', (v) => v === 'dry-run', "must be 'dry-run'"],
  ['copyTrading', (v) => v === true, 'must stay true'],
  ['dryRun.useJupiterQuotes', (v) => v === true, 'must be true (fills at real Jupiter quotes)'],
  ['dryRun.assumedSlippagePercent', atLeast(1), 'must be >= 1'],
  ['dryRun.platformFeePercent', atLeast(1), 'must be >= 1'],
  ['dryRun.feePerTradeSol', atLeast(0.0002), 'must be >= 0.0002'],
  ['dryRun.networkFeeSol', atLeast(0.000005), 'must be >= 0.000005'],
  ['dryRun.tokenAccountRentSol', atLeast(0.00203928), 'must be >= 0.00203928'],
  ['dryRun.curveFeePercent', atLeast(1.25), 'must be >= 1.25'],
  ['dryRun.dexFeePercent', atLeast(0.3), 'must be >= 0.3'],
  ['dryRun.startingBalanceSol', (v) => v === 0.5, 'must stay 0.5 (no inflating the paper balance)'],
  ['limits.requireLivePrice', (v) => v === true, 'must stay true'],
  ['limits.rejectMintAuthority', (v) => v === true, 'must stay true'],
  ['limits.rejectFreezeAuthority', (v) => v === true, 'must stay true'],
  ['limits.maxDailyLossPercent', (v) => num(v) && v > 0 && v <= 25, 'must be 1..25 (live-equivalent daily loss stop)'],
];

/**
 * Lowest simulated order delay the agents may use. It comes from LATENCY_FLOOR_MS, a root-owned file only the
 * owner changes, and only after a latency reduction has been shown on the live order path. Missing or
 * unreadable means the safe default.
 */
export function parseDelayFloor(text: string | null): number {
  const n = Number.parseInt((text ?? '').split('\n')[0] ?? '', 10);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_DELAY_MS;
}

/** The only keys the agents may change, each as [min, max]. */
export function tunable(delayFloor: number): Record<string, [number, number]> {
  return {
    'dryRun.simulatedDelayMs': [delayFloor, Math.max(DEFAULT_DELAY_MS, delayFloor)],
    'dryRun.maxConcurrentFetches': [1, 4],
    'limits.maxPriceDriftPercent': [5, 15],
    'limits.minCurveLiquidityUsd': [1000, 5000],
    'limits.minLiquidityUsd': [3000, 15000],
    'limits.minTargetBuySol': [0.01, 0.1],
    'limits.minTargetMedianHoldSec': [0, 120],
    'limits.stopLossPercent': [20, 50],
    'limits.maxHoldMinutes': [15, 240],
    'limits.maxFixedCostPercent': [5, 12],
    'limits.maxOpenPositions': [1, 8], // owner raised 5 -> 8 on 2026-11-23 (paper may hold more than live)
    'limits.maxSolPerTrade': [0.02, 0.07],
    'limits.maxSolPerToken': [0.02, 0.07],
    'limits.minSellSol': [0.003, 0.03],
    'limits.reentryCooldownMinutes': [0, 60],
    'limits.reentryCooldownLossMinutes': [30, 360],
    'limits.autoPauseMinTrades': [5, 20],
    'limits.autoPauseMaxConsecutiveLosses': [3, 8],
    'defaults.sizing.value': [2, 6],
  };
}

export function flatten(v: unknown, prefix = '', out: Flat = {}): Flat {
  if (v !== null && typeof v === 'object') {
    const entries: [string, unknown][] = Array.isArray(v)
      ? v.map((x, i) => [String(i), x])
      : Object.entries(v as Record<string, unknown>);
    if (!entries.length) out[prefix] = Array.isArray(v) ? '[]' : '{}';
    for (const [k, x] of entries) flatten(x, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out[prefix] = v;
  }
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function floorProblems(cur: Flat, delayFloor: number): string[] {
  const out: string[] = [];
  for (const [p, ok, why] of FLOORS) {
    if (!ok(cur[p])) out.push(`floor: ${p} ${why} (now ${JSON.stringify(cur[p])})`);
  }
  if (!atLeast(delayFloor)(cur['dryRun.simulatedDelayMs'])) {
    out.push(
      `floor: dryRun.simulatedDelayMs must be >= ${delayFloor} (order-latency model; floor set by the owner in LATENCY_FLOOR_MS) (now ${JSON.stringify(cur['dryRun.simulatedDelayMs'])})`,
    );
  }
  return out;
}

/** Floors + tunable ranges + "everything else equals the baseline". An empty list means the config is allowed. */
export function configProblems(cur: Flat, base: Flat, delayFloor: number): string[] {
  const problems = floorProblems(cur, delayFloor);
  const ranges = tunable(delayFloor);
  for (const k of new Set([...Object.keys(cur), ...Object.keys(base)])) {
    const range = ranges[k];
    if (range) {
      const [lo, hi] = range;
      const v = cur[k];
      if (v === undefined) {
        if (base[k] !== undefined) problems.push(`tunable ${k} was removed (the default may be outside the range ${lo}..${hi})`);
      } else if (!between(lo, hi)(v)) {
        problems.push(`tunable ${k} = ${JSON.stringify(v)} is outside the allowed range ${lo}..${hi}`);
      }
    } else if (k === 'wallets' || k.startsWith('wallets.')) {
      continue; // the wallet list has its own rules (walletProblems); it is only changed by the gate's wallet commands
    } else if (!same(cur[k], base[k])) {
      problems.push(`${k} changed outside the allowed list (baseline ${JSON.stringify(base[k])}, now ${JSON.stringify(cur[k])})`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------
// Wallet list rules. The agents never write the list directly: the gate's wallet commands do, and every result
// is checked here. Baseline wallets can be switched on/off and resized but never removed or re-pointed; added
// wallets must have been vetted by the gate (checked in gate.ts) and must look like plain wallet entries.
export const WALLET_CAP_DEFAULT = 40;
export const WALLET_CAP_MIN = 20;
export const WALLET_CAP_CEILING = 60; // default owner ceiling; WALLET_CAP_MAX in the control dir overrides
export const MAX_WALLETS_TOTAL = 90;
export const NEW_WALLET_SIZE_PCT = 3;
export const MAX_WALLET_SIZE_PCT = 6;

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const LABEL = /^[a-z0-9]{3,8}$/;
const REGIONS = new Set(['na', 'eu', 'asia']);
const ADDED_KEYS = new Set(['address', 'label', 'region', 'enabled', 'sizing']);
type Rec = Record<string, unknown>;
const recs = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter((x): x is Rec => x !== null && typeof x === 'object' && !Array.isArray(x)) : []);

export const isWalletAddress = (s: string) => B58.test(s);
export const isWalletLabel = (s: string) => LABEL.test(s);
export const isRegion = (s: string) => REGIONS.has(s);

function sizingProblem(label: string, s: unknown, max: number): string | null {
  if (s === undefined) return null;
  const o = s as Rec;
  const keys = s !== null && typeof s === 'object' ? Object.keys(o).sort().join(',') : '';
  if (keys !== 'mode,value' || o.mode !== 'percent_of_balance') return `wallet ${label}: sizing must be { mode: percent_of_balance, value: N }`;
  if (!between(1, max)(o.value)) return `wallet ${label}: sizing value must be 1..${max} percent`;
  return null;
}

/** `cur` and `base` are the `wallets:` lists of the current and the pinned baseline config. */
export function walletProblems(cur: unknown, base: unknown, cap: number): string[] {
  const out: string[] = [];
  const c = recs(cur);
  const b = recs(base);
  if (c.length > MAX_WALLETS_TOTAL) out.push(`wallets: more than ${MAX_WALLETS_TOTAL} entries`);
  const byAddr = new Map<string, Rec>();
  const labels = new Set<string>();
  for (const w of c) {
    const a = String(w.address);
    if (byAddr.has(a)) out.push(`wallets: duplicate address ${a.slice(0, 6)}`);
    byAddr.set(a, w);
    if (labels.has(String(w.label))) out.push(`wallets: duplicate label ${String(w.label)}`);
    labels.add(String(w.label));
    if (w.enabled !== undefined && typeof w.enabled !== 'boolean') out.push(`wallet ${String(w.label)}: enabled must be true or false`);
  }
  const baseAddrs = new Set<string>();
  for (const bw of b) {
    const a = String(bw.address);
    baseAddrs.add(a);
    const cw = byAddr.get(a);
    const label = String(bw.label);
    if (!cw) {
      out.push(`wallet ${label} was removed (baseline wallets can only be disabled)`);
      continue;
    }
    for (const k of new Set([...Object.keys(bw), ...Object.keys(cw)])) {
      if (k === 'enabled' || k === 'sizing') continue;
      if (!same(bw[k], cw[k])) out.push(`wallet ${label}: ${k} changed (only enabled and sizing may change)`);
    }
    const baseSize = (bw.sizing as Rec | undefined)?.value;
    const p = same(cw.sizing, bw.sizing) ? null : sizingProblem(label, cw.sizing, Math.max(MAX_WALLET_SIZE_PCT, num(baseSize) ? baseSize : 0));
    if (p) out.push(p);
  }
  for (const w of c) {
    const a = String(w.address);
    if (baseAddrs.has(a)) continue;
    const label = String(w.label);
    if (!B58.test(a)) out.push(`added wallet ${label}: address is not a valid base58 address`);
    if (!LABEL.test(label)) out.push(`added wallet ${label}: label must be 3-8 lowercase letters/digits`);
    if (typeof w.region !== 'string' || !REGIONS.has(w.region)) out.push(`added wallet ${label}: region must be na, eu or asia`);
    for (const k of Object.keys(w)) if (!ADDED_KEYS.has(k)) out.push(`added wallet ${label}: key ${k} is not allowed`);
    const p = sizingProblem(label, w.sizing, MAX_WALLET_SIZE_PCT);
    if (p) out.push(p);
  }
  const enabled = c.filter((w) => w.enabled !== false).length;
  if (enabled > cap) out.push(`wallets: ${enabled} enabled, above the cap of ${cap}`);
  return out;
}

/** Keys whose value differs between two flattened configs. */
export function diffKeys(a: Flat, b: Flat): { key: string; from: unknown; to: unknown }[] {
  const out: { key: string; from: unknown; to: unknown }[] = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!same(a[k], b[k])) out.push({ key: k, from: a[k], to: b[k] });
  }
  return out.sort((x, y) => x.key.localeCompare(y.key));
}
