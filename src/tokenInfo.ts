import { Connection, PublicKey } from '@solana/web3.js';
import { getCurveInfo, type CurveState } from './pumpCurve.js';
import { solRecipients, type HolderStats } from './rugCheck.js';

export interface TokenInfo {
  symbol: string | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  liquidityUsd: number | null;
  marketCapUsd: number | null;
  /** pump.fun bonding curve state; null if the token never had a curve. */
  curve: CurveState | null;
  /** True while the token still trades on its pump.fun curve (not migrated to a DEX). */
  onCurve: boolean;
  /** pump.fun Mayhem-mode coin (flag on its curve account, also after graduation). */
  mayhem: boolean;
  /** pump.fun coin creator (dev wallet), from the curve account; null for other coins. */
  creator: string | null;
  /** The curve account says the curve completed (graduated). Undefined when no curve account exists. */
  curveComplete?: boolean;
}

export interface DexPair {
  pairAddress?: string;
  dexId?: string;
  baseToken?: { address?: string; symbol?: string };
  quoteToken?: { address?: string; symbol?: string };
  liquidity?: { usd?: number };
  marketCap?: number;
  fdv?: number;
  priceUsd?: string;
  /** Price of the base token in units of the quote token. */
  priceNative?: string;
  txns?: Partial<Record<'m5' | 'h1' | 'h6' | 'h24', { buys?: number; sells?: number }>>;
  volume?: Partial<Record<'m5' | 'h1' | 'h6' | 'h24', number>>;
  priceChange?: Partial<Record<'m5' | 'h1' | 'h6' | 'h24', number>>;
  pairCreatedAt?: number;
}

const TTL_MS = 30_000;
const WSOL = 'So11111111111111111111111111111111111111112';

export async function dexPairs(mint: string): Promise<DexPair[]> {
  // `token-pairs/v1` lists EVERY pair of the token. `tokens/v1` can return only the dead pump.fun pair
  // (liquidity 0, market cap frozen at graduation) for a coin that just moved to PumpSwap, e.g. a
  // $28K market cap instead of $560K. So ask token-pairs first and keep tokens/v1 as the fallback.
  for (const path of ['token-pairs/v1/solana', 'tokens/v1/solana']) {
    try {
      const res = await fetch(`https://api.dexscreener.com/${path}/${mint}`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) continue;
      const pairs = (await res.json()) as DexPair[];
      if (Array.isArray(pairs) && pairs.length > 0) return pairs;
    } catch {
      /* try the next endpoint */
    }
  }
  return [];
}

/**
 * Mint authorities from chain, pump.fun curve state from chain, DEX liquidity / market cap
 * from the public DexScreener API. Tokens still on their curve get liquidity and market cap
 * computed from the curve (2 x SOL in curve, curve price x supply), valued at the SOL/USD price.
 */
export class TokenInfoService {
  private cache = new Map<string, { at: number; info: TokenInfo }>();
  private solUsd: { at: number; price: number | null } = { at: 0, price: null };
  /** Market numbers a strategy already read (GeckoTerminal etc.), used only when DexScreener has none for the coin. */
  private hints = new Map<string, { at: number; liquidityUsd: number; marketCapUsd: number }>();

  /** Some pools (e.g. Meteora bonding curves) come back from DexScreener without liquidity or market cap. */
  hint(mint: string, liquidityUsd: number, marketCapUsd: number) {
    this.hints.set(mint, { at: Date.now(), liquidityUsd, marketCapUsd });
    this.cache.delete(mint);
  }

  constructor(private conn: Connection) {}

  async get(mint: string): Promise<TokenInfo> {
    const hit = this.cache.get(mint);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.info;
    const [auth, curveInfo] = await Promise.all([this.authorities(mint), getCurveInfo(this.conn, mint)]);
    const curve = curveInfo.state;
    const onCurve = curve !== null && !curve.complete;

    let market: Pick<TokenInfo, 'symbol' | 'liquidityUsd' | 'marketCapUsd'>;
    // A curve priced in another token (e.g. PUMP) holds quote units, not SOL: value them in SOL first.
    // If that token can't be priced, fall back to DexScreener's view of the pair instead of guessing.
    const quoteSol = onCurve ? await this.quoteTokenInSol(curve.quoteMint) : null;
    if (onCurve && quoteSol != null) {
      const solUsd = await this.solPrice();
      market = {
        symbol: null,
        liquidityUsd: solUsd == null ? null : 2 * curve.realQuote * quoteSol * solUsd,
        marketCapUsd: solUsd == null ? null : curve.priceQuote * quoteSol * curve.supply * solUsd,
      };
    } else {
      market = await this.market(mint);
      const h = this.hints.get(mint);
      if (h && Date.now() - h.at < 300_000) {
        market = {
          ...market,
          // Missing or absurd (< $100 / < $100 of liquidity: junk from odd pools) counts as "no figure".
          liquidityUsd: market.liquidityUsd != null && market.liquidityUsd >= 100 ? market.liquidityUsd : h.liquidityUsd > 0 ? h.liquidityUsd : market.liquidityUsd,
          marketCapUsd: market.marketCapUsd != null && market.marketCapUsd >= 100 ? market.marketCapUsd : h.marketCapUsd > 0 ? h.marketCapUsd : market.marketCapUsd,
        };
      }
    }
    const info: TokenInfo = { ...auth, ...market, curve, onCurve, mayhem: curveInfo.mayhem, creator: curveInfo.creator, curveComplete: curveInfo.complete };
    this.cache.set(mint, { at: Date.now(), info });
    return info;
  }

  /**
   * Raw holder numbers: total supply, the biggest WALLETS (token accounts owned by a program address, i.e.
   * pump.fun curves and DEX pool vaults, are skipped; sorted, amounts in tokens) and the creator's share in
   * percent (null without a creator). 3-4 RPC calls. Null when the supply can't be read.
   */
  /** Holder reads are reused for this long (ms). 0 = never (default). The dip-buy book sets it so one read serves both its insider and rug checks. */
  holderCacheMs = 0;
  private snapCache = new Map<string, { at: number; v: { total: number; top: { owner: string; amount: number }[]; creatorPct: number | null } | null }>();

  async holderSnapshot(
    mint: string,
    creator: string | null,
  ): Promise<{ total: number; top: { owner: string; amount: number }[]; creatorPct: number | null } | null> {
    if (this.holderCacheMs <= 0) return this.readHolders(mint, creator);
    const key = `${mint}|${creator ?? ''}`;
    const hit = this.snapCache.get(key);
    if (hit && Date.now() - hit.at < this.holderCacheMs) return hit.v;
    const v = await this.readHolders(mint, creator);
    this.snapCache.set(key, { at: Date.now(), v });
    if (this.snapCache.size > 100) for (const [k, x] of this.snapCache) if (Date.now() - x.at > this.holderCacheMs) this.snapCache.delete(k);
    return v;
  }

  private async readHolders(
    mint: string,
    creator: string | null,
  ): Promise<{ total: number; top: { owner: string; amount: number }[]; creatorPct: number | null } | null> {
    const pk = new PublicKey(mint);
    const [largest, supply] = await Promise.all([this.conn.getTokenLargestAccounts(pk), this.conn.getTokenSupply(pk)]);
    const total = Number(supply.value.uiAmount ?? 0);
    if (!(total > 0)) return null;
    // The creator's own balance does not depend on the holder list: read it at the same time.
    const creatorRead = creator
      ? this.conn.getParsedTokenAccountsByOwner(new PublicKey(creator), { mint: pk })
      : null;
    creatorRead?.catch(() => undefined); // avoid an unhandled rejection if the other read throws first
    const infos = await this.conn.getMultipleParsedAccounts(largest.value.map((a) => a.address));
    const byOwner = new Map<string, number>();
    infos.value.forEach((acc, i) => {
      const owner = (acc?.data as { parsed?: { info?: { owner?: string } } } | undefined)?.parsed?.info?.owner;
      if (!owner || !PublicKey.isOnCurve(new PublicKey(owner).toBytes())) return; // pool / curve vault
      byOwner.set(owner, (byOwner.get(owner) ?? 0) + Number(largest.value[i]!.uiAmount ?? 0));
    });
    const top = [...byOwner].map(([owner, amount]) => ({ owner, amount })).sort((a, b) => b.amount - a.amount);
    let creatorPct: number | null = null;
    if (creatorRead) {
      const accs = await creatorRead;
      const held = accs.value.reduce(
        (s, a) => s + Number((a.account.data as { parsed?: { info?: { tokenAmount?: { uiAmount?: number } } } }).parsed?.info?.tokenAmount?.uiAmount ?? 0),
        0,
      );
      creatorPct = (held / total) * 100;
    }
    return { total, top, creatorPct };
  }

  /**
   * Who holds the coin: the biggest WALLETS' share of supply (token accounts owned by a program address,
   * i.e. pump.fun curves and DEX pool vaults, are skipped) and the creator's own share. 3-4 RPC calls.
   * With fundingTxLimit > 0 also the share held by top wallets the creator funded (2 more, cached per creator).
   * Null when the supply can't be read.
   */
  async holders(mint: string, creator: string | null, fundingTxLimit = 0): Promise<HolderStats | null> {
    // The creator's funding history does not depend on the holder reads: start it first and let both run together.
    const fundedP = creator && fundingTxLimit > 0 ? this.creatorFunded(creator, fundingTxLimit).catch(() => null) : null;
    const snap = await this.holderSnapshot(mint, creator);
    if (!snap) return null;
    const { total, top, creatorPct } = snap;
    const wallets = top.map((x) => x.amount);
    const pct = (x: number) => (x / total) * 100;
    let creatorFundedPct: number | null = null;
    let creatorFundedWallets = 0;
    if (fundedP) {
      const funded = await fundedP;
      if (funded) {
        const hits = top.filter((x) => x.owner !== creator && funded.has(x.owner));
        creatorFundedWallets = new Set(hits.map((x) => x.owner)).size;
        creatorFundedPct = pct(hits.reduce((s, x) => s + x.amount, 0));
      }
    }
    return {
      top10Pct: pct(wallets.slice(0, 10).reduce((s, x) => s + x, 0)),
      top1Pct: wallets.length ? pct(wallets[0]!) : 0,
      creatorPct,
      creatorFundedPct,
      creatorFundedWallets,
    };
  }

  private fundedCache = new Map<string, { at: number; set: Set<string> }>();
  /** True once the RPC refused a JSON-RPC batch of transactions (Solana Tracker does). */
  private batchRefused = false;

  /**
   * Wallets the creator sent SOL to in its last `limit` transactions (cached 15 min per creator).
   * 1 signature list + 1 batched parsed-transaction read of up to `limit` transactions.
   */
  async creatorFunded(creator: string, limit: number): Promise<Set<string>> {
    const hit = this.fundedCache.get(creator);
    if (hit && Date.now() - hit.at < 15 * 60_000) return hit.set;
    const sigs = await this.conn.getSignaturesForAddress(new PublicKey(creator), { limit });
    const ok = sigs.filter((s) => !s.err).map((s) => s.signature);
    const opts = { maxSupportedTransactionVersion: 0 } as const;
    let txs: unknown[] = [];
    if (ok.length) {
      let done = false;
      if (!this.batchRefused) {
        try {
          txs = await this.conn.getParsedTransactions(ok, opts);
          done = true;
        } catch {
          this.batchRefused = true; // remember it: no wasted failing call (and 429 retries) on every later check
        }
      }
      if (!done) {
        // Some RPCs (Solana Tracker) refuse JSON-RPC batches: read them one by one, 10 at a time.
        for (let i = 0; i < ok.length; i += 10) {
          const part = await Promise.all(ok.slice(i, i + 10).map((s) => this.conn.getParsedTransaction(s, opts).catch(() => null)));
          txs.push(...part);
        }
      }
    }
    const set = solRecipients(txs, creator);
    this.fundedCache.set(creator, { at: Date.now(), set });
    if (this.fundedCache.size > 300) for (const [k, v] of this.fundedCache) if (Date.now() - v.at > 15 * 60_000) this.fundedCache.delete(k);
    return set;
  }

  private async authorities(mint: string) {
    const acc = await this.conn.getParsedAccountInfo(new PublicKey(mint));
    const data = acc.value?.data;
    if (!data || !('parsed' in data)) throw new Error(`mint account not parsable: ${mint}`);
    const info = data.parsed?.info ?? {};
    return {
      mintAuthority: (info.mintAuthority as string | null) ?? null,
      freezeAuthority: (info.freezeAuthority as string | null) ?? null,
    };
  }

  private async market(mint: string) {
    const all = await dexPairs(mint);
    if (all.length === 0) return { symbol: null, liquidityUsd: null, marketCapUsd: null };
    const byLiq = (a: DexPair, b: DexPair) => ((b.liquidity?.usd ?? 0) > (a.liquidity?.usd ?? 0) ? b : a);
    // Liquidity is per pair, so any pair counts; market cap describes the BASE token only.
    const best = all.reduce(byLiq);
    const asBase = all.filter((p) => p.baseToken?.address === mint);
    const capPair = asBase.length ? asBase.reduce(byLiq) : null;
    return {
      symbol: capPair?.baseToken?.symbol ?? null,
      liquidityUsd: best.liquidity?.usd ?? null,
      marketCapUsd: capPair ? (capPair.marketCap ?? capPair.fdv ?? null) : null,
    };
  }

  private quoteUsd = new Map<string, { at: number; price: number | null }>();

  /**
   * What one unit of a curve's quote asset is worth in SOL: 1 for wSOL, otherwise the quote token's
   * USD price (deepest DexScreener pair where it is the base token) over the SOL price. Cached 30 s
   * (many curves share one quote token). Null when it can't be priced; callers must not guess.
   */
  async quoteTokenInSol(quoteMint: string, fresh = false): Promise<number | null> {
    if (quoteMint === WSOL) return 1;
    const hit = this.quoteUsd.get(quoteMint);
    let usd: number | null;
    if (!fresh && hit && Date.now() - hit.at < TTL_MS) {
      usd = hit.price;
    } else {
      const pairs = (await dexPairs(quoteMint)).filter((p) => p.baseToken?.address === quoteMint && Number(p.priceUsd) > 0);
      usd = pairs.length === 0 ? null : Number(pairs.reduce((a, b) => ((b.liquidity?.usd ?? 0) > (a.liquidity?.usd ?? 0) ? b : a)).priceUsd);
      if (usd != null) this.quoteUsd.set(quoteMint, { at: Date.now(), price: usd });
    }
    const solUsd = await this.solPrice(fresh);
    return usd != null && solUsd != null && solUsd > 0 ? usd / solUsd : null;
  }

  /** SOL/USD from the deepest DexScreener pair with SOL as base token. Cached 60 s unless `fresh`. */
  async solPrice(fresh = false): Promise<number | null> {
    if (!fresh && this.solUsd.price != null && Date.now() - this.solUsd.at < 60_000) return this.solUsd.price;
    const pairs = (await dexPairs(WSOL)).filter((p) => p.baseToken?.address === WSOL && p.priceUsd);
    if (pairs.length === 0) return this.solUsd.price; // keep last known price on failure
    const best = pairs.reduce((a, b) => ((b.liquidity?.usd ?? 0) > (a.liquidity?.usd ?? 0) ? b : a));
    this.solUsd = { at: Date.now(), price: Number(best.priceUsd) };
    return this.solUsd.price;
  }
}
