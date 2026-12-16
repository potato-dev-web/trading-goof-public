import type { Config } from '../config/index.js';

export interface FilterInput {
  devPct: number;                  // dev holding % of supply
  top10Pct: number;                // excl. curve / pool / programs
  sniperPct: number;               // wallets that bought in first N slots, combined %
  maxSameFundingBuysInSlot: number;// fresh wallets with same funder buying in one slot
  devFundingHitsBlacklist: boolean;
  minutesTo85: number;
  sameSizeBuyPct: number;          // % of buys with identical SOL amount
}

export function killFilters(i: FilterInput, c: Config['filters']): string[] {
  const why: string[] = [];
  if (i.devPct > c.devMaxPct) why.push(`dev holds ${i.devPct.toFixed(1)}% > ${c.devMaxPct}%`);
  if (i.top10Pct > c.top10MaxPct) why.push(`top10 hold ${i.top10Pct.toFixed(1)}% > ${c.top10MaxPct}%`);
  if (i.sniperPct > c.sniperMaxPct) why.push(`snipers hold ${i.sniperPct.toFixed(1)}% > ${c.sniperMaxPct}%`);
  if (i.maxSameFundingBuysInSlot > c.bundleMaxBuysPerSlot) why.push(`bundle: ${i.maxSameFundingBuysInSlot} same-funder buys in one slot`);
  if (i.devFundingHitsBlacklist) why.push('dev funding trace hits blacklist');
  if (i.minutesTo85 < c.minMinutesTo85) why.push(`85% reached in ${i.minutesTo85.toFixed(1)} min < ${c.minMinutesTo85}`);
  if (i.sameSizeBuyPct > c.sameSizeMaxPct) why.push(`same-size buys ${i.sameSizeBuyPct.toFixed(0)}% > ${c.sameSizeMaxPct}%`);
  return why;
}

export function sameSizePct(buysSol: number[]): number {
  if (!buysSol.length) return 0;
  const m = new Map<string, number>();
  for (const b of buysSol) { const k = b.toFixed(6); m.set(k, (m.get(k) || 0) + 1); }
  return (Math.max(...m.values()) / buysSol.length) * 100;
}
