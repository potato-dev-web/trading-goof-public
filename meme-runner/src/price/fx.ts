/** SOL price in PLN for the Slack P&L. Free CoinGecko endpoint (no key), refreshed every 10 min; if it fails the last value is kept, and without any value no PLN is shown. */
export function parsePln(j: unknown): number | null {
  const v = (j as { solana?: { pln?: unknown } })?.solana?.pln;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

export class SolPln {
  rate: number | null = null;
  constructor(private fetcher: typeof fetch = fetch, private log: (s: string) => void = () => {}) {}
  async refresh() {
    try {
      const r = await this.fetcher('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=pln', { signal: AbortSignal.timeout(8000) });
      const v = parsePln(await r.json());
      if (v) this.rate = v; else this.log('fx: no PLN price in the answer, keeping the last value');
    } catch (e) { this.log(`fx refresh failed: ${(e as Error).message}`); }
  }
  start() { void this.refresh(); setInterval(() => void this.refresh(), 600_000).unref(); }
  /** " (+12 zł)" for a SOL amount, or "" when no rate is known. */
  pln(solAmount: number): string {
    if (this.rate === null) return '';
    const z = solAmount * this.rate;
    return ` (${z >= 0 ? '+' : '-'}${Math.abs(z).toFixed(Math.abs(z) < 10 ? 1 : 0)} zł)`;
  }
}
