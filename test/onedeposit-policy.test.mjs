// One Deposit's Turnkey policy (guardian-src/policy.mjs, a basket of pools): checked offline with test/turnkey-eval.mjs (an
// approximation of Turnkey); the live check is `node morph-guardian.mjs turnkey-selftest one`. node --test test/onedeposit-policy.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { addresses, condition, keeperPolicy, P, SOL_MINT } from "../guardian-src/policy.mjs";
import * as S from "../guardian-src/selftest.mjs";
import { checkKeeperWallet } from "../guardian-src/turnkey.mjs";
import { MAX_POOLS } from "../netlify/lib/onedeposit.mjs";
import { allows, refusedBy } from "./turnkey-eval.mjs";

const idls = { [P.DLMM]: (dlmmPkg.default ?? dlmmPkg).IDL ?? dlmmPkg.IDL }, pk = () => Keypair.generate().publicKey.toBase58();
const keeper = pk(), owner = pk(), basket = S.ONE_TEST_BASKET, on = condition(addresses({ keeper, owner, basket }));

test("every other wallet's policy is byte for byte what it was (fingerprints from before One Deposit)", () => {
  assert.deepEqual([S.policyVersion(), S.limitOrderPolicyVersion(), S.dlmmProPolicyVersion(), S.routerPolicyVersion()], ["bdad4e5730b68423", "1b29929766364726", "f632f8d1a4a9207b", "eeaab55f746230f3"]);
  const one = { keeper, owner, pool: pk(), mintX: pk(), mintY: SOL_MINT };
  assert.deepEqual(keeperPolicy({ ...one, basket: null }, "u"), keeperPolicy(one, "u"));
  assert.ok(!["bdad4e5730b68423"].includes(S.onePolicyVersion())); assert.ok(!on.includes("bin_array"));
});
test("the self-test's cases: real moves in listed pools allowed, everything else refused", () => {
  const cases = S.oneCases({ keeper, owner }); assert.ok(cases.filter((c) => c[1]).length >= 6 && cases.filter((c) => !c[1]).length >= 18);
  for (const [name, want, tx] of cases) assert.equal(allows(on, tx, { keeper, idls }), want, `${name}: ${refusedBy(on, tx, { keeper, idls }).map((r) => r.slice(0, 100)).join(" | ")}`);
  const few = condition(addresses({ keeper, owner, basket: basket.slice(0, 1) }));
  for (const [name, want, tx] of cases) if (/second/.test(name)) assert.equal(allows(few, tx, { keeper, idls }), false, `a wallet without that pool refuses: ${name}`);
});
test("the basket: 1 to MAX_POOLS real pools, none twice, a coin each, never mixed with the other options", () => {
  const bad = (b, re, more = {}) => assert.throws(() => addresses({ keeper, owner, basket: b, ...more }), re);
  bad([], /1 to/); bad("x", /1 to/); bad([...basket, { ...basket[0], pool: pk() }], /1 to/); bad([basket[0], basket[0]], /twice/); bad([{ ...basket[0], mint: SOL_MINT }], /needs a coin/); bad([{ ...basket[0], program: pk() }], /token program/);
  bad([basket[0], { ...basket[7], program: P.TOKEN22 }], /two token programs/); bad([{ ...basket[0], pool: "a') || ('1' == '1" }], /./);
  for (const more of [{ limitOrders: true }, { dlmmPro: true }, { routerPools: [pk()] }, { pool: pk() }]) bad(basket, /nothing but its pools/, more);
  assert.throws(() => addresses({ keeper, owner: keeper, basket }), /separate wallet/);
  assert.equal(basket.length, MAX_POOLS); assert.ok(on.length < 9000, `policy length ${on.length}`); assert.ok(!/[\n"`]|undefined|null/.test(on));
  let depth = 0; for (let i = 0; i < on.length; i++) { if (on[i] === "(") depth++; else if (on[i] === ")") depth--; else if (on.startsWith("||", i)) assert.ok(depth >= 1); } assert.equal(depth, 0);
});
test("read back from Turnkey: a wallet with another basket (or none) isn't used", () => {
  const want = { ownerUserId: "o", daUserId: "d", keeper, ownerHex: "aa", guardianHex: "bb", policy: keeperPolicy({ keeper, owner, basket }, "d") }, got = (p) => checkKeeperWallet({ policies: [p] }, want).includes("keeper policy was changed");
  assert.equal(got(want.policy), false); assert.equal(got(keeperPolicy({ keeper, owner, basket: basket.slice(1) }, "d")), true); assert.equal(got(keeperPolicy({ keeper, owner, pool: basket[0].pool, mintX: basket[0].mint, mintY: SOL_MINT }, "d")), true);
});
test("One Deposit counts as tested only with its own passed self-test for today's rules", () => {
  const dir = mkdtempSync(join(tmpdir(), "one-st-")), put = (x) => writeFileSync(S.selftestOneFile(dir), typeof x === "string" ? x : JSON.stringify(x));
  try {
    assert.equal(S.onePassed(dir), false); put("junk"); assert.equal(S.onePassed(dir), false); put({ pass: true, policyVersion: S.policyVersion() }); assert.equal(S.onePassed(dir), false);
    put({ pass: false, policyVersion: S.onePolicyVersion() }); assert.equal(S.onePassed(dir), false); put({ pass: true, policyVersion: S.onePolicyVersion() }); assert.equal(S.onePassed(dir), true); assert.deepEqual(S.hostedFeatures(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
