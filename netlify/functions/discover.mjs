// GET /api/discover[?minMc=&minVol=&minTvl=&minAgeH=&maxTop10=]
// Coins with a busy coin/SOL Meteora DLMM pool, each with plain-word checks (mint / freeze authority, Token-2022 extras,
// market cap, volume, pool size, age, top holders, not crashing), a fee estimate for 1 SOL and a score, best first.
// Read-only. The heavy read (Meteora + DexScreener + Solana) is shared for 2.5 minutes inside a warm function, and
// each answer is cached on Netlify's CDN for 3 minutes per URL, so changing the thresholds doesn't re-read Solana.
// See netlify/lib/discover.mjs for the sources and the rules.
import { handleCached } from "../lib/dlmm.mjs";
import { CANDIDATES, DEFAULTS, SOURCES, parseThresholds, rank, readRaw } from "../lib/discover.mjs";

const RAW_TTL = 150_000;
let raw = null, rawP = null;

async function freshRaw() {
  if (raw && Date.now() - raw.at < RAW_TTL) return raw;
  if (!rawP) {
    // your RPC first (SOLANA_RPC_URL), then the public endpoint, like the rest of the site; the URL is never returned
    const rpcUrls = [process.env.SOLANA_RPC_URL, "https://api.mainnet-beta.solana.com"].filter(Boolean);
    rawP = readRaw({ rpcUrls, limit: CANDIDATES }).then((r) => { raw = r; return r; }).finally(() => { rawP = null; });
  }
  return rawP;
}

export default handleCached(180, async (req) => {
  const t = parseThresholds(new URL(req.url).searchParams);
  const r = await freshRaw();
  const coins = rank(r, t, { depositSol: 1 });
  return {
    at: r.at, solUsd: r.solUsd, depositSol: 1, thresholds: t, defaults: DEFAULTS,
    checked: r.candidates.length, coins, notes: r.notes, partial: r.notes.length > 0, sources: SOURCES,
    disclaimer: "Passing these checks doesn't make a coin safe. Memecoins can go to zero and LP can lose money.",
  };
});

export const config = { path: "/api/discover" };
