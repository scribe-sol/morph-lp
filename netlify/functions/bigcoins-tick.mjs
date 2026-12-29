// Scheduled (every 20 minutes; no URL): one big coin's card is worked out again (lib/bigcoins.mjs). Reads public market data only.
import { getStore } from "@netlify/blobs";
import { loadData } from "./see-it.mjs";
import { hasFarmingRewards } from "./hosted.mjs";
import { loadPool } from "../lib/dlmm.mjs";
import { routerPoolClosed } from "../lib/hosted.mjs";
import { coinRefusal } from "../lib/token22.mjs";
import { SOL } from "../lib/seeit.mjs";
import { meteoraSearchUrl } from "../lib/livefind.mjs";
import { BIG, cardFor, fitPools, pickPool, pricePool, swing } from "../lib/bigcoins.mjs";

const rowsOf = async (mint) => { const r = await fetch(meteoraSearchUrl(mint), { signal: AbortSignal.timeout(7000) }); if (!r.ok) throw new Error(`Meteora ${r.status}`); return (await r.json())?.data; };
/** Whether Morph Guardian would refuse this pool for One Deposit (guardian-src/onedeposit.mjs checks the same itself). Throws when the chain can't be read. */
export async function refused(pool, mint, read = loadPool) {
  const { conn, dlmm } = await read(pool), x = dlmm.tokenX, lb = dlmm.lbPair;
  return x.publicKey.toBase58() !== mint || dlmm.tokenY.publicKey.toBase58() !== SOL || hasFarmingRewards(lb) || !!coinRefusal(x.owner.toBase58(), x.mint.tlvData) || !!(await routerPoolClosed(lb, () => conn.getSlot()));
}
/** The first two of the four deepest that pass. Any of them unread (or too slow): the coin's old ones stay, less what is known to be refused. */
async function passing(list, mint, old, no) {
  const in8s = (p) => Promise.race([no(p, mint), new Promise((_, stop) => setTimeout(stop, 8000, new Error("too slow")).unref())]).catch((e) => { console.log(`bigcoins: ${p} not checked:`, String(e?.message ?? e).slice(0, 200)); return null; });
  const bad = new Map(await Promise.all(list.slice(0, 4).map(async (p) => [p, await in8s(p)])));
  return [...bad.values()].includes(null) ? old.filter((p) => !bad.get(p)) : [...bad.keys()].filter((p) => !bad.get(p)).slice(0, 2);
}
export async function tick({ store = getStore({ name: "bigcoins", consistency: "strong" }), rows = rowsOf, load = loadData, no = refused, now = Date.now() } = {}) {
  const all = (await store.get("cards", { type: "json" })) || {}, coin = [...BIG].sort((a, b) => (all[a.id]?.tried || 0) - (all[b.id]?.tried || 0))[0];
  const save = (card) => store.setJSON("cards", { ...all, [coin.id]: { ...card, tried: now } });
  await save(all[coin.id] || { id: coin.id }); // its turn is used up first, so a stuck coin never blocks the others
  const list = await rows(coin.mint), first = pricePool(list, coin.mint); if (!Array.isArray(list)) throw new Error("no pool list");
  let row = null, d = null, sw = null;
  if (first) {
    d = await load({ coin: coin.mint, pool: first.address, days: 28 }); if (d.failedRequests || d.facts.pool !== first.address) throw new Error(`${coin.id}: prices missing`);
    sw = swing(d.candles.slice(-14 * 24)); row = pickPool(list, coin.mint, sw);
    if (row && row.address !== first.address) { d = await load({ coin: coin.mint, pool: row.address, days: 28 }); if (d.failedRequests || d.facts.pool !== row.address) throw new Error(`${coin.id}: prices missing`); }
  }
  const card = row ? cardFor(coin, { row, facts: d.facts, candles: d.candles, now }) : { id: coin.id, at: now, pool: null };
  // One Deposit only (/big doesn't read these): the pools a start may sign, and no score, so never picked, unless the card's own pool is one
  const { score, ...rest } = card, withPools = (pools) => ({ ...rest, pools, ...(score !== undefined && pools.includes(card.pool) ? { score } : {}) }), old = all[coin.id]?.pools ?? [];
  await save(card.pool ? withPools(old) : card); if (!card.pool) return card; // (saved before the chain is asked: Netlify may stop a slow turn there)
  const done = withPools(await passing(fitPools(list, coin.mint, sw), coin.mint, old, no)); await save(done); return done;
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
