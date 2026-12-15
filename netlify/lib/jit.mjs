// JIT Watch (roadmap phase 2): spot just-in-time liquidity in a Meteora DLMM pool. A JIT wallet adds liquidity
// at the active price, lets a big swap trade through it (taking most of that swap's fees from the LPs who were
// there all along), then pulls it out seconds later. Pure analysis of already-labeled pool transactions.

/** Label one pool transaction from its program logs. */
export function kindOf(logs) {
  const has = (s) => (logs || []).some((l) => l.includes("Instruction: " + s));
  const add = has("AddLiquidity");
  const rem = has("RemoveLiquidity") || has("RemoveAllLiquidity");
  if (has("RebalanceLiquidity") || (add && rem)) return "remorph";
  if (add) return "add";
  if (rem) return "remove";
  if (has("Swap")) return "swap";
  return "other";
}

/**
 * txs: [{ sig, slot, time, signer, kind }] for one pool (any order). Returns JIT events: a wallet's add followed
 * by its own remove within maxSlots, with at least one swap by someone else in between. `owner` (the keeper's own
 * wallet) is never counted.
 */
export function findJit(txs, { owner = null, maxSlots = 15 } = {}) {
  const list = [...txs].filter((t) => t && Number.isFinite(t.slot)).sort((a, b) => a.slot - b.slot);
  const events = [];
  const used = new Set();
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.kind !== "add" || !a.signer || a.signer === owner || used.has(a.sig)) continue;
    for (let j = i + 1; j < list.length && list[j].slot - a.slot <= maxSlots; j++) {
      const r = list[j];
      if (r.signer !== a.signer || r.kind !== "remove") continue;
      const swaps = list.filter((t) => t.kind === "swap" && t.signer !== a.signer && t.slot >= a.slot && t.slot <= r.slot);
      if (swaps.length) {
        events.push({ at: (r.time || a.time || 0) * 1000, addSlot: a.slot, removeSlot: r.slot, slots: r.slot - a.slot, swaps: swaps.length, wallet: a.signer });
        used.add(a.sig); used.add(r.sig);
      }
      break;
    }
  }
  return events;
}

/** Summary for the dashboard: never the wallets in full. */
export function jitSummary(events, txs, now = Date.now()) {
  const hour = events.filter((e) => now - e.at < 3_600_000);
  const day = events.filter((e) => now - e.at < 86_400_000);
  const wallets = new Set(day.map((e) => e.wallet));
  const times = txs.map((t) => (t.time || 0) * 1000).filter((t) => t > 0);
  return {
    checked: txs.length,
    windowMinutes: times.length ? Math.round((Math.max(...times) - Math.min(...times)) / 60_000) : 0,
    lastHour: hour.length, last24h: day.length, wallets24h: wallets.size,
    recent: events.slice(-5).reverse().map((e) => ({ at: e.at, slots: e.slots, swaps: e.swaps, wallet: e.wallet.slice(0, 4) + "…" + e.wallet.slice(-4) })),
  };
}
