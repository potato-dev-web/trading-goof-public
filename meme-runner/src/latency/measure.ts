/** Pure helpers for the feed-lag part of the delay model. */
export const SLOT_MS = 400;

/** Lag from on-chain confirmation (blockTime, 1 s resolution) to when we received the event. */
export function lagFromBlockTime(receivedMs: number, blockTimeSec: number): number {
  return Math.max(0, receivedMs - blockTimeSec * 1000);
}

/** Lag estimate from slots: how many slots the chain head is ahead of the event's slot. */
export function slotLagMs(headSlot: number, eventSlot: number): number {
  return Math.max(0, (headSlot - eventSlot) * SLOT_MS);
}

/** Worst-case staleness of a trade inferred from polling: the trade can be as old as the gap
 *  between two snapshots, plus the slot lag of the newer one. */
export function polledTradeLagMs(prevSnapTs: number | undefined, snapTs: number, headSlot: number, snapSlot: number): number {
  const gap = prevSnapTs === undefined ? 0 : Math.max(0, snapTs - prevSnapTs);
  return gap + slotLagMs(headSlot, snapSlot);
}
