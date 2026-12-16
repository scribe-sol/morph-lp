// Wallet-only positions (opt-in: pdaPositions: true on /api/build and /api/rebalance).
//
// Meteora's initialize_position / initialize_position2 need the new position account to sign, so every deposit or
// re-morph had a second signer (a fresh position key) next to the wallet, and Phantom flags such transactions as
// "could be malicious". initialize_position_pda opens the position at a program address instead:
//   seeds ["position", lb_pair, base, lower_bin_id (i32 LE), width (i32 LE)]
// With base = owner = payer = the user's wallet, the wallet is the ONLY signer.
//
// Keepers and hosted keepers never take this path: their guards (keeper-src/txguard.mjs, guardian-src/policy.mjs)
// stay as they are, and nothing here runs unless the caller asks for it.
import "./shim.mjs";
import { PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import dlmmPkg from "./dlmm-sdk.cjs";

const byName = (n) => dlmmPkg.IDL.instructions.find((i) => i.name === n);
export const INIT_POSITION_PDA = Buffer.from(byName("initialize_position_pda").discriminator); // 2e527d92558de499
export const INIT_POSITION = Buffer.from(byName("initialize_position").discriminator); // dbc0ea47bebf6650
// The widest position any initialize_position* instruction opens (the program's DEFAULT_BIN_PER_POSITION, 70 bins).
// The SDK opens wider ones at 70 and then grows them with increase_position_length; a wider leg uses a position key.
export const PDA_MAX_WIDTH = Number(dlmmPkg.IDL.constants.find((c) => c.name === "DEFAULT_BIN_PER_POSITION")?.value ?? 70);
// How many narrower ranges to try when the exact address is already taken (each shrinks the range by one more bin).
export const NUDGE_TRIES = 3;

const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };

/** The position address initialize_position_pda opens for (pool, base, lowerBinId, width). Same as the SDK's derivePosition. */
export function positionPda(lbPair, base, lowerBinId, width, programId) {
  return PublicKey.findProgramAddressSync([Buffer.from("position"), new PublicKey(lbPair).toBuffer(), new PublicKey(base).toBuffer(), i32(lowerBinId), i32(width)], new PublicKey(programId))[0];
}

/** initialize_position_pda with base = owner = payer = `user`: the user's wallet is the only signer. */
export function initPositionPdaIx({ programId, lbPair, user, lowerBinId, width }) {
  const program = new PublicKey(programId), pair = new PublicKey(lbPair), me = new PublicKey(user);
  const position = positionPda(pair, me, lowerBinId, width, program);
  const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], program);
  return new TransactionInstruction({
    programId: program,
    keys: [
      { pubkey: me, isSigner: true, isWritable: true }, // payer
      { pubkey: me, isSigner: true, isWritable: false }, // base
      { pubkey: position, isSigner: false, isWritable: true }, // position (PDA)
      { pubkey: pair, isSigner: false, isWritable: false }, // lb_pair
      { pubkey: me, isSigner: true, isWritable: false }, // owner
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: eventAuthority, isSigner: false, isWritable: false },
      { pubkey: program, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([INIT_POSITION_PDA, i32(lowerBinId), i32(width)]),
  });
}

/**
 * Ranges to try for one leg, best first: the leg itself, then one bin narrower (same lower bin, then lower + 1),
 * then two bins narrower, and so on. A range must still reach the active bin on the side the leg's tokens need
 * (coin sits at or above price, SOL at or below), so a nudge never strands a leg's deposit.
 */
export function pdaCandidates({ lo, hi, activeId, needX, needY, tries = NUDGE_TRIES }) {
  const out = [], width = hi - lo + 1;
  for (let k = 0; k <= tries; k++) {
    const w = width - k;
    if (w < 1) break;
    for (let j = 0; j <= k; j++) {
      const a = lo + j, b = a + w - 1;
      if (needX && b < activeId) continue;
      if (needY && a > activeId) continue;
      out.push({ lo: a, hi: b, width: w });
    }
  }
  return out;
}

/**
 * Pick a free program address for each leg, or null where the leg must use a position key instead
 * (wider than PDA_MAX_WIDTH, or no free address among the nudges, or the existence check couldn't be done).
 * legs: [{ lo, hi, needX, needY }]. Returns [{ position, lo, hi, width } | null], one per leg.
 * Never returns an address whose account exists: every candidate is looked up first (getMultipleAccountsInfo).
 */
export async function pickPdaPositions(conn, { lbPair, owner, programId, activeId, legs, tries = NUDGE_TRIES }) {
  const cands = legs.map((l) => (l.hi - l.lo + 1 > PDA_MAX_WIDTH ? [] : pdaCandidates({ ...l, activeId, tries })
    .map((c) => ({ ...c, position: positionPda(lbPair, owner, c.lo, c.width, programId) }))));
  const all = cands.flat();
  const taken = new Set();
  try {
    for (let i = 0; i < all.length; i += 100) {
      const part = all.slice(i, i + 100);
      const infos = await conn.getMultipleAccountsInfo(part.map((c) => c.position), "confirmed");
      if (!Array.isArray(infos) || infos.length !== part.length) throw new Error("bad account lookup");
      infos.forEach((a, k) => { if (a) taken.add(part[k].position.toBase58()); });
    }
  } catch { return legs.map(() => null); } // can't tell what exists: every leg uses a position key
  const used = new Set();
  return cands.map((list) => {
    const c = list.find((x) => !taken.has(x.position.toBase58()) && !used.has(x.position.toBase58()));
    if (!c) return null;
    used.add(c.position.toBase58());
    return c;
  });
}

/**
 * The open transaction for one PDA leg: the SDK's own initialize-and-deposit transaction (same bin arrays, token
 * accounts, SOL wrapping and add_liquidity_by_strategy2 as the key path), with its initialize_position swapped for
 * initialize_position_pda. The position then never signs; only `user` does.
 */
export async function openPdaPositionTx(dlmm, { pick, user, totalXAmount, totalYAmount, strategyType, slippage }) {
  const tx = await dlmm.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: pick.position, user, totalXAmount, totalYAmount,
    strategy: { minBinId: pick.lo, maxBinId: pick.hi, strategyType }, slippage,
  });
  const programId = dlmm.program.programId;
  const at = tx.instructions.findIndex((ix) => ix.programId.equals(programId) && Buffer.from(ix.data).subarray(0, 8).equals(INIT_POSITION));
  if (at < 0 || tx.instructions.filter((ix) => ix.programId.equals(programId) && Buffer.from(ix.data).subarray(0, 8).equals(INIT_POSITION)).length !== 1) {
    throw new Error("unexpected deposit transaction from the Meteora SDK (no single initialize_position)");
  }
  const ix = initPositionPdaIx({ programId, lbPair: dlmm.pubkey, user, lowerBinId: pick.lo, width: pick.width });
  if (!ix.keys[2].pubkey.equals(pick.position)) throw new Error("position address mismatch");
  tx.instructions[at] = ix;
  return tx;
}

/** Signers a transaction needs, from its compiled message (fee payer first). */
export function requiredSigners(tx) {
  const m = tx.compileMessage();
  return m.accountKeys.slice(0, m.header.numRequiredSignatures).map((k) => k.toBase58());
}

/** simulate: true (testing only): test-run every transaction without signatures, as a wallet would. */
export async function simulateAll(conn, txs) {
  const out = [];
  for (const tx of txs) {
    try {
      const r = await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, replaceRecentBlockhash: true });
      const logs = r.value.logs ?? [];
      out.push({ err: r.value.err ?? null, unitsConsumed: r.value.unitsConsumed ?? null, logs: logs.slice(-15), signers: requiredSigners(tx) });
    } catch (e) {
      out.push({ err: String(e?.message ?? e), unitsConsumed: null, logs: [], signers: requiredSigners(tx) });
    }
  }
  return out;
}
