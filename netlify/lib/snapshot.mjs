// Stale-while-revalidate snapshots in Netlify Blobs, for endpoints whose answer is slow to build (chain, RPC and outside
// APIs) but fine to be a few minutes old: /api/project-stats and /api/discover.
//
// How it works:
//   - A scheduled function builds the answer every few minutes and saves it as one blob: { v: 1, at, value }.
//   - The request reads that one blob and answers from it straight away (no chain, RPC or outside API call).
//       fresh  (age < freshMs):            answered as is.
//       stale  (freshMs <= age < maxStaleMs): answered as is, and (if the platform lets work run after the answer,
//                                          context.waitUntil) one rebuild is started in the background.
//       none / too old (age >= maxStaleMs): built now, once per warm instance (concurrent requests share the build),
//                                          within the build's own time budgets, then saved. If that build fails and an
//                                          old copy under maxFallbackMs exists, it is answered ("fallback", with its own
//                                          old time); with no copy, or only an older one, the error goes out as before.
//   - The answer keeps its own time ("at" inside it), so a page always shows how old the numbers are.
// Nothing here changes what is computed, only where and when.

// Where each answer is kept (one blob), when a request starts a background rebuild (freshMs), and how old a copy may be
// before a request builds the answer itself (maxStaleMs). The scheduled builders run well inside freshMs.
// maxFallbackMs: the oldest copy a request may still answer when its own build fails. Discover: none past maxStaleMs
// (market caps and trending coins go out of date fast; an error, as before). Project stats: up to 3 hours, so a broken
// build can't keep old numbers on the page for days.
export const CACHES = Object.freeze({
  projectStats: Object.freeze({ store: "project-stats-cache", key: "latest", freshMs: 10 * 60_000, maxStaleMs: 60 * 60_000, maxFallbackMs: 3 * 60 * 60_000 }),
  discover: Object.freeze({ store: "discover-cache", key: "latest", freshMs: 6 * 60_000, maxStaleMs: 30 * 60_000, maxFallbackMs: 30 * 60_000 }),
});

/** An envelope from the store, or null if it's missing or malformed. */
export function readEnvelope(x) {
  if (!x || typeof x !== "object" || x.v !== 1 || !Number.isFinite(x.at) || x.value == null || typeof x.value !== "object") return null;
  return x;
}

/** A Netlify Blobs store + key → { load, save }. Loading is bounded (a slow store read counts as no copy). */
export function blobCache(store, key, { loadTimeoutMs = 1_500 } = {}) {
  return {
    load: async () => {
      let timer;
      try {
        return await Promise.race([
          Promise.resolve().then(() => store.get(key, { type: "json" })).catch(() => null),
          new Promise((r) => { timer = setTimeout(() => r(null), loadTimeoutMs); }),
        ]);
      } finally { clearTimeout(timer); }
    },
    save: (env) => store.setJSON(key, env),
  };
}

const inflight = new Map();
/**
 * Build once and save. Concurrent callers with the same name share one build. Resolves to the saved envelope; a failed
 * save is ignored (the answer still goes out), a failed build rejects.
 */
export function rebuild(name, cache, compute, { now = () => Date.now() } = {}) {
  if (inflight.has(name)) return inflight.get(name);
  const p = (async () => {
    const at = now();
    const value = await compute(at);
    if (value == null || typeof value !== "object") throw new Error("nothing to cache");
    const env = { v: 1, at, value };
    await Promise.resolve().then(() => cache.save(env)).catch(() => {});
    return env;
  })().finally(() => inflight.delete(name));
  inflight.set(name, p);
  return p;
}

/**
 * The request path. Returns { value, at, state, ageMs } where state is fresh | stale | computed | fallback.
 * `background(promise)` (optional) keeps a background rebuild alive after the answer (Netlify's context.waitUntil).
 */
export async function readThrough({ name, cache, compute, freshMs, maxStaleMs, maxFallbackMs = Infinity, background = null, now = () => Date.now() }) {
  const env = readEnvelope(await Promise.resolve().then(() => cache.load()).catch(() => null));
  const t = now();
  if (env) {
    const ageMs = Math.max(0, t - env.at);
    if (ageMs < freshMs) return { value: env.value, at: env.at, state: "fresh", ageMs };
    if (ageMs < maxStaleMs) {
      if (typeof background === "function" && !inflight.has(name)) {
        try { background(rebuild(name, cache, compute, { now }).catch(() => null)); } catch { /* answer anyway */ }
      }
      return { value: env.value, at: env.at, state: "stale", ageMs };
    }
  }
  try {
    const fresh = await rebuild(name, cache, compute, { now });
    return { value: fresh.value, at: fresh.at, state: "computed", ageMs: Math.max(0, now() - fresh.at) };
  } catch (e) {
    const ageMs = env ? Math.max(0, now() - env.at) : Infinity;
    if (env && ageMs < maxFallbackMs) return { value: env.value, at: env.at, state: "fallback", ageMs };
    throw e;
  }
}

/**
 * Headers for an answer the CDN may keep: browsers always ask again (max-age=0), Netlify's CDN keeps it sMaxAge seconds
 * and then serves the old copy for up to swr more seconds while it asks the function in the background.
 */
export function cdnHeaders(res, { sMaxAge, swr, state, ageMs }) {
  res.headers.set("cache-control", "public, max-age=0, must-revalidate");
  res.headers.set("netlify-cdn-cache-control", `public, durable, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`);
  res.headers.set("netlify-vary", "query");
  if (state) res.headers.set("x-morph-cache", state);
  if (Number.isFinite(ageMs)) res.headers.set("x-morph-cache-age", String(Math.round(ageMs / 1000)));
  return res;
}

/**
 * A JSON answer, or { error } with the error's status (502 if it has none), like netlify/lib/dlmm.mjs' handle(), without
 * loading the Meteora SDK (a much smaller function bundle, so a cold start is quicker). Never lets an API key out.
 */
export async function jsonAnswer(fn) {
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  try { return json(await fn()); }
  catch (e) {
    const status = Number.isInteger(e?.status) && e.status >= 400 && e.status < 600 ? e.status : 502;
    const msg = String(e?.message ?? e).replace(/(api[-_]?key=)[^&\s"']+/gi, "$1…").replace(/https?:\/\/[^\s"']*helius[^\s"']*/gi, "the RPC");
    return json({ error: msg }, status);
  }
}

/** Netlify's context.waitUntil, if this runtime has it. */
export const waitUntilOf = (context) => (context && typeof context.waitUntil === "function" ? (p) => context.waitUntil(p) : null);

/** For tests: forget builds in progress. */
export function _resetInflight() { inflight.clear(); }
