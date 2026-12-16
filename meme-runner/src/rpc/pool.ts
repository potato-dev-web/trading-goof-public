import { TokenBucket } from './limiter.js';

/** Methods the free Shyft plan does not serve (index-heavy: 0 req/s there, so every call is a 429). */
export const INDEX_METHODS = new Set(['getProgramAccounts', 'getTokenAccountsByOwner', 'getTokenLargestAccounts', 'getTokenAccountsByDelegate']);
export interface Provider { name: string; url: string; bucket: TokenBucket; /** never send index-heavy methods here */ noIndex?: boolean; }
export interface PoolOpts {
  backoffMs: number[];
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  onRtt?: (provider: string, ms: number) => void;
  onRateLimit?: (provider: string) => void;
}

/** Tiny LRU with TTL. ttl 0 = forever. */
export class TtlCache<V> {
  private m = new Map<string, { v: V; exp: number }>();
  constructor(private max = 2000, private now: () => number = Date.now) {}
  get(k: string): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (e.exp && e.exp < this.now()) { this.m.delete(k); return undefined; }
    this.m.delete(k); this.m.set(k, e);
    return e.v;
  }
  set(k: string, v: V, ttlMs: number) {
    this.m.set(k, { v, exp: ttlMs ? this.now() + ttlMs : 0 });
    if (this.m.size > this.max) this.m.delete(this.m.keys().next().value as string);
  }
}

/** Providers in priority order; each call waits for its bucket, rotates on 429/timeout with backoff. */
export class RpcPool {
  private cache = new TtlCache<unknown>();
  readonly stats: Record<string, { calls: number; r429: number; errors: number }> = {};
  private f: typeof fetch;
  private sleep: (ms: number) => Promise<void>;
  private rr = 0;
  constructor(public providers: Provider[], private o: PoolOpts) {
    this.f = o.fetchFn ?? fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    for (const p of providers) this.stats[p.name] = { calls: 0, r429: 0, errors: 0 };
  }

  async call<T = any>(method: string, params: unknown[] = [], opts: { cacheKey?: string; ttlMs?: number; timeoutMs?: number } = {}): Promise<T> {
    if (opts.cacheKey) { const c = this.cache.get(opts.cacheKey); if (c !== undefined) return c as T; }
    if (!this.providers.length) throw new Error('no RPC providers configured (missing keys)');
    const list = INDEX_METHODS.has(method) ? this.providers.filter((x) => !x.noIndex) : this.providers;
    if (!list.length) throw new Error(`no RPC provider can serve ${method}`);
    let lastErr: unknown;
    const tries = Math.max(list.length * 2, this.o.backoffMs.length + 1);
    for (let i = 0; i < tries; i++) {
      const p = list[(this.rr + i) % list.length];
      await p.bucket.acquire();
      const t0 = Date.now();
      const st = this.stats[p.name];
      st.calls++;
      try {
        const ctl = new AbortController();
        const to = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 8000);
        const res = await this.f(p.url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctl.signal,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
        clearTimeout(to); // note: on a thrown fetch the abort timer fires harmlessly later
        this.o.onRtt?.(p.name, Date.now() - t0);
        if (res.status === 429) { st.r429++; this.o.onRateLimit?.(p.name); throw new Error('429'); }
        if (!res.ok) throw new Error(`http ${res.status}`);
        const j: any = await res.json();
        if (j.error) throw new Error(`rpc ${j.error.code}: ${j.error.message}`);
        if (opts.cacheKey) this.cache.set(opts.cacheKey, j.result, opts.ttlMs ?? 0);
        return j.result as T;
      } catch (e) {
        lastErr = e; st.errors++;
        const b = this.o.backoffMs;
        await this.sleep(b[Math.min(i, b.length - 1)]);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}

export function buildProviders(env: { shyft: string; alchemy: string; helius: string }, limits: Record<string, number>, frac: number,
  mk: (rps: number) => TokenBucket): Provider[] {
  const out: Provider[] = [];
  const add = (name: string, url: string, rps: number, noIndex = false) => out.push({ name, url, bucket: mk(Math.max(1, rps * frac)), noIndex });
  if (env.shyft) add('shyft', `https://rpc.shyft.to?api_key=${env.shyft}`, limits.shyft ?? 10, true); // free plan: index calls 0 req/s
  if (env.alchemy) add('alchemy', `https://solana-mainnet.g.alchemy.com/v2/${env.alchemy}`, limits.alchemy ?? 15);
  if (env.helius) add('helius', `https://mainnet.helius-rpc.com/?api-key=${env.helius}`, limits.helius ?? 10);
  add('public', 'https://api.mainnet-beta.solana.com', 1); // emergency only, always last
  return out;
}
