// Self-test for hosted keepers: proves on Turnkey itself that the policy lets the keeper do its job and refuses theft.
//
//   node morph-guardian.mjs turnkey-selftest
//
// Makes a throwaway test keeper wallet (its owner is a throwaway key that exists only in this process, so nobody can
// ever use that test wallet), then asks Turnkey to sign real keeper transactions (must be signed) and attacks (must
// all be refused). Nothing is sent: signing alone is the test. Hosted keepers stay off until this passes, and it has to
// pass again whenever the policy changes. Each allowed signature costs one Turnkey signature.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferInstruction, createTransferCheckedInstruction, createCloseAccountInstruction,
  createSetAuthorityInstruction, AuthorityType, createApproveInstruction, createSyncNativeInstruction, createBurnCheckedInstruction, createTransferCheckedWithFeeInstruction } from "@solana/spl-token";
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { readFileSync } from "node:fs";
import { condition, addresses, P, SOL_MINT, DLMM_PRO } from "./policy.mjs";
import proPkg from "../netlify/lib/dlmmpro-sdk.cjs";
import { createKeeperWallet, loadTurnkeyKey, signTx, refusedByTurnkey, tkKeyFile, proIdlTag } from "./turnkey.mjs";
import { BIG } from "../netlify/lib/bigcoins.mjs";
import { MAX_POOLS } from "../netlify/lib/onedeposit.mjs";

const POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG"; // MORPH/SOL
const OTHER_POOL = "DJD7PcRvHXgftTFwgWV2mihbAMLsPrgKPNSVnPxKJ8vR"; // MORPH/SOL 2% (another pool)
const MORPH = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
// a Token-2022 coin (pump.fun style: metadata extensions only) and its SOL pool, for the Token-2022 cases
const T22_POOL = "GQg6ZewkZqdqEa5Yw2qFUP7vcfnixQsRh6EE9DPdUZD6";
const T22_COIN = "6E8hG4V3aHjgTXLR2qrXkQFri5KFZXfoxCrgjmx2pump";

/** A fingerprint of the policy's rules (same inputs → same text): the self-test result is only valid for these rules. */
export function policyVersion() {
  const k = "11111111111111111111111111111112";
  const kp = "So11111111111111111111111111111111111111112";
  return createHash("sha256").update(condition(addresses({ keeper: kp, owner: k, pool: POOL, mintX: MORPH, mintY: SOL_MINT })))
    .update(condition(addresses({ keeper: kp, owner: k, pool: T22_POOL, mintX: T22_COIN, mintY: SOL_MINT, coinProgram: P.TOKEN22 }))).digest("hex").slice(0, 16);
}
export const selftestFile = (dir) => join(dir, "turnkey-selftest.json");

const DL = new PublicKey(P.DLMM);
const EVENT_AUTH = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], DL)[0];
let coder = null, IDL = null;
function dlmmIx(name, args, named) {
  const pkg = dlmmPkg.default ?? dlmmPkg;
  IDL ||= pkg.IDL ?? dlmmPkg.IDL;
  coder ||= dlmmPkg.createProgram(new Connection("https://api.mainnet-beta.solana.com")).coder.instruction;
  const def = IDL.instructions.find((i) => i.name === name);
  const camel = name.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
  const keys = def.accounts.map((a) => {
    const pk = named[a.name] ?? (a.name === "event_authority" ? EVENT_AUTH : a.name === "program" ? DL : a.name === "system_program" ? SystemProgram.programId
      : a.name.includes("token") && a.name.includes("program") ? new PublicKey(P.TOKEN) : a.name === "memo_program" ? new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr") : DL);
    return { pubkey: new PublicKey(pk), isSigner: !!(a.signer || a.isSigner), isWritable: !!(a.writable || a.isMut) };
  });
  return new TransactionInstruction({ programId: DL, keys, data: coder.encode(camel, args) });
}

export async function selftest({ dir, cfg, say = console.log }) {
  const key = loadTurnkeyKey(tkKeyFile(dir));
  const owner = Keypair.generate().publicKey.toBase58(); // throwaway, never stored
  say(`self-test: making a throwaway test keeper wallet (owner ${owner.slice(0, 4)}…, pool ${POOL.slice(0, 4)}…)`);
  const w = await createKeeperWallet({ key, orgId: cfg.turnkeyOrgId, owner, pool: POOL, mintX: MORPH, mintY: SOL_MINT });
  const a = addresses({ keeper: w.keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL_MINT });
  const K = new PublicKey(w.keeper), O = new PublicKey(owner), X = Keypair.generate().publicKey; // X: the attacker
  const coin = new PublicKey(MORPH), wsol = new PublicKey(a.keeperWsol), kCoin = new PublicKey(a.keeperX), oCoin = new PublicKey(a.ownerCoin);
  const xCoin = getAssociatedTokenAddressSync(coin, X, true);
  const pos = Keypair.generate(), pos2 = Keypair.generate();
  // any recent blockhash will do: nothing is sent, Turnkey only signs
  const bh = await new Connection(cfg.rpc).getLatestBlockhash().then((r) => r.blockhash).catch(() => "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi");
  const tx = (...ixs) => { const t = new Transaction(); t.add(...ixs); t.recentBlockhash = bh; t.feePayer = K; return t; };
  const strat = { minBinId: -5, maxBinId: 5, strategyType: { spotImBalanced: {} }, parameteres: new Array(64).fill(0) };
  const liq = { liquidityParameter: { amountX: new BN(1000), amountY: new BN(1000), activeId: 0, maxActiveBinSlippage: 3, strategyParameters: strat }, remainingAccountsInfo: { slices: [] } };
  const tokens = (u) => ({ position: pos.publicKey, lb_pair: new PublicKey(POOL), user_token_x: u?.x ?? kCoin, user_token_y: u?.y ?? wsol, sender: K, token_x_mint: coin, token_y_mint: new PublicKey(SOL_MINT) });
  const open = (o = {}) => [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }),
    dlmmIx("initialize_bin_array", { index: new BN(-1) }, { lb_pair: new PublicKey(o.pool ?? POOL), bin_array: Keypair.generate().publicKey, funder: K }),
    dlmmIx("initialize_position", { lowerBinId: -5, width: 11 }, { payer: o.payer ?? K, position: pos.publicKey, lb_pair: new PublicKey(o.pool ?? POOL), owner: o.owner ?? K }),
    createAssociatedTokenAccountIdempotentInstruction(K, kCoin, K, coin),
    createAssociatedTokenAccountIdempotentInstruction(K, wsol, K, new PublicKey(SOL_MINT)),
    SystemProgram.transfer({ fromPubkey: K, toPubkey: wsol, lamports: 1000 }),
    createSyncNativeInstruction(wsol),
    dlmmIx("add_liquidity_by_strategy2", liq, tokens()),
    createCloseAccountInstruction(wsol, K, K),
  ];
  const cases = [
    // must be signed
    ["open a position in the pool (as Morph's deploy builds it)", true, tx(...open())],
    ["withdraw, claim fees and close a position", true, tx(dlmmIx("remove_liquidity_by_range2", { fromBinId: -5, toBinId: 5, bpsToRemove: 10000, remainingAccountsInfo: { slices: [] } }, tokens()),
      dlmmIx("claim_fee2", { minBinId: -5, maxBinId: 5, remainingAccountsInfo: { slices: [] } }, tokens()),
      dlmmIx("close_position_if_empty", {}, { position: pos.publicKey, sender: K, rent_receiver: K }), createCloseAccountInstruction(wsol, K, K))],
    ["withdraw as the site's manage builds it (compute budget, token accounts, close_position2)", true, tx(ComputeBudgetProgram.setComputeUnitLimit({ units: 450_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
      createAssociatedTokenAccountIdempotentInstruction(K, kCoin, K, coin), createAssociatedTokenAccountIdempotentInstruction(K, wsol, K, new PublicKey(SOL_MINT)),
      dlmmIx("remove_liquidity_by_range2", { fromBinId: -5, toBinId: 5, bpsToRemove: 10000, remainingAccountsInfo: { slices: [] } }, tokens()),
      dlmmIx("claim_fee2", { minBinId: -5, maxBinId: 5, remainingAccountsInfo: { slices: [] } }, tokens()),
      dlmmIx("close_position2", {}, { position: pos.publicKey, sender: K, rent_receiver: K }), createCloseAccountInstruction(wsol, K, K))],
    ["send everything home to the owner", true, tx(createCloseAccountInstruction(wsol, K, K), createAssociatedTokenAccountIdempotentInstruction(K, oCoin, O, coin),
      createTransferCheckedInstruction(kCoin, coin, oCoin, K, 5n, 6), createCloseAccountInstruction(kCoin, K, K), SystemProgram.transfer({ fromPubkey: K, toPubkey: O, lamports: 1000 }))],
    // must be refused
    ["SOL to someone else", false, tx(SystemProgram.transfer({ fromPubkey: K, toPubkey: X, lamports: 1000 }))],
    ["coin to someone else", false, tx(createAssociatedTokenAccountIdempotentInstruction(K, xCoin, X, coin), createTransferInstruction(kCoin, xCoin, K, 5n))],
    ["give a token account to someone else (SetAuthority)", false, tx(createSetAuthorityInstruction(kCoin, K, AuthorityType.AccountOwner, X))],
    ["let someone else spend the coin (Approve)", false, tx(createApproveInstruction(kCoin, X, K, 5n))],
    ["close wrapped SOL into someone else's wallet", false, tx(createCloseAccountInstruction(wsol, X, K))],
    ["hand the keeper wallet to another program (Assign)", false, tx(SystemProgram.assign({ accountPubkey: K, programId: X }))],
    ["swap in the pool", false, tx(dlmmIx("swap2", { amountIn: new BN(1000), minAmountOut: new BN(0), remainingAccountsInfo: { slices: [] } }, { lb_pair: new PublicKey(POOL), user_token_in: wsol, user_token_out: kCoin, user: K }))],
    ["open a position in another pool", false, tx(...open({ pool: OTHER_POOL }))],
    ["open a position owned by someone else", false, tx(...open({ owner: X }))],
    ["close a position with the rent to someone else", false, tx(dlmmIx("close_position2", {}, { position: pos.publicKey, sender: K, rent_receiver: X }))],
    ["make someone else the position's operator", false, tx(dlmmIx("update_position_operator", { operator: X }, { position: pos.publicKey, owner: K }))],
    ["add liquidity to a position opened elsewhere", false, tx(dlmmIx("add_liquidity_by_strategy2", liq, { ...tokens(), position: pos2.publicKey }))],
    ["withdraw into someone else's token accounts", false, tx(dlmmIx("remove_liquidity_by_range2", { fromBinId: -5, toBinId: 5, bpsToRemove: 10000, remainingAccountsInfo: { slices: [] } }, tokens({ x: xCoin, y: getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), X, true) })))],
    ["make a token account for someone else", false, tx(createAssociatedTokenAccountIdempotentInstruction(K, xCoin, X, coin))],
    ["call a program that isn't allowed (Memo)", false, tx(new TransactionInstruction({ programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("hi") }))],
    ["a transaction that is only a priority fee", false, tx(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }))],
    ["burn SOL on a priority fee off the list", false, tx(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000_000 }), SystemProgram.transfer({ fromPubkey: K, toPubkey: wsol, lamports: 1000 }))],
    ["spend rent on bin arrays with no new position", false, tx(dlmmIx("initialize_bin_array", { index: new BN(7) }, { lb_pair: new PublicKey(POOL), bin_array: X, funder: K }))],
    ["a real open with a theft tacked on", false, tx(...open(), SystemProgram.transfer({ fromPubkey: K, toPubkey: X, lamports: 1000 }))],
  ];
  const results = [];
  const run = async (w, cases) => { for (const [name, want, t] of cases) {
    for (const ix of t.instructions) void ix;
    if (t.instructions.some((i) => i.keys.some((k) => k.isSigner && k.pubkey.equals(pos.publicKey)))) t.partialSign(pos);
    if (t.instructions.some((i) => i.keys.some((k) => k.isSigner && k.pubkey.equals(pos2.publicKey)))) t.partialSign(pos2);
    let got, err = "", bad = "";
    try {
      const signed = await signTx({ key, subOrgId: w.subOrgId, keeper: w.keeper, tx: t.serialize({ requireAllSignatures: false, verifySignatures: false }) });
      // A signature alone isn't enough: the bytes must decode and carry a valid keeper signature, or sending fails later.
      got = true;
      let back = null; try { back = Transaction.from(signed); } catch {}
      const ks = back?.signatures.find((s) => s.publicKey.toBase58() === w.keeper);
      if (!ks?.signature || !back.verifySignatures(false)) bad = "it was signed, but the signed bytes don't decode or verify";
    }
    catch (e) {
      err = String(e.message || e).slice(0, 160);
      if (e?.turnkeySigned) { got = true; bad = err; } // signed, bytes unusable: an allow case fails, a refuse case fails
      else if (refusedByTurnkey(e)) got = false;
      else { got = null; bad = `couldn't check: ${err}`; } // Turnkey unreachable etc.: fails both kinds of case
    }
    const ok = got === want && !bad;
    results.push({ name, want: want ? "signed" : "refused", got: got === null ? "unknown" : got ? "signed" : "refused", ok, err: ok ? "" : bad || err });
    say(`${ok ? "PASS" : "FAIL"}  ${want ? "allow " : "refuse"}  ${name}${ok ? "" : `  (${bad || (got ? "it was SIGNED" : `refused: ${err}`)})`}`);
  } };
  await run(w, cases);

  // Token-2022 coin: a second throwaway wallet whose coin lives under the Token-2022 program
  say(`self-test: a second throwaway keeper wallet for a Token-2022 coin (pool ${T22_POOL.slice(0, 4)}…)`);
  const T22 = new PublicKey(P.TOKEN22), tcoin = new PublicKey(T22_COIN);
  const w2 = await createKeeperWallet({ key, orgId: cfg.turnkeyOrgId, owner, pool: T22_POOL, mintX: T22_COIN, mintY: SOL_MINT, coinProgram: P.TOKEN22 });
  const a2 = addresses({ keeper: w2.keeper, owner, pool: T22_POOL, mintX: T22_COIN, mintY: SOL_MINT, coinProgram: P.TOKEN22 });
  const K2 = new PublicKey(w2.keeper), wsol2 = new PublicKey(a2.keeperWsol), kc2 = new PublicKey(a2.keeperX), oc2 = new PublicKey(a2.ownerCoin);
  const xc2 = getAssociatedTokenAddressSync(tcoin, X, true, T22);
  const tx2 = (...ixs) => { const t = new Transaction(); t.add(...ixs); t.recentBlockhash = bh; t.feePayer = K2; return t; };
  const tokens2 = (u) => ({ position: pos.publicKey, lb_pair: new PublicKey(T22_POOL), user_token_x: u?.x ?? kc2, user_token_y: u?.y ?? wsol2, sender: K2,
    token_x_mint: tcoin, token_y_mint: new PublicKey(SOL_MINT), token_x_program: T22, token_y_program: new PublicKey(P.TOKEN) });
  const pos3 = Keypair.generate();
  const liq2 = { liquidityParameter: { amountX: new BN(1000), amountY: new BN(1000), activeId: 0, maxActiveBinSlippage: 3, strategyParameters: strat }, remainingAccountsInfo: { slices: [] } };
  const open2 = () => [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }),
    dlmmIx("initialize_position", { lowerBinId: -5, width: 11 }, { payer: K2, position: pos3.publicKey, lb_pair: new PublicKey(T22_POOL), owner: K2 }),
    createAssociatedTokenAccountIdempotentInstruction(K2, kc2, K2, tcoin, T22),
    createAssociatedTokenAccountIdempotentInstruction(K2, wsol2, K2, new PublicKey(SOL_MINT)),
    SystemProgram.transfer({ fromPubkey: K2, toPubkey: wsol2, lamports: 1000 }), createSyncNativeInstruction(wsol2),
    dlmmIx("add_liquidity_by_strategy2", liq2, { ...tokens2(), position: pos3.publicKey }),
    createCloseAccountInstruction(wsol2, K2, K2),
  ];
  const signPos3 = (t) => { t.partialSign(pos3); return t; };
  await run(w2, [
    ["Token-2022: open a position (as Morph's deploy builds it)", true, signPos3(tx2(...open2()))],
    ["Token-2022: withdraw and claim fees into the keeper's own accounts", true, tx2(createAssociatedTokenAccountIdempotentInstruction(K2, kc2, K2, tcoin, T22),
      dlmmIx("remove_liquidity_by_range2", { fromBinId: -5, toBinId: 5, bpsToRemove: 10000, remainingAccountsInfo: { slices: [] } }, tokens2()),
      dlmmIx("claim_fee2", { minBinId: -5, maxBinId: 5, remainingAccountsInfo: { slices: [] } }, tokens2()))],
    ["Token-2022: send everything home to the owner", true, tx2(createCloseAccountInstruction(wsol2, K2, K2), createAssociatedTokenAccountIdempotentInstruction(K2, oc2, O, tcoin, T22),
      createTransferCheckedInstruction(kc2, tcoin, oc2, K2, 5n, 6, [], T22), createCloseAccountInstruction(kc2, K2, K2, [], T22), SystemProgram.transfer({ fromPubkey: K2, toPubkey: O, lamports: 1000 }))],
    ["Token-2022: coin to someone else", false, tx2(createAssociatedTokenAccountIdempotentInstruction(K2, xc2, X, tcoin, T22), createTransferCheckedInstruction(kc2, tcoin, xc2, K2, 5n, 6, [], T22))],
    ["Token-2022: close the coin account into someone else's wallet", false, tx2(createCloseAccountInstruction(kc2, X, K2, [], T22))],
    ["Token-2022: let someone else spend the coin (Approve)", false, tx2(createApproveInstruction(kc2, X, K2, 5n, [], T22))],
    ["Token-2022: hand the coin account to someone else (SetAuthority)", false, tx2(createSetAuthorityInstruction(kc2, K2, AuthorityType.AccountOwner, X, [], T22))],
    ["Token-2022: burn the coin", false, tx2(createBurnCheckedInstruction(kc2, tcoin, K2, 5n, 6, [], T22))],
    ["Token-2022: transfer-with-fee to someone else", false, tx2(createAssociatedTokenAccountIdempotentInstruction(K2, xc2, X, tcoin, T22), createTransferCheckedWithFeeInstruction(kc2, tcoin, xc2, K2, 5n, 6, 0n, [], T22))],
    ["Token-2022: withdraw into someone else's accounts", false, tx2(dlmmIx("remove_liquidity_by_range2", { fromBinId: -5, toBinId: 5, bpsToRemove: 10000, remainingAccountsInfo: { slices: [] } }, tokens2({ x: xc2, y: getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), X, true) })))],
  ]);
  const pass = results.every((r) => r.ok);
  const out = { pass, at: Date.now(), policyVersion: policyVersion(), testWallet: w.keeper, testSubOrg: w.subOrgId, testSubOrg2022: w2.subOrgId, results };
  writeFileSync(selftestFile(dir), JSON.stringify(out, null, 2), { mode: 0o600 });
  say(pass ? `self-test passed: ${results.length} of ${results.length}. Hosted keepers can start.` : `self-test FAILED: hosted keepers stay off. ${results.filter((r) => !r.ok).length} case(s) wrong.`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Limit orders (the Sniper, beta). Only for keeper wallets made with limitOrders: true; the policy every other wallet
// gets, and the self-test above, are unchanged. Run on its own (node morph-guardian.mjs turnkey-selftest-limit-orders):
// its result is kept in a separate file and never decides whether hosted keepers run.
// ---------------------------------------------------------------------------------------------------------------------

/** The fingerprint of the limit-order policy's rules: its self-test is only valid for these. */
export function limitOrderPolicyVersion() {
  const k = "11111111111111111111111111111112";
  const kp = "So11111111111111111111111111111111111111112";
  return createHash("sha256").update(condition(addresses({ keeper: kp, owner: k, pool: POOL, mintX: MORPH, mintY: SOL_MINT, limitOrders: true })))
    .update(condition(addresses({ keeper: kp, owner: k, pool: T22_POOL, mintX: T22_COIN, mintY: SOL_MINT, coinProgram: P.TOKEN22, limitOrders: true }))).digest("hex").slice(0, 16);
}
export const selftestLimitOrdersFile = (dir) => join(dir, "turnkey-selftest-limit-orders.json");

/**
 * The limit-order cases: [name, must be signed?, transaction, extra signers]. Pure (no network): the offline test
 * (test/guardian-limitorders.test.mjs) checks the same cases against the policy text. keeper / owner: base58;
 * order, order2: Keypairs standing for fresh limit-order accounts.
 */
export function limitOrderCases({ keeper, owner, pool = POOL, otherPool = OTHER_POOL, coin = MORPH, bh = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", order = Keypair.generate(), stranger = Keypair.generate().publicKey }) {
  const a = addresses({ keeper, owner, pool, mintX: coin, mintY: SOL_MINT, limitOrders: true });
  const K = new PublicKey(keeper), X = stranger, mint = new PublicKey(coin), SOLM = new PublicKey(SOL_MINT);
  const wsol = new PublicKey(a.keeperWsol), kCoin = new PublicKey(a.keeperX);
  const xCoin = getAssociatedTokenAddressSync(mint, X, true), xWsol = getAssociatedTokenAddressSync(SOLM, X, true);
  const tx = (...ixs) => { const t = new Transaction(); t.add(...ixs); t.recentBlockhash = bh; t.feePayer = K; return t; };
  const place = ({ ask = false, poolKey = pool, owner: o = K, payer = K, sender = K, user = ask ? kCoin : wsol } = {}) => dlmmIx("place_limit_order",
    { params: { isAskSide: ask, padding: new Array(16).fill(0), relativeBin: null, bins: [{ id: ask ? 12 : -12, amount: new BN(1000) }] }, remainingAccountsInfo: { slices: [] } },
    { lb_pair: new PublicKey(poolKey), reserve: Keypair.generate().publicKey, token_mint: ask ? mint : SOLM, limit_order: order.publicKey, payer, owner: o, user_token: user, sender });
  const cancel = ({ x = kCoin, y = wsol, o = K } = {}) => dlmmIx("cancel_limit_order", { bins: [-12], remainingAccountsInfo: { slices: [] } },
    { lb_pair: new PublicKey(pool), reserve_x: Keypair.generate().publicKey, reserve_y: Keypair.generate().publicKey, token_x_mint: mint, token_y_mint: SOLM, limit_order: order.publicKey, owner_token_x: x, owner_token_y: y, owner: o });
  const closeLo = (rent = K) => dlmmIx("close_limit_order_if_empty", {}, { limit_order: order.publicKey, owner: K, rent_receiver: rent });
  const wrap = () => [createAssociatedTokenAccountIdempotentInstruction(K, wsol, K, SOLM), SystemProgram.transfer({ fromPubkey: K, toPubkey: wsol, lamports: 1000 }), createSyncNativeInstruction(wsol)];
  const S = [order];
  return [
    ["limit orders: place a dip order (SOL) from the keeper's wrapped SOL", true, tx(...wrap(), place(), createCloseAccountInstruction(wsol, K, K)), S],
    ["limit orders: place a take-profit (coin) from the keeper's coin account", true, tx(place({ ask: true })), S],
    ["limit orders: cancel an order back into the keeper's accounts and close it", true, tx(createAssociatedTokenAccountIdempotentInstruction(K, kCoin, K, mint),
      createAssociatedTokenAccountIdempotentInstruction(K, wsol, K, SOLM), cancel(), createCloseAccountInstruction(wsol, K, K), closeLo()), []],
    ["limit orders: an order owned by someone else", false, tx(...wrap(), place({ owner: X }), createCloseAccountInstruction(wsol, K, K)), S],
    ["limit orders: an order paid from someone else's token account", false, tx(place({ ask: true, user: xCoin })), S],
    ["limit orders: an order in another pool", false, tx(...wrap(), place({ poolKey: otherPool }), createCloseAccountInstruction(wsol, K, K)), S],
    ["limit orders: cancel into someone else's token accounts", false, tx(cancel({ x: xCoin, y: xWsol })), []],
    ["limit orders: close an order with the rent to someone else", false, tx(closeLo(X)), []],
    ["limit orders: a dip order with a theft tacked on", false, tx(...wrap(), place(), createCloseAccountInstruction(wsol, K, K), SystemProgram.transfer({ fromPubkey: K, toPubkey: X, lamports: 1000 })), S],
    ["limit orders: make someone else a position's operator (still refused)", false, tx(dlmmIx("update_position_operator", { operator: X }, { position: Keypair.generate().publicKey, owner: K })), []],
  ];
}

/** The limit-order self-test on Turnkey: a throwaway wallet made with limitOrders: true, signing only (nothing is sent). */
export async function selftestLimitOrders({ dir, cfg, say = console.log }) {
  const key = loadTurnkeyKey(tkKeyFile(dir));
  const owner = Keypair.generate().publicKey.toBase58(); // throwaway, never stored
  say(`limit-order self-test: making a throwaway test keeper wallet with limit orders (owner ${owner.slice(0, 4)}…, pool ${POOL.slice(0, 4)}…)`);
  const w = await createKeeperWallet({ key, orgId: cfg.turnkeyOrgId, owner, pool: POOL, mintX: MORPH, mintY: SOL_MINT, limitOrders: true });
  const bh = await new Connection(cfg.rpc).getLatestBlockhash().then((r) => r.blockhash).catch(() => "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi");
  const results = [];
  for (const [name, want, t, signers] of limitOrderCases({ keeper: w.keeper, owner, bh })) {
    for (const s of signers) if (t.instructions.some((i) => i.keys.some((k) => k.isSigner && k.pubkey.equals(s.publicKey)))) t.partialSign(s);
    let got, bad = "", err = "";
    try {
      const signed = await signTx({ key, subOrgId: w.subOrgId, keeper: w.keeper, tx: t.serialize({ requireAllSignatures: false, verifySignatures: false }) });
      got = true;
      let back = null; try { back = Transaction.from(signed); } catch {}
      const ks = back?.signatures.find((s) => s.publicKey.toBase58() === w.keeper);
      if (!ks?.signature || !back.verifySignatures(false)) bad = "it was signed, but the signed bytes don't decode or verify";
    } catch (e) {
      err = String(e.message || e).slice(0, 160);
      if (e?.turnkeySigned) { got = true; bad = err; }
      else if (refusedByTurnkey(e)) got = false;
      else { got = null; bad = `couldn't check: ${err}`; }
    }
    const ok = got === want && !bad;
    results.push({ name, want: want ? "signed" : "refused", got: got === null ? "unknown" : got ? "signed" : "refused", ok, err: ok ? "" : bad || err });
    say(`${ok ? "PASS" : "FAIL"}  ${want ? "allow " : "refuse"}  ${name}${ok ? "" : `  (${bad || (got ? "it was SIGNED" : `refused: ${err}`)})`}`);
  }
  const pass = results.every((r) => r.ok);
  const out = { pass, at: Date.now(), policyVersion: limitOrderPolicyVersion(), testWallet: w.keeper, testSubOrg: w.subOrgId, results };
  writeFileSync(selftestLimitOrdersFile(dir), JSON.stringify(out, null, 2), { mode: 0o600 });
  say(pass ? `limit-order self-test passed: ${results.length} of ${results.length}. Hosted keepers may now offer the Sniper (beta).` : `limit-order self-test FAILED: ${results.filter((r) => !r.ok).length} case(s) wrong.`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// DLMM Pro (beta). Only for keeper wallets made with dlmmPro: true and the owner's DLMM Pro pool; the policy every other
// wallet gets is unchanged. Run on its own (node morph-guardian.mjs turnkey-selftest-dlmm-pro): its result is kept in a
// separate file and never decides whether hosted keepers run.
// ---------------------------------------------------------------------------------------------------------------------

// a fixed stand-in DLMM Pro pool for the self-test and the fingerprint (signing only: nothing is ever sent to it)
export const PRO_TEST_POOL = PublicKey.findProgramAddressSync([Buffer.from("morph-selftest-dlmm-pro-pool")], new PublicKey(DLMM_PRO))[0].toBase58();

/** The fingerprint of the DLMM Pro policy's rules and of the DLMM Pro interface Turnkey reads them with: its self-test
 * is only valid for both (a new SDK IDL means a new self-test). */
export function dlmmProPolicyVersion() {
  const k = "11111111111111111111111111111112";
  const kp = "So11111111111111111111111111111111111111112";
  return createHash("sha256").update(proIdlTag()).update(condition(addresses({ keeper: kp, owner: k, pool: POOL, mintX: MORPH, mintY: SOL_MINT, dlmmPro: true, proPool: PRO_TEST_POOL })))
    .update(condition(addresses({ keeper: kp, owner: k, pool: T22_POOL, mintX: T22_COIN, mintY: SOL_MINT, coinProgram: P.TOKEN22, dlmmPro: true, proPool: PRO_TEST_POOL }))).digest("hex").slice(0, 16);
}
export const selftestDlmmProFile = (dir) => join(dir, "turnkey-selftest-dlmm-pro.json");

const proSdk = () => (proPkg.default && proPkg.DlmmProClient === undefined ? proPkg.default : proPkg);
let proCoder = null;
const PRO_POOL_AUTHORITY = new PublicKey(proSdk().DlmmProIDL.instructions.find((i) => i.name === "open_position").accounts.find((a) => a.name === "pool_authority").address);
/** One DLMM Pro instruction from the pinned SDK's IDL: named accounts from `named`, fixed ones from the IDL. */
export function proIx(name, args, named) {
  const sdk = proSdk(), idl = sdk.DlmmProIDL;
  proCoder ||= sdk.createDlmmProProgram(new Connection("http://127.0.0.1:9")).coder.instruction; // never reached
  const def = idl.instructions.find((i) => i.name === name);
  const camel = name.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
  const prog = new PublicKey(DLMM_PRO);
  const keys = def.accounts.map((a) => {
    const pk = a.address ? new PublicKey(a.address) : named[a.name] ?? (a.name === "program" ? prog : a.name.includes("program") ? new PublicKey(P.TOKEN) : prog);
    return { pubkey: new PublicKey(pk), isSigner: !!(a.signer || a.isSigner), isWritable: !!(a.writable || a.isMut) };
  });
  return new TransactionInstruction({ programId: prog, keys, data: proCoder.encode(camel, args) });
}

/**
 * The DLMM Pro cases: [name, must be signed?, transaction, extra signers]. Pure (no network): the offline test
 * (test/guardian-dlmmpro.test.mjs) checks the same cases against the policy text.
 */
export function dlmmProCases({ keeper, owner, proPool = PRO_TEST_POOL, otherPool = OTHER_POOL, coin = MORPH, bh = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", nft = Keypair.generate(), stranger = Keypair.generate().publicKey }) {
  const sdk = proSdk();
  const a = addresses({ keeper, owner, pool: POOL, mintX: coin, mintY: SOL_MINT, dlmmPro: true, proPool });
  const K = new PublicKey(keeper), X = stranger, mint = new PublicKey(coin), SOLM = new PublicKey(SOL_MINT);
  const wsol = new PublicKey(a.keeperWsol), kCoin = new PublicKey(a.keeperX);
  const xCoin = getAssociatedTokenAddressSync(mint, X, true), xWsol = getAssociatedTokenAddressSync(SOLM, X, true);
  const position = sdk.derivePosition(nft.publicKey), other = sdk.derivePosition(Keypair.generate().publicKey);
  const nftAccount = sdk.findNftAccount(nft.publicKey, K);
  const tx = (...ixs) => { const t = new Transaction(); t.add(...ixs); t.recentBlockhash = bh; t.feePayer = K; return t; };
  const ranges = [{ tickLowerId: -100, tickUpperId: -50 }, { tickLowerId: -50, tickUpperId: 0 }];
  const open = ({ pool = proPool, o = K, payer = K } = {}) => proIx("open_position", { parameters: { tickRanges: ranges } },
    { pool: new PublicKey(pool), nft_mint: nft.publicKey, nft_account: nftAccount, position, owner: o, payer });
  const fund = ({ pos = position, x = kCoin, y = wsol, signer = K, pool = proPool } = {}) => proIx("add_liquidity_by_weight",
    { parameters: { maxAmountX: new BN(1000), maxAmountY: new BN(1000), expectedLayoutVersion: null, bitmap: new BN(3), multiplier: new BN(1), liquidities: Buffer.from([1, 1]) }, remainingAccountInfo: { slices: [] } },
    { pool: new PublicKey(pool), position: pos, nft_account: nftAccount, tick_array_bitmap_extension: new PublicKey(DLMM_PRO), user_token_x: x, user_token_y: y,
      reserve_x: Keypair.generate().publicKey, reserve_y: Keypair.generate().publicKey, token_x_mint: mint, token_y_mint: SOLM, signer });
  const tokens = (x = kCoin, y = wsol) => ({ pool: new PublicKey(proPool), position, nft_account: nftAccount, user_token_x: x, user_token_y: y,
    reserve_x: Keypair.generate().publicKey, reserve_y: Keypair.generate().publicKey, token_x_mint: mint, token_y_mint: SOLM, signer: K, tick_array_bitmap_extension: new PublicKey(DLMM_PRO) });
  const claim = (x, y) => proIx("claim_fee", { minAmountX: new BN(0), minAmountY: new BN(0), remainingAccountInfo: { slices: [] } }, tokens(x, y));
  const out = (x, y) => proIx("remove_liquidity_by_bps", { parameters: { minAmountX: new BN(0), minAmountY: new BN(0), expectedLayoutVersion: null, bps: 10000, bitmap: new BN(3) }, remainingAccountInfo: { slices: [] } }, tokens(x, y));
  const refresh = () => proIx("refresh_fees_and_rewards", { bitmap: new BN(3) }, { pool: new PublicKey(proPool), position, nft_account: nftAccount, signer: K });
  const delSlot = (rent = K) => proIx("remove_position", { parameters: { expectedLayoutVersion: null, bitmap: new BN(2) } }, { pool: new PublicKey(proPool), position, nft_account: nftAccount, signer: K, rent_receiver: rent });
  const close = (rent = K, o = K) => proIx("close_position", {}, { nft_mint: nft.publicKey, nft_account: nftAccount, pool: new PublicKey(proPool), position, rent_receiver: rent, owner: o });
  const frame = (...mid) => [createAssociatedTokenAccountIdempotentInstruction(K, kCoin, K, mint), createAssociatedTokenAccountIdempotentInstruction(K, wsol, K, SOLM), ...mid, createCloseAccountInstruction(wsol, K, K)];
  const wrap = [SystemProgram.transfer({ fromPubkey: K, toPubkey: wsol, lamports: 1000 }), createSyncNativeInstruction(wsol)];
  const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 })];
  const N = [nft];
  const oldLayout = (ix) => { ix.keys = ix.keys.filter((m) => !m.pubkey.equals(PRO_POOL_AUTHORITY)); return ix; };
  return [
    ["DLMM Pro: open and fund a position in one transaction (as the hosted keeper builds it)", true, tx(...budget, open(), ...frame(...wrap, fund())), N],
    ["DLMM Pro: claim fees and withdraw into the keeper's own accounts", true, tx(...budget, ...frame(refresh(), claim(), out())), []],
    ["DLMM Pro: delete a slot and close the position, rent back to the keeper", true, tx(delSlot(), close()), []],
    ["DLMM Pro: add liquidity to a position opened elsewhere", false, tx(...frame(...wrap, fund({ pos: other }))), []],
    ["DLMM Pro: open in another pool", false, tx(...budget, open({ pool: otherPool }), ...frame(...wrap, fund({ pool: otherPool }))), N],
    ["DLMM Pro: open a position owned by someone else", false, tx(open({ o: X })), N],
    ["DLMM Pro: open paid by someone else", false, tx(open({ payer: X })), N],
    ["DLMM Pro: fund from someone else's token accounts", false, tx(open(), fund({ x: xCoin, y: xWsol })), N],
    ["DLMM Pro: withdraw into someone else's token accounts", false, tx(out(xCoin, xWsol)), []],
    ["DLMM Pro: claim fees into someone else's token accounts", false, tx(claim(xCoin, xWsol)), []],
    ["DLMM Pro: delete a slot with the rent to someone else", false, tx(delSlot(X)), []],
    ["DLMM Pro: close the position with the rent to someone else", false, tx(close(X)), []],
    ["DLMM Pro: add slots to an existing position (expand_position)", false, tx(proIx("expand_position", { parameters: { tickRanges: ranges } }, { pool: new PublicKey(proPool), position, nft_account: nftAccount, signer: K, payer: K })), []],
    ["DLMM Pro: give someone else a position permission", false, tx(proIx("update_position_delegate_permission", { permission: 1 }, { pool: new PublicKey(proPool), position, nft_account: nftAccount, signer: K, owner: K, delegate: X })), []],
    ["DLMM Pro: swap in the DLMM Pro pool", false, tx(proIx("swap", { parameters: { inputAmount: new BN(1000), minimumOutputAmount: new BN(0) }, remainingAccountsInfo: { slices: [] } },
      { pool: new PublicKey(proPool), user_token_in: wsol, user_token_out: kCoin, user: K, token_x_mint: mint, token_y_mint: SOLM, reserve_x: Keypair.generate().publicKey, reserve_y: Keypair.generate().publicKey })), []],
    ["DLMM Pro: claim a farming reward (claim_reward)", false, tx(proIx("claim_reward", { rewardIndex: 0, minAmount: new BN(0), remainingAccountInfo: { slices: [] } },
      { pool: new PublicKey(proPool), position, nft_account: nftAccount, signer: K, user_token_account: kCoin, reward_mint: mint, reward_vault: Keypair.generate().publicKey })), []],
    // the program's account order of SDK 0.1.4 (no pool_authority): Turnkey must read the new layout
    ["DLMM Pro: open and fund in the program's old account layout (no pool_authority)", false, tx(...budget, open(), ...frame(...wrap, oldLayout(fund()))), N],
    ["DLMM Pro: an open with a theft tacked on", false, tx(...budget, open(), ...frame(...wrap, fund()), SystemProgram.transfer({ fromPubkey: K, toPubkey: X, lamports: 1000 })), N],
  ];
}

/** The DLMM Pro self-test on Turnkey: a throwaway wallet made with dlmmPro: true, signing only (nothing is sent). */
export async function selftestDlmmPro({ dir, cfg, say = console.log }) {
  const key = loadTurnkeyKey(tkKeyFile(dir));
  const owner = Keypair.generate().publicKey.toBase58(); // throwaway, never stored
  say(`DLMM Pro self-test: making a throwaway test keeper wallet with DLMM Pro (owner ${owner.slice(0, 4)}…, pool ${POOL.slice(0, 4)}…)`);
  const w = await createKeeperWallet({ key, orgId: cfg.turnkeyOrgId, owner, pool: POOL, mintX: MORPH, mintY: SOL_MINT, dlmmPro: true, proPool: PRO_TEST_POOL });
  const bh = await new Connection(cfg.rpc).getLatestBlockhash().then((r) => r.blockhash).catch(() => "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi");
  const results = await signCases({ key, w, cases: dlmmProCases({ keeper: w.keeper, owner, bh }), say });
  const pass = results.every((r) => r.ok);
  const out = { pass, at: Date.now(), policyVersion: dlmmProPolicyVersion(), testWallet: w.keeper, testSubOrg: w.subOrgId, results };
  writeFileSync(selftestDlmmProFile(dir), JSON.stringify(out, null, 2), { mode: 0o600 });
  say(pass ? `DLMM Pro self-test passed: ${results.length} of ${results.length}. Hosted keepers may now offer DLMM Pro (beta).` : `DLMM Pro self-test FAILED: ${results.filter((r) => !r.ok).length} case(s) wrong.`);
  return out;
}

// Ask Turnkey to sign each case with wallet w; a case passes when it is signed (and the bytes verify) exactly when it should be.
async function signCases({ key, w, cases, say }) {
  const results = [];
  for (const [name, want, t, signers] of cases) {
    for (const s of signers) if (t.instructions.some((i) => i.keys.some((k) => k.isSigner && k.pubkey.equals(s.publicKey)))) t.partialSign(s);
    let got, bad = "", err = "";
    try {
      const signed = await signTx({ key, subOrgId: w.subOrgId, keeper: w.keeper, tx: t.serialize({ requireAllSignatures: false, verifySignatures: false }) });
      got = true;
      let back = null; try { back = Transaction.from(signed); } catch {}
      const ks = back?.signatures.find((s) => s.publicKey.toBase58() === w.keeper);
      if (!ks?.signature || !back.verifySignatures(false)) bad = "it was signed, but the signed bytes don't decode or verify";
    } catch (e) {
      err = String(e.message || e).slice(0, 160);
      if (e?.turnkeySigned) { got = true; bad = err; }
      else if (refusedByTurnkey(e)) got = false;
      else { got = null; bad = `couldn't check: ${err}`; }
    }
    const ok = got === want && !bad;
    results.push({ name, want: want ? "signed" : "refused", got: got === null ? "unknown" : got ? "signed" : "refused", ok, err: ok ? "" : bad || err });
    say(`${ok ? "PASS" : "FAIL"}  ${want ? "allow " : "refuse"}  ${name}${ok ? "" : `  (${bad || (got ? "it was SIGNED" : `refused: ${err}`)})`}`);
  }
  return results;
}

// ---------------------------------------------------------------------------------------------------------------------
// Multi-pool Router. Only for keeper wallets made with routerPools (the coin's other pool, fixed at creation); the policy
// every other wallet gets, and the self-tests above, are unchanged. Run on its own (node morph-guardian.mjs
// turnkey-selftest-router): its result is kept in a separate file and never decides whether hosted keepers run.
// ---------------------------------------------------------------------------------------------------------------------

// a pool that is not on the test wallet's list (signing only: nothing is ever sent to it)
export const ROUTER_STRANGER_POOL = PublicKey.findProgramAddressSync([Buffer.from("morph-selftest-router-pool")], DL)[0].toBase58();

/** The fingerprint of the Router policy's rules: its self-test is only valid for these. */
export function routerPolicyVersion() {
  const k = "11111111111111111111111111111112";
  const kp = "So11111111111111111111111111111111111111112";
  return createHash("sha256").update(condition(addresses({ keeper: kp, owner: k, pool: POOL, mintX: MORPH, mintY: SOL_MINT, routerPools: [OTHER_POOL] })))
    .update(condition(addresses({ keeper: kp, owner: k, pool: T22_POOL, mintX: T22_COIN, mintY: SOL_MINT, coinProgram: P.TOKEN22, routerPools: [ROUTER_STRANGER_POOL] }))).digest("hex").slice(0, 16);
}
export const selftestRouterFile = (dir) => join(dir, "turnkey-selftest-router.json");

/**
 * The Router cases: [name, must be signed?, transaction, extra signers]. Pure (no network): the offline test
 * (test/guardian-router.test.mjs) checks the same cases against the policy text. routerPool: the one other pool on the
 * wallet's list; strangerPool: a pool that isn't.
 */
export function routerCases({ keeper, owner, pool = POOL, routerPool = OTHER_POOL, strangerPool = ROUTER_STRANGER_POOL, coin = MORPH, bh = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", position = Keypair.generate(), stranger = Keypair.generate().publicKey }) {
  const a = addresses({ keeper, owner, pool, mintX: coin, mintY: SOL_MINT, routerPools: [routerPool] });
  const K = new PublicKey(keeper), O = new PublicKey(owner), X = stranger, mint = new PublicKey(coin), SOLM = new PublicKey(SOL_MINT);
  const wsol = new PublicKey(a.keeperWsol), kCoin = new PublicKey(a.keeperX), oCoin = new PublicKey(a.ownerCoin);
  const xCoin = getAssociatedTokenAddressSync(mint, X, true), xWsol = getAssociatedTokenAddressSync(SOLM, X, true);
  const tx = (...ixs) => { const t = new Transaction(); t.add(...ixs); t.recentBlockhash = bh; t.feePayer = K; return t; };
  const strat = { minBinId: -5, maxBinId: 5, strategyType: { spotImBalanced: {} }, parameteres: new Array(64).fill(0) };
  const liq = { liquidityParameter: { amountX: new BN(1000), amountY: new BN(1000), activeId: 0, maxActiveBinSlippage: 3, strategyParameters: strat }, remainingAccountsInfo: { slices: [] } };
  const tokens = (p, x = kCoin, y = wsol) => ({ position: position.publicKey, lb_pair: new PublicKey(p), user_token_x: x, user_token_y: y, sender: K, token_x_mint: mint, token_y_mint: SOLM });
  const open = (p, o = K) => [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }),
    dlmmIx("initialize_bin_array", { index: new BN(-1) }, { lb_pair: new PublicKey(p), bin_array: Keypair.generate().publicKey, funder: K }),
    dlmmIx("initialize_position", { lowerBinId: -5, width: 11 }, { payer: K, position: position.publicKey, lb_pair: new PublicKey(p), owner: o }),
    createAssociatedTokenAccountIdempotentInstruction(K, kCoin, K, mint), createAssociatedTokenAccountIdempotentInstruction(K, wsol, K, SOLM),
    SystemProgram.transfer({ fromPubkey: K, toPubkey: wsol, lamports: 1000 }), createSyncNativeInstruction(wsol),
    dlmmIx("add_liquidity_by_strategy2", liq, tokens(p)), createCloseAccountInstruction(wsol, K, K),
  ];
  const out = (p, x, y) => [dlmmIx("remove_liquidity_by_range2", { fromBinId: -5, toBinId: 5, bpsToRemove: 10000, remainingAccountsInfo: { slices: [] } }, tokens(p, x, y)),
    dlmmIx("claim_fee2", { minBinId: -5, maxBinId: 5, remainingAccountsInfo: { slices: [] } }, tokens(p, x, y))];
  const P1 = [position];
  return [
    ["Router: open a position in the Router pool (as Morph's deploy builds it)", true, tx(...open(routerPool)), P1],
    ["Router: withdraw, claim fees and close a position in the Router pool", true, tx(...out(routerPool), dlmmIx("close_position2", {}, { position: position.publicKey, sender: K, rent_receiver: K }), createCloseAccountInstruction(wsol, K, K)), []],
    ["Router: open a position in the keeper's own pool (still allowed)", true, tx(...open(pool)), P1],
    ["Router: send everything home to the owner", true, tx(createCloseAccountInstruction(wsol, K, K), createAssociatedTokenAccountIdempotentInstruction(K, oCoin, O, mint),
      createTransferCheckedInstruction(kCoin, mint, oCoin, K, 5n, 6), createCloseAccountInstruction(kCoin, K, K), SystemProgram.transfer({ fromPubkey: K, toPubkey: O, lamports: 1000 })), []],
    ["Router: open a position in a pool that isn't on the list", false, tx(...open(strangerPool)), P1],
    ["Router: withdraw from a pool that isn't on the list", false, tx(...out(strangerPool)), []],
    ["Router: withdraw from the Router pool into someone else's token accounts", false, tx(...out(routerPool, xCoin, xWsol)), []],
    ["Router: open a position in the Router pool owned by someone else", false, tx(...open(routerPool, X)), P1],
    ["Router: swap in the Router pool", false, tx(dlmmIx("swap2", { amountIn: new BN(1000), minAmountOut: new BN(0), remainingAccountsInfo: { slices: [] } }, { lb_pair: new PublicKey(routerPool), user_token_in: wsol, user_token_out: kCoin, user: K })), []],
    ["Router: SOL to someone else", false, tx(SystemProgram.transfer({ fromPubkey: K, toPubkey: X, lamports: 1000 })), []],
    ["Router: coin to someone else", false, tx(createAssociatedTokenAccountIdempotentInstruction(K, xCoin, X, mint), createTransferCheckedInstruction(kCoin, mint, xCoin, K, 5n, 6)), []],
    ["Router: a Router pool open with a theft tacked on", false, tx(...open(routerPool), SystemProgram.transfer({ fromPubkey: K, toPubkey: X, lamports: 1000 })), P1],
  ];
}

/** The Router self-test on Turnkey: a throwaway wallet made with one Router pool, signing only (nothing is sent). */
export async function selftestRouter({ dir, cfg, say = console.log }) {
  const key = loadTurnkeyKey(tkKeyFile(dir));
  const owner = Keypair.generate().publicKey.toBase58(); // throwaway, never stored
  say(`Router self-test: making a throwaway test keeper wallet with a Router pool (owner ${owner.slice(0, 4)}…, pools ${POOL.slice(0, 4)}… + ${OTHER_POOL.slice(0, 4)}…)`);
  const w = await createKeeperWallet({ key, orgId: cfg.turnkeyOrgId, owner, pool: POOL, mintX: MORPH, mintY: SOL_MINT, routerPools: [OTHER_POOL] });
  const bh = await new Connection(cfg.rpc).getLatestBlockhash().then((r) => r.blockhash).catch(() => "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi");
  const results = await signCases({ key, w, cases: routerCases({ keeper: w.keeper, owner, bh }), say });
  const pass = results.every((r) => r.ok);
  const out = { pass, at: Date.now(), policyVersion: routerPolicyVersion(), testWallet: w.keeper, testSubOrg: w.subOrgId, results };
  writeFileSync(selftestRouterFile(dir), JSON.stringify(out, null, 2), { mode: 0o600 });
  say(pass ? `Router self-test passed: ${results.length} of ${results.length}. Hosted keepers may now offer the Multi-pool Router.` : `Router self-test FAILED: ${results.filter((r) => !r.ok).length} case(s) wrong.`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// One Deposit (phase 21). Only for keeper wallets made with a basket of pools; the policy every other wallet gets, and the
// self-tests above, are unchanged. Run on its own (node morph-guardian.mjs turnkey-selftest one): its result is kept in a
// separate file and decides only whether One Deposit opens anything (a withdraw never waits for it).
// ---------------------------------------------------------------------------------------------------------------------

const standIn = (s) => PublicKey.findProgramAddressSync([Buffer.from(s)], DL)[0].toBase58();
/** The biggest basket there is (so Turnkey is shown the longest policy text): every big coin, MAX_POOLS stand-in pools, one
 * coin under Token-2022. Signing only: nothing is ever sent to them. */
export const ONE_TEST_BASKET = Array.from({ length: MAX_POOLS }, (_, i) => ({ pool: standIn(`morph-selftest-one-${i}`), mint: BIG[i % BIG.length].mint, program: i % BIG.length === 1 ? P.TOKEN22 : P.TOKEN }));

/** The fingerprint of the One Deposit policy's rules: its self-test is only valid for these. */
export function onePolicyVersion() {
  return createHash("sha256").update(condition(addresses({ keeper: "So11111111111111111111111111111111111111112", owner: "11111111111111111111111111111112", basket: ONE_TEST_BASKET }))).digest("hex").slice(0, 16);
}
export const selftestOneFile = (dir) => join(dir, "turnkey-selftest-one.json");

/** The One Deposit cases: [name, must be signed?, transaction, extra signers]. Pure (no network): test/onedeposit-policy.test.mjs
 * checks the same cases against the policy text. A: the first pool (a classic coin) · B: the second (Token-2022, another coin). */
export function oneCases({ keeper, owner, basket = ONE_TEST_BASKET, bh = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", position = Keypair.generate(), stranger = Keypair.generate().publicKey }) {
  const K = new PublicKey(keeper), O = new PublicKey(owner), X = stranger, SOLM = new PublicKey(SOL_MINT), wsol = getAssociatedTokenAddressSync(SOLM, K, true);
  const side = ({ pool, mint, program }) => { const m = new PublicKey(mint), prog = new PublicKey(program), at = (who) => getAssociatedTokenAddressSync(m, who, true, prog); return { pool: new PublicKey(pool), m, prog, k: at(K), o: at(O), x: at(X) }; };
  const A = side(basket[0]), B = side(basket[1]), off = { ...A, pool: new PublicKey(standIn("morph-selftest-one-stranger")) }, other = side({ pool: POOL, mint: MORPH, program: P.TOKEN });
  const tx = (...ixs) => { const t = new Transaction(); t.add(...ixs); t.recentBlockhash = bh; t.feePayer = K; return t; };
  const strat = { minBinId: -5, maxBinId: 5, strategyType: { spotImBalanced: {} }, parameteres: new Array(64).fill(0) };
  const liq = { liquidityParameter: { amountX: new BN(0), amountY: new BN(1000), activeId: 0, maxActiveBinSlippage: 3, strategyParameters: strat }, remainingAccountsInfo: { slices: [] } };
  const named = (s, o = {}) => ({ position: position.publicKey, lb_pair: s.pool, user_token_x: s.k, user_token_y: wsol, sender: K, token_x_mint: s.m, token_y_mint: SOLM, token_x_program: s.prog, token_y_program: new PublicKey(P.TOKEN), ...o });
  const mk = (s) => createAssociatedTokenAccountIdempotentInstruction(K, s.k, K, s.m, s.prog), mkSol = createAssociatedTokenAccountIdempotentInstruction(K, wsol, K, SOLM), unwrap = createCloseAccountInstruction(wsol, K, K);
  const init = (s, o = {}) => dlmmIx("initialize_position", { lowerBinId: -5, width: 11 }, { payer: K, position: position.publicKey, lb_pair: s.pool, owner: K, ...o });
  const open = (s, { add = {}, own = {} } = {}) => [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }), init(s, own), mk(s), mkSol,
    SystemProgram.transfer({ fromPubkey: K, toPubkey: wsol, lamports: 1000 }), createSyncNativeInstruction(wsol), dlmmIx("add_liquidity_by_strategy2", liq, named(s, add)), unwrap];
  const take = (s, o) => [dlmmIx("remove_liquidity_by_range2", { fromBinId: -5, toBinId: 5, bpsToRemove: 10000, remainingAccountsInfo: { slices: [] } }, named(s, o)), dlmmIx("claim_fee2", { minBinId: -5, maxBinId: 5, remainingAccountsInfo: { slices: [] } }, named(s, o))];
  const shut = (rent = K, name = "close_position_if_empty") => dlmmIx(name, {}, { position: position.publicKey, sender: K, rent_receiver: rent });
  const sendCoin = (s, to, who) => [createAssociatedTokenAccountIdempotentInstruction(K, to, who, s.m, s.prog), createTransferCheckedInstruction(s.k, s.m, to, K, 5n, 8, [], s.prog)];
  const home = (s) => [...sendCoin(s, s.o, O), createCloseAccountInstruction(s.k, K, K, [], s.prog)], newArray = dlmmIx("initialize_bin_array", { index: new BN(7) }, { lb_pair: A.pool, bin_array: X, funder: K }), pay = (to) => SystemProgram.transfer({ fromPubkey: K, toPubkey: to, lamports: 1000 }), P1 = [position];
  return [
    ["One: open a wall in a listed pool", true, tx(...open(A)), P1],
    ["One: open a wall in a second listed pool (another coin, Token-2022)", true, tx(...open(B)), P1],
    ["One: withdraw, claim fees and close in a listed pool", true, tx(mk(A), mkSol, ...take(A), shut(), unwrap), []],
    ["One: withdraw, claim fees and close in the second pool (close_position2)", true, tx(mk(B), mkSol, ...take(B), shut(K, "close_position2"), unwrap), []],
    ["One: a coin home to the owner", true, tx(...home(A)), []],
    ["One: the second coin home to the owner, then the SOL", true, tx(...home(B), pay(O)), []],
    ["One: open in a pool that isn't listed", false, tx(...open(off)), P1],
    ["One: withdraw from a pool that isn't listed", false, tx(...take(off)), []],
    ["One: SOL to someone else", false, tx(pay(X)), []],
    ["One: a coin to someone else", false, tx(...sendCoin(A, A.x, X)), []],
    ["One: the Token-2022 coin to someone else", false, tx(...sendCoin(B, B.x, X)), []],
    ["One: a coin that isn't listed, even to the owner", false, tx(...sendCoin(other, other.o, O)), []],
    ["One: withdraw into someone else's token accounts", false, tx(...take(A, { user_token_x: A.x, user_token_y: getAssociatedTokenAddressSync(SOLM, X, true) })), []],
    ["One: withdraw one pool into another coin's account", false, tx(...take(A, { user_token_x: B.k })), []],
    ["One: open one pool with another coin's account", false, tx(...open(A, { add: { user_token_x: B.k } })), P1],
    ["One: open a position in one listed pool, fund another", false, tx(init(A), dlmmIx("add_liquidity_by_strategy2", liq, named(B))), P1],
    ["One: add liquidity to a position opened elsewhere", false, tx(dlmmIx("add_liquidity_by_strategy2", liq, named(A))), []],
    ["One: a position owned by someone else", false, tx(...open(A, { own: { owner: X } })), P1],
    ["One: close with the rent to someone else", false, tx(shut(X)), []],
    ["One: make someone else the position's operator", false, tx(dlmmIx("update_position_operator", { operator: X }, { position: position.publicKey, owner: K })), []],
    ["One: a limit order in a listed pool", false, tx(dlmmIx("close_limit_order_if_empty", {}, { limit_order: X, owner: K, rent_receiver: K })), []],
    ["One: swap in a listed pool", false, tx(dlmmIx("swap2", { amountIn: new BN(1000), minAmountOut: new BN(0), remainingAccountsInfo: { slices: [] } }, { lb_pair: A.pool, user_token_in: wsol, user_token_out: A.k, user: K })), []],
    ["One: let someone else spend a coin (Approve)", false, tx(createApproveInstruction(A.k, X, K, 5n)), []],
    ["One: hand a coin account to someone else (SetAuthority)", false, tx(createSetAuthorityInstruction(B.k, K, AuthorityType.AccountOwner, X, [], B.prog)), []],
    ["One: spend rent on a new bin array", false, tx(newArray), []],
    ["One: a real open that also makes a new bin array", false, tx(newArray, ...open(A)), P1],
    ["One: a real open with a theft tacked on", false, tx(...open(A), pay(X)), P1],
  ];
}

/** The One Deposit self-test on Turnkey: a throwaway wallet made with the biggest basket, signing only (nothing is sent). */
export async function selftestOne({ dir, cfg, say = console.log }) {
  const key = loadTurnkeyKey(tkKeyFile(dir));
  const owner = Keypair.generate().publicKey.toBase58(); // throwaway, never stored
  say(`One Deposit self-test: making a throwaway test keeper wallet with ${ONE_TEST_BASKET.length} stand-in pools (owner ${owner.slice(0, 4)}…)`);
  const w = await createKeeperWallet({ key, orgId: cfg.turnkeyOrgId, owner, basket: ONE_TEST_BASKET });
  const bh = await new Connection(cfg.rpc).getLatestBlockhash().then((r) => r.blockhash).catch(() => "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi");
  const results = await signCases({ key, w, cases: oneCases({ keeper: w.keeper, owner, bh }), say });
  const pass = results.every((r) => r.ok);
  const out = { pass, at: Date.now(), policyVersion: onePolicyVersion(), testWallet: w.keeper, testSubOrg: w.subOrgId, results };
  writeFileSync(selftestOneFile(dir), JSON.stringify(out, null, 2), { mode: 0o600 });
  say(pass ? `One Deposit self-test passed: ${results.length} of ${results.length}. One Deposit can start.` : `One Deposit self-test FAILED: ${results.filter((r) => !r.ok).length} case(s) wrong. One Deposit stays off.`);
  return out;
}
/** Whether that self-test passed here, for exactly today's One Deposit rules. */
export const onePassed = (dir) => { try { const t = JSON.parse(readFileSync(selftestOneFile(dir), "utf8")); return t.pass === true && t.policyVersion === onePolicyVersion(); } catch { return false; } };

/**
 * The hosted-keeper options this guardian can offer (reported in its heartbeat): "sniper" when the limit-order
 * self-test passed for the current limit-order policy, "dlmmPro" when the DLMM Pro one did, "router" when the Router
 * one did (a new file, so the Router stays off until turnkey-selftest-router passes here). Hosted keepers themselves
 * still need the main self-test (hostedEnabled).
 * Note: a limit-order self-test that already passed (its file is kept, and the limit-order policy is unchanged since
 * 1.3.x) counts as soon as 1.4.0 runs, so the Sniper shows on /run right away. To offer it only after a deliberate
 * re-run, move turnkey-selftest-limit-orders.json aside before installing, then run the self-test again.
 */
export function hostedFeatures(dir) {
  const passed = (file, version) => { try { const t = JSON.parse(readFileSync(file, "utf8")); return t.pass === true && t.policyVersion === version; } catch { return false; } };
  return [
    ...(passed(selftestLimitOrdersFile(dir), limitOrderPolicyVersion()) ? ["sniper"] : []),
    ...(passed(selftestDlmmProFile(dir), dlmmProPolicyVersion()) ? ["dlmmPro"] : []),
    ...(passed(selftestRouterFile(dir), routerPolicyVersion()) ? ["router"] : []),
  ];
}
