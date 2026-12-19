// Hosted keepers and the Multi-pool Router: the Turnkey policy (guardian-src/policy.mjs) lets a keeper wallet make its
// Meteora moves in another pool only when it was made with that pool in routerPools (fixed at creation, at most
// ROUTER_MAX_POOLS, never the owner's own pool), by the same rules as in its own pool; limit orders stay in the owner's
// pool; money still only goes back to the owner. Without routerPools the policy text is byte-for-byte what it was.
// Checked offline with test/turnkey-eval.mjs (an approximation of Turnkey); the live check is
// `node morph-guardian.mjs turnkey-selftest-router` (guardian-src/selftest.mjs).
// Run: node --test test/guardian-router.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { addresses, condition, keeperPolicy, P, SOL_MINT } from "../guardian-src/policy.mjs";
import { policyVersion, limitOrderPolicyVersion, dlmmProPolicyVersion, routerPolicyVersion, routerCases, limitOrderCases, ROUTER_STRANGER_POOL,
  hostedFeatures, selftestRouterFile, selftestLimitOrdersFile } from "../guardian-src/selftest.mjs";
import { checkKeeperWallet } from "../guardian-src/turnkey.mjs";
import { ROUTER_MAX_POOLS } from "../netlify/lib/hosted.mjs";
import { allows, refusedBy } from "./turnkey-eval.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg;
const idls = { [P.DLMM]: DLMM.IDL ?? dlmmPkg.IDL };
const kp = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => n));
const KEEPER = kp(21).publicKey.toBase58(), OWNER = kp(22).publicKey.toBase58();
const POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", RP = "DJD7PcRvHXgftTFwgWV2mihbAMLsPrgKPNSVnPxKJ8vR", MORPH = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const base = { keeper: KEEPER, owner: OWNER, pool: POOL, mintX: MORPH, mintY: SOL_MINT };
const off = condition(addresses(base)), on = condition(addresses({ ...base, routerPools: [RP] }));

test("no Router pools (the default): the policy text and every fingerprint are exactly what they were", () => {
  assert.equal(policyVersion(), "bdad4e5730b68423");
  assert.equal(limitOrderPolicyVersion(), "1b29929766364726");
  for (const v of [null, undefined, []]) assert.equal(condition(addresses({ ...base, routerPools: v })), off, JSON.stringify(v));
  assert.ok(!Object.keys(addresses({ ...base, routerPools: [] })).includes("routerPools"));
  assert.deepEqual(keeperPolicy(base, "u1"), keeperPolicy({ ...base, routerPools: [] }, "u1"));
  assert.ok(!off.includes(RP));
  const fps = [policyVersion(), limitOrderPolicyVersion(), dlmmProPolicyVersion(), routerPolicyVersion()];
  assert.equal(new Set(fps).size, 4, "the Router self-test has its own fingerprint (a new self-test before it is offered)");
});

test("Router pools: a fixed list of at most ROUTER_MAX_POOLS other pools, each a real address, never the own pool, no repeats", () => {
  assert.equal(ROUTER_MAX_POOLS, 1);
  assert.throws(() => addresses({ ...base, routerPools: [RP, ROUTER_STRANGER_POOL] }), /at most 1 other pool/);
  assert.throws(() => addresses({ ...base, routerPools: [POOL] }), /another DLMM pool/);
  assert.throws(() => addresses({ ...base, routerPools: ["not-a-key"] }));
  assert.throws(() => addresses({ ...base, routerPools: RP }), /at most/, "a string, not a list");
  assert.ok(on.includes(`'${RP}'`) && on.includes(`'${POOL}'`));
  assert.ok(keeperPolicy({ ...base, routerPools: [RP] }, "u1").notes.includes(`Router pools: ${RP}`));
  let depth = 0;
  for (let i = 0; i < on.length; i++) { const ch = on[i]; if (ch === "(") depth++; else if (ch === ")") depth--; else if (on.startsWith("||", i)) assert.ok(depth >= 1, "|| outside brackets"); }
  assert.equal(depth, 0);
  assert.ok(!/[\n"`]/.test(on));
});

test("the self-test's Router cases: a move into the listed pool allowed; a pool off the list, theft or a withdraw to anyone but the owner refused", () => {
  const cases = routerCases({ keeper: KEEPER, owner: OWNER });
  assert.ok(cases.filter((c) => c[1]).length >= 3 && cases.filter((c) => !c[1]).length >= 6);
  for (const [name, want, tx] of cases) {
    const got = allows(on, tx, { keeper: KEEPER, idls });
    assert.equal(got, want, `${name}: ${got ? "allowed" : `refused by ${refusedBy(on, tx, { keeper: KEEPER, idls }).map((r) => r.slice(0, 90)).join(" | ")}`}`);
    // a wallet made without the Router pool refuses every move in it
    if (name.includes("in the Router pool")) assert.equal(allows(off, tx, { keeper: KEEPER, idls }), false, `off must refuse: ${name}`);
  }
});

test("Router + limit orders in one policy: limit orders still only in the owner's own pool", () => {
  const both = condition(addresses({ ...base, limitOrders: true, routerPools: [RP] }));
  for (const [name, want, tx] of limitOrderCases({ keeper: KEEPER, owner: OWNER, otherPool: RP })) {
    assert.equal(allows(both, tx, { keeper: KEEPER, idls }), want, name);
  }
});

test("a keeper wallet whose policy lacks (or has other) Router pools fails the read-back check", () => {
  const want = { ownerUserId: "o", daUserId: "d", keeper: KEEPER, ownerHex: "aa", guardianHex: "bb", policy: keeperPolicy({ ...base, routerPools: [RP] }, "d") };
  const got = (pol) => ({ policies: [{ effect: pol.effect, condition: pol.condition, consensus: pol.consensus }] });
  assert.ok(!checkKeeperWallet(got(want.policy), want).includes("keeper policy was changed"));
  assert.ok(checkKeeperWallet(got(keeperPolicy(base, "d")), want).includes("keeper policy was changed"));
  assert.ok(checkKeeperWallet(got(keeperPolicy({ ...base, routerPools: [ROUTER_STRANGER_POOL] }, "d")), want).includes("keeper policy was changed"));
});

test("hostedFeatures: router only once the Router self-test passed for today's Router policy (fails closed)", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-feat-"));
  assert.deepEqual(hostedFeatures(dir), []);
  writeFileSync(selftestRouterFile(dir), JSON.stringify({ pass: false, policyVersion: routerPolicyVersion() }));
  assert.deepEqual(hostedFeatures(dir), []);
  writeFileSync(selftestRouterFile(dir), JSON.stringify({ pass: true, policyVersion: "0000000000000000" }));
  assert.deepEqual(hostedFeatures(dir), [], "a self-test of other rules doesn't count");
  writeFileSync(selftestRouterFile(dir), "not json");
  assert.deepEqual(hostedFeatures(dir), []);
  writeFileSync(selftestRouterFile(dir), JSON.stringify({ pass: true, policyVersion: routerPolicyVersion() }));
  assert.deepEqual(hostedFeatures(dir), ["router"]);
  // the Sniper's self-test file doesn't turn the Router on, nor the other way round
  writeFileSync(selftestLimitOrdersFile(dir), JSON.stringify({ pass: true, policyVersion: routerPolicyVersion() }));
  assert.deepEqual(hostedFeatures(dir), ["router"]);
});
