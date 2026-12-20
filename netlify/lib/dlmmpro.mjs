// Morph on Meteora DLMM Pro: unsigned transactions to open a multi-range position from a compiled shape
// (dlmmpro-shape.mjs), read a position back, and empty and close one. Nothing here signs or sends anything.
// Used by the keeper (keeper-src/dlmmprorun.mjs) and, with oneTx, by hosted keepers.
//
// Built on @meteora-ag/dlmm-pro-sdk 0.2.0 (program dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n). Instruction names come
// from the SDK's IDL and its docs.md: open_position, expand_position, add_liquidity_by_weight, claim_fee (with
// refresh_fees_and_rewards), remove_liquidity_by_bps, remove_position, close_position.
//
// Why several transactions: every instruction that touches ranges lists the tick arrays of the ranges' ends, and 45
// ranges on a fine tick spacing can touch more tick arrays than one transaction (1232 bytes, no lookup table) can
// name. So ranges are opened in pieces (open_position, then expand_position, which appends slots in order) and
// funded in pieces (add_liquidity_by_weight, by slot bitmap), all with one shared multiplier so the shape holds.
// Pieces that fit together are packed into one transaction.
//
// oneTx (hosted keepers): the whole open (open_position with every range, and one add_liquidity_by_weight funding
// every slot) in ONE transaction, because a hosted keeper's Turnkey policy only lets liquidity into a position opened
// in the same transaction. A shape that can't fit is refused with a plain reason (err.code "ONE_TX"); nothing is split.
import "./shim.mjs";
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, getAssociatedTokenAddressSync, unpackAccount,
} from "@solana/spl-token";
import BN from "bn.js";
import sdkPkg from "./dlmmpro-sdk.cjs";
import { oneComputeBudget, snapCompute, snapLimitUp, CU_LIMITS } from "./dlmm.mjs";
import { validateRanges, sideOfRange, MAX_RANGES } from "./dlmmpro-shape.mjs";

const sdk = sdkPkg.default && sdkPkg.DlmmProClient === undefined ? sdkPkg.default : sdkPkg;
export const DLMM_PRO_PROGRAM_ID = sdk.DLMM_PRO_PROGRAM_ID;
export const TX_MAX_BYTES = 1232;
const MAX_CU = CU_LIMITS[CU_LIMITS.length - 1];
// Rough compute guesses per piece, until simulation on devnet gives real numbers. The limit of a packed transaction
// is their sum, snapped up to a listed value (dlmm.mjs CU_LIMITS); a piece never shares a transaction past 1.4M.
export const CU_GUESS = { open: 250_000, expand: 200_000, deposit: 350_000, claim: 250_000, withdraw: 350_000, remove: 120_000, close: 120_000 };
const PLACEHOLDER_BLOCKHASH = new PublicKey(new Uint8Array(32).fill(7)).toBase58(); // for measuring only

export const proClient = (conn, commitment = "confirmed") => new sdk.DlmmProClient(conn, commitment);

const toBN = (v, name) => {
  if (BN.isBN(v)) return v;
  if (typeof v === "bigint" || (typeof v === "string" && /^\d+$/.test(v)) || (Number.isSafeInteger(v) && v >= 0)) return new BN(v.toString());
  throw new Error(`${name} must be a whole number of atomic units`);
};
const pk = (v, name) => {
  try { return v instanceof PublicKey ? v : new PublicKey(v); } catch { throw new Error(`invalid ${name}`); }
};
const tr = (r) => ({ tickLowerId: r.tickLowerId, tickUpperId: r.tickUpperId });

// One build reads the same few accounts many times (every SDK builder refetches the pool and the token accounts,
// and splitToFit rebuilds pieces): answer repeats from memory, so a 45-slot build stays a few RPC round trips.
function cachedClient(client) {
  const memo = new Map();
  const once = (k, f) => { if (!memo.has(k)) memo.set(k, f().catch((e) => { memo.delete(k); throw e; })); return memo.get(k); };
  const conn = new Proxy(client.connection, {
    get(t, prop) {
      if (prop === "getAccountInfo") return (key, c) => once(`a:${key.toBase58()}`, () => t.getAccountInfo(key, c));
      if (prop === "getMultipleAccountsInfo") return (keys, c) => once(`m:${keys.map((k) => k.toBase58()).join(",")}`, () => t.getMultipleAccountsInfo(keys, c));
      const v = t[prop];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return new sdk.DlmmProClient(conn, client.commitment);
}

/** The pool as the builders need it. */
export async function loadProPool(client, pool) {
  const { pool: st, extensions } = await client.state.fetchPoolWithExtensions(pool);
  return {
    address: pool, tickSpacing: st.tickSpacing, tickCurrentId: st.tickCurrentId, sqrtPrice: st.sqrtPrice,
    tokenXMint: st.tokenXMint, tokenYMint: st.tokenYMint, tokenXFlag: st.tokenXFlag, tokenYFlag: st.tokenYFlag,
    withReward: sdk.isSupportExtension(extensions.extensions, 0 /* LiquidityMining */),
    isBitmapExtensionInitialized: st.isBitmapExtensionInitialized,
  };
}

/**
 * Why a wallet can't open (add liquidity) in this DLMM Pro pool, or null. data: the pool account's raw data;
 * who: the wallet that would add (null for a keeper wallet not made yet). Mirrors the program's gate, which fails with
 * InvalidActivationAccess (6040) and which the SDK copies for swaps (validatePoolCanSwap): adding is refused when the
 * pool's status bit AddLiquidity is set (switched off), or when the pool has the ActivationAccess extension, the wallet
 * isn't its whitelisted_add_liquidity, and an activation slot says not yet (BondingCurve: until the launch target is
 * reached; TimeBased: before its add-liquidity point). The SDK doesn't export its activation handlers, so the two
 * rules are read here from the same bytes (src/activation/*).
 * notes: an array for an enroll; a pool that only isn't open YET (launch target not reached, add point ahead) is then
 * no refusal, and a note saying so is pushed instead. A clock read that fails throws its error marked clock: true.
 */
export async function proOpenRefusal(client, data, who = null, notes = null) {
  const pick = "Pick another DLMM Pro pool for this coin.";
  const soon = (when) => `That DLMM Pro pool isn't open for new liquidity yet (opens ${when}); your keeper can open there once it is.`;
  const st = client.program.coder.accounts.decode("pool", data);
  if (st.poolStatus & (1 << sdk.PoolStatus.AddLiquidity)) return `That DLMM Pro pool has adding liquidity switched off, so your keeper can't open there. ${pick}`;
  if (!sdk.isSupportExtension(st.extensions, sdk.PoolExtension.ActivationAccess)) return null;
  const { activation } = sdk.decodePoolExtensionsFromData(data);
  if (who && activation.whitelistedAddLiquidity.equals(pk(who, "wallet"))) return null;
  for (const a of activation.activations) {
    const d = Buffer.from(a.data);
    if (a.activationMode === sdk.ActivationMode.Open) continue;
    if (a.activationMode === sdk.ActivationMode.BondingCurve && d[0] === 1) continue; // isReachTarget
    if (a.activationMode === sdk.ActivationMode.BondingCurve && notes) { notes.push(soon("once its launch target is reached")); continue; }
    if (a.activationMode === sdk.ActivationMode.BondingCurve) return `That DLMM Pro pool only lets its creator add liquidity until its launch target is reached, so your keeper can't open there. ${pick}`;
    if (a.activationMode !== sdk.ActivationMode.TimeBased) return `That DLMM Pro pool limits who can add liquidity, so your keeper can't open there. ${pick}`;
    const at = d.readUIntLE(5, 5); // addLiquidityPoint (40 bits)
    const clock = await sdk.readClock(client.connection).catch((e) => { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { clock: true }); });
    const bySlot = st.activationType === sdk.ActivationType.Slot;
    if ((bySlot ? clock.slot : clock.timestamp).gte(new BN(at))) continue;
    const date = new Date(at * 1000).toISOString().slice(0, 16).replace("T", " ");
    if (notes) { notes.push(soon(bySlot ? `at slot ${at}` : `${date} UTC`)); continue; }
    const when = bySlot ? "" : ` (it opens ${date} UTC)`;
    return `That DLMM Pro pool isn't open for new liquidity yet${when}, so your keeper can't open there. ${pick}`;
  }
  return null;
}

// ---------- self-contained pieces ----------

// The SDK adds "create my token account" only when it is missing at build time, and closes the wrapped-SOL account
// after each piece. With several pieces that breaks: piece 1 closes the account piece 2 expects. So every piece that
// moves tokens gets the same frame: idempotent creates for the owner's X and Y accounts first, the SDK's own
// instructions (minus its creates and closes for those accounts) in the middle, one wrapped-SOL close last.
export function framePiece(ixs, owner, p) {
  const progX = sdk.getTokenProgram(p.tokenXFlag), progY = sdk.getTokenProgram(p.tokenYFlag);
  const ataX = getAssociatedTokenAddressSync(p.tokenXMint, owner, true, progX), ataY = getAssociatedTokenAddressSync(p.tokenYMint, owner, true, progY);
  const mine = new Set([ataX.toBase58(), ataY.toBase58()]);
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, owner, true, TOKEN_PROGRAM_ID);
  const native = p.tokenXMint.equals(NATIVE_MINT) || p.tokenYMint.equals(NATIVE_MINT);
  const isCreateMine = (ix) => ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) && mine.has(ix.keys[1]?.pubkey.toBase58());
  // spl-token CloseAccount is instruction 9: [account, destination, owner]
  const isCloseWsol = (ix) => ix.programId.equals(TOKEN_PROGRAM_ID) && ix.data.length === 1 && ix.data[0] === 9 && ix.keys[0]?.pubkey.equals(wsol);
  const core = ixs.filter((ix) => !isCreateMine(ix) && !isCloseWsol(ix));
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, ataX, owner, p.tokenXMint, progX),
    createAssociatedTokenAccountIdempotentInstruction(owner, ataY, owner, p.tokenYMint, progY),
    ...core,
    ...(native ? [createCloseAccountInstruction(wsol, owner, owner, [], TOKEN_PROGRAM_ID)] : []),
  ];
}

// ---------- packing ----------

function measure(ixs, feePayer, cu, withPrice) {
  const tx = new Transaction();
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: snapLimitUp(cu) }));
  if (withPrice) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }));
  tx.add(...ixs);
  tx.feePayer = feePayer;
  tx.recentBlockhash = PLACEHOLDER_BLOCKHASH;
  try { // wire size: signature count (1 byte below 128), 64 bytes per signature, then the message
    const msg = tx.compileMessage(), n = msg.header.numRequiredSignatures;
    return 1 + 64 * n + msg.serialize().length;
  } catch { return Infinity; }
}
const unitFits = (u, feePayer) => measure(u.ixs, feePayer, u.cu, true) <= TX_MAX_BYTES;

/**
 * Pieces in order -> as few transactions as fit (size and compute), order kept. A piece is
 * { label, ixs, cu, signers: PublicKey[] (besides the fee payer) }. The size check always counts a priority-fee
 * instruction, so one can be added later without breaking the size.
 */
export function packTransactions(units, { feePayer, microLamports = null } = {}) {
  const groups = [];
  let cur = null;
  for (const u of units) {
    if (cur) {
      const ixs = [...cur.ixs, ...u.ixs], cu = cur.cu + u.cu;
      if (cu <= MAX_CU && measure(ixs, feePayer, cu, true) <= TX_MAX_BYTES) {
        cur = { ixs, cu, labels: [...cur.labels, u.label], signers: [...cur.signers, ...u.signers] };
        continue;
      }
      groups.push(cur);
    }
    const size = measure(u.ixs, feePayer, u.cu, true);
    if (size > TX_MAX_BYTES) throw new Error(`${u.label} needs ${size} bytes, more than one transaction holds (${TX_MAX_BYTES})`);
    cur = { ixs: [...u.ixs], cu: u.cu, labels: [u.label], signers: [...u.signers] };
  }
  if (cur) groups.push(cur);
  return groups.map((g) => {
    const tx = new Transaction();
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: snapLimitUp(Math.min(MAX_CU, g.cu)) }));
    if (microLamports) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports }));
    tx.add(...g.ixs);
    oneComputeBudget(tx); // never two limits or two prices (in case an SDK piece brings its own)
    tx.feePayer = feePayer;
    const seen = new Set(), signers = [feePayer, ...g.signers].filter((k) => !seen.has(k.toBase58()) && seen.add(k.toBase58()));
    return { tx, labels: g.labels, signers };
  });
}

/** Build a piece for a list; if it is too big for one transaction, split the list in two and try again (order kept). */
async function splitToFit(list, build, feePayer, offset = 0) {
  const u = await build(list, offset);
  if (unitFits(u, feePayer)) return [u];
  if (list.length === 1) throw new Error(`${u.label} does not fit in one transaction even alone`);
  const mid = Math.ceil(list.length / 2);
  return [...(await splitToFit(list.slice(0, mid), build, feePayer, offset)), ...(await splitToFit(list.slice(mid), build, feePayer, offset + mid))];
}

async function finish(conn, packed) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  for (const p of packed) {
    p.tx.recentBlockhash = blockhash;
    p.tx.lastValidBlockHeight = lastValidBlockHeight;
    snapCompute(p.tx); // onto the listed limits and prices (hosted keepers' policy allows only those)
  }
  return packed;
}

/** base64 of an unsigned transaction, as /api/build returns them. */
export const serializeUnsigned = (tx) => tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");

// Several deposit transactions each wrap SOL and unwrap after (the SDK closes the wrapped-SOL account). If the wallet
// already holds wrapped SOL, the SDK counts it when building every piece, but the first unwrap spends it: later pieces
// would come up short. Refuse that case instead of building transactions that fail.
async function refuseIfWrappedSol(conn, owner, mints, pieces) {
  if (pieces < 2 || !mints.some((m) => m.equals(NATIVE_MINT))) return;
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, owner, true);
  const info = await conn.getAccountInfo(ata, "confirmed");
  if (info && unpackAccount(ata, info).amount > 0n) throw new Error("this wallet holds wrapped SOL; unwrap it first, then build again");
}

// ---------- open ----------

/**
 * Unsigned transactions that open one DLMM Pro position with the compiled ranges and fund it.
 *   client       proClient(conn)
 *   pool, owner  addresses (owner pays and signs everything)
 *   nftMint      the position NFT's address, a fresh keypair made by the caller (in the browser). Its key must sign
 *                the transaction that opens the position; nothing is signed here.
 *   compiled     compileShape() output (or { ranges, tickSpacing, currentTick })
 *   amountX/Y    the most to deposit, atomic units (BN, bigint, or digit string)
 *   options: slippageBps (default 100: the shape is sized on budget / 1.01 and each piece may take up to 1% more than
 *            quoted, so all pieces together never take more than the budget),
 *            maxDriftTicks (default 200, about 2%: refuse if price moved further since compiling),
 *            mintX/mintY (unpacked Token-2022 mints with transfer fees, else null), epoch (bigint, for transfer fees),
 *            microLamports (priority fee per compute unit, default none),
 *            oneTx (default false: open and fund in as few transactions as fit; true: everything in one transaction or
 *            refuse, for hosted keepers)
 * Returns { txs: [{ tx, labels, signers }], position, nftAccount, slots, multiplier, expected: { amountX, amountY } }.
 */
export async function buildOpenPosition({ client: given, pool, owner, nftMint, compiled, amountX, amountY, slippageBps = 100, maxDriftTicks = 200, mintX = null, mintY = null, epoch = 0n, microLamports = null, oneTx = false }) {
  const client = cachedClient(given), conn = client.connection;
  pool = pk(pool, "pool"); owner = pk(owner, "owner"); nftMint = pk(nftMint, "position NFT mint");
  const budX = toBN(amountX, "amountX"), budY = toBN(amountY, "amountY");
  if (budX.isZero() && budY.isZero()) throw new Error("nothing to deposit");
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 1000) throw new Error("slippageBps must be 0..1000");
  const p = await loadProPool(client, pool);
  // buildClosePosition can't close a position on such a pool yet, so none is opened there
  if (p.withReward) throw new Error("pools with liquidity-mining rewards are not supported yet (their positions can't be closed by Morph)");
  const closed = await proOpenRefusal(client, await client.state.getAccountData(pool), owner);
  if (closed) { const e = new Error(closed); e.code = "POOL_ACCESS"; throw e; }
  const ranges = compiled?.ranges;
  validateRanges(ranges, p.tickSpacing);
  if (ranges.some((r) => r.weight === undefined)) throw new Error("ranges need weights (compileShape output)");
  if (compiled.tickSpacing !== undefined && compiled.tickSpacing !== p.tickSpacing) throw new Error(`shape was compiled for tick spacing ${compiled.tickSpacing}, the pool uses ${p.tickSpacing}`);
  if (Number.isInteger(compiled.currentTick) && Math.abs(p.tickCurrentId - compiled.currentTick) > maxDriftTicks) throw new Error("price moved since the shape was compiled; compile it again");
  // a one-sided shape must still be one-sided at today's price (a SOL-only wall must not need the token)
  if (compiled.oneSided === "y" && ranges.some((r) => sideOfRange(r.tickLowerId, r.tickUpperId, p.tickCurrentId) !== "bid")) throw new Error("price moved into a SOL-only shape; compile it again");
  if (compiled.oneSided === "x" && ranges.some((r) => sideOfRange(r.tickLowerId, r.tickUpperId, p.tickCurrentId) !== "ask")) throw new Error("price moved into a token-only shape; compile it again");

  const wRanges = ranges.map((r) => ({ ...tr(r), weight: r.weight }));
  // size the shape on budget / (1 + slippage), so every piece's cap (quote + slippage) still adds up to at most the budget
  const sized = (b) => b.muln(10_000).divn(10_000 + slippageBps);
  const multiplier = sdk.multiplierFromAmounts({
    ranges: wRanges, tickSpacing: p.tickSpacing, currentTickId: p.tickCurrentId, currentSqrtPrice: p.sqrtPrice,
    amountX: sized(budX), amountY: sized(budY), mintX, mintY, epoch,
  });
  if (multiplier.isZero()) throw new Error("deposit too small for this shape");
  const quoted = sdk.amountsFromShape({ ranges: wRanges, currentTickId: p.tickCurrentId, currentSqrtPrice: p.sqrtPrice, multiplier });
  const sum = (xs, k) => xs.reduce((a, x) => a.add(x[k]), new BN(0));

  const position = sdk.derivePosition(nftMint);
  const nftAccount = sdk.findNftAccount(nftMint, owner);
  // floor(quote * (1 + slippage)): never below the quote, and summed over pieces never above the budget
  const capOf = (need, budget) => BN.min(budget, need.muln(10_000 + slippageBps).divn(10_000));
  const summary = (txs) => ({
    txs, position, nftAccount, multiplier: multiplier.toString(),
    slots: wRanges.map((r, i) => ({ index: i, ...r, side: sideOfRange(r.tickLowerId, r.tickUpperId, p.tickCurrentId) })),
    expected: { amountX: sum(quoted, "amountX").toString(), amountY: sum(quoted, "amountY").toString() },
  });
  if (oneTx === true) {
    const { tx: o } = await client.position.openPosition({ pool, owner, payer: owner, nftMint, tickRanges: wRanges.map(tr) });
    const parameters = sdk.encodeAddLiquidityByWeight({
      ranges: wRanges, positionIndexes: wRanges.map((_, i) => i),
      maxAmountX: capOf(sum(quoted, "amountX"), budX), maxAmountY: capOf(sum(quoted, "amountY"), budY), multiplier,
    });
    const { tx: f } = await client.position.addLiquidityByWeight({
      pool, nftMint, owner, signer: owner, tokenXMint: p.tokenXMint, tokenYMint: p.tokenYMint, tickRanges: wRanges.map(tr), parameters,
    });
    const unit = { label: `open and fund slots 0-${wRanges.length - 1}`, ixs: [...o.instructions, ...framePiece(f.instructions, owner, p)], cu: CU_GUESS.open + CU_GUESS.deposit, signers: [nftMint] };
    const size = measure(unit.ixs, owner, unit.cu, true);
    if (unit.cu > MAX_CU || size > TX_MAX_BYTES) {
      const e = new Error(`this shape (${wRanges.length} ranges) needs more than one transaction (${size} of ${TX_MAX_BYTES} bytes); a hosted keeper can only open a DLMM Pro position that is opened and funded in one transaction. Try fewer ranges (dlmmPro.maxRanges).`);
      e.code = "ONE_TX"; e.bytes = size; throw e;
    }
    return summary(await finish(conn, packTransactions([unit], { feePayer: owner, microLamports })));
  }
  const opening = await splitToFit(wRanges, async (slice, offset) => {
    if (offset === 0) {
      const { tx } = await client.position.openPosition({ pool, owner, payer: owner, nftMint, tickRanges: slice.map(tr) });
      return { label: `open slots 0-${slice.length - 1}`, ixs: tx.instructions, cu: CU_GUESS.open, signers: [nftMint] };
    }
    const { tx } = await client.position.expandPosition({ pool, signer: owner, payer: owner, nftMint, owner, tickRanges: slice.map(tr) });
    return { label: `add slots ${offset}-${offset + slice.length - 1}`, ixs: tx.instructions, cu: CU_GUESS.expand, signers: [] };
  }, owner);
  const deposits = await splitToFit(wRanges, async (slice, offset) => {
    const q = quoted.slice(offset, offset + slice.length);
    const parameters = sdk.encodeAddLiquidityByWeight({
      ranges: slice, positionIndexes: slice.map((_, i) => offset + i),
      maxAmountX: capOf(sum(q, "amountX"), budX), maxAmountY: capOf(sum(q, "amountY"), budY), multiplier,
    });
    const { tx } = await client.position.addLiquidityByWeight({
      pool, nftMint, owner, signer: owner, tokenXMint: p.tokenXMint, tokenYMint: p.tokenYMint, tickRanges: slice.map(tr), parameters,
    });
    return { label: `fund slots ${offset}-${offset + slice.length - 1}`, ixs: framePiece(tx.instructions, owner, p), cu: CU_GUESS.deposit, signers: [] };
  }, owner);
  await refuseIfWrappedSol(conn, owner, [p.tokenXMint, p.tokenYMint], deposits.length);

  return summary(await finish(conn, packTransactions([...opening, ...deposits], { feePayer: owner, microLamports })));
}

// ---------- read ----------

/** A position's slots, liquidity and pending fees. Amounts are strings (u128/u64). */
export async function readPosition({ client, nftMint }) {
  nftMint = pk(nftMint, "position NFT mint");
  const position = sdk.derivePosition(nftMint);
  const header = await client.state.fetchPositionArray(position);
  const p = await loadProPool(client, header.pool);
  const { positions } = await client.state.fetchPositionArrayWithPositions(position, { withReward: p.withReward });
  const slots = positions.map((s, index) => ({
    index, tickLowerId: s.tickLowerId, tickUpperId: s.tickUpperId,
    side: sideOfRange(s.tickLowerId, s.tickUpperId, p.tickCurrentId),
    liquidity: sdk.positionTotalLiquidity(s).toString(),
    unlockedLiquidity: s.unlockedLiquidity.toString(),
    lockedLiquidity: s.permanentLockedLiquidity.add(s.vestingLiquidity).toString(),
    feePendingX: s.feePendingX.toString(), feePendingY: s.feePendingY.toString(),
    ...(p.withReward ? { rewardsPending: s.rewards.map((r) => r.pendingAmount.toString()) } : {}),
  }));
  return {
    position, nftMint, pool: header.pool, layoutVersion: header.layoutVersion, tickSpacing: p.tickSpacing,
    currentTick: p.tickCurrentId, withReward: p.withReward, slots, _pool: p,
  };
}

// ---------- close ----------

/**
 * Unsigned transactions that empty a position and close it: per piece, claim fees (which refreshes them) then
 * withdraw 100% in the same transaction, so no fee can land in between; then delete slots 1..n-1 from the top down
 * (remove_position; removing the tail never renumbers the slots still to go); then close_position on slot 0, which
 * burns the NFT and returns the rent to the owner. Only for an owner who asked to close.
 * Refuses positions with locked liquidity, or on pools with liquidity-mining rewards (not handled yet).
 */
export async function buildClosePosition({ client: given, nftMint, owner, slippageBps = 100, microLamports = null }) {
  const client = cachedClient(given), conn = client.connection;
  owner = pk(owner, "owner"); nftMint = pk(nftMint, "position NFT mint");
  const info = await readPosition({ client, nftMint });
  const p = info._pool, pool = info.pool;
  // the owner must hold the position NFT (Token-2022)
  const nftAccount = sdk.findNftAccount(nftMint, owner);
  const nftInfo = await conn.getAccountInfo(nftAccount, "confirmed");
  const held = nftInfo && nftInfo.owner.equals(TOKEN_2022_PROGRAM_ID) ? unpackAccount(nftAccount, nftInfo, TOKEN_2022_PROGRAM_ID) : null;
  if (!held || held.amount !== 1n || !held.owner.equals(owner) || !held.mint.equals(nftMint)) throw new Error("this wallet does not hold the position NFT");
  if (p.withReward) throw new Error("closing positions on pools with liquidity-mining rewards is not supported yet");
  if (info.slots.some((s) => s.lockedLiquidity !== "0")) throw new Error("this position has locked liquidity and cannot be closed");
  const slots = info.slots;
  if (!slots.length || slots.length > MAX_RANGES) throw new Error("unexpected position layout");
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 1000) throw new Error("slippageBps must be 0..1000");
  // per piece: the least it may pay out, from the price when built (rounded down like the program), minus slippage.
  // Guards a withdrawal sandwiched by a price push; a real price move past it makes the piece fail, not lose value.
  const minsOf = (slice) => {
    let x = new BN(0), y = new BN(0);
    for (const s of slice) {
      const a = sdk.getAmountsFromLiquidity({ tickCurrentId: p.tickCurrentId, tickLowerId: s.tickLowerId, tickUpperId: s.tickUpperId, currentSqrtPrice: p.sqrtPrice, liquidity: new BN(s.unlockedLiquidity).neg() });
      x = x.add(a.amountX); y = y.add(a.amountY);
    }
    const cut = (v) => v.muln(10_000 - slippageBps).divn(10_000);
    return { minX: cut(x), minY: cut(y) };
  };
  const base = { pool, nftMint, owner, signer: owner, tokenXMint: p.tokenXMint, tokenYMint: p.tokenYMint };

  const live = slots.filter((s) => s.liquidity !== "0");
  const pendingOnly = slots.filter((s) => s.liquidity === "0" && (s.feePendingX !== "0" || s.feePendingY !== "0"));
  const emptying = live.length ? await splitToFit(live, async (slice) => {
    const bitmap = sdk.liquidityBitmap(slice.map((s) => s.index)), tickRanges = slice.map(tr);
    const claim = await client.position.claimFee({ ...base, bitmap, tickRanges });
    const { minX, minY } = minsOf(slice);
    const out = await client.position.removeLiquidityByBps({
      ...base, tickRanges,
      parameters: { minAmountX: minX, minAmountY: minY, expectedLayoutVersion: info.layoutVersion, bps: 10_000, bitmap },
    });
    const label = `claim and withdraw slots ${slice.map((s) => s.index).join(",")}`;
    return { label, ixs: framePiece([...claim.tx.instructions, ...out.tx.instructions], owner, p), cu: CU_GUESS.claim + CU_GUESS.withdraw, signers: [] };
  }, owner) : [];
  // fees left in an already-empty slot: claim them (the refresh reads that slot's ticks)
  const sweeping = pendingOnly.length ? await splitToFit(pendingOnly, async (slice) => {
    const claim = await client.position.claimFee({ ...base, bitmap: sdk.liquidityBitmap(slice.map((s) => s.index)), tickRanges: slice.map(tr) });
    return { label: `claim slots ${slice.map((s) => s.index).join(",")}`, ixs: framePiece(claim.tx.instructions, owner, p), cu: CU_GUESS.claim, signers: [] };
  }, owner) : [];
  const tail = slots.slice(1);
  const removing = tail.length ? (await splitToFit(tail, async (slice) => {
    const { tx } = await client.position.removePosition({
      pool, signer: owner, nftMint, owner, rentReceiver: owner, tickRanges: slice.map(tr),
      parameters: { expectedLayoutVersion: null, bitmap: sdk.liquidityBitmap(slice.map((s) => s.index)) },
    });
    return { label: `delete slots ${slice[0].index}-${slice[slice.length - 1].index}`, ixs: tx.instructions, cu: CU_GUESS.remove, signers: [] };
  }, owner)).reverse() : []; // highest slots first
  const { tx: closeTx } = await client.position.closePosition({ pool, owner, nftMint, rentReceiver: owner, tickRanges: [tr(slots[0])] });
  const closing = { label: "close position", ixs: closeTx.instructions, cu: CU_GUESS.close, signers: [] };

  const txs = await finish(conn, packTransactions([...emptying, ...sweeping, ...removing, closing], { feePayer: owner, microLamports }));
  return { txs, position: info.position, slots: slots.length };
}
