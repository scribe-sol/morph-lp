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
const sdk = proSdk;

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

// ---- the real-money failure of Dec 19 2026 (hosted keeper, FRONTIER/WSOL DLMM Pro pool): "0.05 SOL + 0 coin in 5
// ranges (1 transaction)" failed with "Instruction 6: AnchorError caused by account: position. AccountOwnedByWrongProgram".
// Cause: the program's upgrade (SDK 0.2.0, Dec 18) put pool_authority second in add_liquidity_by_weight (SDK 0.2.0); SDK 0.1.4 built
// the old order, so the program read the position NFT's Token-2022 account where it wants the position.
import { proGuard } from "../keeper-src/dlmmproguard.mjs";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
const POOL_AUTHORITY = "FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru";
const nameOf = (ix) => ix.programId.toBase58() !== DLMM_PRO ? null : PRO_IDL.instructions.find((d) => Buffer.from(d.discriminator).equals(Buffer.from(ix.data).subarray(0, 8)))?.name ?? "?";
async function failingShape() {
  const w = await world({ tickSpacing: 10 }); // token X = the coin, token Y = wrapped SOL, as in that pool
  const weights = bell.map((v, i) => (i - 34 < 0 ? v : 0)); // SOL only: bins below price (as dlmmprorun.mjs does)
  const compiled = compileShape({ weights, firstOffset: -34, binStepBps: 100, tickSpacing: w.tickSpacing, currentTick: w.tickCurrentId, maxRanges: 5, oneSided: "y" });
  const nftMint = seeded(4);
  const r = await buildOpenPosition({ client: w.client, pool: w.pool, owner: w.owner, nftMint, compiled, amountX: "0", amountY: "50000000", oneTx: true });
  const pool = { address: w.pool.toBase58(), tokenXMint: w.tokenX.toBase58(), tokenYMint: SOL_MINT, tokenXProgram: P.TOKEN, tokenYProgram: P.TOKEN };
  return { w, r, compiled, nftMint, tx: r.txs[0].tx, pool, exp: { kind: "open", nftMint, maxWrapLamports: 50_000_000n, maxCoin: 0n, oneTx: true }, opt: { me: w.owner.toBase58(), pool } };
}

test("the program's current layout (SDK 0.2.0) is the pinned IDL's: pool_authority before position in every instruction Morph uses", () => {
  for (const n of [...DLMM_PRO_OK, "expand_position"]) {
    const acc = PRO_IDL.instructions.find((d) => d.name === n).accounts, pa = acc.findIndex((a) => a.name === "pool_authority");
    assert.ok(pa >= 0 && acc[pa].address === POOL_AUTHORITY, `${n} names the pool authority`);
    if (n !== "close_position") assert.ok(pa < acc.findIndex((a) => a.name === "position"), `${n}: pool_authority before position`);
  }
  assert.deepEqual(PRO_IDL.instructions.find((d) => d.name === "add_liquidity_by_weight").accounts.slice(0, 4).map((a) => a.name), ["pool", "pool_authority", "position", "nft_account"]);
});

test("the failing shape (5 ranges, SOL only, SOL = token Y) in one transaction: instruction 6 funds the position open_position just made", async () => {
  const { r, compiled, nftMint, tx, exp, opt, w } = await failingShape();
  assert.equal(compiled.ranges.length, 5); assert.equal(r.txs.length, 1); assert.equal(r.expected.amountX, "0");
  const kinds = tx.instructions.map((ix) => nameOf(ix) ?? ({ [P.BUDGET]: "budget", [P.ATA]: "ata", [P.SYSTEM]: "wrap", [P.TOKEN]: `token${ix.data[0]}` })[ix.programId.toBase58()]);
  assert.deepEqual(kinds, ["budget", "open_position", "ata", "ata", "wrap", "token17", "add_liquidity_by_weight", "token9"]);
  // Anchor checks each account's owner when the instruction starts: replay the owners the chain would have by then
  const position = sdk.derivePosition(nftMint).toBase58(), nftAccount = sdk.findNftAccount(nftMint, w.owner).toBase58();
  const owner = new Map([[w.pool.toBase58(), DLMM_PRO], [nftAccount, TOKEN_2022_PROGRAM_ID.toBase58()]]);
  for (const [i, ix] of tx.instructions.entries()) {
    const n = nameOf(ix); if (!n) continue;
    const at = (a) => ix.keys[PRO_IDL.instructions.find((d) => d.name === n).accounts.findIndex((x) => x.name === a)].pubkey.toBase58();
    assert.equal(at("pool_authority"), POOL_AUTHORITY, `${i} ${n}`);
    assert.equal(at("position"), position, `${i} ${n}: position is the NFT's position PDA`);
    if (n === "open_position") { owner.set(position, DLMM_PRO); continue; } // created here
    assert.equal(i, 6);
    for (const a of ["pool", "position"]) assert.equal(owner.get(at(a)), DLMM_PRO, `instruction ${i} ${n}: ${a} must be owned by DLMM Pro by now`);
    assert.equal(at("nft_account"), nftAccount);
  }
  assert.equal(proGuard(sdk)(tx, exp, opt).why, null, "the keeper's guard passes it");
});

test("that transaction in SDK 0.1.4's order (what failed on chain) is refused by the keeper's guard and by the policy", async () => {
  const { tx, exp, opt, w } = await failingShape();
  const add = tx.instructions[6];
  add.keys = add.keys.filter((k) => k.pubkey.toBase58() !== POOL_AUTHORITY); // 0.1.4 had no pool_authority here
  // the program reads its position (3rd account) from what 0.1.4 put there: the NFT's Token-2022 account
  assert.equal(add.keys[2].pubkey.toBase58(), sdk.findNftAccount(exp.nftMint, w.owner).toBase58());
  assert.match(proGuard(sdk)(tx, exp, opt).why, /instruction 7: pool_authority isn't the program's fixed account/);
  const { keeper, cond } = await realWorld();
  assert.equal(allows(cond, tx, { keeper, idls }), false);
});

test("guard: what the program needs: deposit after the open in the same transaction, writable accounts, a current IDL", async () => {
  const { tx, exp, opt } = await failingShape();
  const g = proGuard(sdk);
  const swapped = Transaction.populate(tx.compileMessage());
  const [o, a] = [1, 6].map((i) => swapped.instructions[i]); swapped.instructions[1] = a; swapped.instructions[6] = o;
  assert.match(g(swapped, exp, opt).why, /funds the position before the open_position/);
  const fundOnly = Transaction.populate(tx.compileMessage()); fundOnly.instructions.splice(1, 1);
  assert.match(g(fundOnly, exp, opt).why, /funds the position before the open_position/, "hosted (oneTx): never a deposit without its open");
  assert.equal(g(fundOnly, { ...exp, oneTx: undefined }, opt).why, null, "self-run: a later deposit transaction is fine");
  // writable is per transaction: a deposit transaction where the position is read-only fails on chain
  fundOnly.instructions[5].keys[2] = { ...fundOnly.instructions[5].keys[2], isWritable: false };
  assert.match(g(fundOnly, { ...exp, oneTx: undefined }, opt).why, /position must be writable/);
  // pool_authority is the program's read-only signer PDA: a writable one is refused
  const wPa = Transaction.populate(tx.compileMessage());
  wPa.instructions[6].keys[1] = { ...wPa.instructions[6].keys[1], isWritable: true };
  assert.match(g(wPa, exp, opt).why, /pool_authority must not be writable/); // one key, one writable flag per transaction
  // an SDK whose IDL predates the program's layout is refused before anything is read
  const old = { ...sdk, DlmmProIDL: { ...PRO_IDL, instructions: PRO_IDL.instructions.map((d) => ({ ...d, accounts: d.accounts.filter((x) => x.name !== "pool_authority" || d.name === "open_position") })) } };
  assert.match(proGuard(old)(tx, exp, opt).why, /older than the program on chain/);
});
