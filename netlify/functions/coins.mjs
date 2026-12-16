// GET /api/coins → every coin running on Morph liquidity, with live numbers, for /coins.
// Only coins whose Morph positions belong to the coin's own dev wallet, and that still have
// live positions, are listed.
import { PublicKey } from "@solana/web3.js";
import { connection, handleCached, loadPool } from "../lib/dlmm.mjs";
import { positionsOf, summarize } from "../lib/rebalance.mjs";
import { creatorOf } from "../lib/creator.mjs";
import { listCoins } from "../lib/registry.mjs";
import { getStore } from "@netlify/blobs";

const SOL = "So11111111111111111111111111111111111111112";
// $MORPH itself, so the page is never empty while the list fills
const SEED = [{ pool: "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", owner: "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX", mint: "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe", first: 0 }];

// name, symbol and image from the RPC's asset API (Helius), falling back to Morph's own launch metadata
async function info(conn, mint) {
  try {
    const r = await fetch(conn.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAsset", params: { id: mint } }) });
    const a = (await r.json())?.result;
    if (a?.content?.metadata?.symbol) return { name: a.content.metadata.name, symbol: a.content.metadata.symbol, image: a.content.links?.image || a.content.files?.[0]?.cdn_uri || null };
  } catch { /* public RPCs don't have getAsset */ }
  return { name: null, symbol: null, image: `/api/meta/${mint}/image` };
}

// Morph Score, 0-100: how healthy a coin's Morph liquidity is right now, from what's on-chain.
//   in range 25 · centred on price 20 · depth (10 SOL = full) 25 · two-sided balance 15 · width (60 bins = full) 15
function morphScore(c) {
  const half = Math.max(1, c.width / 2);
  const solV = c.solBelow, coinV = c.coinAbove * c.priceSol, tot = solV + coinV;
  const parts = {
    inRange: c.inRange ? 25 : 0,
    centred: 20 * Math.max(0, 1 - Math.abs(c.offset || 0) / half),
    depth: 25 * Math.min(1, c.liquiditySol / 10),
    balance: tot > 0 ? 15 * (1 - Math.abs(solV - coinV) / tot) : 0,
    width: 15 * Math.min(1, c.width / 60),
  };
  const score = Math.round(Object.values(parts).reduce((a, b) => a + b, 0));
  const grade = score >= 80 ? "Strong" : score >= 60 ? "Healthy" : score >= 40 ? "Thin" : "Weak";
  return { score, grade, scoreParts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v)])) };
}

// hosted keeper records (netlify/functions/hosted.mjs), keyed owner:pool
async function hostedFor(owner, pool) {
  try { return await getStore({ name: "hosted" }).get(`${owner}:${pool}`, { type: "json" }); } catch { return null; }
}

export default handleCached(30, async () => {
  const conn = await connection();
  const seen = new Set(), list = [];
  for (const c of [...SEED, ...(await listCoins().catch(() => []))]) {
    const k = `${c.pool}:${c.owner}`; if (seen.has(k)) continue; seen.add(k); list.push(c);
  }
  const rows = await Promise.all(list.slice(0, 40).map(async (c) => {
    try {
      const dev = await creatorOf(conn, new PublicKey(c.mint)).catch(() => ({}));
      // the coin's own dev wallet, or a hosted keeper ("Run it here") that the dev started for this pool
      if (dev.creator && dev.creator !== c.owner) {
        const h = await hostedFor(dev.creator, c.pool);
        if (!h || h.keeper !== c.owner) return null;
      }
      const { dlmm } = await loadPool(c.pool);
      const { activeBin, positions } = await positionsOf(dlmm, new PublicKey(c.owner));
      if (!positions.length) return null;
      const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;
      const s = summarize(positions, activeBin.binId, decX, decY);
      const xIsCoin = dlmm.tokenX.publicKey.toBase58() !== SOL;
      const p = Number(activeBin.pricePerToken), priceSol = xIsCoin ? p : 1 / p;
      const coinAmt = xIsCoin ? s.amountX : s.amountY, solAmt = xIsCoin ? s.amountY : s.amountX;
      const inRange = activeBin.binId >= s.lowerBinId && activeBin.binId <= s.upperBinId;
      return { ...c, ...(await info(conn, c.mint)), priceSol, solBelow: solAmt, coinAbove: coinAmt,
        liquiditySol: solAmt + coinAmt * priceSol, positions: positions.length, width: s.upperBinId - s.lowerBinId + 1, inRange,
        offset: activeBin.binId - (s.lowerBinId + s.upperBinId) / 2 };
    } catch { return null; }
  }));
  // one card per coin: a coin's extra Morph pools (e.g. the Backstop's 2% pool) fold into its main one
  const byCoin = new Map();
  for (const r of rows.filter(Boolean).sort((a, b) => b.liquiditySol - a.liquiditySol)) {
    const k = `${r.mint}:${r.owner}`, m = byCoin.get(k);
    if (!m) { byCoin.set(k, { ...r, pools: 1 }); continue; }
    m.pools += 1; m.solBelow += r.solBelow; m.coinAbove += r.coinAbove; m.liquiditySol += r.liquiditySol; m.positions += r.positions;
  }
  const coins = [...byCoin.values()].map((c) => ({ ...c, ...morphScore(c) }));
  return { coins, total: coins.length, liquiditySol: coins.reduce((t, c) => t + c.liquiditySol, 0), at: Date.now() };
});

export const config = { path: "/api/coins" };
