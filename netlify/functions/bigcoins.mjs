// GET /api/bigcoins → { coins: [{ id, name, symbol, mint, by, at, pool, …card }] } (lib/bigcoins.mjs). Public, read-only.
import { getStore } from "@netlify/blobs";
import { handleCached, HttpError } from "../lib/dlmm.mjs";
import { BIG } from "../lib/bigcoins.mjs";

export const FRESH_MS = 24 * 3600e3; // an older card isn't shown: its pool or swing may have changed
export const list = (cards, now = Date.now()) => ({ coins: BIG.map((c) => { const { tried, ...k } = cards?.[c.id] || {}; return { ...c, ...(k.at > now - FRESH_MS ? k : { pool: undefined }) }; }) });
export default handleCached(300, async (req) => {
  if (req.method !== "GET") throw new HttpError(405, "GET only");
  return list(await getStore({ name: "bigcoins", consistency: "strong" }).get("cards", { type: "json" }));
});

export const config = { path: "/api/bigcoins" };
