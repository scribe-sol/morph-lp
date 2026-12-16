// POST /api/manage { pool, owner, action: "claim" | "close", positions?: string[] }
//   claim: collect the swap fees your positions have earned, into your wallet. The liquidity stays where it is.
//   close: withdraw everything (liquidity + fees) back to your wallet and close the positions (their rent comes back too).
// → unsigned transactions for the owner's wallet to sign, in send order. Nothing is signed here.
import { connection, handle, HttpError, loadPool, pubkey, withPriority, livePriority, snapCompute, capCompute, oneComputeBudget } from "../lib/dlmm.mjs";
import { positionsOf } from "../lib/rebalance.mjs";
import BN from "bn.js";

const big = (v) => BigInt(v?.toString?.() ?? v ?? 0);

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const owner = pubkey(b.owner, "wallet");
  const action = b.action;
  if (action !== "claim" && action !== "close") throw new HttpError(400, "action must be claim or close");
  const only = Array.isArray(b.positions) ? b.positions.slice(0, 20).map((p) => pubkey(p, "position").toBase58()) : undefined;
  const { dlmm } = await loadPool(b.pool);
  const conn = await connection();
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
  return {
    action, positions: positions.map((p) => p.publicKey.toBase58()),
    txs: txs.map((t) => t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64")),
  };
});

export const config = { path: "/api/manage" };
