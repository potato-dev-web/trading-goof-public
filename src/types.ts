export type Side = 'buy' | 'sell';

/** A swap made by a tracked (target) wallet, decoded from its on-chain transaction. */
export interface TargetSwap {
  signature: string;
  wallet: string;
  mint: string;
  side: Side;
  /** SOL spent (buy) or received (sell) by the target, network fee excluded. */
  solAmount: number;
  /** Tokens bought or sold by the target, UI units. */
  tokenAmount: number;
  /** Target's token balance before the swap, UI units. */
  preTokenBalance: number;
  /** Execution price, SOL per token. */
  priceSol: number;
  slot: number;
  blockTime: number | null;
  /** Stopwatch (epoch ms), set by index.ts before the copier runs. Only used for timing logs. */
  timing?: { receivedAt: number; parsedAt: number; startedAt: number };
}

export interface Position {
  mint: string;
  /** Which strategy book this position belongs to ('copy' | 'momentum' | 'dipbuy'). */
  strategy?: string;
  source_wallet: string;
  token_amount: number;
  /** Cost basis of the tokens still held. */
  cost_sol: number;
  opened_ts: number;
  /** All SOL spent on this position (every buy). */
  total_cost_sol: number;
  /** All SOL received from sells so far. */
  proceeds_sol: number;
  /**
   * Token-weighted average price paid, SOL per token, before fixed costs (rent, tx cost). Used for
   * stop-losses only; PnL uses the cost fields. Null on positions opened before this was recorded.
   */
  entry_price_sol: number | null;
}

export interface Fill {
  signature: string | null;
  solAmount: number;
  tokenAmount: number;
  /** Price the fill happened at, SOL per token, before fixed costs (rent, tx cost). */
  priceSol?: number;
  /** Where the fill price came from (paper mode): live curve, DEX pool, or target's price. */
  priceSource?: 'curve' | 'dex' | 'target' | 'jupiter';
  /**
   * Live full sell whose token-account close runs in the background: solAmount already includes the rent
   * expected back. Resolves to (rent actually got back) - (rent booked), SOL; usually 0. Never rejects.
   */
  rentAdjust?: Promise<number>;
}
