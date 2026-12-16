import { log } from './logger.js';
import { bestPairs, parseOhlcv, type Candle, type PairSnap } from './dipbuy.js';
import type { RateLimiter } from './rateLimit.js';
import type { DexPair } from './tokenInfo.js';

/**
 * Free-API reads for dip-buy, all through a rate limiter:
 *   DexScreener  /tokens/v1/solana/<30 mints>   market numbers + pair address (the watchlist poll)
 *   GeckoTerminal /pools/<pair>/ohlcv/minute    candles in SOL (currency=token), only for shortlisted coins
 * Documented free limits at build time: GeckoTerminal 30 calls/min, DexScreener 300/min for pair data.
 */
const DEX = 'https://api.dexscreener.com';
const GECKO = 'https://api.geckoterminal.com/api/v2/networks/solana';

export type FetchJson = (url: string) => Promise<{ status: number; body: unknown }>;

const defaultFetch: FetchJson = async (url) => {
  const res = await fetch(url, { headers: { Accept: 'application/json;version=20230302' }, signal: AbortSignal.timeout(8000) });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* empty body */
  }
  return { status: res.status, body };
};

export class DipFeed {
  /** Counters for the run summary (API calls actually made). */
  stats = { dex: 0, gecko: 0, gecko429: 0, dex429: 0 };

  constructor(
    private gecko: RateLimiter,
    private dex: RateLimiter,
    private fetchJson: FetchJson = defaultFetch,
  ) {}

  /** Deepest PumpSwap pair per mint, 30 mints per request. Missing mints are simply absent. */
  async pairsFor(mints: string[]): Promise<Map<string, PairSnap>> {
    const out = new Map<string, PairSnap>();
    for (let i = 0; i < mints.length; i += 30) {
      await this.dex.take();
      this.stats.dex++;
      try {
        const r = await this.fetchJson(`${DEX}/tokens/v1/solana/${mints.slice(i, i + 30).join(',')}`);
        if (r.status === 429) {
          this.stats.dex429++;
          this.dex.pause(30_000);
          log.warn('dipbuy: DexScreener 429, pausing 30 s');
          continue;
        }
        if (r.status !== 200 || !Array.isArray(r.body)) continue;
        for (const [m, s] of bestPairs(r.body as DexPair[])) out.set(m, s);
      } catch (e) {
        log.warn('dipbuy: DexScreener read failed:', e instanceof Error ? e.message : e);
      }
    }
    return out;
  }

  /** Candles for a pool: '5m' = last 6 h, '1m' = last 30 min. Null on any failure (a 429 pauses GeckoTerminal for 60 s). */
  async ohlcv(pair: string, kind: '5m' | '1m'): Promise<Candle[] | null> {
    await this.gecko.take();
    this.stats.gecko++;
    const q = kind === '5m' ? 'aggregate=5&limit=72' : 'aggregate=1&limit=30';
    try {
      const r = await this.fetchJson(`${GECKO}/pools/${pair}/ohlcv/minute?${q}&currency=token`);
      if (r.status === 429) {
        this.stats.gecko429++;
        this.gecko.pause(60_000);
        log.warn('dipbuy: GeckoTerminal 429, pausing 60 s');
        return null;
      }
      if (r.status !== 200) return null;
      const list = (r.body as { data?: { attributes?: { ohlcv_list?: unknown } } } | null)?.data?.attributes?.ohlcv_list;
      const candles = parseOhlcv(list);
      return candles.length ? candles : null;
    } catch (e) {
      log.warn('dipbuy: GeckoTerminal OHLCV failed:', e instanceof Error ? e.message : e);
      return null;
    }
  }
}
