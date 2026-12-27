// GET /api/hive                 what the Hive knows: { scores, mults, coins, days, pools, at }
// GET /api/hive?curve=1&exclude=<pool>   the same without that pool's own days (what a keeper asks for). Public, read-only.
import { getStore } from "@netlify/blobs";
import { handleCached, HttpError } from "../lib/dlmm.mjs";
import { curveOf, MULTS } from "../lib/hive.mjs";
import seed from "../lib/hive-seed.json" with { type: "json" };

export const allCoins = async (store = getStore({ name: "hive", consistency: "strong" })) => ({ ...seed, ...((await store.get("coins", { type: "json" })) || {}) });

const cached = handleCached(600, async (req) => {
  if (req.method !== "GET") throw new HttpError(405, "GET only");
  const x = new URL(req.url).searchParams.get("exclude");
  if (x && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x)) throw new HttpError(400, "bad pool");
  const coins = await allCoins(), c = curveOf(coins, x);
  if (!c) throw new HttpError(503, "The Hive has nothing yet.");
  return { ...c, mults: MULTS, at: Math.max(0, ...Object.values(coins).map((k) => k.at || 0)) || null };
});
export default async (req) => { const r = await cached(req); if (r.status === 200) { r.headers.set("netlify-vary", "query=exclude"); r.headers.set("access-control-allow-origin", "*"); } return r; };

export const config = { path: "/api/hive" };
