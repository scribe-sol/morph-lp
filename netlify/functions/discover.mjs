// GET /api/discover[?minMc=&minTvl=&minAgeH=&maxTop10=]
// Trending coins (Jupiter's 1h lists, quality-filtered and scored) that have a coin/SOL Meteora DLMM pool, each with
// plain-word checks, a fee estimate for 1 SOL and a score; the top 15, best first. Falls back to Meteora's busiest
// pools if Jupiter can't be read. Read-only.
// Caching: the scheduled discover-refresh function does the outside reads (Jupiter + Meteora + Solana every ~10 minutes,
// DexScreener's market cap every 2 minutes) and saves them as one blob. This request reads that blob and only ranks it
// for its thresholds (netlify/lib/discover-cache.mjs), so it answers at once; "at" says when the market caps were read
// and "pickedAt" when the coins were picked. Only when no copy under 30 minutes old is saved does the request do the
// reads itself (once, within the same time budgets as before) and save them. Cached 1 minute per URL at the CDN.
// See netlify/lib/discover.mjs for the sources and the rules.
import { getStore } from "@netlify/blobs";
import { parseThresholds } from "../lib/discover.mjs";
import { discoverAnswer, discoverRpcUrls, refreshDiscover, unpackSnapshot } from "../lib/discover-cache.mjs";
import { CACHES, blobCache, cdnHeaders, jsonAnswer, readEnvelope, readThrough, waitUntilOf } from "../lib/snapshot.mjs";

const C = CACHES.discover;

export default async (req, context) => {
  const t = parseThresholds(new URL(req.url).searchParams);
  const cache = blobCache(getStore({ name: C.store }), C.key);
  let info = null;
  const res = await jsonAnswer(async () => {
    info = await readThrough({
      name: "discover", cache, freshMs: C.freshMs, maxStaleMs: C.maxStaleMs, maxFallbackMs: C.maxFallbackMs, background: waitUntilOf(context),
      // a build reuses the saved heavy read when it's recent enough (refreshDiscover decides)
      compute: async (now) => refreshDiscover(readEnvelope(await cache.load())?.value ?? null, { rpcUrls: discoverRpcUrls(), now }),
    });
    return discoverAnswer(unpackSnapshot(info.value), t);
  });
  if (res.status !== 200) return res;
  return cdnHeaders(res, { sMaxAge: 60, swr: 300, state: info?.state, ageMs: info?.ageMs });
};

export const config = { path: "/api/discover" };
