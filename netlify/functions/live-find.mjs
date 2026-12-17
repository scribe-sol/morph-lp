// GET /api/live-find?mint=<coin>[&owner=<wallet>][&pool=<pool>]
//   → { pool, source, pools: [{ pool, source, tvlUsd }], symbol, name, symbolFrom, owner }
// What /live needs when its link has no &pool= (or a coin that isn't a Morph launch): which pool to show (the one the
// owner's keeper runs, else the deepest Meteora coin/SOL pool; &pool= always wins) and the coin's symbol. owner is the
// wallet to show when the link has none and the coin is on Morph's coins list. Read-only. See netlify/lib/livefind.mjs.
import { getStore } from "@netlify/blobs";
import { PublicKey } from "@solana/web3.js";
import { connection, handleCached, HttpError, loadPool } from "../lib/dlmm.mjs";
import { listCoins } from "../lib/registry.mjs";
import {
  isB58, solPoolsOf, meteoraSearchUrl, pickPool, ownerPoolsFor, registryOwner, findSymbol, within,
  metaplexPda, parseMetaplex, parseToken22Metadata, fromAsset, fromJupiter, JUP_SEARCH,
} from "../lib/livefind.mjs";

const T = 3500; // each outside read; the whole answer stays well under Netlify's 10 s
const getJson = async (url) => { const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(T) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
// an address must also decode to a real 32-byte key (a 32–44 character base58 string can still be junk)
const isKey = (s) => { if (!isB58(s)) return false; try { return new PublicKey(s).toBase58() === s; } catch { return false; } };
// whole-store listings (the coins list reads every entry, the swarm list pages through every report) are shared by
// requests on a warm instance for a minute, so a burst of different coins doesn't list the stores once per request
const LIST_TTL = 60_000;
const memo = (f) => { let at = 0, p = null; return () => { if (!p || Date.now() - at > LIST_TTL) { at = Date.now(); p = Promise.resolve().then(f).catch((e) => { p = null; throw e; }); } return p; }; };
const coinsList = memo(() => listCoins());
const swarmKeyList = memo(async () => (await getStore({ name: "swarm" }).list()).blobs.map((b) => b.key));

export default handleCached(60, async (req) => {
  const q = new URL(req.url).searchParams;
  const mint = q.get("mint") || "", owner = q.get("owner") || "", override = q.get("pool") || "";
  if (!isKey(mint)) throw new HttpError(400, "invalid coin address");
  if (owner && !isKey(owner)) throw new HttpError(400, "invalid owner wallet");
  if (override && !isKey(override)) throw new HttpError(400, "invalid pool address");
  const connP = within(T, () => connection());
  const meteoraP = within(T, () => getJson(meteoraSearchUrl(mint))).then((a) => solPoolsOf(mint, a));
  const registryP = within(T, () => coinsList());
  // the symbol is read at the same time as the pool (Meteora's rows are only its last fallback)
  const symP = findSymbol(meteoraP, {
    morph: () => within(T, () => getStore({ name: "pump-meta", consistency: "strong" }).get(`meta/${mint}`, { type: "json" })),
    onchain: () => within(T, async () => {
      const conn = await connP; if (!conn) return null;
      const [m, md] = await conn.getMultipleAccountsInfo([new PublicKey(mint), new PublicKey(metaplexPda(mint))]);
      return (m && m.owner.toBase58() === TOKEN22 ? parseToken22Metadata(m.data) : null) || (md ? parseMetaplex(md.data) : null);
    }),
    asset: () => within(T, async () => {
      const conn = await connP; if (!conn) return null;
      const r = await fetch(conn.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(T),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAsset", params: { id: mint } }) });
      return fromAsset(await r.json());
    }),
    jupiter: () => within(T, async () => fromJupiter(mint, await getJson(`${JUP_SEARCH}?query=${mint}`))),
  });
  const deps = {
    swarmKeys: () => swarmKeyList(),
    swarmReport: (k) => getStore({ name: "swarm" }).get(k, { type: "json" }),
    // hosted records are keyed owner:pool; a hosted keeper that reports as this wallet is found by its report instead
    hostedRecords: async () => {
      const s = getStore({ name: "hosted" });
      const keys = (await s.list({ prefix: `${owner}:` })).blobs.map((b) => b.key);
      return Promise.all(keys.slice(0, 8).map((k) => s.get(k, { type: "json" }).catch(() => null)));
    },
    registryEntries: () => registryP,
    poolMints: async (pool) => { const { dlmm } = await loadPool(pool); return { mintX: dlmm.lbPair.tokenXMint.toBase58(), mintY: dlmm.lbPair.tokenYMint.toBase58() }; },
  };
  const meteora = await meteoraP;
  const ownerPools = !override ? await within(T, () => ownerPoolsFor(mint, owner, meteora, deps)) : [];
  const picked = pickPool({ override, ownerPools: ownerPools || [], meteora });
  const sym = await symP;
  const reg = owner ? null : await registryP;
  return { ...picked, pools: picked.pools.slice(0, 6), symbol: sym.symbol, name: sym.name, symbolFrom: sym.from,
    owner: owner || registryOwner(mint, reg || [], picked.pool) || null };
});

export const config = { path: "/api/live-find" };
