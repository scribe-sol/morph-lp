// "Set up for graduation" on /launch (roadmap Phase 12). Nothing here signs or sends.
// GET  /api/grad?mint=<coin>  → { mint, launchpad, stage, price, creator, why,
//                                 ready (Morph Guardian can wait for a graduation), share: { can, why } }
// GET  /api/grad?mint=<coin>&market=1  → { mint, stage, market: { price, sol } | null }: the graduated pool's own price
// POST /api/grad { owner, pool, pct }  → { tx, keeper }: unsigned; makes the owner's waiting keeper wallet a recipient of the
//                                 coin's pump.fun creator fees. Only while the coin is on its curve and fees aren't shared yet.
import { getStore } from "@netlify/blobs";
import { ComputeBudgetProgram, PublicKey } from "@solana/web3.js";
import { connection, handle, HttpError, pubkey, withPriority } from "../lib/dlmm.mjs";
import { coinStage, marketPrice, guardianHasGrad } from "../lib/gradstart.mjs";
import { buildShareTx } from "../lib/gradshare.mjs";
import { checkShareTx, cleanPct } from "../lib/gradcheck.mjs";

const FEES = new PublicKey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
/** Whether the coin's creator can still point fees at a keeper: { can, why }. */
async function shareState(conn, mint, st) {
  if (st.launchpad !== "pump.fun") return { can: false, why: "Creator fees can be shared on pump.fun coins only." };
  if (st.stage !== "curve") return { can: false, why: "Set this up on pump.fun itself now that the coin has left its curve." };
  const [cfg] = PublicKey.findProgramAddressSync([Buffer.from("sharing-config"), new PublicKey(mint).toBuffer()], FEES);
  if (await conn.getAccountInfo(cfg, "confirmed")) return { can: false, why: "Creator fee sharing is already set for this coin. pump.fun doesn't allow another change here." };
  return { can: true, why: null };
}

export default handle(async (req) => {
  const conn = await connection();
  if (req.method === "GET") {
    const q = new URL(req.url).searchParams, mint = pubkey(q.get("mint"), "coin").toBase58();
    // &market=1: only the graduated pool's price (keepers check it right before their first open; keeper-src/gradgate.mjs)
    if (q.get("market")) { const st = await coinStage(conn, mint); return { mint, stage: st.stage, market: st.stage === "graduated" ? await marketPrice(conn, { mint, pool: st.pool }) : null }; }
    const [st, beat] = await Promise.all([coinStage(conn, mint), getStore({ name: "guardian" }).get("beat", { type: "json" }).catch(() => null)]);
    return { mint, ...st, ready: guardianHasGrad(beat?.version), share: await shareState(conn, mint, st) };
  }
  if (req.method !== "POST") throw new HttpError(405, "GET or POST");
  const b = await req.json().catch(() => null), pct = cleanPct(b?.pct);
  const owner = pubkey(b?.owner, "wallet").toBase58(), pool = pubkey(b?.pool, "pool").toBase58();
  if (!pct) throw new HttpError(400, "The share must be a whole number from 1 to 100.");
  // the keeper wallet on record for this owner and pool, never one from the request
  const rec = await getStore({ name: "hosted", consistency: "strong" }).get(`${owner}:${pool}`, { type: "json" });
  if (!rec?.keeper || !["ready", "running"].includes(rec.status)) throw new HttpError(404, "No keeper wallet is ready for this pool.");
  const st = await coinStage(conn, rec.mintX), sh = await shareState(conn, rec.mintX, st);
  if (!sh.can) throw new HttpError(409, sh.why);
  if (st.creator !== owner) throw new HttpError(403, "Only the wallet that launched the coin can share its creator fees.");
  const tx = withPriority(await buildShareTx({ mint: rec.mintX, creator: owner, keeper: rec.keeper, pct }), 200_000);
  tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
  tx.feePayer = new PublicKey(owner);
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  checkShareTx(tx, { owner, mint: rec.mintX, keeper: rec.keeper, pct });
  const sim = await conn.simulateTransaction(tx);
  if (sim.value.err) throw new HttpError(409, "pump.fun refused this in a test run, so nothing was built. Your coin may not allow fee sharing.");
  return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), keeper: rec.keeper };
});
export const config = { path: "/api/grad" };
