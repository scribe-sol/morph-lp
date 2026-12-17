// Discover's saved read: the heavy part (Jupiter + Meteora + Solana, re-read every ~10 minutes) and DexScreener's market
// caps (re-read every couple of minutes), kept as one blob by the scheduled discover-refresh function and read by
// GET /api/discover (netlify/lib/snapshot.mjs has the stale-while-revalidate rules). The request only ranks the saved
// read for its thresholds (rank() in netlify/lib/discover.mjs, pure), so the checks, the score and the answer are exactly
// what the request used to build itself; only where and when the outside reads happen changed.
import { BOARD, CANDIDATES, DEFAULTS, QUALITY, SOURCES, rank, readDex, readRaw } from "./discover.mjs";

export const RAW_TTL = 10 * 60_000;     // Jupiter + Meteora + Solana: re-read this often (as before)
export const RAW_KEEP = 30 * 60_000;    // DexScreener is re-read on every run (every 2 minutes); a failed heavy re-read keeps the last one only this long, then the build fails (as before: an error)

const entries = (m) => (m instanceof Map ? [...m] : Array.isArray(m) ? m : []);
/** The in-memory read (with Maps) → plain JSON for the store. */
export function packSnapshot({ raw, dex }) {
  return { raw: { ...raw, chain: entries(raw.chain) }, dex: { ...dex, byMint: entries(dex.byMint) } };
}
/** The stored JSON → the in-memory read rank() expects. Throws on a malformed copy (treated as no copy upstream). */
export function unpackSnapshot(s) {
  if (!s?.raw || !s?.dex || !Array.isArray(s.raw.candidates)) throw new Error("Discover's saved read is malformed. Try again in a minute.");
  return { raw: { ...s.raw, chain: new Map(entries(s.raw.chain)) }, dex: { ...s.dex, byMint: new Map(entries(s.dex.byMint)) } };
}

/** The /api/discover answer for these thresholds, from a read (unpacked). Pure: the same shape and numbers as before. */
export function discoverAnswer({ raw: r, dex: d }, t) {
  const coins = rank({ ...r, dex: d.byMint, solUsd: r.solUsd ?? d.solUsd }, t, { depositSol: 1, board: BOARD });
  const notes = [...r.notes, ...d.notes];
  return {
    at: d.at, pickedAt: r.at, mode: r.mode, solUsd: r.solUsd ?? d.solUsd, depositSol: 1, thresholds: t, defaults: DEFAULTS, quality: QUALITY,
    checked: r.candidates.length, stats: r.stats, coins, notes, partial: notes.length > 0, sources: SOURCES,
    disclaimer: "Passing these checks doesn't make a coin safe. Memecoins can go to zero and LP can lose money.",
  };
}

/**
 * One refresh: the heavy read again if the saved one is RAW_TTL old (a minute early, so a 2-minute schedule keeps it at
 * about 10 minutes), DexScreener every time. `prev` is the saved (packed) read or null. Returns a packed read.
 * Throws only when there's no usable heavy read (readRaw failed and the saved one is missing or RAW_KEEP old).
 */
export async function refreshDiscover(prev, { fetchFn = fetch, rpcUrls = [], now = Date.now(), readRawFn = readRaw, readDexFn = readDex } = {}) {
  let old = null;
  try { old = prev ? unpackSnapshot(prev) : null; } catch { old = null; }
  let raw = old?.raw && Number.isFinite(old.raw.at) && now - old.raw.at < RAW_TTL - 60_000 ? old.raw : null;
  if (!raw) {
    try { raw = await readRawFn({ fetchFn, rpcUrls, limit: CANDIDATES }); }
    catch (e) {
      if (old?.raw && Number.isFinite(old.raw.at) && now - old.raw.at < RAW_KEEP) raw = old.raw;
      else throw e;
    }
  }
  const d = await readDexFn(fetchFn, raw.candidates.map((c) => c.mint));
  return packSnapshot({ raw, dex: { ...d, rawAt: raw.at } });
}

/** Your RPC first (SOLANA_RPC_URL), then the public endpoint, like the rest of the site; the URL is never returned. */
export const discoverRpcUrls = () => [process.env.SOLANA_RPC_URL, "https://api.mainnet-beta.solana.com"].filter(Boolean);
