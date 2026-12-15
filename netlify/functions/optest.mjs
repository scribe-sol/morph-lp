// TEMPORARY research endpoint (to be removed): can a DLMM position "operator" pull a position's funds into its own wallet?
// Simulation only: nothing is signed or sent, no funds move. A throwaway key plays the operator.
//   A: owner sets operator = T, then T removes liquidity into T's own token accounts
//   B: same, but into the OWNER's token accounts
// GET /api/optest?k=morph-op-2026
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import BN from "bn.js";
import { connection, handle, HttpError, loadPool } from "../lib/dlmm.mjs";
import { positionsOf } from "../lib/rebalance.mjs";

const DEV = new PublicKey("DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX");
const POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG";

async function sim(conn, ixs, payer) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = payer; tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  let size = null; try { size = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length; } catch (e) { size = String(e.message); }
  const r = await conn.simulateTransaction(tx, undefined, false).catch((e) => ({ value: { err: String(e.message), logs: [] } }));
  const v = r.value || {};
  return { size, err: v.err ?? null, logs: (v.logs || []).filter((l) => /Error|error|failed|AnchorError|constraint|Instruction: |success/i.test(l)).slice(-14) };
}

export default handle(async (req) => {
  if (new URL(req.url).searchParams.get("k") !== "morph-op-2026") throw new HttpError(404, "not found");
  const conn = await connection();
  const { dlmm } = await loadPool(POOL);
  const { positions } = await positionsOf(dlmm, DEV);
  const p = positions.find((x) => Number(x.positionData.totalXAmount) > 0 || Number(x.positionData.totalYAmount) > 0) || positions[0];
  if (!p) throw new HttpError(404, "no dev position to test against");
  const T = Keypair.generate().publicKey;
  const setOp = await dlmm.program.methods.updatePositionOperator(T).accountsPartial({ position: p.publicKey, owner: DEV }).instruction();
  const mx = dlmm.tokenX.publicKey, my = dlmm.tokenY.publicKey;
  const px = dlmm.tokenX.owner, py = dlmm.tokenY.owner; // token programs
  const ataT = [getAssociatedTokenAddressSync(mx, T, true, px), getAssociatedTokenAddressSync(my, T, true, py)];
  const ataO = [getAssociatedTokenAddressSync(mx, DEV, true, px), getAssociatedTokenAddressSync(my, DEV, true, py)];
  const mkAta = [createAssociatedTokenAccountIdempotentInstruction(DEV, ataT[0], T, mx, px), createAssociatedTokenAccountIdempotentInstruction(DEV, ataT[1], T, my, py)];
  const mkAtaO = [createAssociatedTokenAccountIdempotentInstruction(DEV, ataO[0], DEV, mx, px), createAssociatedTokenAccountIdempotentInstruction(DEV, ataO[1], DEV, my, py)];
  const d = p.positionData;
  const built = await dlmm.removeLiquidity({ user: T, position: p.publicKey, fromBinId: d.lowerBinId, toBinId: d.upperBinId, bps: new BN(10000), shouldClaimAndClose: false });
  const rmTx = [built].flat()[0];
  // keep only the DLMM program's instructions (drop compute budget / ATA setup the SDK may add for T)
  const rm = rmTx.instructions.filter((ix) => ix.programId.equals(dlmm.program.programId));
  // the SDK fills user_token_x/y with the OWNER's accounts; A swaps them for T's own accounts
  const swap = (from, to) => rm.map((ix) => ({ ...ix, keys: ix.keys.map((k) => k.pubkey.equals(from[0]) ? { ...k, pubkey: to[0] } : k.pubkey.equals(from[1]) ? { ...k, pubkey: to[1] } : k) }));
  const toT = swap(ataO, ataT);
  const toOwner = swap(ataT, ataO);
  // control: the same removal with no operator set (T is a stranger) should fail
  const [A, B, C] = await Promise.all([
    sim(conn, [...mkAta, setOp, ...toT], DEV),
    sim(conn, [...mkAtaO, setOp, ...toOwner], DEV),
    sim(conn, [...mkAtaO, ...toOwner], DEV),
  ]);
  return { position: p.publicKey.toBase58(), operator: T.toBase58(), rmInstructions: rm.length,
    dbg: { ataT: ataT.map(String), ataO: ataO.map(String), px: String(px), py: String(py), mx: String(mx), my: String(my), keys: rm[0] ? rm[0].keys.map((k) => String(k.pubkey).slice(0, 8) + (k.isSigner ? "*" : "") + (k.isWritable ? "w" : "")) : [] },
    A_operator_to_own_wallet: A, B_operator_to_owner_wallet: B, C_stranger_no_operator: C };
});

export const config = { path: "/api/optest" };
