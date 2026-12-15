// GET /api/mine?owner=<wallet>
// Every Meteora DLMM position this wallet holds, grouped by pool, for the "My positions" page (/me):
// what's in each pool, fees waiting, whether price is inside the range, and whether a keeper is running it.
// Read-only; works for any wallet address.
import { getStore } from "@netlify/blobs";
import { connection, DLMM, handleCached, pubkey } from "../lib/dlmm.mjs";
import { listCoins } from "../lib/registry.mjs";

const SOL = "So11111111111111111111111111111111111111112";
const num = (v) => Number(v?.toString?.() ?? v ?? 0);

async function symbolOf(conn, mint) {
  if (mint === SOL) return { symbol: "SOL", image: null };
  try {
    const r = await fetch(conn.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAsset", params: { id: mint } }) });
    const a = (await r.json())?.result;
    if (a?.content?.metadata?.symbol) return { symbol: a.content.metadata.symbol, image: a.content.links?.image || a.content.files?.[0]?.cdn_uri || null };
  } catch { /* public RPCs don't have getAsset */ }
  return { symbol: `${mint.slice(0, 4)}…`, image: `/api/meta/${mint}/image` };
}

export default handleCached(15, async (req) => {
  const owner = pubkey(new URL(req.url).searchParams.get("owner"), "wallet");
  const me = owner.toBase58();
  const conn = await connection();
  const all = await DLMM.getAllLbPairPositionsByUser(conn, owner);
  const morph = new Set((await listCoins().catch(() => [])).filter((c) => c.owner === me).map((c) => c.pool));
  const swarm = (() => { try { return getStore({ name: "swarm" }); } catch { return null; } })();
  const pools = [];
  for (const [pool, info] of all) {
    const ps = info.lbPairPositionsData || [];
    if (!ps.length) continue;
    const mintX = info.tokenX.publicKey.toBase58(), mintY = info.tokenY.publicKey.toBase58();
    const decX = info.tokenX.mint.decimals, decY = info.tokenY.mint.decimals;
    const binStep = info.lbPair.binStep, active = info.lbPair.activeId;
    const price = Math.pow(1 + binStep / 10000, active) * Math.pow(10, decX - decY); // Y per X
    const positions = ps.map((p) => {
      const d = p.positionData;
      return {
        address: p.publicKey.toBase58(), lowerBinId: d.lowerBinId, upperBinId: d.upperBinId,
        inRange: active >= d.lowerBinId && active <= d.upperBinId,
        amountX: num(d.totalXAmount) / 10 ** decX, amountY: num(d.totalYAmount) / 10 ** decY,
        feeX: num(d.feeX) / 10 ** decX, feeY: num(d.feeY) / 10 ** decY,
      };
    });
    const sum = (k) => positions.reduce((t, p) => t + p[k], 0);
    const t = { amountX: sum("amountX"), amountY: sum("amountY"), feeX: sum("feeX"), feeY: sum("feeY") };
    // value and fees in SOL when one side is SOL
    const toSol = mintY === SOL ? (x, y) => x * price + y : mintX === SOL ? (x, y) => x + (price > 0 ? y / price : 0) : null;
    const lo = Math.min(...positions.map((p) => p.lowerBinId)), hi = Math.max(...positions.map((p) => p.upperBinId));
    let keeper = null;
    if (swarm) { const r = await swarm.get(`${pool}:${me}`, { type: "json" }).catch(() => null); if (r && !r.none) keeper = { at: Number(r.at) || null, backstopPool: r.backstopPool || null, budget: r.budget && Number.isFinite(Number(r.budget.limitSol)) ? { limitSol: Number(r.budget.limitSol), usedSol: Number(r.budget.usedSol) || 0 } : null }; }
    const [sx, sy] = await Promise.all([symbolOf(conn, mintX), symbolOf(conn, mintY)]);
    pools.push({
      pool, mintX, mintY, symX: sx.symbol, symY: sy.symbol, image: mintX === SOL ? sy.image : sx.image,
      coin: mintX === SOL ? mintY : mintX, binStep, activeBinId: active, price,
      lowerBinId: lo, upperBinId: hi, inRange: active >= lo && active <= hi, binsOut: active < lo ? lo - active : active > hi ? active - hi : 0,
      ...t, valueSol: toSol ? toSol(t.amountX, t.amountY) : null, feesSol: toSol ? toSol(t.feeX, t.feeY) : null,
      decX, decY, dev: morph.has(pool),
      positions, morph: morph.has(pool) || pool === "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", keeper,
    });
  }
  // a keeper's Fee Ladder pool (the 2% "Backstop" pool) is run by the keeper reporting for the main pool
  for (const p of pools) if (!p.keeper) {
    const main = pools.find((m) => m.keeper?.backstopPool === p.pool);
    if (main) p.keeper = { at: main.keeper.at, backstopOf: main.pool };
  }
  pools.sort((a, b) => Number(b.morph) - Number(a.morph) || (b.valueSol ?? 0) - (a.valueSol ?? 0));
  const tot = (k) => pools.reduce((t, p) => t + (p[k] ?? 0), 0);
  return { owner: me, pools, totalValueSol: tot("valueSol"), totalFeesSol: tot("feesSol") };
});

export const config = { path: "/api/mine" };
