import { autoPauseSince, type Config } from './config.js';
import { log, short } from './logger.js';
import { score, screen, type ScoutLike, type ScreenRules } from './scout.js';
import type { RosterRow, Store } from './store.js';

/**
 * Which target wallets are copied right now, and the rules for switching them.
 *
 * Wallets come from the config file (your picks) and from the scout (found on pump.fun and
 * screened on their own trade history). Every `checkEveryMinutes`:
 *
 * BENCH an active wallet (stop copying its new buys) when:
 *   1. our copies of it lost money: copied PnL < 0 over `autoPauseMinTrades`+ trades, or
 *      `autoPauseMaxConsecutiveLosses` losses in a row          -> banned for `lossBanDays`
 *   2. its median hold time fell under the hold filter (we can't copy it in time) -> benched
 *   3. it got bot-busy: more than 2x `screen.maxSwapsPerHour` swaps in the last hour -> benched
 *   4. it went quiet: no swap for `idleMinutes`, after at least `minActiveMinutes` on the roster
 *                                                                  -> benched
 *   A benched wallet rests `benchHours` (config wallets then come back by themselves; scouted
 *   ones can be found again). Wallets we still hold a position from stay WATCHED until it
 *   closes, so their sells keep being mirrored; only their new buys stop.
 *
 * FILL when fewer than `maxActiveWallets` are active (at most one scan per `scanCooldownMinutes`):
 *   scan recent pump.fun swappers, evaluate up to `maxEvaluationsPerScan` of them on their last
 *   `historyTransactions` transactions, keep those passing every `screen` rule, add the best scores.
 *   Wallets that fail are skipped for `benchHours` so the scout doesn't re-check them every scan.
 *
 * SWAP when the roster is full but a wallet has had no trade for `replaceQuietMinutes`: the scout
 *   looks for replacements, and each quiet wallet (quietest first) is swapped for one that passed
 *   the screen AND traded within `replaceQuietMinutes`. No replacement found = it stays until idle.
 *
 * REGIONS: a config wallet with `region: eu` belongs to that region list (`discovery.regions` gives the
 *   UTC hours the region is awake). Outside its window the wallet is benched ("off-hours") and its slot
 *   is free for the FILL rule; when the window opens it comes back by itself. This applies even when
 *   `manageConfigWallets` is false: giving a wallet a region is the opt-in. Loss bans still win.
 */
export const OFF_HOURS = 'off-hours';

/** Is `hour` (0-23, UTC) inside the window? end < start wraps past midnight; start = end is all day. */
export function inWindow(hour: number, startHourUtc: number, endHourUtc: number): boolean {
  if (startHourUtc === endHourUtc) return true;
  return startHourUtc < endHourUtc ? hour >= startHourUtc && hour < endHourUtc : hour >= startHourUtc || hour < endHourUtc;
}

type Pick = { w: string; s: number; why: string; lastSwapTs: number | null };

export class Roster {
  private lastScan = 0;
  private scanning = false;
  /** Human-readable event (wallet added / benched); goes to log and Slack. */
  onEvent: (text: string) => void = () => {};
  /** The set of watched wallets changed: re-subscribe. */
  onWatchChange: () => void = () => {};

  constructor(
    private store: Store,
    private cfg: Config,
    private scout: ScoutLike | null,
    private now: () => number = () => Date.now(),
  ) {}

  private get d() {
    return this.cfg.discovery;
  }

  private screenRules(): ScreenRules {
    return {
      ...this.d.screen,
      minMedianHoldSec: Math.max(this.d.screen.minMedianHoldSec, this.cfg.limits.minTargetMedianHoldSec),
      minTargetBuySol: this.cfg.limits.minTargetBuySol,
    };
  }

  /** Sync config wallets into the roster. Call once at startup. */
  init() {
    const now = this.now();
    const inConfig = new Set(this.cfg.wallets.map((w) => w.address));
    for (const w of this.cfg.wallets) {
      const row = this.store.rosterGet(w.address);
      if (!w.enabled) {
        this.set(w.address, 'config', 'benched', null, 'disabled in config');
      } else if (!row || row.source !== 'config' || row.reason === 'disabled in config' || row.reason === 'removed from config') {
        this.set(w.address, 'config', 'active', null, null);
      }
    }
    for (const r of this.store.rosterAll()) {
      if (r.source === 'config' && !inConfig.has(r.address) && r.reason !== 'removed from config') {
        this.store.rosterSet({ ...r, status: 'benched', since_ts: now, until_ts: null, reason: 'removed from config' });
      }
    }
    this.syncRegions();
  }

  /** The region a config wallet belongs to, if its window is defined. */
  private regionOf(wallet: string): string | null {
    const region = this.cfg.wallets.find((w) => w.address === wallet)?.region;
    return region && this.d.regions[region] ? region : null;
  }

  /** Is this region awake right now? Unknown / unset regions are always awake. */
  regionAwake(region: string | null | undefined): boolean {
    const win = region ? this.d.regions[region] : undefined;
    if (!win) return true;
    return inWindow(new Date(this.now()).getUTCHours(), win.startHourUtc, win.endHourUtc);
  }

  /** Per-region state for the status line, e.g. "EU awake (3/3 copied), NA asleep (0/2 copied)". */
  regionSummary(): string {
    const names = Object.keys(this.d.regions);
    if (!names.length) return '';
    const active = this.active();
    return names
      .map((n) => {
        const have = active.filter((r) => this.regionOf(r.address) === n).length;
        const total = this.cfg.wallets.filter((w) => w.enabled && w.region === n).length;
        return `${n.toUpperCase()} ${this.regionAwake(n) ? 'awake' : 'asleep'} (${have}/${total} copied)`;
      })
      .join(', ');
  }

  /**
   * Bench region wallets whose region fell asleep; bring back the ones whose region woke up.
   * Only touches wallets benched for off-hours: loss bans and other benches run their own course.
   */
  private syncRegions(): boolean {
    if (!Object.keys(this.d.regions).length) return false;
    const now = this.now();
    let changed = false;
    for (const r of this.store.rosterAll()) {
      if (r.source !== 'config') continue;
      const region = this.regionOf(r.address);
      if (!region) continue;
      const awake = this.regionAwake(region);
      if (r.status === 'active' && !awake) {
        this.store.rosterSet({ ...r, status: 'benched', since_ts: now, until_ts: null, reason: `${OFF_HOURS} (${region})` });
        const holding = this.store.positionSources().includes(r.address);
        this.onEvent(
          `:zzz: *${this.label(r.address)}* benched: ${region.toUpperCase()} is asleep.` +
            (holding ? ' Still watching it until its open position closes.' : ''),
        );
        changed = true;
      } else if (r.status !== 'active' && r.reason?.startsWith(OFF_HOURS) && awake) {
        this.set(r.address, 'config', 'active', null, null);
        this.onEvent(`:sunrise: *${this.label(r.address)}* is back: ${region.toUpperCase()} is awake.`);
        changed = true;
      }
    }
    return changed;
  }

  private set(address: string, source: RosterRow['source'], status: RosterRow['status'], untilTs: number | null, reason: string | null, sc: number | null = null) {
    this.store.rosterSet({ address, source, status, since_ts: this.now(), until_ts: untilTs, reason, score: sc });
  }

  isActive(wallet: string): boolean {
    return this.store.rosterGet(wallet)?.status === 'active';
  }

  active(): RosterRow[] {
    return this.store.rosterAll().filter((r) => r.status === 'active');
  }

  /** Active wallets plus any wallet we still hold a position from. */
  watchList(): string[] {
    return [...new Set([...this.active().map((r) => r.address), ...this.store.positionSources()])];
  }

  label(wallet: string): string {
    const c = this.cfg.wallets.find((w) => w.address === wallet);
    return c ? (c.label ?? short(wallet)) : `scout-${wallet.slice(0, 4)}`;
  }

  /** Why an active wallet should leave the roster now, or null to keep it. */
  benchReason(r: RosterRow): { status: 'benched' | 'banned'; reason: string } | null {
    const now = this.now();
    const L = this.cfg.limits;
    const ws = this.store.walletStats(r.address, autoPauseSince(L, now));
    if (ws.closed >= L.autoPauseMinTrades && ws.pnlSol < 0 && -ws.pnlSol >= (L.autoPauseMinLossSol ?? 0)) {
      return { status: 'banned', reason: `copied PnL ${ws.pnlSol.toFixed(4)} SOL over ${ws.closed} trades` };
    }
    if (L.autoPauseMaxConsecutiveLosses > 0 && ws.consecutiveLosses >= L.autoPauseMaxConsecutiveLosses) {
      return { status: 'banned', reason: `${ws.consecutiveLosses} losing copies in a row` };
    }
    const minHold = this.screenRules().minMedianHoldSec;
    const holds = this.store.targetHoldTimes(r.address);
    if (minHold > 0 && holds.length >= L.minHoldSamples) {
      const med = [...holds].sort((a, b) => a - b)[Math.floor(holds.length / 2)]!;
      if (med < minHold) return { status: 'benched', reason: `median hold ${Math.round(med)}s < ${minHold}s, too fast to copy` };
    }
    const lastHour = this.store.targetSwapsSince(r.address, now - 3_600_000);
    if (lastHour > this.d.screen.maxSwapsPerHour * 2) return { status: 'benched', reason: `${lastHour} swaps in the last hour (bot-like)` };
    const onRosterMin = (now - r.since_ts) / 60_000;
    const last = Math.max(this.store.lastTargetSwapTs(r.address) ?? 0, r.since_ts);
    const quietMin = (now - last) / 60_000;
    if (onRosterMin >= this.d.minActiveMinutes && quietMin >= this.d.idleMinutes) {
      return { status: 'benched', reason: `no trades for ${Math.round(quietMin)} min` };
    }
    return null;
  }

  /** One round of switching. Safe to call often; scans are rate-limited. */
  async tick(): Promise<void> {
    const now = this.now();
    let changed = false;

    // Config wallets come back after their rest.
    for (const r of this.store.rosterAll()) {
      if (r.source === 'config' && r.status !== 'active' && r.until_ts != null && r.until_ts <= now) {
        this.set(r.address, 'config', 'active', null, null);
        this.onEvent(`:arrows_counterclockwise: *${this.label(r.address)}* is back on the roster after its rest.`);
        changed = true;
      }
    }

    if (this.syncRegions()) changed = true;

    for (const r of this.active()) {
      if (r.source === 'config' && !this.d.manageConfigWallets) continue;
      const b = this.benchReason(r);
      if (!b) continue;
      const hours = b.status === 'banned' ? this.d.lossBanDays * 24 : this.d.benchHours;
      this.store.rosterSet({ ...r, status: b.status, since_ts: now, until_ts: now + hours * 3_600_000, reason: b.reason });
      const holding = this.store.positionSources().includes(r.address);
      this.onEvent(
        `:bench: ${b.status === 'banned' ? 'Banned' : 'Benched'} *${this.label(r.address)}* for ` +
          `${b.status === 'banned' ? `${this.d.lossBanDays}d` : `${this.d.benchHours}h`}: ${b.reason}.` +
          (holding ? ' Still watching it until its open position closes.' : ''),
      );
      changed = true;
    }

    // Empty slots are filled; on a full roster, wallets going quiet are swapped for busier ones.
    const empty = Math.max(0, this.d.maxActiveWallets - this.active().length);
    const quiet = this.quietWallets();
    const need = empty + quiet.length;
    if (need > 0 && this.scout && !this.scanning && now - this.lastScan >= this.d.scanCooldownMinutes * 60_000) {
      const picks = await this.find(need);
      // Swap out only when the replacement is in hand: never leave a slot empty for nothing.
      // A replacement must itself have traded within replaceQuietMinutes.
      const swaps = picks
        .slice(empty)
        .filter((p) => p.lastSwapTs != null && now - p.lastSwapTs < this.d.replaceQuietMinutes * 60_000)
        .slice(0, quiet.length);
      for (let i = 0; i < swaps.length; i++) {
        const q = quiet[i]!;
        this.store.rosterSet({
          ...q.row, status: 'benched', since_ts: now, until_ts: now + this.d.benchHours * 3_600_000,
          reason: `swapped for a more active wallet (quiet ${Math.round(q.quietMin)} min)`,
        });
        const holding = this.store.positionSources().includes(q.row.address);
        this.onEvent(
          `:arrows_counterclockwise: Swapped out *${this.label(q.row.address)}* (no trades for ${Math.round(q.quietMin)} min) ` +
            `for an actively trading wallet.` + (holding ? ' Still watching it until its open position closes.' : ''),
        );
      }
      const added = [...picks.slice(0, empty), ...swaps];
      for (const p of added) this.add(p);
      if (added.length) changed = true;
    }
    if (changed) this.onWatchChange();
  }

  /**
   * Active wallets quiet for `replaceQuietMinutes` (but not yet idle enough to bench), quietest
   * first. Only asked for when the roster is full: they are swapped out once a busier one is found.
   */
  private quietWallets(): { row: RosterRow; quietMin: number }[] {
    const after = this.d.replaceQuietMinutes;
    const active = this.active();
    if (after <= 0 || active.length < this.d.maxActiveWallets) return [];
    const now = this.now();
    return active
      .filter((r) => r.source !== 'config' || this.d.manageConfigWallets)
      .map((row) => {
        const last = Math.max(this.store.lastTargetSwapTs(row.address) ?? 0, row.since_ts);
        return { row, quietMin: (now - last) / 60_000 };
      })
      .filter((q) => q.quietMin >= after)
      .sort((a, b) => b.quietMin - a.quietMin);
  }

  private add(p: Pick) {
    this.set(p.w, 'scout', 'active', null, null, p.s);
    this.onEvent(`:mag: Added *${this.label(p.w)}* (\`${p.w}\`) to the roster: ${p.why}.`);
  }

  /** Find and add up to `need` wallets. Returns true if any were added. */
  async scan(need: number): Promise<boolean> {
    const picks = await this.find(need);
    for (const p of picks) this.add(p);
    return picks.length > 0;
  }

  /** Find up to `need` wallets passing the screen, best first. Does not add them. */
  private async find(need: number): Promise<Pick[]> {
    if (!this.scout) return [];
    this.scanning = true;
    this.lastScan = this.now();
    try {
      const now = this.now();
      const skip = new Set(
        this.store
          .rosterAll()
          .filter((r) => r.status === 'active' || r.until_ts == null || r.until_ts > now)
          .map((r) => r.address),
      );
      if (this.cfg.live.walletAddress) skip.add(this.cfg.live.walletAddress);
      const candidates = await this.scout.candidates(skip);
      log.info(`scout: ${candidates.length} candidate wallets, evaluating up to ${this.d.maxEvaluationsPerScan}`);
      const eligible: Pick[] = [];
      const rules = this.screenRules();
      // Full evaluations are capped; cheap bot rejections don't count (also capped, to bound one scan).
      let full = 0;
      let quick = 0;
      for (const w of candidates) {
        if (full >= this.d.maxEvaluationsPerScan || quick >= this.d.maxEvaluationsPerScan * 3) break;
        const stats = await this.scout.evaluate(w).catch(() => null);
        if (!stats) continue;
        if (stats.quickReject) quick++;
        else full++;
        const fails = screen(stats, rules, this.now());
        if (fails.length) {
          log.info(`scout: skip ${short(w)}: ${fails.slice(0, 3).join('; ')}`);
          this.set(w, 'scout', 'benched', this.now() + this.d.benchHours * 3_600_000, `screen: ${fails[0]}`);
          continue;
        }
        const pf = Number.isFinite(stats.profitFactor) ? stats.profitFactor.toFixed(1) : 'no losses';
        eligible.push({
          w,
          s: score(stats),
          lastSwapTs: stats.lastSwapTs,
          why:
            `${stats.closedTrades} trades, win ${(stats.winRate * 100).toFixed(0)}%, PF ${pf}, ` +
            `net ${stats.netSol.toFixed(2)} SOL, hold ${Math.round(stats.medianHoldSec ?? 0)}s, ${stats.swapsPerHour.toFixed(1)} swaps/h`,
        });
        if (eligible.length >= need * 2) break; // enough to choose from
      }
      eligible.sort((a, b) => b.s - a.s);
      const picked = eligible.slice(0, need);
      if (!picked.length) log.info('scout: no wallet passed the screen this time');
      return picked;
    } catch (e) {
      log.warn('scout failed:', e instanceof Error ? e.message : e);
      return [];
    } finally {
      this.scanning = false;
    }
  }
}
