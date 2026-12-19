// Transaction guard: the keeper checks every instruction of a transaction the website built before it signs.
// A compromised or buggy website must not be able to make the keeper sign anything that sends the wallet's
// SOL or coins to someone else, hands its positions to someone else, or burns a fortune in priority fees.
//
// Allowed, and nothing else:
//   compute budget (with the fee capped), the Meteora DLMM instructions a keeper needs (listed below, with every
//   "user token" account required to be this wallet's own, and every signer required to be this wallet),
//   wrapping SOL into this wallet's own wrapped-SOL account, closing that account back to this wallet,
//   creating this wallet's own token accounts, memos, and claiming this wallet's own pump.fun creator fees.
// Operators: a position's operator may only be set to Morph Guardian or to the wallet itself.
import { PublicKey, VersionedTransaction } from "@solana/web3.js";

export const PROGRAMS = {
  CB: "ComputeBudget111111111111111111111111111111",
  DLMM: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
  TOKEN: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  TOKEN22: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  ATA: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  SYSTEM: "11111111111111111111111111111111",
  MEMO: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  MEMO_V1: "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
  PUMP: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  PUMP_AMM: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
};
// pump.fun creator-fee claims (re-morphs can claim the dev's creator fees into the shape)
const PUMP_COLLECT = "1416567bc61cdb84"; // collect_creator_fee: [creator, creator_vault, ...]
const PUMP_AMM_COLLECT = "a039592ab58b2b42"; // collect_coin_creator_fee: [quote_mint, quote_token_program, coin_creator, vault_authority, vault_ata, coin_creator_token_account, ...]
const WSOL = "So11111111111111111111111111111111111111112";
/** Default most a single transaction may pay in priority fee (SOL). */
export const DEFAULT_MAX_PRIORITY_SOL = 0.002;

// DLMM instructions a keeper may sign: discriminator -> account indexes that must be this wallet's own token
// accounts, account indexes that are signers (they must be this wallet), and where the pool (lb_pair) account is:
// it must be one of the keeper's own pools. From Meteora's DLMM IDL. No swaps: a re-morph never swaps, and a swap
// (or liquidity) into a pool someone else controls is how a hacked site could take the wallet's SOL.
export const DLMM_ALLOWED = {
  "b59d59438fb63448": { name: "add_liquidity", user: [3, 4], signers: [11], pair: 1 },
  "e4a24e1c46db7473": { name: "add_liquidity2", user: [3, 4], signers: [9], pair: 1 },
  "0703967f94283dc8": { name: "add_liquidity_by_strategy", user: [3, 4], signers: [11], pair: 1 },
  "03dd95da6f8d76d5": { name: "add_liquidity_by_strategy2", user: [3, 4], signers: [9], pair: 1 },
  "2905eeaf64e106cd": { name: "add_liquidity_by_strategy_one_side", user: [3], signers: [8], pair: 1 },
  "1c8cee63e7a21595": { name: "add_liquidity_by_weight", user: [3, 4], signers: [11], pair: 1 },
  "d13b3f5b6fc899e4": { name: "add_liquidity_by_weight2", user: [3, 4], signers: [9], pair: 1 },
  "5e9b6797465fdca5": { name: "add_liquidity_one_side", user: [3], signers: [8], pair: 1 },
  "a1c26754ab47fa9a": { name: "add_liquidity_one_side_precise", user: [3], signers: [8], pair: 1 },
  "2133a3c975627de7": { name: "add_liquidity_one_side_precise2", user: [3], signers: [6], pair: 1 },
  "a9204f8988e84689": { name: "claim_fee", user: [7, 8], signers: [4], pair: 0 },
  "70bf65ab1c907fbb": { name: "claim_fee2", user: [5, 6], signers: [2], pair: 0 },
  "955fb5f25e5a9ea2": { name: "claim_reward", user: [7], signers: [4], pair: 0 },
  "be037f77b2579db7": { name: "claim_reward2", user: [5], signers: [2], pair: 0 },
  "7b86510031446262": { name: "close_position", user: [], signers: [4], pair: 1, rent: 5 },
  "ae5a2373ba2893e2": { name: "close_position2", user: [], signers: [1], rent: 2 },
  "3b7cd4765b986e9d": { name: "close_position_if_empty", user: [], signers: [1], rent: 2 },
  "505375d3420d2195": { name: "increase_position_length", user: [], signers: [0, 3], pair: 1 },
  "ffd2cc477389e171": { name: "increase_position_length2", user: [], signers: [0, 3], pair: 1 },
  "235613b94ed44bd3": { name: "initialize_bin_array", user: [], signers: [2], pair: 0 },
  "2f9de2b40cf02147": { name: "initialize_bin_array_bitmap_extension", user: [], signers: [2], pair: 0 },
  "2e2729876fb7c840": { name: "initialize_customizable_permissionless_lb_pair", user: [7, 11], signers: [8] },
  "f349817e3313f16b": { name: "initialize_customizable_permissionless_lb_pair2", user: [7, 14], signers: [8] },
  "2d9aedd2dd0fa65c": { name: "initialize_lb_pair", user: [], signers: [8] },
  "493b2478ed536cc6": { name: "initialize_lb_pair2", user: [], signers: [8] },
  "dbc0ea47bebf6650": { name: "initialize_position", user: [], signers: [0, 3], pair: 2 },
  "8f13f291d50f6873": { name: "initialize_position2", user: [], signers: [0, 3], pair: 2 },
  "2e527d92558de499": { name: "initialize_position_pda", user: [], signers: [0, 4], pair: 3 },
  "5c04b0c177b95309": { name: "rebalance_liquidity", user: [3, 4], signers: [9, 10], pair: 1 },
  "0a333d2370691855": { name: "remove_all_liquidity", user: [3, 4], signers: [11], pair: 1 },
  "5055d14818ceb16c": { name: "remove_liquidity", user: [3, 4], signers: [11], pair: 1 },
  "e6d7527ff165e392": { name: "remove_liquidity2", user: [3, 4], signers: [9], pair: 1 },
  "1a526698f04a691a": { name: "remove_liquidity_by_range", user: [3, 4], signers: [11], pair: 1 },
  "cc02c391359191cd": { name: "remove_liquidity_by_range2", user: [3, 4], signers: [9], pair: 1 },
  "cab8678fb4bf74d9": { name: "update_position_operator", user: [], signers: [1] },
};

const ata = (owner, mint, prog) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(prog).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(PROGRAMS.ATA))[0].toBase58();

/** Priority fee a transaction asks for, in lamports (compute-unit price x compute-unit limit). */
export function priorityLamports(ixs) {
  // no unit limit set: the network's default is up to 200,000 units per (non compute-budget) instruction, 1.4M in all,
  // so count that much (counting a flat 200,000 let a transaction with no limit pay several times the cap)
  let price = 0n, limit = null, n = 0;
  for (const ix of ixs) {
    if (ix.programId.toBase58() !== PROGRAMS.CB) { n++; continue; }
    const d = Buffer.from(ix.data);
    if (d[0] === 3) price = d.readBigUInt64LE(1);
    if (d[0] === 2) limit = BigInt(d.readUInt32LE(1));
  }
  if (limit == null) limit = BigInt(Math.min(1_400_000, 200_000 * Math.max(1, n)));
  return Number((price * limit) / 1_000_000n);
}

/**
 * What sending a signed transaction (base64, legacy or versioned) costs the wallet in network fees, in SOL:
 * 5,000 lamports per signature plus the priority fee it asks for. Rent for new accounts isn't counted (it comes back).
 */
export function txCostSol(b64) {
  try {
    const vtx = VersionedTransaction.deserialize(Buffer.from(b64, "base64"));
    const m = vtx.message, keys = m.staticAccountKeys;
    const ixs = m.compiledInstructions.map((ix) => ({ programId: keys[ix.programIdIndex], data: ix.data }));
    return (5000 * m.header.numRequiredSignatures + priorityLamports(ixs)) / 1e9;
  } catch { return 0; }
}

/** The only Meteora pools a keeper may touch (checkTx's pools). Self-run: its pool and the Backstop's pool (made or set).
 * Hosted: its pool and the Router pools its keeper wallet was made with (cfg.hosted.routerPools), nothing else. */
export function guardPools(cfg, state) {
  const ok = (x) => typeof x === "string" && x.length >= 32;
  if (cfg?.hosted) return [cfg.pool, ...(Array.isArray(cfg.hosted.routerPools) ? cfg.hosted.routerPools : [])].filter(ok);
  return [cfg.pool, state?.bpPool, cfg.backstopPool?.pool].filter(ok);
}

/**
 * Returns null if `tx` (a legacy web3.js Transaction) is safe for `me` to sign, or a reason it isn't.
 * opts: { me, guardian?, maxPrioritySol?, pools? (the only Meteora pools this keeper may touch; the keeper always passes them) }
 */
export function checkTx(tx, { me, guardian = null, maxPrioritySol = DEFAULT_MAX_PRIORITY_SOL, pools = null } = {}) {
  me = new PublicKey(me).toBase58();
  guardian = guardian ? new PublicKey(guardian).toBase58() : null;
  if (tx.feePayer?.toBase58() !== me) return "not paid by this wallet";
  const keys = new Set();
  for (const ix of tx.instructions) for (const k of ix.keys) keys.add(k.pubkey.toBase58());
  // this wallet's own token accounts: its associated accounts for every mint the transaction mentions
  const mine = new Set([me]);
  for (const k of keys) { mine.add(ata(me, k, PROGRAMS.TOKEN)); mine.add(ata(me, k, PROGRAMS.TOKEN22)); }
  const myWsol = ata(me, WSOL, PROGRAMS.TOKEN);
  const fee = priorityLamports(tx.instructions);
  if (fee > maxPrioritySol * 1e9) return `priority fee ${(fee / 1e9).toFixed(6)} SOL is above the ${maxPrioritySol} SOL limit`;
  for (const [i, ix] of tx.instructions.entries()) {
    const pid = ix.programId.toBase58(), d = Buffer.from(ix.data), k = ix.keys.map((x) => x.pubkey.toBase58());
    const where = `instruction ${i + 1}`;
    if (pid === PROGRAMS.CB) { if (![2, 3].includes(d[0])) return `${where}: unexpected compute-budget instruction`; continue; }
    if (pid === PROGRAMS.MEMO || pid === PROGRAMS.MEMO_V1) continue;
    if (pid === PROGRAMS.SYSTEM) {
      // only SOL into this wallet's own wrapped-SOL account
      if (d.readUInt32LE(0) !== 2 || k[0] !== me || k[1] !== myWsol) return `${where}: SOL transfer to someone else`;
      continue;
    }
    if (pid === PROGRAMS.TOKEN || pid === PROGRAMS.TOKEN22) {
      if (d[0] === 17) continue; // SyncNative
      if (d[0] === 9 && k[1] === me && k[2] === me && mine.has(k[0])) continue; // CloseAccount of own account, back to this wallet
      return `${where}: token instruction ${d[0]} is not allowed (transfers, approvals and authority changes are refused)`;
    }
    if (pid === PROGRAMS.ATA) {
      // create (idempotent) an associated account owned by this wallet, paid by this wallet
      if (!(d.length === 0 || d[0] === 0 || d[0] === 1) || k[0] !== me || k[2] !== me) return `${where}: token account for someone else`;
      continue;
    }
    if (pid === PROGRAMS.DLMM) {
      const rule = DLMM_ALLOWED[d.subarray(0, 8).toString("hex")];
      if (!rule) return `${where}: Meteora instruction not allowed for the keeper`;
      for (const u of rule.user) if (k[u] && !mine.has(k[u])) return `${where} (${rule.name}): tokens would go to an account that isn't this wallet's`;
      for (const s of rule.signers) if (k[s] && k[s] !== me) return `${where} (${rule.name}): signed for someone other than this wallet`;
      if (rule.rent != null && k[rule.rent] !== me) return `${where} (${rule.name}): the position's rent would go to another wallet`;
      if (pools && rule.pair != null && !pools.includes(k[rule.pair])) return `${where} (${rule.name}): a Meteora pool that isn't this keeper's (${String(k[rule.pair]).slice(0, 6)}…)`;
      if (rule.name === "update_position_operator") {
        const op = new PublicKey(d.subarray(8, 40)).toBase58();
        if (op !== me && op !== guardian) return `${where}: would hand the position to an unknown operator`;
      }
      continue;
    }
    if (pid === PROGRAMS.PUMP) {
      if (d.subarray(0, 8).toString("hex") !== PUMP_COLLECT || k[0] !== me) return `${where}: pump.fun instruction other than claiming this wallet's creator fees`;
      continue;
    }
    if (pid === PROGRAMS.PUMP_AMM) {
      if (d.subarray(0, 8).toString("hex") !== PUMP_AMM_COLLECT || k[2] !== me || !mine.has(k[5])) return `${where}: PumpSwap instruction other than claiming this wallet's creator fees into its own account`;
      continue;
    }
    return `${where}: program ${pid} is not allowed`;
  }
  return null;
}
