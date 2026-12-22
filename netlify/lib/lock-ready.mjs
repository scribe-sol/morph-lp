// Can an Evolving Lock be placed in this pool right now? The Lock program (immutable) compares the pool's price with
// Meteora's index_reference, which only a swap sets: in a pool nobody has traded in yet it is still 0, so the program
// refuses every placement until the first trade. (Kept out of lib/lock.mjs, which is bundled into the keeper.)
import { placeableNow, PRICE_MOVED_MSG } from "./lock.mjs";

export const NEW_POOL_MSG = "Nobody has traded in this pool yet, and a lock can only be placed after its first trade.";

/** → { ready, why: null | "new" | "moved", message } */
export function lockReady(pair) {
  if (placeableNow(pair)) return { ready: true, why: null, message: "" };
  const v = pair.vParameters, traded = Number(v.indexReference) !== 0 || Number(v.lastUpdateTimestamp ?? 0) !== 0;
  return traded ? { ready: false, why: "moved", message: PRICE_MOVED_MSG } : { ready: false, why: "new", message: NEW_POOL_MSG };
}
