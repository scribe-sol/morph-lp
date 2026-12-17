// GET /api/discover[?minMc=&minTvl=&minAgeH=&maxTop10=]
// Trending coins (Jupiter's 1h lists, quality-filtered and scored) that have a coin/SOL Meteora DLMM pool, each with
// plain-word checks, a fee estimate for 1 SOL and a score; the top 15, best first. Falls back to Meteora's busiest
// pools if Jupiter can't be read. Read-only.
// Caching: the heavy read (Jupiter + Meteora + Solana) is kept 10 minutes inside a warm function; DexScreener's market
// cap is re-read every 2.5 minutes; each answer is cached on Netlify's CDN for 2.5 minutes per URL.
// See netlify/lib/discover.mjs for the sources and the rules.
import { handleCached } from "../lib/dlmm.mjs";
import { BOARD, CANDIDATES, DEFAULTS, QUALITY, SOURCES, parseThresholds, rank, readDex, readRaw } from "../lib/discover.mjs";

const RAW_TTL = 10 * 60_000, DEX_TTL = 150_000;
let raw = null, rawP = null, dex = null, dexP = null;

async function freshRaw() {
  if (raw && Date.now() - raw.at < RAW_TTL) return raw;
  if (!rawP) {
    // your RPC first (SOLANA_RPC_URL), then the public endpoint, like the rest of the site; the URL is never returned
    const rpcUrls = [process.env.SOLANA_RPC_URL, "https://api.mainnet-beta.solana.com"].filter(Boolean);
    rawP = readRaw({ rpcUrls, limit: CANDIDATES }).then((r) => { raw = r; dex = null; return r; }).finally(() => { rawP = null; });
  }
  return rawP;
}
async function freshDex(r) {
  if (dex && dex.rawAt === r.at && Date.now() - dex.at < DEX_TTL) return dex;
  if (!dexP) {
    dexP = readDex(fetch, r.candidates.map((c) => c.mint)).then((d) => { dex = { ...d, rawAt: r.at }; return dex; }).finally(() => { dexP = null; });
  }
  return dexP;
}

export default handleCached(150, async (req) => {
  const t = parseThresholds(new URL(req.url).searchParams);
  const r = await freshRaw();
  const d = await freshDex(r);
  const coins = rank({ ...r, dex: d.byMint, solUsd: r.solUsd ?? d.solUsd }, t, { depositSol: 1, board: BOARD });
  const notes = [...r.notes, ...d.notes];
  return {
    at: d.at, pickedAt: r.at, mode: r.mode, solUsd: r.solUsd ?? d.solUsd, depositSol: 1, thresholds: t, defaults: DEFAULTS, quality: QUALITY,
    checked: r.candidates.length, stats: r.stats, coins, notes, partial: notes.length > 0, sources: SOURCES,
    disclaimer: "Passing these checks doesn't make a coin safe. Memecoins can go to zero and LP can lose money.",
  };
});

export const config = { path: "/api/discover" };
