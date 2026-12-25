// Evolving Lock (keeper-src/elock.mjs): the chain side. The keeper's own RPC (settings "rpc"), the pinned Meteora SDK
// to read the lock's positions bin by bin, and netlify/lib/lock.mjs to build the reshape. Loaded only when settings turn
// the lock on. Reads, builds and simulates only: nothing here signs or sends.
import "../netlify/lib/shim.mjs";
import { ComputeBudgetProgram, Connection, PublicKey, Transaction } from "@solana/web3.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { LOCK_PROGRAMS, readLock, reshapeIx } from "../netlify/lib/lock.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg;
// a wide coin add alone can take ~700k units in DLMM (review B3); the simulation before sending catches anything over
export const CU_LIMIT = 1_400_000, CU_PRICE = 20_000;

export function elockChain({ rpc, o, me }) {
  const conn = new Connection(rpc, "confirmed");
  const program = new PublicKey(o.program || LOCK_PROGRAMS["mainnet-beta"] || PublicKey.default);
  let lock = null, dlmm = null, cluster = o.program ? "devnet" : "mainnet-beta";
  return {
    async read() {
      lock = await readLock(conn, program, o.address);
      dlmm = dlmm || await DLMM.create(conn, lock.lbPair, { cluster });
      await dlmm.refetchStates();
      const { userPositions } = await dlmm.getPositionsByUserAndLbPair(lock.address);
      const now = Date.now() / 1000;
      return {
        program: program.toBase58(), active: dlmm.lbPair.activeId, binStep: dlmm.lbPair.binStep, anchor: lock.anchorBin,
        lockKeeper: lock.keeper.equals(PublicKey.default) ? null : lock.keeper.toBase58(), lockDev: lock.dev.toBase58(),
        sealed: lock.sealed, unlocked: !lock.permanent && now >= lock.unlockAt,
        positions: userPositions.map((p) => ({
          key: p.publicKey.toBase58(), lo: p.positionData.lowerBinId, hi: p.positionData.upperBinId,
          bins: p.positionData.positionBinData.map((b) => ({ binId: b.binId, x: BigInt(b.positionXAmount), y: BigInt(b.positionYAmount) })),
        })),
      };
    },
    async build(plan) {
      const ix = reshapeIx({
        b: lock, pair: dlmm.lbPair, operator: new PublicKey(me), activeId: dlmm.lbPair.activeId,
        removes: plan.removes, adds: plan.adds, bitmapExt: dlmm.binArrayBitmapExtension?.publicKey ?? null,
        tokenXProgram: dlmm.tokenX.owner, tokenYProgram: dlmm.tokenY.owner,
      });
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: new PublicKey(me), recentBlockhash: blockhash, lastValidBlockHeight });
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CU_PRICE }), ix);
      return tx;
    },
    async simulate(tx) {
      const r = await conn.simulateTransaction(tx);
      return r.value.err ? JSON.stringify(r.value.err) + " " + (r.value.logs || []).filter((l) => /Error|failed/.test(l)).slice(-2).join(" ") : null;
    },
  };
}
