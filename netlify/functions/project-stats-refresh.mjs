// Scheduled (every 5 minutes; no URL, so nobody outside Netlify can call it): builds /api/project-stats' answer
// (netlify/lib/projectstats-run.mjs, the same rules and time budgets as before) and saves it as one blob, which the
// request then answers from straight away. Writes the "project-stats-cache" store and the check caches the build
// already kept ("verified-positions", "pool-volume"). Moves nothing, signs nothing.
// To run it straight away after a deploy: Netlify → Logs & metrics → Functions → project-stats-refresh → "Run now".
import { getStore } from "@netlify/blobs";
import { buildProjectStats } from "../lib/projectstats-run.mjs";
import { CACHES, blobCache, rebuild } from "../lib/snapshot.mjs";

const C = CACHES.projectStats;

export default async () => {
  const startedAt = Date.now();
  try {
    const env = await rebuild("project-stats", blobCache(getStore({ name: C.store }), C.key), (now) => buildProjectStats(now));
    const out = { at: env.at, ms: Date.now() - startedAt, verified: env.value?.sample?.verified ?? null, onchain: env.value?.sample?.onchain ?? null };
    console.log(`project-stats-refresh: ${JSON.stringify(out)}`);
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  } catch (e) {
    // never an RPC URL (it can hold the key)
    const msg = String(e?.message ?? e).replace(/https?:\/\/\S+/g, "the RPC");
    console.log(`project-stats-refresh failed: ${msg}`);
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: { "content-type": "application/json" } });
  }
};

export const config = { schedule: "*/5 * * * *" };
