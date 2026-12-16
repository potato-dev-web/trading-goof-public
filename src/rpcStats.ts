import type { Connection, ConnectionConfig } from '@solana/web3.js';

/**
 * Counts what the bot asks the RPC provider (Helius) so we can see where the credits go.
 * HTTP: one count per JSON-RPC method per request attempt (429 retries count again, as they cost again).
 * Websocket: one count per notification delivered to a subscription callback (logs per wallet, slots, signatures).
 * Counting only: it never changes a request, a response or a callback.
 */
export class RpcStats {
  private http = new Map<string, number>();
  private ws = new Map<string, number>();
  private logsByWallet = new Map<string, number>();
  private windowStart: number;
  private readonly startedAt: number;
  private totalHttp = 0;
  private totalWs = 0;
  /** Every HTTP request counted since start (never reset): a caller can read it before and after a job to get that job's calls. */
  httpCalls = 0;

  constructor(private now: () => number = Date.now) {
    this.startedAt = this.windowStart = now();
  }

  countRequestBody(body: unknown) {
    if (typeof body !== 'string') return this.bump(this.http, '(unreadable)');
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return this.bump(this.http, '(unreadable)');
    }
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      const method = (item as { method?: unknown } | null)?.method;
      this.bump(this.http, typeof method === 'string' ? method : '(unknown)');
    }
  }

  countWs(kind: string, wallet?: string) {
    this.bump(this.ws, kind);
    if (wallet) this.logsByWallet.set(wallet, (this.logsByWallet.get(wallet) ?? 0) + 1);
  }

  /** fetchMiddleware for `new Connection(url, { fetchMiddleware })`: counts, then passes the request on unchanged. */
  middleware(): NonNullable<ConnectionConfig['fetchMiddleware']> {
    return (info, init, fetch) => {
      try {
        this.countRequestBody(init?.body);
      } catch {
        /* counting must never break a request */
      }
      fetch(info, init);
    };
  }

  /** Wraps the subscription methods the bot uses so each delivered notification is counted. */
  instrument(conn: Connection) {
    const c = conn as unknown as Record<string, (...a: unknown[]) => unknown>;
    const wrap = (name: string, cbIndex: number, label: (args: unknown[]) => string | undefined) => {
      const orig = c[name];
      if (typeof orig !== 'function') return;
      c[name] = (...args: unknown[]) => {
        const cb = args[cbIndex];
        if (typeof cb === 'function') {
          const who = label(args);
          args[cbIndex] = (...cbArgs: unknown[]) => {
            this.countWs(name, who);
            return (cb as (...a: unknown[]) => unknown)(...cbArgs);
          };
        }
        return orig.apply(conn, args);
      };
    };
    wrap('onLogs', 1, (a) => {
      const f = a[0] as { toBase58?: () => string } | string | undefined;
      return typeof f === 'string' ? f : f?.toBase58?.();
    });
    wrap('onSlotChange', 0, () => undefined);
    wrap('onSignature', 1, () => undefined);
    wrap('onAccountChange', 1, () => undefined);
  }

  /** One log line for the window since the last call, plus totals and a per-day pace since start. Resets the window. */
  report(): string {
    const t = this.now();
    const mins = Math.max((t - this.windowStart) / 60_000, 1e-9);
    const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
    const h = sum(this.http);
    const w = sum(this.ws);
    this.totalHttp += h;
    this.totalWs += w;
    const top = (m: Map<string, number>, n: number, shortKey = false) =>
      [...m.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([k, v]) => `${shortKey ? k.slice(0, 4) : k}=${v}`)
        .join(' ') || '-';
    const days = Math.max((t - this.startedAt) / 86_400_000, 1e-9);
    const line =
      `rpc stats ${mins.toFixed(0)}m: http=${h} [${top(this.http, 8)}] ws=${w} [${top(this.ws, 4)}] ` +
      `logs by wallet [${top(this.logsByWallet, 6, true)}] | since start: http=${this.totalHttp} ws=${this.totalWs}, ` +
      `pace/day http=${Math.round(this.totalHttp / days)} ws=${Math.round(this.totalWs / days)}`;
    this.http.clear();
    this.ws.clear();
    this.logsByWallet.clear();
    this.windowStart = t;
    return line;
  }

  private bump(m: Map<string, number>, k: string) {
    if (m === this.http) this.httpCalls++;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
}
