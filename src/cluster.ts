/**
 * Cluster buy: a token is bought when `minWallets` different good wallets (active roster) buy it
 * within `windowMs` of each other. One wallet buying can be luck or a bot; several independent
 * good traders picking the same coin at once is a stronger signal.
 */
export class ClusterDetector {
  /** mint -> wallet -> time of its latest buy (ms). */
  private buys = new Map<string, Map<string, number>>();
  /** mint -> time a cluster last fired (no repeat signals for the same coin within cooldown). */
  private fired = new Map<string, number>();

  constructor(
    private minWallets: number,
    private windowMs: number,
    private cooldownMs = 6 * 3_600_000,
  ) {}

  /** Record a good wallet's buy. Returns the cluster's wallets when this buy completes one, else null. */
  onBuy(mint: string, wallet: string, ts: number): string[] | null {
    this.sweep(ts);
    let m = this.buys.get(mint);
    if (!m) this.buys.set(mint, (m = new Map()));
    m.set(wallet, ts);
    for (const [w, t] of m) if (ts - t > this.windowMs) m.delete(w);
    const last = this.fired.get(mint);
    if (last !== undefined && ts - last < this.cooldownMs) return null;
    if (m.size < this.minWallets) return null;
    this.fired.set(mint, ts);
    return [...m.keys()];
  }

  /** Forget old buys and old signals so memory stays small. */
  private sweep(now: number) {
    if (this.buys.size < 500) return;
    for (const [mint, m] of this.buys) {
      for (const [w, t] of m) if (now - t > this.windowMs) m.delete(w);
      if (!m.size) this.buys.delete(mint);
    }
    for (const [mint, t] of this.fired) if (now - t > this.cooldownMs) this.fired.delete(mint);
  }
}
