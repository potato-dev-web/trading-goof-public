import type { RpcPool } from '../rpc/pool.js';
import { decodeCurve, type CurveState } from './curveAccount.js';
import { curveAddress } from './curveAccount.js';

export interface Snapshot { mint: string; ts: number; slot: number; s: CurveState; }
export interface InferredTrade { mint: string; ts: number; slot: number; side: 'buy' | 'sell'; sol: number; tokens: number; s: CurveState; }

/** Watches bonding curves via getMultipleAccounts (<=100 per call). A reserve change = at least one trade.
 *  Trader identity is not available this way; trade is inferred from the net reserve delta. */
export class CurvePoller {
  private last = new Map<string, CurveState>();
  private watch = new Map<string, string>(); // mint -> curve addr
  constructor(private pool: RpcPool, private onSnap: (s: Snapshot) => void, private onTrade: (t: InferredTrade) => void) {}

  add(mint: string, curve?: string) { if (!this.watch.has(mint)) this.watch.set(mint, curve ?? curveAddress(mint)); }
  remove(mint: string) { this.watch.delete(mint); this.last.delete(mint); }
  size() { return this.watch.size; }

  async pollOnce(now = Date.now()) {
    const mints = [...this.watch.keys()];
    for (let i = 0; i < mints.length; i += 100) {
      const chunk = mints.slice(i, i + 100);
      const res: any = await this.pool.call('getMultipleAccounts', [chunk.map((m) => this.watch.get(m)), { encoding: 'base64', commitment: 'confirmed' }]);
      const slot = res.context?.slot ?? 0;
      res.value.forEach((acc: any, idx: number) => {
        if (!acc) return;
        const s = decodeCurve(Buffer.from(acc.data[0], 'base64'));
        if (!s) return;
        const mint = chunk[idx];
        const prev = this.last.get(mint);
        this.last.set(mint, s);
        this.onSnap({ mint, ts: now, slot, s });
        if (prev && (prev.vSol !== s.vSol)) {
          const dSol = s.vSol - prev.vSol;
          const dTok = prev.vToken - s.vToken;
          this.onTrade({ mint, ts: now, slot, side: dSol > 0n ? 'buy' : 'sell',
            sol: Math.abs(Number(dSol)) / 1e9, tokens: Math.abs(Number(dTok)) / 1e6, s });
        }
      });
    }
  }
}
