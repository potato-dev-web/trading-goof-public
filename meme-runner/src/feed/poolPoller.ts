import type { RpcPool } from '../rpc/pool.js';
import { poolAddress, decodePool, tokenAmount, type PoolInfo } from './pool.js';
import { poolFeeBps } from '../paper/fees.js';
import type { Snap } from '../strategy/book.js';

/** Prices coins AFTER migration from the PumpSwap pool vaults (1 call per poll for all watched coins). The snapshot has the same shape as a curve one,
 *  plus the pool fee tier, so the strategy books keep running across the migration. */
export class PoolPoller {
  private watch = new Map<string, { info: PoolInfo | null; retryAt: number }>();
  constructor(private rpc: RpcPool, private tiers: { fromSol: number; bps: number }[], private fallbackBps: number,
    private onSnap: (s: Snap) => void, private log: (s: string) => void = () => {}) {}

  add(mint: string) { if (!this.watch.has(mint)) this.watch.set(mint, { info: null, retryAt: 0 }); }
  remove(mint: string) { this.watch.delete(mint); }
  has(mint: string) { return this.watch.has(mint); }
  size() { return this.watch.size; }

  private async resolve(mint: string, w: { info: PoolInfo | null; retryAt: number }, now: number) {
    try {
      const a: any = await this.rpc.call('getAccountInfo', [poolAddress(mint), { encoding: 'base64', commitment: 'confirmed' }]);
      const v = a?.value;
      const info = v ? decodePool(Buffer.from(v.data[0], 'base64')) : null;
      if (info && info.baseMint === mint) { w.info = info; this.log(`pool found for ${mint.slice(0, 6)}`); } else w.retryAt = now + 3000;   // pool not created yet: try again soon
    } catch (e) { w.retryAt = now + 3000; this.log(`pool lookup failed ${mint.slice(0, 6)}: ${(e as Error).message}`); }
  }

  async pollOnce(now = Date.now()) {
    const ready: [string, PoolInfo][] = [];
    for (const [m, w] of this.watch) {
      if (!w.info) { if (now >= w.retryAt) await this.resolve(m, w, now); }
      if (w.info) ready.push([m, w.info]);
    }
    for (let i = 0; i < ready.length; i += 50) {
      const chunk = ready.slice(i, i + 50);
      const res: any = await this.rpc.call('getMultipleAccounts', [chunk.flatMap(([, p]) => [p.baseVault, p.quoteVault]), { encoding: 'base64', commitment: 'confirmed' }]);
      chunk.forEach(([mint, p], k) => {
        const b = res.value[2 * k], q = res.value[2 * k + 1];
        if (!b || !q) return;
        const base = tokenAmount(Buffer.from(b.data[0], 'base64'));
        const vSol = tokenAmount(Buffer.from(q.data[0], 'base64')) + p.virtualQuote;
        if (base <= 0n || vSol <= 0n) return;
        const mcapSol = (Number(vSol) / Number(base)) * 1e6;     // price (SOL/token) x 1e9 supply
        this.onSnap({ mint, ts: now, vSol, vToken: base, complete: false, feeBps: poolFeeBps(mcapSol, this.tiers, this.fallbackBps) });
      });
    }
  }
}
