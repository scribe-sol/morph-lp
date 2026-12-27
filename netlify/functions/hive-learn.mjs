// Scheduled (every 30 minutes; no URL): one pool's last week is replayed and its lessons go to the Hive. Every live Morph pool
// takes a turn, and so do the coins it started with. Reads only public market data. Signs nothing, moves nothing.
import { getStore } from "@netlify/blobs";
import { loadData } from "./see-it.mjs";
import { board } from "./genomes.mjs";
import { allCoins } from "./hive.mjs";
import { lessonsFrom, mergeLessons, nextPool } from "../lib/hive.mjs";

export async function learn({ store = getStore({ name: "hive", consistency: "strong" }), load = loadData, live = board, now = Date.now() } = {}) {
  const coins = await allCoins(store), want = new Map();
  for (const e of (await live(now).catch(() => null))?.entries || []) if (e.pool && e.mint) want.set(e.pool, { pool: e.pool, mint: e.mint, symbol: null, morph: true });
  for (const [pool, c] of Object.entries(coins)) if (!want.has(pool) && c.mint) want.set(pool, { pool, mint: c.mint, symbol: c.symbol, morph: c.morph });
  const w = nextPool([...want.values()], coins, now); if (!w) return null;
  const old = coins[w.pool] || {};
  const save = async (rec) => store.setJSON("coins", { ...((await store.get("coins", { type: "json" })) || {}), [w.pool]: rec });
  const base = { symbol: w.symbol ?? old.symbol ?? null, mint: w.mint, ...(w.morph ? { morph: true } : {}), tried: now, at: old.at || 0, lessons: old.lessons || [] };
  await save(base); // its turn is used up before anything can hang, so one stuck pool never blocks the others
  let fresh = [], ok = false;
  try {
    const d = await load({ coin: w.mint, pool: w.pool, days: 7 });
    // the search falls back to the coin's deepest pool: only this pool's own days count as its lessons
    if (d.facts.pool === w.pool && !d.failedRequests) { fresh = lessonsFrom(d.candles, d.facts); ok = true; }
  } catch (e) { console.log("hive:", String(e?.message ?? e).slice(0, 160)); }
  if (ok && fresh.length) await save({ ...base, at: now, lessons: mergeLessons(old.lessons, fresh) });
  return { pool: w.pool, added: fresh.length, ok };
}
export default async () => { try { console.log("hive:", JSON.stringify(await learn())); } catch (e) { console.log("hive:", String(e?.message ?? e).slice(0, 200)); } };

export const config = { schedule: "*/30 * * * *" };
