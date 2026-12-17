// Scheduled (every 2 minutes; no URL, so nobody outside Netlify can call it): reads what /api/discover needs from
// Jupiter, Meteora, Solana (every ~10 minutes) and DexScreener (every run), with the same rules and time budgets as
// before (netlify/lib/discover.mjs), and saves it as one blob that the request answers from straight away.
// Writes only the "discover-cache" store. Read-only everywhere else: no wallet, no transactions.
import { getStore } from "@netlify/blobs";
import { discoverRpcUrls, refreshDiscover } from "../lib/discover-cache.mjs";
import { CACHES, blobCache, readEnvelope, rebuild } from "../lib/snapshot.mjs";

const C = CACHES.discover;

export default async () => {
  const startedAt = Date.now();
  try {
    const cache = blobCache(getStore({ name: C.store }), C.key);
    const prev = readEnvelope(await cache.load())?.value ?? null;
    const env = await rebuild("discover", cache, (now) => refreshDiscover(prev, { rpcUrls: discoverRpcUrls(), now }));
    const out = { at: env.at, ms: Date.now() - startedAt, pickedAt: env.value.raw.at, coins: env.value.raw.candidates.length, notes: env.value.raw.notes.length + env.value.dex.notes.length };
    console.log(`discover-refresh: ${JSON.stringify(out)}`);
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  } catch (e) {
    // never an RPC URL (it can hold the key)
    const msg = String(e?.message ?? e).replace(/https?:\/\/\S+/g, "the RPC");
    console.log(`discover-refresh failed: ${msg}`);
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: { "content-type": "application/json" } });
  }
};

export const config = { schedule: "*/2 * * * *" };
