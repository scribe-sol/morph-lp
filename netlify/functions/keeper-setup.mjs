// GET /api/keeper-setup?mint=<coin>[&pool=<pool>]
// Everything the one-click keeper download needs for a coin: its dev wallet, and the dev's Morph (Meteora DLMM)
// pool for it — the coin/SOL pool where the dev wallet holds positions. Read-only; no keys involved.
import { PublicKey } from "@solana/web3.js";
import { connection, DLMM, handleCached, HttpError, loadPool, pubkey } from "../lib/dlmm.mjs";
import { positionsOf } from "../lib/rebalance.mjs";
import { listCoins } from "../lib/registry.mjs";
import { creatorOf } from "../lib/creator.mjs";

const SOL = "So11111111111111111111111111111111111111112";

export default handleCached(30, async (req) => {
  const u = new URL(req.url);
  const mint = pubkey(u.searchParams.get("mint"), "coin address");
  const conn = await connection();
  const { creator, source } = await creatorOf(conn, mint);
  if (!creator) throw new HttpError(404, "Couldn't find who launched this coin, so the keeper can't be set up for it.");
  const dev = new PublicKey(creator);

  // candidate pools: ones registered with Morph for this coin, plus any coin/SOL DLMM pool the dev holds positions in
  const cands = new Set((await listCoins().catch(() => [])).filter((c) => c.mint === mint.toBase58() && c.owner === creator).map((c) => c.pool));
  if (mint.toBase58() === "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe") cands.add("9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG");
  const all = await DLMM.getAllLbPairPositionsByUser(conn, dev).catch(() => new Map());
  for (const [pair, info] of all) if (info.tokenX.publicKey.toBase58() === mint.toBase58()) cands.add(pair);
  if (u.searchParams.get("pool")) cands.add(u.searchParams.get("pool"));
  const pools = [];
  for (const pool of cands) {
    try {
      const { dlmm } = await loadPool(pool);
      if (dlmm.tokenX.publicKey.toBase58() !== mint.toBase58() || dlmm.tokenY.publicKey.toBase58() !== SOL) continue; // keeper runs coin/SOL pools
      const { positions } = await positionsOf(dlmm, dev);
      if (!positions.length) continue;
      const sol = positions.reduce((t, p) => t + Number(p.positionData.totalYAmount) / 1e9, 0);
      pools.push({ pool, positions: positions.length, sol: Math.round(sol * 1e4) / 1e4, binStep: dlmm.lbPair.binStep });
    } catch {}
  }
  pools.sort((a, b) => b.sol - a.sol || b.positions - a.positions);
  const want = u.searchParams.get("pool");
  const main = want ? pools.find((p) => p.pool === want) : pools[0];
  return {
    mint: mint.toBase58(), devWallet: creator, devSource: source,
    pool: main?.pool || null, pools,
    ready: !!main,
    next: main ? "Download the keeper, paste the dev wallet's key into dev-key.txt on your own PC, and start it." :
      "This dev wallet has no Morph liquidity for this coin yet. Deploy it first in the Morph app, then come back.",
  };
});

export const config = { path: "/api/keeper-setup" };
