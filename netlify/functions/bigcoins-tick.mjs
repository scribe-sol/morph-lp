// Scheduled (every 20 minutes; no URL): one big coin's card is worked out again (lib/bigcoins.mjs). Reads public market data only.
import { getStore } from "@netlify/blobs";
import { loadData } from "./see-it.mjs";
import { meteoraSearchUrl } from "../lib/livefind.mjs";
import { BIG, cardFor, pickPool, pricePool, swing } from "../lib/bigcoins.mjs";

const rowsOf = async (mint) => { const r = await fetch(meteoraSearchUrl(mint), { signal: AbortSignal.timeout(7000) }); if (!r.ok) throw new Error(`Meteora ${r.status}`); return (await r.json())?.data; };
export async function tick({ store = getStore({ name: "bigcoins", consistency: "strong" }), rows = rowsOf, load = loadData, now = Date.now() } = {}) {
  const all = (await store.get("cards", { type: "json" })) || {}, coin = [...BIG].sort((a, b) => (all[a.id]?.tried || 0) - (all[b.id]?.tried || 0))[0];
  const save = (card) => store.setJSON("cards", { ...all, [coin.id]: { ...card, tried: now } });
  await save(all[coin.id] || { id: coin.id }); // its turn is used up first, so a stuck coin never blocks the others
  const list = await rows(coin.mint), first = pricePool(list, coin.mint); if (!Array.isArray(list)) throw new Error("no pool list");
  let row = null, d = null;
  if (first) {
    d = await load({ coin: coin.mint, pool: first.address, days: 28 }); if (d.failedRequests || d.facts.pool !== first.address) throw new Error(`${coin.id}: prices missing`);
    row = pickPool(list, coin.mint, swing(d.candles.slice(-14 * 24)));
    if (row && row.address !== first.address) { d = await load({ coin: coin.mint, pool: row.address, days: 28 }); if (d.failedRequests || d.facts.pool !== row.address) throw new Error(`${coin.id}: prices missing`); }
  }
  const card = row ? cardFor(coin, { row, facts: d.facts, candles: d.candles, now }) : { id: coin.id, at: now, pool: null };
  await save(card); return card;
}
/** One turn; right after the first deploy, a few more while there's time, so the page fills up quickly. */
export async function run({ store = getStore({ name: "bigcoins", consistency: "strong" }), one = tick, ms = 9000 } = {}) {
  const t0 = Date.now();
  for (let i = 0; i < BIG.length; i++) {
    try { console.log("bigcoins:", JSON.stringify(await one({ store }))); } catch (e) { console.log("bigcoins:", String(e?.message ?? e).slice(0, 200)); }
    const all = (await store.get("cards", { type: "json" }).catch(() => null)) || {}; if (Date.now() - t0 > ms || BIG.every((c) => all[c.id]?.tried)) return;
  }
}
export default () => run();

export const config = { schedule: "*/20 * * * *" };
