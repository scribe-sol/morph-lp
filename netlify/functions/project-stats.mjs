// GET /api/project-stats → Morph's project stats, honestly: every number with its definition, time window and sample
// size (n), the project's own keepers split from users', and a notComputable list saying what isn't tracked yet and why.
// The answer is built by netlify/lib/projectstats-run.mjs (stores + on-chain check + Meteora pool volume; the math is in
// netlify/lib/projectstats.mjs) every 5 minutes by the scheduled project-stats-refresh function, and saved as one blob.
// This request only reads that blob (netlify/lib/snapshot.mjs): no chain, RPC or outside API call. The answer's "at" is
// when it was built. Only when no copy under an hour old is saved does the request build it itself (once, within the
// same time budgets as before) and save it. Cached ~1 minute at the CDN, then served stale while it asks again.
import { getStore } from "@netlify/blobs";
import { CACHES, blobCache, cdnHeaders, jsonAnswer, readThrough, waitUntilOf } from "../lib/snapshot.mjs";

const C = CACHES.projectStats;
// the builder (and the Meteora SDK it loads) is only loaded when this request has to build the answer itself
const build = async (now) => (await import("../lib/projectstats-run.mjs")).buildProjectStats(now);

export default async (req, context) => {
  let info = null;
  const res = await jsonAnswer(async () => {
    info = await readThrough({
      name: "project-stats", cache: blobCache(getStore({ name: C.store }), C.key),
      compute: build, freshMs: C.freshMs, maxStaleMs: C.maxStaleMs, maxFallbackMs: C.maxFallbackMs, background: waitUntilOf(context),
    });
    return info.value;
  });
  if (res.status !== 200) return res;
  return cdnHeaders(res, { sMaxAge: 60, swr: 600, state: info?.state, ageMs: info?.ageMs });
};

export const config = { path: "/api/project-stats" };
