import type { GmgnRunner } from './gmgn.js';

/**
 * Candidate wallets from GMGN's public trade feeds:
 *   smartmoney - wallets GMGN's algorithm tags as consistently profitable (`smart_degen`)
 *   kol        - publicly known traders / influencers (`renowned`): social signal, weaker edge
 * Only GMGN_API_KEY is needed (no signing key). These are leads, not approvals: every wallet
 * still goes through our own history screen before it is copied.
 */
export type GmgnFeed = 'smartmoney' | 'kol';

interface FeedItem {
  maker?: string;
  side?: string;
  timestamp?: number;
  amount_usd?: number | string;
  maker_info?: { tags?: string[] };
}

/**
 * Turn a feed into wallet addresses, best leads first: wallets with more recent BUYS in the feed
 * (they are trading now), smart_degen-tagged ones ahead of the rest. Tiny trades are ignored.
 */
export function makersFromFeed(list: FeedItem[], opts: { now?: number; maxAgeMin?: number; minUsd?: number } = {}): string[] {
  const now = opts.now ?? Date.now();
  const maxAge = (opts.maxAgeMin ?? 120) * 60_000;
  const minUsd = opts.minUsd ?? 20;
  const by = new Map<string, { buys: number; smart: boolean }>();
  for (const it of list) {
    if (!it.maker || it.side !== 'buy') continue;
    const ts = (it.timestamp ?? 0) * 1000;
    if (ts && now - ts > maxAge) continue;
    if (Number(it.amount_usd ?? 0) < minUsd) continue;
    const e = by.get(it.maker) ?? { buys: 0, smart: false };
    e.buys++;
    e.smart ||= (it.maker_info?.tags ?? []).includes('smart_degen');
    by.set(it.maker, e);
  }
  return [...by.entries()]
    .sort((a, b) => Number(b[1].smart) - Number(a[1].smart) || b[1].buys - a[1].buys)
    .map(([w]) => w);
}

export async function gmgnCandidates(runner: GmgnRunner, feed: GmgnFeed): Promise<string[]> {
  const data = (await runner.run(['track', feed, '--chain', 'sol', '--limit', '200'])) as { list?: FeedItem[] } | FeedItem[];
  const list = Array.isArray(data) ? data : (data?.list ?? []);
  return makersFromFeed(list);
}
