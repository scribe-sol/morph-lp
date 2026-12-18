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
import { condition, addresses, P, SOL_MINT } from "./policy.mjs";
import { createKeeperWallet, loadTurnkeyKey, signTx, refusedByTurnkey, tkKeyFile } from "./turnkey.mjs";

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
  say(pass ? `limit-order self-test passed: ${results.length} of ${results.length}. (Hosted Sniper still needs the rest of its wiring before it can be offered.)` : `limit-order self-test FAILED: ${results.filter((r) => !r.ok).length} case(s) wrong.`);
  return out;
}
