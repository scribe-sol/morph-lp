// GET /api/venues?mint=<coin>
//   → { mint, main, venues: [{ pool, venue, label, tvlUsd, volume24hUsd, fees24hUsd, feePct, tickSpacing, binStep, priceSol,
//       sharePct, checked, morph, readOnly, profit? }], graduation: { launchpad, stage, pool, hoursAgo }, offer, notes }
// Where a coin trades (Meteora, Raydium AMM / CPMM / CLMM, Orca, PumpSwap, launch curves), which market is the main one,
// whether it has graduated from its launch curve, and what Morph can offer (roadmap Phase 8 "Atlas"). Read-only: public
// APIs and one batched Solana read; nothing is built or signed. See netlify/lib/venues.mjs.
import { PublicKey } from "@solana/web3.js";
import { handleCached, HttpError } from "../lib/dlmm.mjs";
import { listCoins } from "../lib/registry.mjs";
import { makeRpc } from "../lib/discover.mjs";
import { readVenues } from "../lib/venues-read.mjs";
import { SEED } from "../lib/share.mjs";

const isKey = (s) => { if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s || "")) return false; try { return new PublicKey(s).toBase58() === s; } catch { return false; } };
// the coins list is read whole: shared by requests on a warm instance for a minute. Morph's own coin (SEED, as on the
// share cards) is always on it.
let regAt = 0, regP = null;
export const withSeed = (list) => [...SEED, ...(Array.isArray(list) ? list : [])];
export const registry = (list = listCoins) => { if (!regP || Date.now() - regAt > 60_000) { regAt = Date.now(); regP = Promise.resolve().then(list).then(withSeed).catch((e) => { regP = null; throw e; }); } return regP; };

const cached = handleCached(120, async (req) => {
  const mint = new URL(req.url).searchParams.get("mint") || "";
  if (!isKey(mint)) throw new HttpError(400, "invalid coin address");
  const rpc = makeRpc([process.env.SOLANA_RPC_URL, "https://api.mainnet-beta.solana.com"].filter(Boolean), fetch, { deadline: Date.now() + 7000 });
  return readVenues({ mint, rpc, registry: () => registry() });
});
// cache per coin only (any other query parameter would skip the cache and fan out to every API again)
export default async (req) => {
  const r = await cached(req);
  if (r.status === 200) r.headers.set("netlify-vary", "query=mint");
  return r;
};

export const config = { path: "/api/venues" };
