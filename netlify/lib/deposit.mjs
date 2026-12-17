// The deposit transactions behind POST /api/build: one transaction per leg, each opening a Spot position over that
// leg's bins. Moved here from netlify/functions/build.mjs unchanged, so it can be tested without a live pool.
// pdaPositions: true opens each leg at a program address the wallet alone signs for (see pdapos.mjs); a leg wider
// than PDA_MAX_WIDTH, or one whose address range is all taken, keeps the position-key path below.
import { ComputeBudgetProgram, Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";
import { StrategyType, withPriority, livePriority, capCompute, snapCompute, oneComputeBudget } from "./dlmm.mjs";
import { fitCompute } from "./rebalance.mjs";
import { pickPdaPositions, openPdaPositionTx } from "./pdapos.mjs";
import { xSideBelowMinimum, ySideBelowMinimum, activeBinSlippage } from "./minliq.mjs";

const toUnits = (v, d) => new BN(BigInt(Math.floor(v * 10 ** d)).toString());
const CB = ComputeBudgetProgram.programId;
// test-run a transaction the way a wallet would before showing it (no signatures needed)
async function simulatesCleanly(conn, tx) {
  try {
    const v = new VersionedTransaction(tx.compileMessage());
    const r = await conn.simulateTransaction(v, { sigVerify: false, replaceRecentBlockhash: true });
    return !r.value.err;
  } catch { return false; }
}

/**
 * keys: position addresses made in the browser (one per leg, by leg index), or null (a fresh key signs here).
 * guardian: Morph Guardian's public key when the caller asked for Guardian, else null.
 * Returns { activeBinId, txs (Transaction[]), positions, legIndex, guardianLater, pda (only with pdaPositions) }.
 */
export async function buildDeposit({ conn, dlmm, user, legs, slippage, keys = null, guardian = null, pdaPositions = false }) {
  const active = await dlmm.getActiveBin();
  const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;

  const micro = await livePriority(conn, [dlmm.pubkey]);
  const txs = [], positions = [], legIndex = [], guardianLater = [], pda = [];
  const wantGuardian = !!guardian;
  // a leg entirely above price holds only X; entirely below holds only Y
  // dust too thin for DLMM 0.13.1's per-bin minimum (minliq.mjs) isn't deposited: it would fail the whole open
  const binStep = dlmm.lbPair?.binStep, slipBins = activeBinSlippage(slippage, binStep);
  const ml = (l) => ({ decX, decY, price: active.pricePerToken, lo: active.binId + l.fromOffset, hi: active.binId + l.toOffset, activeId: active.binId, binStep, slipBins });
  const thinX = (l) => xSideBelowMinimum({ amountX: l.amountX, ...ml(l) });
  const thinY = (l) => ySideBelowMinimum({ amountY: l.amountY, ...ml(l) });
  const plan = legs.map((l) => ({ l, amountX: l.toOffset < 0 || thinX(l) ? 0 : l.amountX, amountY: l.fromOffset > 0 || thinY(l) ? 0 : l.amountY }));
  // pdaPositions: pick a free program address per leg up front (one account lookup for all of them)
  let picks = null;
  if (pdaPositions) {
    const open = plan.map((p, i) => ({ p, i })).filter(({ p }) => !(p.amountX === 0 && p.amountY === 0));
    const got = await pickPdaPositions(conn, {
      lbPair: dlmm.pubkey, owner: user, programId: dlmm.program.programId, activeId: active.binId,
      legs: open.map(({ p }) => ({ lo: active.binId + p.l.fromOffset, hi: active.binId + p.l.toOffset, needX: p.amountX > 0, needY: p.amountY > 0 })),
    });
    picks = new Map(open.map(({ i }, k) => [i, got[k]]));
  }
  for (const [i, { l, amountX, amountY }] of plan.entries()) {
    if (amountX === 0 && amountY === 0) continue;
    const pick = picks?.get(i) ?? null;
    let tx, position = null, positionPubKey;
    if (pick) {
      positionPubKey = pick.position;
      tx = await openPdaPositionTx(dlmm, { pick, user, totalXAmount: toUnits(amountX, decX), totalYAmount: toUnits(amountY, decY), strategyType: StrategyType.Spot, slippage });
    } else {
      const given = keys?.[i] ?? null;
      position = given ? null : Keypair.generate();
      positionPubKey = given ?? position.publicKey;
      tx = await dlmm.initializePositionAndAddLiquidityByStrategy({
        positionPubKey,
        user,
        totalXAmount: toUnits(amountX, decX),
        totalYAmount: toUnits(amountY, decY),
        strategy: {
          minBinId: active.binId + l.fromOffset,
          maxBinId: active.binId + l.toOffset,
          strategyType: StrategyType.Spot,
        },
        slippage,
      });
    }
    // Compute limit from a test-run of this exact transaction (+15%). A fixed cap was too low for thin pools, where
    // the deposit also opens new bin arrays: the deposit then ran out of compute and the wallet couldn't simulate it.
    // If the test-run can't be done, the limit stays at 800k (a deposit that fits gets a lower one).
    oneComputeBudget(tx); // never two compute limits or prices in one transaction (the SDK brings its own limit)
    withPriority(tx, micro);
    tx.feePayer = user;
    capCompute(tx, 800_000);
    if (!tx.recentBlockhash) tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
    await fitCompute(conn, tx, 1_400_000);
    if (wantGuardian) {
      // The SDK sizes the compute limit to the deposit alone, so the extra instruction gets its own headroom. Then the
      // whole transaction is test-run here: wallets (Phantom) flag a transaction they can't simulate cleanly as
      // "could be malicious", so a deposit with Guardian must simulate cleanly or Guardian is left out of it.
      const op = await dlmm.program.methods.updatePositionOperator(new PublicKey(guardian)).accountsPartial({ position: positionPubKey, owner: user }).instruction();
      const cu = tx.instructions.find((ix) => ix.programId.equals(CB) && ix.data[0] === 2);
      const units = cu ? cu.data.readUInt32LE(1) : null;
      if (cu) cu.data.writeUInt32LE(Math.min(1_400_000, units + 60_000), 1);
      tx.add(op);
      let ok = true;
      try { tx.serialize({ requireAllSignatures: false, verifySignatures: false }); } catch { ok = false; }
      if (ok) ok = await simulatesCleanly(conn, tx);
      if (!ok) { tx.instructions.pop(); if (cu) cu.data.writeUInt32LE(units, 1); guardianLater.push(positionPubKey.toBase58()); }
    }
    snapCompute(tx); // onto the listed limits and priority fees (hosted keepers' policy allows only those)
    if (position) tx.partialSign(position);
    txs.push(tx);
    positions.push(positionPubKey.toBase58());
    legIndex.push(i);
    pda.push(!!pick);
  }
  return { activeBinId: active.binId, txs, positions, legIndex, guardianLater, ...(pdaPositions ? { pda } : {}) };
}
