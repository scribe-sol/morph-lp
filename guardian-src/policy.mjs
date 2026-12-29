// The Turnkey policy for a hosted keeper wallet: the one thing that decides what Morph's server may sign with it.
//
// Each hosted keeper wallet lives in its own Turnkey sub-organization. The user (their Phantom key) is the only root
// user. Morph Guardian is a second user with no root power: it can sign a transaction only if this policy allows it, and
// Turnkey checks that inside its secure enclave, so a hacked Morph server still can't get past it.
//
// What it allows, and nothing else:
//   - Meteora DLMM: open positions owned by the keeper wallet in the user's own pool, add liquidity only to a position
//     opened in the same transaction, take liquidity and fees out only into the keeper wallet's own token accounts,
//     close positions with the rent back to the keeper wallet. No swaps, no handing a position to anyone.
//   - SOL moving only into the keeper wallet's own wrapped-SOL account, or out to the user's own Phantom wallet.
//   - The coin moving only to the user's own Phantom wallet.
//   - Token accounts: wrap/unwrap SOL, close accounts back into the keeper wallet; nothing that changes who controls one.
//   - Creating token accounts only for the keeper wallet or the user's Phantom wallet.
//   - The compute budget (priority fee) instructions, only at the listed limits and fees.
//   - Only for a wallet made with limitOrders: true (the Sniper, beta; off by default, and then the policy text is
//     exactly what it was before): Meteora limit orders in the user's own pool, owned, paid and sent by the keeper
//     wallet, paid from and cancelled back into its own token accounts, closed with the rent back to it.
//   - Only for a wallet made with dlmmPro: true and its owner's DLMM Pro pool (DLMM Pro, beta; off by default, and then
//     the policy text is exactly what it was before): Meteora DLMM Pro positions in that one pool, owned and paid for by
//     the keeper wallet, liquidity added only to a position opened in the same transaction (the same rule as DLMM),
//     fees and withdrawals only into the keeper wallet's own coin and wrapped-SOL accounts, slots and positions closed
//     with the rent back to it. No expand_position (an open must fit in one transaction), no swaps, no delegates.
//   - Only for a wallet made with routerPools (the Multi-pool Router; none by default, and then the policy text is
//     exactly what it was before): the same Meteora DLMM moves, by the same rules, also in those pools. The list is
//     fixed when the wallet is made (the owner is the only root user, so nobody can add a pool later): at most
//     ROUTER_MAX_POOLS pools of this exact pair (same coin and SOL, same order, so the same keeper token accounts),
//     checked on chain by the site and again by the Guardian before the wallet is made. Limit orders stay in the
//     owner's own pool.
//   - Only for a wallet made with a basket (One Deposit, phase 21; the policy of every other wallet doesn't change): the same
//     Meteora DLMM moves, by the same rules, in up to MAX_POOLS listed pools of several coins, each against SOL. Tokens move
//     only between a listed pool and the keeper's own account of that pool's coin, coins go out only to the owner's own
//     accounts of the listed coins. Fixed when the wallet is made; no limit orders, no DLMM Pro, no new bin arrays (their rent
//     never comes back, and One Deposit only opens where the pool has them).
// Address lookup tables are refused (their addresses can't be checked).
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ROUTER_MAX_POOLS } from "../netlify/lib/hosted.mjs";
import { MAX_POOLS } from "../netlify/lib/onedeposit.mjs";

export const P = {
  DLMM: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
  SYSTEM: "11111111111111111111111111111111",
  TOKEN: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  TOKEN22: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  ATA: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  BUDGET: "ComputeBudget111111111111111111111111111111",
};
export const SOL_MINT = "So11111111111111111111111111111111111111112";

// The only compute-budget values allowed (same lists as netlify/lib/dlmm.mjs CU_LIMITS / CU_PRICES, which snapCompute
// rounds every Morph transaction onto). Stops a hacked server burning the keeper's SOL on priority fees.
export const CU_LIMITS = [200_000, 300_000, 400_000, 450_000, 600_000, 800_000, 1_000_000, 1_400_000];
export const CU_PRICES = [5_000, 10_000, 25_000, 50_000, 100_000, 200_000, 500_000, 1_000_000];
const le = (n, bytes) => { const b = Buffer.alloc(bytes); bytes === 4 ? b.writeUInt32LE(n) : b.writeBigUInt64LE(BigInt(n)); return b.toString("hex"); };
export const CB_DATA = [...CU_LIMITS.map((u) => "02" + le(u, 4)), ...CU_PRICES.map((p) => "03" + le(p, 8))];

// The Meteora instructions Morph's rebalance and deploy use (checked against real transactions the site builds).
export const DLMM_OK = ["initialize_position", "initialize_bin_array", "add_liquidity_by_strategy2", "remove_liquidity_by_range2", "claim_fee2", "close_position_if_empty", "close_position2"];
const WITH_PAIR = ["initialize_position", "initialize_bin_array", "add_liquidity_by_strategy2", "remove_liquidity_by_range2", "claim_fee2"];
const MOVES_TOKENS = ["add_liquidity_by_strategy2", "remove_liquidity_by_range2", "claim_fee2"];
const CLOSES = ["close_position_if_empty", "close_position2"];
// Meteora limit orders (keeper-src/sniper.mjs, netlify/lib/sniper-tx.mjs): only in a policy made with limitOrders: true
export const DLMM_LIMIT_ORDERS = ["place_limit_order", "cancel_limit_order", "close_limit_order_if_empty"];
// Meteora DLMM Pro (netlify/lib/dlmmpro.mjs, keeper-src/dlmmprorun.mjs): only in a policy made with dlmmPro: true.
// The named accounts each rule reads are exactly those each instruction has in the pinned SDK's IDL (checked in
// test/guardian-dlmmpro.test.mjs), so no rule ever reads an account an instruction doesn't name.
export const DLMM_PRO = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
export const DLMM_PRO_OK = ["open_position", "add_liquidity_by_weight", "refresh_fees_and_rewards", "claim_fee", "remove_liquidity_by_bps", "remove_position", "close_position"];
export const PRO_ACCOUNTS = {
  open_position: ["pool", "owner", "payer", "position"],
  add_liquidity_by_weight: ["pool", "signer", "user_token_x", "user_token_y", "position"],
  refresh_fees_and_rewards: ["pool", "signer"],
  claim_fee: ["pool", "signer", "user_token_x", "user_token_y"],
  remove_liquidity_by_bps: ["pool", "signer", "user_token_x", "user_token_y"],
  remove_position: ["pool", "signer", "rent_receiver"],
  close_position: ["pool", "owner", "rent_receiver"],
};

// Field names in Turnkey's Solana policy language. Kept in one place: the live tests (test/turnkey-policy.mjs) check them.
export const F = { prog: "program_key", data: "instruction_data_hex", accts: "accounts", key: "account_key", parsed: "parsed_instruction_data" };

const q = (s) => `'${String(s).replace(/[^1-9A-HJ-NP-Za-km-z]/g, "")}'`; // base58 only: nothing can break out of the quotes
const list = (a) => `[${a.map(q).join(", ")}]`;
const names = (a) => `[${a.map((n) => `'${n.replace(/[^a-z0-9_]/g, "")}'`).join(", ")}]`;

/** One Deposit's addresses. basket: [{ pool, mint, program }], coin / SOL pools (coin first); one entry per pool. */
function basketAddresses({ keeper, owner, basket, ...rest }) {
  // a basket is a policy of its own: never mixed with what the other kinds of wallet take
  if (Object.values(rest).some((v) => v != null && v !== false)) throw new Error("a basket wallet takes nothing but its pools");
  for (const k of [keeper, owner]) new PublicKey(k);
  if (keeper === owner) throw new Error("the keeper wallet must be a separate wallet from the owner's");
  if (!Array.isArray(basket) || !basket.length || basket.length > MAX_POOLS) throw new Error(`a basket takes 1 to ${MAX_POOLS} pools`);
  const prog = new Map(), ata = (mint, who, p) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(who), true, new PublicKey(p)).toBase58();
  for (const { pool, mint, program } of basket) {
    new PublicKey(pool); new PublicKey(mint);
    if (mint === SOL_MINT) throw new Error("a basket pool needs a coin");
    if (program !== P.TOKEN && program !== P.TOKEN22) throw new Error("unknown token program for the coin");
    if ((prog.get(mint) ?? program) !== program) throw new Error("one coin, two token programs");
    prog.set(mint, program);
  }
  if (new Set(basket.map((b) => b.pool)).size !== basket.length) throw new Error("a basket pool is listed twice");
  return { keeper, owner, keeperWsol: ata(SOL_MINT, keeper, P.TOKEN),
    basket: [...prog].map(([mint, program]) => ({ mint, program, pools: basket.filter((b) => b.mint === mint).map((b) => b.pool), keeperCoin: ata(mint, keeper, program), ownerCoin: ata(mint, owner, program) })) };
}

/** Every address the policy names, worked out from the inputs. coinProgram: the coin's token program (classic or Token-2022). */
export function addresses({ keeper, owner, pool, mintX, mintY, coinProgram = P.TOKEN, limitOrders = false, dlmmPro = false, proPool = null, routerPools = null, basket = null }) {
  if (basket != null) return basketAddresses({ keeper, owner, basket, pool, mintX, mintY, limitOrders, dlmmPro, proPool, routerPools });
  for (const [k, v] of Object.entries({ keeper, owner, pool, mintX, mintY })) new PublicKey(v); // throws on a bad address
  // Multi-pool Router: the coin's other pools of this pair, fixed at creation (none: the policy every wallet always had)
  const rp = routerPools == null ? [] : routerPools;
  if (!Array.isArray(rp) || rp.length > ROUTER_MAX_POOLS) throw new Error(`the Router takes at most ${ROUTER_MAX_POOLS} other pool${ROUTER_MAX_POOLS > 1 ? "s" : ""}`);
  for (const x of rp) { new PublicKey(x); if (x === pool || x === proPool) throw new Error("a Router pool must be another DLMM pool of this coin"); }
  if (new Set(rp).size !== rp.length) throw new Error("a Router pool is listed twice");
  // DLMM Pro: only with a real true AND the owner's DLMM Pro pool (a separate pool from the DLMM one)
  const pro = dlmmPro === true;
  if (pro) { new PublicKey(proPool); if (proPool === pool) throw new Error("the DLMM Pro pool must be a separate pool"); }
  if (keeper === owner) throw new Error("the keeper wallet must be a separate wallet from the owner's");
  if (coinProgram !== P.TOKEN && coinProgram !== P.TOKEN22) throw new Error("unknown token program for the coin");
  const coin = mintX === SOL_MINT ? mintY : mintX;
  // wrapped SOL is always a classic token; the coin's accounts belong to the coin's own token program
  const progOf = (mint) => new PublicKey(mint === SOL_MINT ? P.TOKEN : coinProgram);
  const ata = (mint, who) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(who), true, progOf(mint)).toBase58();
  return {
    keeper, owner, pool, mintX, mintY, coin, coinProgram,
    keeperX: ata(mintX, keeper), keeperY: ata(mintY, keeper),
    keeperWsol: ata(SOL_MINT, keeper),
    ownerCoin: ata(coin, owner),
    // (only named when on, so a wallet without it gets exactly the policy it always had)
    ...(limitOrders === true ? { limitOrders: true } : {}),
    ...(pro ? { dlmmPro: true, proPool } : {}),
    ...(rp.length ? { routerPools: [...rp] } : {}),
  };
}

/** The policy condition (Turnkey policy language) for one hosted keeper wallet. */
export function condition(a) {
  const { prog, data, accts, key, parsed } = F;
  const ix = "solana.tx.instructions";
  const dl = `${ix}.filter(i, i.${prog} == ${q(P.DLMM)})`;
  const nm = (v) => `${v}.${parsed}.instruction_name`;
  const na = (v, n) => `${v}.${parsed}.named_accounts['${n}']`;
  const bk = a.basket || null; // One Deposit: several coins' pools (basketAddresses)
  const okd = bk ? DLMM_OK.filter((n) => n !== "initialize_bin_array") : DLMM_OK, paired = bk ? WITH_PAIR.filter((n) => n !== "initialize_bin_array") : WITH_PAIR;
  const coinProgs = bk ? bk.map((c) => c.program) : [a.coinProgram];
  const toks = list([...new Set([P.TOKEN, ...coinProgs])]); // token programs: classic, plus Token-2022 for such a coin
  const lo = a.limitOrders === true; // the Sniper's limit orders (beta): off unless the wallet was made with them
  const pro = a.dlmmPro === true && !!a.proPool; // DLMM Pro (beta): off unless the wallet was made with it
  const rp = Array.isArray(a.routerPools) && a.routerPools.length > 0; // Multi-pool Router: off unless made with its pools
  const dp = `${ix}.filter(i, i.${prog} == ${q(DLMM_PRO)})`;
  // the keeper's own coin and wrapped-SOL accounts (a DLMM Pro pool is always coin = X, SOL = Y)
  const kCoin = a.coin === a.mintX ? a.keeperX : a.keeperY;
  const proMust = { pool: a.proPool, owner: a.keeper, payer: a.keeper, signer: a.keeper, rent_receiver: a.keeper, user_token_x: kCoin, user_token_y: a.keeperWsol };
  const parts = [
    `activity.kind == 'SIGN_TRANSACTION'`,
    `wallet_account.address == ${q(a.keeper)}`,
    `solana.tx.address_table_lookups.count() == 0`,
    // only these programs, anywhere in the transaction
    `solana.tx.program_keys.all(p, p in ${list([...new Set([P.DLMM, P.SYSTEM, P.TOKEN, ...coinProgs, P.ATA, P.BUDGET, ...(pro ? [DLMM_PRO] : [])])])})`,
    // SOL: only into the keeper's own wrapped-SOL account, or out to the owner
    `solana.tx.transfers.all(t, t.from == ${q(a.keeper)} && (t.to == ${q(a.keeperWsol)} || t.to == ${q(a.owner)}))`,
    // every System Program instruction is one of those transfers (no assign, allocate, create account...)
    `${ix}.filter(i, i.${prog} == ${q(P.SYSTEM)}).count() == solana.tx.transfers.count()`,
    // the coin: only out to the owner's own token account
    `solana.tx.spl_transfers.all(s, s.owner == ${q(a.keeper)} && s.to ${bk ? `in ${list(bk.map((c) => c.ownerCoin))}` : `== ${q(a.ownerCoin)}`})`,
    // token accounts: sync wrapped SOL ('11'), close into the keeper ('09'); anything else must be one of the transfers above
    `${ix}.filter(i, i.${prog} in ${toks} && i.${data} == '09').all(i, i.${accts}[1].${key} == ${q(a.keeper)})`,
    `${ix}.filter(i, i.${prog} in ${toks} && i.${data} != '11' && i.${data} != '09').count() == solana.tx.spl_transfers.count()`,
    // new token accounts only for the keeper or the owner
    `${ix}.filter(i, i.${prog} == ${q(P.ATA)}).all(i, (i.${data} == '' || i.${data} == '00' || i.${data} == '01') && i.${accts}[2].${key} in ${list([a.keeper, a.owner])})`,
    // compute budget: only the listed limits and priority fees, at most one of each
    `${ix}.filter(i, i.${prog} == ${q(P.BUDGET)}).all(i, i.${data} in [${CB_DATA.map((h) => `'${h}'`).join(", ")}])`,
    `${ix}.filter(i, i.${prog} == ${q(P.BUDGET)}).count() <= 2`,
    // and never a transaction that is only a priority fee
    `${ix}.filter(i, i.${prog} != ${q(P.BUDGET)}).count() > 0`,
    // Meteora: only these instructions
    `${dl}.all(i, ${nm("i")} in ${names(lo ? [...DLMM_OK, ...DLMM_LIMIT_ORDERS] : okd)})`,
    // ...in the owner's pool (a Router wallet: or one of its fixed Router pools; limit orders still only in the owner's pool)
    ...(bk ? [`${dl}.filter(i, ${nm("i")} in ${names(paired)}).all(i, ${na("i", "lb_pair")} in ${list(bk.flatMap((c) => c.pools))})`] : rp ? [
      `${dl}.filter(i, ${nm("i")} in ${names(WITH_PAIR)}).all(i, ${na("i", "lb_pair")} in ${list([a.pool, ...a.routerPools])})`,
      ...(lo ? [`${dl}.filter(i, ${nm("i")} in ${names(["place_limit_order", "cancel_limit_order"])}).all(i, ${na("i", "lb_pair")} == ${q(a.pool)})`] : []),
    ] : [`${dl}.filter(i, ${nm("i")} in ${names(lo ? [...WITH_PAIR, "place_limit_order", "cancel_limit_order"] : WITH_PAIR)}).all(i, ${na("i", "lb_pair")} == ${q(a.pool)})`]),
    // positions are owned and paid for by the keeper
    `${dl}.filter(i, ${nm("i")} == 'initialize_position').all(i, ${na("i", "owner")} == ${q(a.keeper)} && ${na("i", "payer")} == ${q(a.keeper)})`,
    ...(bk ? [] : [`${dl}.filter(i, ${nm("i")} == 'initialize_bin_array').all(i, ${na("i", "funder")} == ${q(a.keeper)})`,
    // new bin arrays (rent paid by the keeper) only alongside a new position, at most two per transaction
    `${dl}.filter(i, ${nm("i")} == 'initialize_bin_array').count() <= 2`,
    `${dl}.filter(i, ${nm("i")} == 'initialize_bin_array').count() == 0 || ${dl}.filter(i, ${nm("i")} == 'initialize_position').count() > 0`]),
    // tokens only move between the pool and the keeper's own token accounts, signed by the keeper
    // (a basket: the account of that very pool's coin, one line per coin, so no pool is ever paired with another coin's account)
    ...(bk ? [
      `${dl}.filter(i, ${nm("i")} in ${names(MOVES_TOKENS)}).all(i, ${na("i", "sender")} == ${q(a.keeper)} && ${na("i", "user_token_y")} == ${q(a.keeperWsol)} && (${bk.map((c) => `(${na("i", "lb_pair")} in ${list(c.pools)} && ${na("i", "user_token_x")} == ${q(c.keeperCoin)})`).join(" || ")}))`,
    ] : [`${dl}.filter(i, ${nm("i")} in ${names(MOVES_TOKENS)}).all(i, ${na("i", "sender")} == ${q(a.keeper)} && ${na("i", "user_token_x")} == ${q(a.keeperX)} && ${na("i", "user_token_y")} == ${q(a.keeperY)})`]),
    // liquidity goes only into a position this same transaction opens
    `${dl}.filter(i, ${nm("i")} == 'add_liquidity_by_strategy2').all(i, ${ix}.any(j, j.${prog} == ${q(P.DLMM)} && ${nm("j")} == 'initialize_position' && ${na("j", "position")} == ${na("i", "position")}${bk ? ` && ${na("j", "lb_pair")} == ${na("i", "lb_pair")}` : ""}))`,
    // closing a position sends its rent back to the keeper
    `${dl}.filter(i, ${nm("i")} in ${names(CLOSES)}).all(i, ${na("i", "sender")} == ${q(a.keeper)} && ${na("i", "rent_receiver")} == ${q(a.keeper)})`,
    ...(lo ? [
      // limit orders: owned, paid and sent by the keeper, paid from its own token account for this pool's coin or SOL
      `${dl}.filter(i, ${nm("i")} == 'place_limit_order').all(i, ${na("i", "owner")} == ${q(a.keeper)} && ${na("i", "payer")} == ${q(a.keeper)} && ${na("i", "sender")} == ${q(a.keeper)} && ${na("i", "user_token")} in ${list([a.keeperX, a.keeperY])})`,
      // cancelled only by the keeper, back into its own token accounts
      `${dl}.filter(i, ${nm("i")} == 'cancel_limit_order').all(i, ${na("i", "owner")} == ${q(a.keeper)} && ${na("i", "owner_token_x")} == ${q(a.keeperX)} && ${na("i", "owner_token_y")} == ${q(a.keeperY)})`,
      // an empty order closed by the keeper, its rent back to the keeper
      `${dl}.filter(i, ${nm("i")} == 'close_limit_order_if_empty').all(i, ${na("i", "owner")} == ${q(a.keeper)} && ${na("i", "rent_receiver")} == ${q(a.keeper)})`,
    ] : []),
    ...(pro ? [
      // DLMM Pro: only these instructions
      `${dp}.all(i, ${nm("i")} in ${names(DLMM_PRO_OK)})`,
      // ...each in the owner's DLMM Pro pool, owned, paid, signed and paid out to the keeper's own accounts, rent back to it
      ...DLMM_PRO_OK.map((n) => `${dp}.filter(i, ${nm("i")} == '${n}').all(i, ${PRO_ACCOUNTS[n].filter((k) => k !== "position").map((k) => `${na("i", k)} == ${q(proMust[k])}`).join(" && ")})`),
      // liquidity goes only into a DLMM Pro position this same transaction opens
      `${dp}.filter(i, ${nm("i")} == 'add_liquidity_by_weight').all(i, ${ix}.any(j, j.${prog} == ${q(DLMM_PRO)} && ${nm("j")} == 'open_position' && ${na("j", "position")} == ${na("i", "position")}))`,
    ] : []),
  ];
  // every rule in its own brackets: a rule with || inside must never swallow the rules around it
  return parts.map((r) => `(${r})`).join(" && ");
}

/** The full createPolicy parameters. daUserId: Morph Guardian's user id in the sub-organization. */
export function keeperPolicy(inputs, daUserId) {
  const a = addresses(inputs);
  return {
    policyName: a.basket ? "Morph One Deposit: these pools only, money out only to the owner" : "Morph keeper: this pool only, money out only to the owner",
    effect: "EFFECT_ALLOW",
    consensus: `approvers.any(user, user.id == '${String(daUserId).replace(/[^A-Za-z0-9-]/g, "")}')`,
    condition: condition(a),
    notes: a.basket ? `Keeper ${a.keeper} for owner ${a.owner}, One Deposit. Generated by morph-guardian (guardian-src/policy.mjs).` : `Keeper ${a.keeper} for owner ${a.owner} in pool ${a.pool}${a.routerPools ? ` (Router pools: ${a.routerPools.join(", ")})` : ""}. Generated by morph-guardian (guardian-src/policy.mjs).`,
  };
}
