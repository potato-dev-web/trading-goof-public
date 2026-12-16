import { Connection, PublicKey } from '@solana/web3.js';
import { log, short } from './logger.js';

const HEALTH_CHECK_MS = 15_000;
const SILENCE_LIMIT_MS = 45_000;

export interface WatcherOptions {
  /**
   * Most logsSubscribe subscriptions one websocket may carry (some RPCs cap it, e.g. Solana Tracker at 20 per
   * connection). Wallets beyond it go to extra connections made by `extraConnection`. Unset = all on `conn`.
   */
  maxPerConnection?: number;
  /** Makes an extra Connection (its own websocket) for each further group of wallets. */
  extraConnection?: () => Connection;
}

/** Splits wallets into groups of at most `size` (one group when size is unset or not positive). */
export function groupWallets(wallets: string[], size?: number): string[][] {
  if (!size || size <= 0 || wallets.length <= size) return wallets.length ? [wallets] : [];
  const out: string[][] = [];
  for (let i = 0; i < wallets.length; i += size) out.push(wallets.slice(i, i + size));
  return out;
}

interface Sub {
  conn: Connection;
  logs: number[];
  slot: number | null;
  lastSlotAt: number;
}

/**
 * Subscribes to transactions mentioning each target wallet (logsSubscribe, one subscription
 * per wallet). web3.js re-subscribes when the websocket reconnects, but a connection can also
 * go silent without closing. A slot subscription on every websocket acts as a heartbeat: slots
 * arrive several times per second, so 45 s without one means that websocket is dead. Then the
 * watcher alerts and re-creates all subscriptions until slots flow again.
 *
 * With `maxPerConnection` set, wallets are spread over several websockets so an RPC's
 * per-connection subscription cap does not leave the later wallets silently unwatched.
 */
export class Watcher {
  private subs: Sub[] = [];
  private extras: Connection[] = []; // made on demand, reused across re-subscribes
  private healthy = true;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private conn: Connection,
    private wallets: string[],
    private onSignature: (wallet: string, signature: string) => void,
    private onHealth: (healthy: boolean, detail: string) => void = () => {},
    private opts: WatcherOptions = {},
  ) {}

  start() {
    this.subscribe();
    this.timer = setInterval(() => void this.checkHealth(), HEALTH_CHECK_MS);
  }

  private connFor(i: number): Connection {
    if (i === 0 || !this.opts.extraConnection) return this.conn;
    while (this.extras.length < i) this.extras.push(this.opts.extraConnection());
    return this.extras[i - 1]!;
  }

  private subscribe() {
    const size = this.opts.extraConnection ? this.opts.maxPerConnection : undefined;
    const groups = groupWallets(this.wallets, size);
    if (!groups.length) groups.push([]); // keep the heartbeat on the main connection
    groups.forEach((group, i) => {
      const conn = this.connFor(i);
      const sub: Sub = { conn, logs: [], slot: null, lastSlotAt: Date.now() };
      for (const wallet of group) {
        const id = conn.onLogs(
          new PublicKey(wallet),
          (logs) => {
            if (logs.err) return;
            this.onSignature(wallet, logs.signature);
          },
          'confirmed',
        );
        sub.logs.push(id);
        log.info(`watching ${short(wallet)}${groups.length > 1 ? ` (ws ${i + 1})` : ''}`);
      }
      sub.slot = conn.onSlotChange(() => {
        sub.lastSlotAt = Date.now();
      });
      this.subs.push(sub);
    });
    if (groups.length > 1) log.info(`watcher: ${this.wallets.length} wallets over ${groups.length} websockets (max ${size} each)`);
  }

  /** Replace the watched wallets (roster changes). Re-subscribes only if the set changed. */
  async setWallets(wallets: string[]) {
    const next = [...new Set(wallets)];
    if (next.length === this.wallets.length && next.every((w) => this.wallets.includes(w))) return;
    this.wallets = next;
    if (!this.timer) return; // not started yet: start() subscribes
    await this.unsubscribe();
    this.subscribe();
  }

  get watching(): string[] {
    return [...this.wallets];
  }

  /** Number of websockets in use (1 unless wallets are spread). */
  get connections(): number {
    return this.subs.length;
  }

  private async unsubscribe() {
    const subs = this.subs;
    this.subs = [];
    await Promise.allSettled(
      subs.flatMap((s) => [
        ...s.logs.map((id) => s.conn.removeOnLogsListener(id)),
        ...(s.slot === null ? [] : [s.conn.removeSlotChangeListener(s.slot)]),
      ]),
    );
  }

  private async checkHealth() {
    const now = Date.now();
    const silent = this.subs
      .map((s, i) => ({ i, ms: now - s.lastSlotAt }))
      .filter((x) => x.ms >= SILENCE_LIMIT_MS);
    if (!silent.length) {
      if (!this.healthy) {
        this.healthy = true;
        this.onHealth(true, 'websocket recovered, watching again');
      }
      return;
    }
    const worst = Math.max(...silent.map((x) => x.ms));
    if (this.healthy) {
      this.healthy = false;
      const which = this.subs.length > 1 ? ` (ws ${silent.map((x) => x.i + 1).join(', ')} of ${this.subs.length})` : '';
      this.onHealth(false, `websocket silent for ${Math.round(worst / 1000)} s${which}: target trades may be missed`);
    }
    log.warn('re-subscribing after websocket silence');
    await this.unsubscribe();
    this.subscribe();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await this.unsubscribe();
  }
}
