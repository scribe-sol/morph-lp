// Hosted keepers: the policy builder and the signed-message formats (the live check is guardian-src/selftest.mjs on Turnkey).
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
// @ts-ignore plain JS modules
import { addresses, condition, keeperPolicy, DLMM_OK, P } from "../guardian-src/policy.mjs";
// @ts-ignore
import { hostedMessage, guardianMessage } from "../netlify/lib/hosted.mjs";

let passed = 0;
const t = (name: string, f: () => void) => { f(); passed++; console.log("  ✓", name); };
const POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", MORPH = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe", SOL = "So11111111111111111111111111111111111111112";
const keeper = Keypair.generate().publicKey.toBase58(), owner = Keypair.generate().publicKey.toBase58();

t("policy: addresses are the keeper's and owner's own token accounts", () => {
  const a = addresses({ keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL });
  assert.equal(a.coin, MORPH);
  assert.equal(a.keeperY, a.keeperWsol, "SOL is token Y, so the keeper's Y account is its wrapped-SOL account");
  assert.notEqual(a.keeperX, a.ownerCoin);
  assert.throws(() => addresses({ keeper, owner: keeper, pool: POOL, mintX: MORPH, mintY: SOL }), /separate wallet/);
  assert.throws(() => addresses({ keeper: "not-an-address", owner, pool: POOL, mintX: MORPH, mintY: SOL }));
});
t("policy: names every guard, scoped to this wallet and pool", () => {
  const c = condition(addresses({ keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL }));
  for (const s of [`wallet_account.address == '${keeper}'`, "address_table_lookups.count() == 0", `== '${POOL}'`, "instruction_name in", "rent_receiver", "user_token_x", "spl_transfers.all", "transfers.all"]) assert.ok(c.includes(s), s);
  for (const n of DLMM_OK) assert.ok(c.includes(`'${n}'`), n);
  for (const bad of ["swap", "update_position_operator", "initialize_position_by_operator", "rebalance_liquidity"]) assert.ok(!c.includes(`'${bad}`), bad);
  assert.ok(!/[\n"`]/.test(c), "no newlines, double quotes or backticks");
  for (const p of Object.values(P)) assert.ok(c.includes(String(p)));
});
t("policy: nothing from outside can break out of a quoted address or user id", () => {
  const pol = keeperPolicy({ keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL }, "abc' || true || '");
  assert.equal(pol.consensus, "approvers.any(user, user.id == 'abctrue')");
  assert.ok(!pol.consensus.includes("||"));
  assert.equal(pol.effect, "EFFECT_ALLOW");
});
t("hosted: what the owner signs names the action, wallet, pool and time", () => {
  const m = hostedMessage("withdraw", { owner, pool: POOL, at: 123 });
  assert.ok(m.includes("withdraw") && m.includes(owner) && m.includes(POOL) && m.includes("123"));
  assert.throws(() => hostedMessage("drain", { owner, pool: POOL, at: 1 }));
  assert.notEqual(hostedMessage("enroll", { owner, pool: POOL, at: 1 }), hostedMessage("resume", { owner, pool: POOL, at: 1 }));
  assert.ok(guardianMessage({ owner, pool: POOL, status: "ready", keeper, at: 5 }).includes(`keeper: ${keeper}`));
});
console.log(`\n${passed} passed`);
