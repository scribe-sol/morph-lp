// POST /api/rebalance { pool, owner, legs:[{fromOffset,toOffset,xValueShare,yValueShare}], positions?:string[], slippagePct? }
// → every transaction for one rebalance (withdraw → swap → reopen), in send order, for the wallet to sign.
import { connection, handle, HttpError, loadPool, pubkey } from "../lib/dlmm.mjs";
import { buildRebalance } from "../lib/rebalance.mjs";

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const owner = pubkey(b.owner, "wallet");
  const legs = Array.isArray(b.legs) ? b.legs : [];
  if (!legs.length || legs.length > 8) throw new HttpError(400, "1–8 shape segments required");
  for (const l of legs) {
    const ok = Number.isInteger(l.fromOffset) && Number.isInteger(l.toOffset) && l.toOffset >= l.fromOffset &&
      l.toOffset - l.fromOffset < 70 && Math.abs(l.fromOffset) <= 200 && Math.abs(l.toOffset) <= 200 &&
      Number.isFinite(l.xValueShare) && Number.isFinite(l.yValueShare) && l.xValueShare >= 0 && l.yValueShare >= 0;
    if (!ok) throw new HttpError(400, "invalid shape segment");
  }
  const only = Array.isArray(b.positions) ? b.positions.slice(0, 20).map((p) => pubkey(p, "position").toBase58()) : undefined;
  const slippagePct = Math.min(5, Math.max(0.1, Number(b.slippagePct) || 1));
  const { dlmm } = await loadPool(b.pool);
  const conn = await connection();
  let r;
  try { r = await buildRebalance({ conn, dlmm, owner, legs, only, slippagePct }); }
  catch (e) { throw new HttpError(400, e?.message ?? String(e)); }
  return {
    txs: r.txs.map((t) => t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64")),
    kinds: r.kinds, activeBinId: r.activeBinId, price: r.price, before: r.before, swap: r.swap, opened: r.opened,
    volatility: r.volatility, compounded: r.compounded,
  };
});

export const config = { path: "/api/rebalance" };
