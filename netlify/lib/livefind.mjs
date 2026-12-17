// /live without &pool=: find the coin's pool and its symbol. Used by GET /api/live-find (netlify/functions/live-find.mjs).
// Read-only: no wallet, no transactions. Unit-tested with fixtures in test/livefind.test.mjs.
//
// Which pool (when the link has no &pool=):
//   1. a pool the owner's keeper runs for this coin: a signed keeper report stored for pool:owner (the freshest one wins),
//      a hosted keeper the owner started (or that runs as the owner), or the owner's entry in the coins list;
//   2. otherwise the coin's deepest Meteora coin/SOL pool (by TVL);
//   3. otherwise nothing (the page then checks Morph's standard 1% pool on-chain, as before).
// A pool is only taken for this coin when its two tokens are known to be this coin and SOL.
//
// Which symbol (the first that answers): Morph's own launch metadata, the mint's on-chain metadata (Token-2022 metadata
// extension or the Metaplex metadata account), the RPC's asset API, Jupiter's token search, then the Meteora pool's token
// symbol or name. Every outside string is cleaned and cut short. The page shows a short mint (first 4…last 4) if none answers.
import { PublicKey } from "@solana/web3.js";

export const SOL = "So11111111111111111111111111111111111111112";
export const METEORA_API = "https://dlmm.datapi.meteora.ag";
export const JUP_SEARCH = "https://lite-api.jup.ag/tokens/v2/search";
export const METAPLEX = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isB58 = (s) => typeof s === "string" && B58.test(s);
export const shortMint = (m) => (typeof m === "string" && m.length > 10 ? `${m.slice(0, 4)}…${m.slice(-4)}` : String(m || ""));
const num = (x) => { const n = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN; return Number.isFinite(n) ? n : null; };

/** Outside text → a plain short symbol, or null. Drops control/direction characters, padding NULs and a leading "$". */
export function cleanSymbol(s, max = 16) {
  if (typeof s !== "string") return null;
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").trim().replace(/^\$+/, "").trim().slice(0, max);
  if (!t || /^(coin|unknown|null|undefined|token)$/i.test(t)) return null;
  return t;
}
const cleanName = (s) => (typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").trim().slice(0, 40) || null : null);

// ---- Meteora -------------------------------------------------------------------------------------------------------
export const meteoraSearchUrl = (mint) => `${METEORA_API}/pools?query=${mint}&sort_by=${encodeURIComponent("tvl:desc")}&page_size=50`;
/** Meteora's answer → this coin's coin/SOL pools, deepest first: { pool, tvlUsd, symbol, name, binStep, poolName }. */
export function solPoolsOf(mint, answer) {
  const rows = Array.isArray(answer?.data) ? answer.data : Array.isArray(answer) ? answer : [];
  const out = [], seen = new Set();
  for (const p of rows) {
    if (!p || typeof p !== "object" || p.is_blacklisted === true || !isB58(p.address) || seen.has(p.address)) continue;
    const x = p.token_x?.address, y = p.token_y?.address;
    const coinIsX = x === mint && y === SOL, coinIsY = y === mint && x === SOL;
    if (!coinIsX && !coinIsY) continue;
    seen.add(p.address);
    const coin = coinIsX ? p.token_x : p.token_y;
    out.push({ pool: p.address, tvlUsd: num(p.tvl) ?? 0, symbol: cleanSymbol(coin?.symbol), name: cleanName(coin?.name),
      binStep: num(p.pool_config?.bin_step), poolName: typeof p.name === "string" ? p.name.slice(0, 60) : "" });
  }
  return out.sort((a, b) => b.tvlUsd - a.tvlUsd);
}

// ---- which pool ----------------------------------------------------------------------------------------------------
/**
 * Pick the pool for /live.
 *   override:  the link's &pool= (always wins when it's an address)
 *   ownerPools: [{ pool, source: "keeper" | "hosted" | "registry", at? }] already checked to be this coin's pools
 *   meteora:   solPoolsOf(...) (deepest first)
 * → { pool, source, pools } or { pool: null, source: null, pools }.
 */
export function pickPool({ override = "", ownerPools = [], meteora = [] } = {}) {
  const tvl = new Map(meteora.map((p) => [p.pool, p.tvlUsd]));
  const pools = [];
  const add = (pool, source, extra = {}) => { if (!pools.some((p) => p.pool === pool)) pools.push({ pool, source, tvlUsd: tvl.get(pool) ?? null, ...extra }); };
  if (isB58(override)) return { pool: override, source: "link", pools: [{ pool: override, source: "link", tvlUsd: tvl.get(override) ?? null }] };
  const rank = { keeper: 0, hosted: 1, registry: 2 };
  const mine = ownerPools.filter((p) => p && isB58(p.pool) && p.source in rank).slice()
    // keeper reports: the freshest (a keeper reports for its main pool only); hosted / coins list (which can also list a
    // coin's 2% Backstop pool): the deepest, then the freshest
    .sort((a, b) => rank[a.source] - rank[b.source] || (a.source === "keeper" ? 0 : (tvl.get(b.pool) ?? -1) - (tvl.get(a.pool) ?? -1))
      || (Number(b.at) || 0) - (Number(a.at) || 0) || (tvl.get(b.pool) ?? -1) - (tvl.get(a.pool) ?? -1));
  for (const p of mine) add(p.pool, p.source, { ...(p.at ? { at: Number(p.at) } : {}), ...(p.keeper ? { keeper: p.keeper } : {}) });
  for (const p of meteora) add(p.pool, "meteora");
  return pools.length ? { pool: pools[0].pool, source: pools[0].source, ...(pools[0].keeper ? { keeper: pools[0].keeper } : {}), pools } : { pool: null, source: null, pools };
}

/**
 * The owner's pools for this coin, from the keeper reports (keys pool:owner), hosted records (keys owner:pool, with
 * mintX/mintY and the keeper wallet) and the coins list (keys pool:owner, with the mint). A pool from a keeper report
 * carries no mint, so it is checked against Meteora's list or, failing that, read on-chain with poolMints(pool).
 * deps: { swarmKeys(), swarmReport(key), hostedRecords(), registryEntries(), poolMints(pool) }; each may be missing or fail.
 * With no owner, only the coins list is used (any wallet's entry for this coin).
 */
export async function ownerPoolsFor(mint, owner, meteora, deps = {}) {
  if (!isB58(owner)) {
    // no wallet in the link: the coin's pools on Morph's coins list (whoever runs them), freshest first
    let reg = [];
    try { reg = (await deps.registryEntries?.()) || []; } catch { /* none */ }
    return reg.filter((r) => r && r.mint === mint && isB58(r.pool) && isB58(r.owner)).map((r) => ({ pool: r.pool, source: "registry", at: Number(r.last) || 0 }));
  }
  const known = new Set(meteora.map((p) => p.pool));
  const out = [];
  const safe = async (f, d) => { try { return f ? (await f()) ?? d : d; } catch { return d; } };
  const isPair = (a, b) => (a === mint && b === SOL) || (a === SOL && b === mint);
  const [keys, hosted, registry] = await Promise.all([safe(deps.swarmKeys, []), safe(deps.hostedRecords, []), safe(deps.registryEntries, [])]);
  // registry: the mint is stored, so it's a sure match
  for (const r of registry) if (r && r.owner === owner && r.mint === mint && isB58(r.pool)) out.push({ pool: r.pool, source: "registry", at: Number(r.last) || 0 });
  for (const h of hosted) {
    if (!h || !isB58(h.pool) || (h.owner !== owner && h.keeper !== owner) || !isPair(h.mintX, h.mintY)) continue;
    if (h.status === "failed") continue; // never ran
    out.push({ pool: h.pool, source: "hosted", at: Number(h.updatedAt) || 0, ...(isB58(h.keeper) && h.keeper !== owner ? { keeper: h.keeper } : {}) });
  }
  // keeper reports: pool:owner (a few at most per owner)
  const suffix = `:${owner}`;
  const mineKeys = (Array.isArray(keys) ? keys : []).filter((k) => typeof k === "string" && k.endsWith(suffix)).slice(0, 8);
  const reports = await Promise.all(mineKeys.map(async (k) => {
    const pool = k.slice(0, -suffix.length);
    if (!isB58(pool)) return null;
    const sure = known.has(pool) || out.some((p) => p.pool === pool);
    if (!sure) {
      const m = await safe(() => deps.poolMints?.(pool), null);
      if (!m || !isPair(m.mintX, m.mintY)) return null;
    }
    const r = await safe(() => deps.swarmReport?.(k), null);
    return { pool, source: "keeper", at: Number(r?.at) || 0 };
  }));
  for (const r of reports) if (r) out.push(r);
  return out;
}

/** With no owner in the link: the wallet whose Morph liquidity this coin's page shows (the freshest coins-list entry). */
export function registryOwner(mint, registry, pool) {
  const rows = (registry || []).filter((r) => r && r.mint === mint && isB58(r.owner) && isB58(r.pool));
  const pick = (list) => list.sort((a, b) => (Number(b.last) || 0) - (Number(a.last) || 0))[0]?.owner || null;
  return (pool && pick(rows.filter((r) => r.pool === pool))) || pick(rows);
}

// ---- on-chain metadata ---------------------------------------------------------------------------------------------
export const metaplexPda = (mint) => PublicKey.findProgramAddressSync(
  [Buffer.from("metadata"), new PublicKey(METAPLEX).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(METAPLEX))[0].toBase58();

function readBorshString(buf, o) {
  if (o + 4 > buf.length) return null;
  const n = buf.readUInt32LE(o);
  if (n > 200 || o + 4 + n > buf.length) return null;
  return { s: buf.subarray(o + 4, o + 4 + n).toString("utf8").replace(/\u0000+$/g, ""), next: o + 4 + n };
}
/** Metaplex metadata account → { name, symbol } or null. Layout: key u8, update authority, mint, name, symbol, uri. */
export function parseMetaplex(data) {
  try {
    const buf = Buffer.from(data || []);
    if (buf.length < 1 + 32 + 32 + 8 || buf[0] !== 4) return null; // 4 = MetadataV1
    const name = readBorshString(buf, 65); if (!name) return null;
    const sym = readBorshString(buf, name.next); if (!sym) return null;
    return { name: cleanName(name.s), symbol: cleanSymbol(sym.s) };
  } catch { return null; }
}
/**
 * A Token-2022 mint's TokenMetadata extension (type 19) → { name, symbol } or null. Mint base is 82 bytes, padded to 165,
 * then the account type byte, then TLV entries (u16 type, u16 length, value). Value: update authority, mint, name, symbol, uri.
 */
export function parseToken22Metadata(data) {
  try {
    const buf = Buffer.from(data || []);
    if (buf.length <= 166) return null;
    let o = 166;
    while (o + 4 <= buf.length) {
      const type = buf.readUInt16LE(o), len = buf.readUInt16LE(o + 2), v = o + 4;
      if (type === 0 && len === 0) break; // uninitialized padding
      if (v + len > buf.length) return null;
      if (type === 19) {
        const val = buf.subarray(v, v + len);
        const name = readBorshString(val, 64); if (!name) return null;
        const sym = readBorshString(val, name.next); if (!sym) return null;
        return { name: cleanName(name.s), symbol: cleanSymbol(sym.s) };
      }
      o = v + len;
    }
    return null;
  } catch { return null; }
}
/** Helius-style getAsset answer → { name, symbol } or null. */
export function fromAsset(a) {
  const m = a?.result?.content?.metadata || a?.content?.metadata;
  const symbol = cleanSymbol(m?.symbol || a?.result?.token_info?.symbol);
  return symbol ? { name: cleanName(m?.name), symbol } : null;
}
/** Jupiter token search answer → { name, symbol } for exactly this mint, or null. */
export function fromJupiter(mint, j) {
  const rows = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : [];
  const t = rows.find((x) => x && (x.id === mint || x.address === mint));
  const symbol = cleanSymbol(t?.symbol);
  return symbol ? { name: cleanName(t?.name), symbol } : null;
}
/** Meteora's pool rows → the coin's symbol (its token symbol, else the first half of a "SYM-SOL" pool name). */
export function fromMeteora(meteora) {
  for (const p of meteora || []) if (p.symbol) return { name: p.name, symbol: p.symbol };
  for (const p of meteora || []) {
    const parts = String(p.poolName || "").split("-").map((s) => s.trim());
    if (parts.length === 2) { const s = cleanSymbol(parts[0] === "SOL" ? parts[1] : parts[0]); if (s && s !== "SOL") return { name: null, symbol: s }; }
  }
  return null;
}

/**
 * The coin's symbol. sources: { morph(), onchain(), asset(), jupiter() } each → { name, symbol } | null (may throw);
 * all run at once, the first in that order that answers wins, then the Meteora rows (an array, or a promise of one).
 * → { symbol, name, from } or { symbol: null, name: null, from: null }.
 */
export async function findSymbol(meteoraRows, sources = {}) {
  const order = ["morph", "onchain", "asset", "jupiter"];
  const got = await Promise.all(order.map(async (k) => { try { return sources[k] ? await sources[k]() : null; } catch { return null; } }));
  for (let i = 0; i < order.length; i++) {
    const s = cleanSymbol(got[i]?.symbol);
    if (s) return { symbol: s, name: cleanName(got[i]?.name) || null, from: order[i] };
  }
  const m = fromMeteora(await Promise.resolve(meteoraRows).catch(() => []));
  return m ? { symbol: m.symbol, name: m.name || null, from: "meteora" } : { symbol: null, name: null, from: null };
}

/** Run a promise-returning function with a time limit; null on timeout or error. */
export function within(ms, f) {
  return new Promise((res) => {
    const t = setTimeout(() => res(null), ms);
    Promise.resolve().then(f).then((v) => { clearTimeout(t); res(v); }, () => { clearTimeout(t); res(null); });
  });
}
