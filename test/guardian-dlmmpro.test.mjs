// Hosted keepers and DLMM Pro (beta): the Turnkey policy (guardian-src/policy.mjs) only lets a keeper wallet use DLMM Pro
// when it was made with dlmmPro: true and its owner's DLMM Pro pool, and then only owned, paid and paid out to the
// keeper, with liquidity only into a position opened in the same transaction. Without the flag the policy text is
// byte-for-byte what it was before. Checked offline with test/turnkey-eval.mjs (an approximation of Turnkey); the live
// check is `node morph-guardian.mjs turnkey-selftest-dlmm-pro` (guardian-src/selftest.mjs).
// Run: node --test test/guardian-dlmmpro.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { addresses, condition, keeperPolicy, P, SOL_MINT, DLMM_PRO, DLMM_PRO_OK, PRO_ACCOUNTS } from "../guardian-src/policy.mjs";
import { policyVersion, limitOrderPolicyVersion, dlmmProPolicyVersion, dlmmProCases, PRO_TEST_POOL } from "../guardian-src/selftest.mjs";
import { checkKeeperWallet, idlHash } from "../guardian-src/turnkey.mjs";
import { buildOpenPosition, buildClosePosition } from "../netlify/lib/dlmmpro.mjs";
import { compileShape } from "../netlify/lib/dlmmpro-shape.mjs";
import { world, withPosition, bell, seeded, sdk as proSdk } from "./dlmmpro-mock.mjs";
import { allows, refusedBy } from "./turnkey-eval.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg;
const IDL = DLMM.IDL ?? dlmmPkg.IDL, PRO_IDL = proSdk.DlmmProIDL;
const idls = { [P.DLMM]: IDL, [DLMM_PRO]: PRO_IDL };
const kp = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => n));
const KEEPER = kp(11).publicKey.toBase58(), OWNER = kp(12).publicKey.toBase58(), STRANGER = kp(13).publicKey;
const POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", MORPH = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const base = { keeper: KEEPER, owner: OWNER, pool: POOL, mintX: MORPH, mintY: SOL_MINT };
const off = condition(addresses(base)), on = condition(addresses({ ...base, dlmmPro: true, proPool: PRO_TEST_POOL }));

test("off (the default): the policy text, its fingerprint and the limit-order policy are exactly what they were", () => {
  assert.equal(policyVersion(), "bdad4e5730b68423");
  assert.equal(limitOrderPolicyVersion(), "1b29929766364726", "the Sniper's policy is unchanged too");
  const c = condition(addresses({ keeper: SOL_MINT, owner: "11111111111111111111111111111112", pool: POOL, mintX: MORPH, mintY: SOL_MINT }));
  assert.equal(createHash("sha256").update(c).digest("hex"), "64d6e5ff58732c5bcc0965eb69322bc01c88f7caada15ba05d513ca252b76c0b");
  for (const v of [false, "yes", 1, undefined]) assert.equal(condition(addresses({ ...base, dlmmPro: v, proPool: PRO_TEST_POOL })), off, `dlmmPro: ${v}`);
  const keys = Object.keys(addresses({ ...base, proPool: PRO_TEST_POOL }));
  assert.ok(!keys.includes("dlmmPro") && !keys.includes("proPool"));
  assert.deepEqual(keeperPolicy(base, "u1"), keeperPolicy({ ...base, dlmmPro: false, proPool: PRO_TEST_POOL }, "u1"));
  assert.ok(!off.includes(DLMM_PRO));
  for (const n of DLMM_PRO_OK) assert.ok(!off.includes(`'${n}'`), n);
  assert.notEqual(dlmmProPolicyVersion(), policyVersion());
  assert.notEqual(dlmmProPolicyVersion(), limitOrderPolicyVersion());
});

test("on: needs the owner's DLMM Pro pool; names the DLMM Pro program and only its allowed instructions; every rule bracketed", () => {
  assert.throws(() => addresses({ ...base, dlmmPro: true }), "no pool");
  assert.throws(() => addresses({ ...base, dlmmPro: true, proPool: "not-a-key" }));
  assert.throws(() => addresses({ ...base, dlmmPro: true, proPool: POOL }), /separate/);
  assert.ok(on.includes(`'${DLMM_PRO}'`) && on.includes(`'${PRO_TEST_POOL}'`));
  for (const n of DLMM_PRO_OK) assert.ok(on.includes(`'${n}'`), n);
  for (const bad of ["expand_position", "swap", "update_position_delegate_permission", "lock_permanent_position", "add_liquidity", "add_liquidity_imbalance", "claim_reward", "open_limit_order"]) assert.ok(!on.includes(`'${bad}'`), bad);
  assert.ok(on.startsWith(off.slice(0, 200)));
  let depth = 0;
  for (let i = 0; i < on.length; i++) { const ch = on[i]; if (ch === "(") depth++; else if (ch === ")") depth--; else if (on.startsWith("||", i)) assert.ok(depth >= 1, "|| outside brackets"); }
  assert.ok(!/[\n"`]/.test(on));
});

test("every named account a DLMM Pro rule reads is one that instruction has in the pinned SDK's IDL", () => {
  for (const n of DLMM_PRO_OK) {
    const def = PRO_IDL.instructions.find((i) => i.name === n);
    assert.ok(def, n);
    const names = def.accounts.map((a) => a.name);
    for (const a of PRO_ACCOUNTS[n]) assert.ok(names.includes(a), `${n}.${a}`);
  }
});

test("on: the self-test's DLMM Pro cases come out as the self-test expects; the base policy refuses them all", () => {
  for (const [name, want, tx] of dlmmProCases({ keeper: KEEPER, owner: OWNER })) {
    const got = allows(on, tx, { keeper: KEEPER, idls });
    assert.equal(got, want, `${name}: ${got ? "allowed" : `refused by ${refusedBy(on, tx, { keeper: KEEPER, idls }).map((r) => r.slice(0, 90)).join(" | ")}`}`);
    assert.equal(allows(off, tx, { keeper: KEEPER, idls }), false, `off must refuse: ${name}`);
  }
  // a limit-order wallet doesn't get DLMM Pro either
  const lo = condition(addresses({ ...base, limitOrders: true }));
  assert.equal(allows(lo, dlmmProCases({ keeper: KEEPER, owner: OWNER })[0][2], { keeper: KEEPER, idls }), false);
});

// ---- the keeper's real transactions, as netlify/lib/dlmmpro.mjs builds them (mocked chain from dlmmpro-mock.mjs) ----
async function realWorld() {
  const w = await world({ tickSpacing: 10 });
  const keeper = w.owner.toBase58(), owner = seeded(30).toBase58();
  // the DLMM pool (any coin/SOL DLMM pool of this coin) and the DLMM Pro pool from the mocked world
  const cond = condition(addresses({ keeper, owner, pool: POOL, mintX: w.tokenX.toBase58(), mintY: SOL_MINT, dlmmPro: true, proPool: w.pool.toBase58() }));
  return { w, keeper, owner, cond };
}
const openArgs = (w, maxRanges = 5) => ({ client: w.client, pool: w.pool, owner: w.owner, nftMint: seeded(4),
  compiled: compileShape({ weights: bell, binStepBps: 100, tickSpacing: w.tickSpacing, currentTick: w.tickCurrentId, maxRanges }), amountX: 5_000_000_000, amountY: 20_000_000_000 });

test("one-transaction open (hosted): open + fund in ONE transaction passes the policy", async () => {
  const { w, keeper, cond } = await realWorld();
  const r = await buildOpenPosition({ ...openArgs(w), oneTx: true });
  assert.equal(r.txs.length, 1);
  const names = r.txs[0].tx.instructions.filter((ix) => ix.programId.toBase58() === DLMM_PRO).map((ix) => PRO_IDL.instructions.find((d) => Buffer.from(d.discriminator).equals(Buffer.from(ix.data).subarray(0, 8))).name);
  assert.deepEqual(names, ["open_position", "add_liquidity_by_weight"]);
  assert.equal(allows(cond, r.txs[0].tx, { keeper, idls }), true, refusedBy(cond, r.txs[0].tx, { keeper, idls }).join(" | "));
});

test("one-transaction open: a shape too big for one transaction is refused with a plain reason, never split", async () => {
  const { w } = await realWorld();
  await assert.rejects(buildOpenPosition({ ...openArgs(w, 45), oneTx: true }), (e) => e.code === "ONE_TX" && /one transaction/.test(e.message) && /fewer ranges/.test(e.message));
  // the default (self-run) build is unchanged: it still splits big shapes, and the policy refuses the later pieces,
  // which is why a hosted keeper only ever uses oneTx
  const { keeper, cond } = await realWorld();
  const big = await buildOpenPosition(openArgs(w, 45));
  assert.ok(big.txs.length > 1);
  assert.ok(big.txs.slice(1).some(({ tx }) => !allows(cond, tx, { keeper, idls })), "a later piece funds a position opened earlier: refused");
});

test("one-transaction open: hostile variants are refused", async () => {
  const { w, keeper, cond } = await realWorld();
  const fresh = async () => (await buildOpenPosition({ ...openArgs(w), oneTx: true })).txs[0].tx;
  const proIx = (tx, name) => tx.instructions.find((ix) => ix.programId.toBase58() === DLMM_PRO && Buffer.from(ix.data).subarray(0, 8).equals(Buffer.from(PRO_IDL.instructions.find((d) => d.name === name).discriminator)));
  const at = (name, acct) => PRO_IDL.instructions.find((d) => d.name === name).accounts.findIndex((a) => a.name === acct);
  const swap = async (name, acct, to = STRANGER) => { const tx = await fresh(); const ix = proIx(tx, name); ix.keys[at(name, acct)] = { ...ix.keys[at(name, acct)], pubkey: to }; return tx; };
  const refused = (tx, what) => assert.equal(allows(cond, tx, { keeper, idls }), false, what);
  refused(await swap("open_position", "owner"), "a position owned by a stranger");
  refused(await swap("open_position", "payer"), "paid by a stranger");
  refused(await swap("open_position", "pool"), "opened in another pool");
  refused(await swap("add_liquidity_by_weight", "position", proSdk.derivePosition(seeded(44))), "funding a position the transaction didn't open");
  refused(await swap("add_liquidity_by_weight", "user_token_x"), "funded from a stranger's coin account");
  refused(await swap("add_liquidity_by_weight", "user_token_y"), "funded from a stranger's SOL account");
  refused(await swap("add_liquidity_by_weight", "pool"), "funding in another pool");
  const t = await fresh(); t.add(SystemProgram.transfer({ fromPubkey: w.owner, toPubkey: STRANGER, lamports: 1 }));
  refused(t, "an open with a theft tacked on");
  // another keeper wallet's policy never signs it
  assert.equal(allows(condition(addresses({ ...base, dlmmPro: true, proPool: w.pool.toBase58() })), await fresh(), { keeper: KEEPER, idls }), false);
});

test("closing a DLMM Pro position (the hosted withdrawal) passes; rent or tokens to a stranger is refused", async () => {
  const { w, keeper, cond } = await realWorld();
  const nftMint = await withPosition(w, [{ lo: -1300, hi: -1250, liquidity: 1000, feeX: 5 }, { lo: -1250, hi: -1200, liquidity: 1000 }, { lo: -1200, hi: -1150 }]);
  const r = await buildClosePosition({ client: w.client, nftMint, owner: w.owner });
  for (const { tx, labels } of r.txs) assert.equal(allows(cond, tx, { keeper, idls }), true, `${labels.join(",")}: ${refusedBy(cond, tx, { keeper, idls }).join(" | ")}`);
  const last = r.txs[r.txs.length - 1].tx, close = last.instructions.find((ix) => ix.programId.toBase58() === DLMM_PRO && Buffer.from(ix.data).subarray(0, 8).equals(Buffer.from(PRO_IDL.instructions.find((d) => d.name === "close_position").discriminator)));
  const k = PRO_IDL.instructions.find((d) => d.name === "close_position").accounts.findIndex((a) => a.name === "rent_receiver");
  close.keys[k] = { ...close.keys[k], pubkey: STRANGER };
  assert.equal(allows(cond, last, { keeper, idls }), false, "close with the rent to a stranger");
});

test("Turnkey read-back: a DLMM Pro wallet must have exactly the DLMM and DLMM Pro interfaces; others exactly one", () => {
  const idl = JSON.stringify(IDL), pro = JSON.stringify(PRO_IDL);
  const want = { ownerUserId: "o", daUserId: "d", keeper: KEEPER, ownerHex: "aa", guardianHex: "bb", policy: { effect: "EFFECT_ALLOW", condition: "c", consensus: "x" }, dlmm: P.DLMM, idl };
  const got = (ifs) => ({ rootQuorum: { threshold: 1, userIds: ["o"] },
    users: [{ userId: "o", apiKeys: [{ credential: { publicKey: "aa" } }] }, { userId: "d", apiKeys: [{ credential: { publicKey: "bb" } }] }],
    policies: [{ effect: "EFFECT_ALLOW", condition: "c", consensus: "x" }], wallets: [{}], accounts: [{ address: KEEPER, addressFormat: "ADDRESS_FORMAT_SOLANA" }], interfaces: ifs });
  const dl = { smartContractAddress: P.DLMM, smartContractInterface: idl }, dp = { smartContractAddress: DLMM_PRO, smartContractInterface: pro };
  assert.deepEqual(checkKeeperWallet(got([dl]), want), []);
  assert.ok(checkKeeperWallet(got([dl, dp]), want).length, "an extra interface on a plain wallet is flagged");
  const wantPro = { ...want, pro: { address: DLMM_PRO, idl: pro } };
  assert.deepEqual(checkKeeperWallet(got([dl, dp]), wantPro), []);
  assert.deepEqual(checkKeeperWallet(got([dp, dl]), wantPro), [], "order doesn't matter");
  assert.ok(checkKeeperWallet(got([dl]), wantPro).length, "missing DLMM Pro interface");
  assert.ok(checkKeeperWallet(got([dl, { ...dp, smartContractInterface: idl }]), wantPro).length, "wrong DLMM Pro IDL");
  assert.ok(checkKeeperWallet(got([dl, dp, dp]), wantPro).length, "a duplicate");
  assert.equal(idlHash(pro), idlHash(JSON.stringify(JSON.parse(pro))));
});
