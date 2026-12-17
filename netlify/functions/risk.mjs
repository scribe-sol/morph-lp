// GET /api/risk?pool=<Meteora DLMM pool>[&mint=<coin>] → the Pool Risk Score (Roadmap 2, phase 6): one 0-100 number,
// higher = riskier, with its four parts in plain words (coin checks, who holds the liquidity, real trading, toxic flow).
// The formula is in netlify/lib/risk.mjs and in the answer (formula[]). Never calls anything safe. Read-only apart from
// Rug Radar's own daily snapshot. Cached ~10 minutes at the CDN per pool.
// Rug Radar is read through /api/radar on this same site, so it shares that endpoint's CDN cache (one Solana read per
// pool for both). Toxic flow comes from verified keepers' signed reports on the pool (a registered Morph coin or a
// hosted keeper that has passed the on-chain position check, or the project's own); no wallet address is ever returned.
import { getStore as blobStore } from "@netlify/blobs";
import { handleCached, HttpError, pubkey } from "../lib/dlmm.mjs";
import { readRisk } from "../lib/risk.mjs";
import { PROJECT } from "../lib/projectstats.mjs";
import { VERIFY_STORE, VERIFY_KEY } from "../lib/verifypositions.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const timeoutSignal = (ms) => (typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);

/**
 * Signed reports on `pool` that Morph can vouch for: a registered coin or a hosted keeper whose wallet has passed the
 * on-chain position check (the "verified-positions" cache that /api/project-stats and /api/arena keep; registering
 * proves nothing, as /api/build writes the registry before anything lands), or one of the project's own keepers.
 * Without that, any wallet could register a pool and publish a made-up Instinct reading to move its score.
 */
export async function verifiedReportsOn(pool, getStore = blobStore, projectWallets = PROJECT.wallets) {
  const swarm = getStore({ name: "swarm" });
  const keys = (await swarm.list({ prefix: `${pool}:` }).catch(() => ({ blobs: [] }))).blobs.map((b) => b.key).filter((k) => k.startsWith(`${pool}:`)).slice(0, 50);
  if (!keys.length) return [];
  const coinS = getStore({ name: "coins" }), hostedS = getStore({ name: "hosted" });
  const hostedKeys = (await hostedS.list().catch(() => ({ blobs: [] }))).blobs.map((b) => b.key);
  const hosted = (await Promise.all(hostedKeys.map((k) => hostedS.get(k, { type: "json" }).catch(() => null)))).filter(Boolean);
  const hostedOn = new Set(hosted.filter((h) => h.pool === pool && B58.test(h.keeper || "")).map((h) => `${h.pool}:${h.keeper}`));
  const ok = await Promise.all(keys.map(async (k) => hostedOn.has(k) || !!(await coinS.get(k, { type: "json" }).catch(() => null))));
  const vcache = await getStore({ name: VERIFY_STORE }).get(VERIFY_KEY, { type: "json" }).catch(() => null);
  const passed = (k) => !!(vcache?.entries && typeof vcache.entries === "object" && vcache.entries[k]?.okFp);
  const proj = new Set(projectWallets);
  const teamHosted = new Set(hosted.filter((h) => h.pool === pool && proj.has(h.owner)).map((h) => `${h.pool}:${h.keeper}`));
  const team = (k) => proj.has(k.slice(k.indexOf(":") + 1)) || teamHosted.has(k);
  const mine = keys.filter((k, i) => ok[i] && (team(k) || passed(k)));
  return (await Promise.all(mine.map((k) => swarm.get(k, { type: "json" }).catch(() => null)))).filter(Boolean);
}

export async function riskFrom(req, { fetchFn = fetch, getStore = blobStore, rpcUrls = [process.env.SOLANA_RPC_URL, "https://api.mainnet-beta.solana.com"].filter(Boolean) } = {}) {
  const u = new URL(req.url);
  const pool = pubkey(u.searchParams.get("pool"), "pool").toBase58();
  const m = u.searchParams.get("mint");
  if (m && !B58.test(m)) throw new HttpError(400, "invalid mint");
  const readRadar = async (p) => {
    const r = await fetchFn(new URL(`/api/radar?pool=${p}`, u.origin).href, { headers: { accept: "application/json" }, signal: timeoutSignal(5000) });
    if (!r || !r.ok) throw new Error(`radar HTTP ${r?.status ?? "?"}`);
    return r.json();
  };
  return readRisk({ pool, mint: m || null, fetchFn, rpcUrls, readRadar, readInstinct: (p) => verifiedReportsOn(p, getStore), budgetMs: 8000, radarMs: 5000 });
}

const cached = handleCached(600, (req) => riskFrom(req));
// cache per pool and coin only (handleCached varies on every query parameter, so ?x=<random> would skip the cache and
// fan out to Rug Radar, Jupiter, Meteora, DexScreener and Solana on every request)
export default async (req) => {
  const r = await cached(req);
  if (r.status === 200) r.headers.set("netlify-vary", "query=pool|mint");
  return r;
};

export const config = { path: "/api/risk" };
