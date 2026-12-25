// Morph Perps, paper version (/perps): pretend SOL on real Meteora prices. Closed until MORPH_PERPS_OPEN=1; before that only
// for requests with the private page's key, ?t= (netlify/lib/perpstest.mjs).
// GET  /api/perps                                  → { pools }: a short list of coins that can be traded right now
// GET  /api/perps?coin=<mint> or ?pool=<pool>      → { reading }: that pool, or the coin's deepest SOL pool (netlify/lib/perps.mjs)
// GET  /api/perps?trades=<pool>:<since>:<until>,…  → { readings: { pool: reading }, trades: [{ candles } | { old } | { error }] }:
//                                                    all of a person's open positions at once, 5-minute candles over each one's time
// GET  /api/perps?totals=1|7|30                    → { days }: anonymous counts
// POST /api/perps { event: "open" | "close", side, pool, budget, result? } → {}: counted, nothing else kept
// Nothing else is accepted, so there is one address per answer and no way around the cache.
import { getStore } from "@netlify/blobs";
import { handle, handleCached, HttpError, pubkey } from "../lib/dlmm.mjs";
import { RULES } from "../lib/perps-engine.mjs";
import { HOUR, MAX_OPEN, plan, SLOT } from "../lib/perps.mjs";
import { count, isPool, poolFor, readCandles, readPool, remember } from "../lib/perps-read.mjs";
import { PERPS_KEY, PERPS_OPEN } from "../lib/perpstest.mjs";
import { safeIcon } from "../lib/discover.mjs";

const store = () => getStore({ name: PERPS_OPEN ? "perps-totals" : "perps-totals-test", consistency: "strong" }), KEEP = 60 * 24 * HOUR;
const seen = new Set(); // pools this instance has really read: only these are counted by name
const read = async (pool) => { const r = await readPool(pool); if (seen.size > 2000) seen.clear(); seen.add(pool); return r; };
const within = (ms, p) => Promise.race([p.catch(() => null), new Promise((ok) => setTimeout(() => ok(null), ms))]);
const bad = (why = "That isn't a request this page makes.") => { throw new HttpError(400, why); };

const list = (origin) => remember("list", 300e3, async () => {
  const d = await fetch(`${origin}/api/discover`, { signal: AbortSignal.timeout(3500) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const picks = (d?.coins ?? []).filter((c) => c.ageHours >= RULES.minAgeDays * 24 && c.tvlUsd / d.solUsd >= 2 * RULES.minSideDepth).slice(0, 10);
  const pools = (await Promise.all(picks.map(async (c) => {
    const r = await within(5500, read(c.pool)), can = r ? ["long", "short"].filter((s) => plan(r, s).why.length === 0) : [];
    return can.length ? { coin: r.coin, pool: r.pool, symbol: r.symbol, name: r.name, icon: safeIcon(c.icon), price: r.price, sides: can } : null;
  }))).filter(Boolean);
  if (!pools.length) throw new HttpError(503, "Couldn't find coins to list just now. Paste a coin's address instead."); // (an error isn't cached)
  return { pools };
});
/** ?trades= → [{ pool, since, until }], times rounded out to 5 minutes. */
function asked(text) {
  const all = text.split(","); if (all.length > MAX_OPEN) bad();
  return all.map((s) => {
    const m = /^([1-9A-HJ-NP-Za-km-z]{32,44}):(\d{13}):(\d{13})$/.exec(s); if (!m) bad();
    const since = Math.floor(Number(m[2]) / SLOT) * SLOT, until = Math.ceil(Number(m[3]) / SLOT) * SLOT;
    if (!(since <= Date.now() + HOUR && until > since && until - since <= (RULES.maxHours + 1) * HOUR)) bad("That isn't a time a trade can have.");
    return { pool: pubkey(m[1], "pool").toBase58(), since, until };
  });
}
async function trades(all) {
  const now = Date.now(), readings = {}, why = (e) => ({ error: e instanceof HttpError ? e.message : "Couldn't read this pool just now. Try again in a minute." });
  const out = await Promise.all(all.map(async ({ pool, since, until }) => {
    if (since <= now - KEEP) return { old: true }; // (its price history is gone: the page closes it)
    try { const r = await read(pool), candles = await readCandles(pool, r, since, until); readings[pool] = r; return { candles }; } catch (e) { return why(e); }
  }));
  return { readings, trades: out };
}
async function get(req) {
  const u = new URL(req.url), keys = [...u.searchParams.keys()].filter((k) => k !== "t"), [k] = keys, v = u.searchParams.get(k);
  if (keys.length > 1 || u.searchParams.getAll("t").length > 1) bad();
  const job = !k ? () => list(u.origin) : k === "pool" ? ((p) => async () => ({ reading: await read(p) }))(pubkey(v, "pool").toBase58())
    : k === "coin" ? ((c) => async () => ({ reading: await read(await remember(`coin:${c}`, 60e3, () => poolFor(c))) }))(pubkey(v, "coin address").toBase58())
      : k === "trades" ? ((all) => () => trades(all))(asked(v)) : k === "totals" && ["1", "7", "30"].includes(v) ? () => totals(Number(v)) : bad();
  calm(req, "get", 60, k === "trades" ? new Set(v.split(",").map((s) => s.split(":")[0])).size : 1);
  return job();
}
const totals = (n) => remember(`totals:${n}`, 300e3, async () => {
  const days = {}, s = store();
  await Promise.all(Array.from({ length: n }, (_, i) => new Date(Date.now() - i * 24 * HOUR).toISOString().slice(0, 10)).map(async (k) => { const d = await s.get(k, { type: "json" }); if (d) days[k] = d; }));
  return { days };
});
const live = handleCached(15, get), slow = handleCached(300, get), direct = handle(get);

const hits = new Map(); // what each connection asked for in the last minute, in memory only (an IPv6 home is its first 4 groups)
function calm(req, kind, most, n = 1) {
  const ip = req.headers.get("x-nf-client-connection-ip") || "", key = `${kind}|${ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip}`, now = Date.now(), h = hits.get(key);
  if (hits.size > 5000) hits.clear();
  if (!h || now - h.at > 60e3) hits.set(key, { at: now, n }); else if ((h.n += n) > most) throw new HttpError(429, "Too many at once. Wait a minute.");
}
const post = handle(async (req) => {
  calm(req, "post", 20);
  const raw = await req.text(); if (raw.length > 500) bad("That isn't a trade.");
  let e; try { e = JSON.parse(raw); } catch { bad("bad json"); }
  await count(store(), e, seen.has(e?.pool) || (await isPool(e?.pool)));
  return {};
});
export default async (req) => {
  const q = new URL(req.url).searchParams;
  if (!(PERPS_OPEN || (PERPS_KEY && q.get("t") === PERPS_KEY)) || !["GET", "POST"].includes(req.method)) return handle(async () => { throw new HttpError(404, "Not found."); })(req);
  if (req.method === "POST") return post(req);
  const r = await (q.has("trades") ? direct : q.has("coin") || q.has("pool") ? live : slow)(req);
  if (r.status === 200 && !q.has("trades")) r.headers.set("netlify-vary", "query"); // (all of it: an unknown one must reach the check above)
  return r;
};
// Netlify's own limit, before anything runs: per connection, across all instances
export const config = { path: "/api/perps", rateLimit: { windowSize: 60, windowLimit: 90, aggregateBy: ["ip", "domain"] } };
