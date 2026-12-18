// The claim / close transactions behind POST /api/manage. Moved here from netlify/functions/manage.mjs unchanged, so
// the MCP server's transaction check can be tested against the real builder without a live pool.
//   claim: collect the swap fees your positions have earned, into your wallet. The liquidity stays where it is.
//   close: withdraw everything (liquidity + fees) back to your wallet and close the positions (their rent comes back too).
import BN from "bn.js";
import { HttpError, withPriority, livePriority, snapCompute, capCompute, oneComputeBudget } from "./dlmm.mjs";
import { positionsOf } from "./rebalance.mjs";

const big = (v) => BigInt(v?.toString?.() ?? v ?? 0);

/** → { positions (the owner's positions acted on), txs (Transaction[], unsigned, in send order) } */
export async function buildManage({ conn, dlmm, owner, action, only }) {
  const { positions } = await positionsOf(dlmm, owner, only);
  if (!positions.length) throw new HttpError(404, "no positions for this wallet in this pool");
  const txs = [];
  if (action === "claim") {
    const withFees = positions.filter((p) => big(p.positionData.feeX) > 0n || big(p.positionData.feeY) > 0n);
    if (!withFees.length) throw new HttpError(400, "no fees to claim yet");
    txs.push(...[await dlmm.claimAllSwapFee({ owner, positions: withFees })].flat());
  } else {
    for (const p of positions) {
      const d = p.positionData;
      const empty = big(d.totalXAmount) === 0n && big(d.totalYAmount) === 0n && big(d.feeX) === 0n && big(d.feeY) === 0n;
      const out = empty
        ? await dlmm.closePosition({ owner, position: p })
        : await dlmm.removeLiquidity({ user: owner, position: p.publicKey, fromBinId: d.lowerBinId, toBinId: d.upperBinId, bps: new BN(10000), shouldClaimAndClose: true });
      txs.push(...[out].flat());
    }
  }
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  // a live priority fee for this pool (withPriority alone would ask the 1,000,000 maximum); one compute limit and price each
  const micro = await livePriority(conn, [dlmm.pubkey]);
  for (const t of txs) { oneComputeBudget(t); capCompute(t, 450_000); withPriority(t, micro); snapCompute(t); t.feePayer = owner; t.recentBlockhash = blockhash; t.lastValidBlockHeight = lastValidBlockHeight; }
  return { positions, txs };
}
