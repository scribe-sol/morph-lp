// Hosted keepers and the Sniper's limit orders (beta): the Turnkey policy (guardian-src/policy.mjs) only lets a keeper
// wallet place, cancel and close limit orders when that wallet was made with limitOrders: true, and then only owned,
// paid and sent by the keeper, from and back into its own token accounts, in its own pool. Without the flag the policy
// text is byte-for-byte what it was before. Checked offline with test/turnkey-eval.mjs (an approximation of Turnkey);
// the live check is `node morph-guardian.mjs turnkey-selftest-limit-orders` (guardian-src/selftest.mjs).
// Run: node --test test/guardian-limitorders.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { addresses, condition, keeperPolicy, P, SOL_MINT, DLMM_OK, DLMM_LIMIT_ORDERS } from "../guardian-src/policy.mjs";
import { policyVersion, limitOrderPolicyVersion, limitOrderCases } from "../guardian-src/selftest.mjs";
import { buildSniperPlace, buildSniperCancel } from "../netlify/lib/sniper-tx.mjs";
import { allows, refusedBy } from "./turnkey-eval.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg;
const IDL = DLMM.IDL ?? dlmmPkg.IDL;
const idls = { [P.DLMM]: IDL };
const seed = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => n));
const KEEPER = seed(11).publicKey.toBase58(), OWNER = seed(12).publicKey.toBase58(), STRANGER = seed(13).publicKey;
const POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", MORPH = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const base = { keeper: KEEPER, owner: OWNER, pool: POOL, mintX: MORPH, mintY: SOL_MINT };
const off = condition(addresses(base)), on = condition(addresses({ ...base, limitOrders: true }));

test("off (the default): the policy text and its fingerprint are exactly what they were before the Sniper", () => {
  // fingerprints from the commit before limit orders existed (7dda763): every existing self-test stays valid
  assert.equal(policyVersion(), "bdad4e5730b68423");
  const kp = SOL_MINT, k = "11111111111111111111111111111112";
  const c = condition(addresses({ keeper: kp, owner: k, pool: POOL, mintX: MORPH, mintY: SOL_MINT }));
  assert.equal(createHash("sha256").update(c).digest("hex"), "64d6e5ff58732c5bcc0965eb69322bc01c88f7caada15ba05d513ca252b76c0b");
  assert.equal(condition(addresses({ ...base, limitOrders: false })), off);
  assert.equal(condition(addresses({ ...base, limitOrders: "yes" })), off, "only a real true turns it on");
  assert.deepEqual(Object.keys(addresses(base)).includes("limitOrders"), false);
  assert.deepEqual(keeperPolicy(base, "u1"), keeperPolicy({ ...base, limitOrders: false }, "u1"));
  for (const n of DLMM_LIMIT_ORDERS) assert.ok(!off.includes(`'${n}'`), n);
  assert.notEqual(limitOrderPolicyVersion(), policyVersion());
});

test("on: names the three limit-order instructions and nothing else new; every rule is still bracketed", () => {
  for (const n of [...DLMM_OK, ...DLMM_LIMIT_ORDERS]) assert.ok(on.includes(`'${n}'`), n);
  for (const bad of ["swap", "update_position_operator", "initialize_position_by_operator", "place_limit_order2", "update_limit_order"]) assert.ok(!on.includes(`'${bad}'`), bad);
  assert.ok(on.startsWith(off.slice(0, 200)), "the same rules first");
  let depth = 0;
  for (let i = 0; i < on.length; i++) { const ch = on[i]; if (ch === "(") depth++; else if (ch === ")") depth--; else if (on.startsWith("||", i)) assert.ok(depth >= 1, "|| outside brackets"); }
  assert.ok(!/[\n"`]/.test(on));
});

test("the evaluator agrees with the base policy on Morph's own moves and refuses theft (sanity check of the helper)", () => {
  const cases = limitOrderCases({ keeper: KEEPER, owner: OWNER });
  // the base policy refuses every limit-order case, the allowed ones included
  for (const [name, , tx] of cases) assert.equal(allows(off, tx, { keeper: KEEPER, idls }), false, `off must refuse: ${name}`);
  // a 1-lamport transfer to a stranger is refused by both
  const t = cases[0][2];
  const theft = new (t.constructor)(); theft.add(SystemProgram.transfer({ fromPubkey: new PublicKey(KEEPER), toPubkey: STRANGER, lamports: 1 }));
  theft.recentBlockhash = t.recentBlockhash; theft.feePayer = new PublicKey(KEEPER);
  for (const c of [off, on]) assert.equal(allows(c, theft, { keeper: KEEPER, idls }), false);
  // ...and a transfer to the owner is allowed by both (the "send home" path)
  const home = new (t.constructor)(); home.add(SystemProgram.transfer({ fromPubkey: new PublicKey(KEEPER), toPubkey: new PublicKey(OWNER), lamports: 1 }));
  home.recentBlockhash = t.recentBlockhash; home.feePayer = new PublicKey(KEEPER);
  for (const c of [off, on]) assert.equal(allows(c, home, { keeper: KEEPER, idls }), true);
  // another wallet's policy never signs for this one
  assert.equal(allows(on, cases[1][2], { keeper: OWNER, idls }), false);
});

test("on: the self-test's limit-order cases come out as the self-test expects (allowed moves signed, every hostile variant refused)", () => {
  for (const [name, want, tx] of limitOrderCases({ keeper: KEEPER, owner: OWNER })) {
    const got = allows(on, tx, { keeper: KEEPER, idls });
    assert.equal(got, want, `${name}: ${got ? "allowed" : `refused by ${refusedBy(on, tx, { keeper: KEEPER, idls }).map((r) => r.slice(0, 90)).join(" | ")}`}`);
  }
});

// the keeper's real transactions: built by netlify/lib/sniper-tx.mjs with the pinned SDK, for the keeper wallet, in its pool
function pool({ pair = new PublicKey(POOL), activeId = 1000 } = {}) {
  const conn = new Connection("http://127.0.0.1:9"); // never reached
  conn.getLatestBlockhash = async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 });
  const d = Object.create(DLMM.prototype);
  Object.assign(d, { program: dlmmPkg.createProgram(conn), pubkey: pair, opt: {}, binArrayBitmapExtension: null,
    lbPair: { activeId, binStep: 100, reserveX: seed(6).publicKey, reserveY: seed(7).publicKey, parameters: { functionType: 2 }, rewardInfos: [] },
    tokenX: { mint: { address: new PublicKey(MORPH), decimals: 6 }, owner: new PublicKey(P.TOKEN), transferHookAccountMetas: [] },
    tokenY: { mint: { address: new PublicKey(SOL_MINT), decimals: 9 }, owner: new PublicKey(P.TOKEN), transferHookAccountMetas: [] },
    createBinArraysIfNeeded: async () => [] });
  return d;
}
const bid = { type: "place", side: "bid", rung: 0, bins: [{ id: 946, amount: 0.01 }, { id: 947, amount: 0.01 }], ref: 0.001 };
const ask = { type: "place", side: "ask", rung: 0, bins: [{ id: 1012, amount: 33 }, { id: 1013, amount: 33 }], ref: 0.001, floor: 0.001 };

test("on: the Sniper's own place / cancel transactions (as the keeper builds them) pass; the same with the owner off, refused", async () => {
  const o = { wallet: KEEPER, pool: POOL, newKeypair: () => seed(20) };
  const txs = [(await buildSniperPlace(pool(), bid, o)).tx, (await buildSniperPlace(pool(), ask, o)).tx,
    (await buildSniperCancel(pool(), { type: "cancel", id: seed(20).publicKey.toBase58(), side: "bid", bins: [946, 947] }, { wallet: KEEPER, pool: POOL })).tx];
  for (const tx of txs) {
    assert.equal(allows(on, tx, { keeper: KEEPER, idls }), true, refusedBy(on, tx, { keeper: KEEPER, idls }).join(" | "));
    assert.equal(allows(off, tx, { keeper: KEEPER, idls }), false, "a wallet made without limit orders refuses them");
  }
});

test("on: hostile variants of the keeper's real transactions are refused", async () => {
  const o = { wallet: KEEPER, pool: POOL, newKeypair: () => seed(20) };
  const dl = (tx, disc) => tx.instructions.find((ix) => ix.programId.toBase58() === P.DLMM && Buffer.from(ix.data).subarray(0, 8).toString("hex") === disc);
  const PLACE = "6cb021ba92e501c5", CANCEL = "849c841f4328e861", CLOSE = "397c249b7ef95dab";
  const swap = (tx, disc, k) => { const ix = dl(tx, disc); ix.keys[k] = { ...ix.keys[k], pubkey: STRANGER }; return tx; };
  const refused = (tx, what) => assert.equal(allows(on, tx, { keeper: KEEPER, idls }), false, what);
  // place: owner, payer, sender, user token account, pool
  for (const [k, what] of [[6, "order owned by a stranger"], [5, "paid by a stranger"], [8, "sent by a stranger"], [7, "from a stranger's token account"], [0, "in another pool"]]) {
    refused(swap((await buildSniperPlace(pool(), bid, o)).tx, PLACE, k), `dip order ${what}`);
    refused(swap((await buildSniperPlace(pool(), ask, o)).tx, PLACE, k), `take-profit ${what}`);
  }
  // a whole order built for another pool
  refused((await buildSniperPlace(pool({ pair: STRANGER }), bid, { ...o, pool: STRANGER.toBase58() })).tx, "built for another pool");
  // cancel: proceeds to a stranger, a stranger as owner, another pool; close: rent to a stranger
  const c = async () => (await buildSniperCancel(pool(), { type: "cancel", id: seed(20).publicKey.toBase58(), side: "bid", bins: [946, 947] }, { wallet: KEEPER, pool: POOL })).tx;
  for (const [k, what] of [[7, "coin to a stranger"], [8, "SOL to a stranger"], [9, "a stranger as owner"], [0, "another pool"]]) refused(swap(await c(), CANCEL, k), `cancel: ${what}`);
  refused(swap(await c(), CLOSE, 2), "close: rent to a stranger");
  refused(swap(await c(), CLOSE, 1), "close: a stranger as owner");
  // an extra transfer to a stranger, or an unknown Meteora instruction alongside a real place
  const t1 = (await buildSniperPlace(pool(), bid, o)).tx; t1.add(SystemProgram.transfer({ fromPubkey: new PublicKey(KEEPER), toPubkey: STRANGER, lamports: 1 }));
  refused(t1, "a place with a theft tacked on");
  const t2 = (await buildSniperPlace(pool(), ask, o)).tx; const ix = dl(t2, PLACE);
  const op = IDL.instructions.find((i) => i.name === "update_position_operator");
  t2.add({ programId: ix.programId, keys: [{ pubkey: seed(21).publicKey, isSigner: false, isWritable: true }, { pubkey: new PublicKey(KEEPER), isSigner: true, isWritable: false }], data: Buffer.concat([Buffer.from(op.discriminator), STRANGER.toBuffer()]) });
  refused(t2, "an unknown Meteora instruction (operator) next to a real place");
  const t3 = (await buildSniperPlace(pool(), ask, o)).tx; const ix3 = dl(t3, PLACE);
  t3.add({ programId: ix3.programId, keys: ix3.keys, data: Buffer.concat([Buffer.from("ffffffffffffffff", "hex"), Buffer.alloc(4)]) });
  refused(t3, "a Meteora instruction the IDL doesn't name");
});
