/**
 * USD -> PLN rate from the National Bank of Poland (NBP) public API, table A mid rate.
 * Free, no key. Cached for 1 hour; keeps the last known rate on failure.
 */
let cached: { at: number; rate: number | null } = { at: 0, rate: null };

export async function usdPln(): Promise<number | null> {
  if (cached.rate != null && Date.now() - cached.at < 3_600_000) return cached.rate;
  try {
    const res = await fetch('https://api.nbp.pl/api/exchangerates/rates/a/usd/?format=json', {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return cached.rate;
    const body = (await res.json()) as { rates?: { mid?: number }[] };
    const mid = body.rates?.[0]?.mid;
    if (typeof mid === 'number' && mid > 0) cached = { at: Date.now(), rate: mid };
  } catch {
    // keep last known rate
  }
  return cached.rate;
}

/** SOL price in PLN = SOL/USD x USD/PLN. Null if either part is unavailable. */
export async function solPln(solUsd: () => Promise<number | null>): Promise<number | null> {
  const [usd, pln] = await Promise.all([solUsd(), usdPln()]);
  return usd != null && pln != null ? usd * pln : null;
}
