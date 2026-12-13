// GET /api/keeper-setup?mint=<coin>[&pool=<pool>]
// Everything the one-click keeper download needs for a coin: its dev wallet, and the dev's Morph (Meteora DLMM)
// pool for it — the coin/SOL pool where the dev wallet holds positions. Read-only; no keys involved.
import { PublicKey } from "@solana/web3.js";
import { connection, DLMM, handleCached, HttpError, pubkey } from "../lib/dlmm.mjs";
import { creatorOf } from "../lib/creator.mjs";

const SOL = "So11111111111111111111111111111111111111112";

export default handleCached(30, async (req) => {
  const u = new URL(req.url);
  const mint = pubkey(u.searchParams.get("mint"), "coin address");
  const conn = await connection();
  const { creator, source } = await creatorOf(conn, mint);
  if (!creator) throw new HttpError(404, "Couldn't find who launched this coin, so the keeper can't be set up for it.");
  const dev = new PublicKey(creator);

  const all = await DLMM.getAllLbPairPositionsByUser(conn, dev);
  const pools = [];
  for (const [pair, info] of all) {
    const x = info.tokenX.publicKey.toBase58(), y = info.tokenY.publicKey.toBase58();
    if (!(x === mint.toBase58() && y === SOL)) continue; // the keeper runs coin/SOL pools (coin as token X)
    let sol = 0;
    for (const p of info.lbPairPositionsData) sol += Number(p.positionData.totalYAmount) / 1e9;
    pools.push({ pool: pair, positions: info.lbPairPositionsData.length, sol: Math.round(sol * 1e4) / 1e4, binStep: info.lbPair.binStep });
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
