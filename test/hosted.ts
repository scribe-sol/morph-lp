// Hosted keepers: the policy builder and the signed-message formats (the live check is guardian-src/selftest.mjs on Turnkey).
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
// @ts-ignore plain JS modules
import { addresses, condition, keeperPolicy, DLMM_OK, P, CU_LIMITS, CU_PRICES, CB_DATA } from "../guardian-src/policy.mjs";
// @ts-ignore
import { checkKeeperWallet, idlHash } from "../guardian-src/turnkey.mjs";
// @ts-ignore
import { coinRefusal, TOKEN, TOKEN22 } from "../netlify/lib/token22.mjs";
// @ts-ignore
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
// @ts-ignore
import { CU_LIMITS as SITE_LIMITS, CU_PRICES as SITE_PRICES } from "../netlify/lib/dlmm.mjs";
// @ts-ignore
import { hostedMessage, guardianMessage, cleanHostedOptions, hostedSettingsSummary, plainNumber } from "../netlify/lib/hosted.mjs";
// @ts-ignore
import { exportPolicy } from "../scripts/export-policy.mjs";
import { ed25519 } from "@noble/curves/ed25519";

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
  for (const [k, p] of Object.entries(P)) if (k !== "TOKEN22") assert.ok(c.includes(String(p)), k);
});
t("policy: every rule is bracketed, so one with || inside can't switch off the others", () => {
  const c = condition(addresses({ keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL }));
  const parts = c.split(") && (");
  assert.ok(c.startsWith("(") && c.endsWith(")") && parts.length > 10);
  // brackets balance inside every rule, and any || sits inside a bracketed rule
  for (const p of parts) { let d = 0; for (const ch of p) { d += ch === "(" ? 1 : ch === ")" ? -1 : 0; } assert.ok(Math.abs(d) <= 1, p.slice(0, 60)); }
  let depth = 0;
  for (let i = 0; i < c.length; i++) { const ch = c[i]; if (ch === "(") depth++; else if (ch === ")") depth--; else if (c.startsWith("||", i)) assert.ok(depth >= 1, "|| outside brackets at " + i); }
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
t("policy: compute budget values are exactly the ones the site snaps transactions onto", () => {
  assert.deepEqual(CU_LIMITS, SITE_LIMITS);
  assert.deepEqual(CU_PRICES, SITE_PRICES);
  assert.ok(CB_DATA.includes("02801a0600"), "400,000 units");
  assert.ok(CB_DATA.includes("03a086010000000000"), "100,000 micro-lamports");
  const c = condition(addresses({ keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL }));
  assert.ok(c.includes("'02801a0600'") && c.includes("count() <= 2"));
});
t("turnkey: a keeper wallet passes the read-back only when it is exactly what was made", () => {
  const pol = keeperPolicy({ keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL }, "u2");
  const want = { ownerUserId: "u1", daUserId: "u2", policyId: "p1", keeper, ownerHex: "aa", guardianHex: "bb", policy: pol, dlmm: P.DLMM, idl: "{}" };
  const user = (id: string, k: string) => ({ userId: id, apiKeys: [{ credential: { publicKey: k } }], authenticators: [], oauthProviders: [] });
  const good = { rootQuorum: { threshold: 1, userIds: ["u1"] }, users: [user("u2", "BB"), user("u1", "aa")], policies: [{ effect: pol.effect, condition: pol.condition, consensus: pol.consensus }],
    wallets: [{ walletId: "w" }], accounts: [{ address: keeper, addressFormat: "ADDRESS_FORMAT_SOLANA" }], interfaces: [{ smartContractAddress: P.DLMM, smartContractInterface: "{}" }], privateKeys: [] };
  assert.deepEqual(checkKeeperWallet(good, want), []);
  const bad = (patch: object, msg: RegExp) => assert.match(checkKeeperWallet({ ...good, ...patch }, want).join("; "), msg);
  bad({ rootQuorum: { threshold: 1, userIds: ["u1", "u2"] } }, /root quorum/);
  bad({ policies: [{ ...good.policies[0], condition: pol.condition + " || true" }] }, /policy was changed/);
  bad({ policies: [...good.policies, { effect: "EFFECT_ALLOW", condition: "true", consensus: "true" }] }, /other policies/);
  bad({ users: [...good.users, user("u3", "cc")] }, /other users/);
  bad({ users: [user("u2", "BB"), { ...user("u1", "aa"), authenticators: [{}] }] }, /owner user/);
  bad({ accounts: [{ address: owner, addressFormat: "ADDRESS_FORMAT_SOLANA" }] }, /address/);
  bad({ wallets: [{}, {}] }, /other wallets/);
  bad({ interfaces: [] }, /interface/);
  assert.deepEqual(checkKeeperWallet({ ...good, interfaces: [{ smartContractAddress: P.DLMM, smartContractInterface: " { } " }] }, want), [], "same IDL, other formatting");
  assert.equal(idlHash('{"b":1,"a":[1,{"d":2,"c":3}]}'), idlHash('{ "a": [1, {"c":3,"d":2}], "b": 1 }'));
  assert.notEqual(idlHash('{"a":1}'), idlHash('{"a":2}'));
  bad({ policies: [{ ...good.policies[0], policyId: "other" }] }, /replaced/);
  bad({ privateKeys: [{}] }, /private keys/);
});
t("Token-2022: coin accounts use the coin's own program; the policy allows Token-2022 only for such a coin", () => {
  const classic = addresses({ keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL });
  const t22 = addresses({ keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL, coinProgram: P.TOKEN22 });
  assert.equal(t22.ownerCoin, getAssociatedTokenAddressSync(new PublicKey(MORPH), new PublicKey(owner), true, new PublicKey(P.TOKEN22)).toBase58());
  assert.notEqual(t22.ownerCoin, classic.ownerCoin);
  assert.equal(t22.keeperWsol, classic.keeperWsol, "wrapped SOL is always a classic token");
  assert.ok(!condition(classic).includes(P.TOKEN22));
  assert.ok(condition(t22).includes(P.TOKEN22));
  assert.throws(() => addresses({ keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL, coinProgram: "11111111111111111111111111111111" }), /unknown token program/);
});
t("Token-2022: metadata-only coins are allowed, transfer fees / hooks / delegates are not", () => {
  const tlv = (...ents: [number, number][]) => Buffer.concat(ents.map(([type, len]) => { const b = Buffer.alloc(4 + len); b.writeUInt16LE(type, 0); b.writeUInt16LE(len, 2); return b; }));
  assert.equal(coinRefusal(TOKEN, null), null);
  assert.equal(coinRefusal(TOKEN22, tlv([18, 64], [19, 40])), null, "metadata pointer + token metadata (pump.fun)");
  assert.equal(coinRefusal(TOKEN22, Buffer.alloc(0)), null);
  assert.match(coinRefusal(TOKEN22, tlv([18, 64], [1, 108])), /TransferFeeConfig/);
  assert.match(coinRefusal(TOKEN22, tlv([14, 64])), /TransferHook/);
  assert.match(coinRefusal(TOKEN22, tlv([12, 32])), /PermanentDelegate/);
  assert.match(coinRefusal("Stake11111111111111111111111111111111111111", null), /isn't an SPL token/);
});
t("hosted: deposit choice (mix, deposit) is signed; no options still signs the old message byte-for-byte", () => {
  const old = `Morph hosted keeper: resume\nStart my hosted Morph keeper again.\nwallet: ${owner}\npool: ${POOL}\ntime: 7`;
  assert.equal(hostedMessage("resume", { owner, pool: POOL, at: 7 }), old);
  assert.equal(hostedMessage("resume", { owner, pool: POOL, at: 7, mix: undefined, deposit: undefined }), old);
  assert.equal(hostedMessage("resume", { owner, pool: POOL, at: 7, ...cleanHostedOptions({}).options }), old);
  const m = hostedMessage("enroll", { owner, pool: POOL, at: 7, mix: "sol" });
  assert.ok(m.includes("deposit mix: SOL only\n") && m.endsWith("time: 7"));
  assert.notEqual(m, hostedMessage("enroll", { owner, pool: POOL, at: 7, mix: "both" }));
  const { options } = cleanHostedOptions({ mix: "token", deposit: { sol: 0, coin: 1500000, price: 0.000000123456789, at: 1765000000000 } });
  const d = hostedMessage("enroll", { owner, pool: POOL, at: 7, ...options });
  assert.ok(d.includes("deposit mix: tokens only\ndeposit: 0 SOL + 1500000 coins at 0.000000123456789 SOL per coin, time 1765000000000\n"), d);
  assert.ok(!/e-\d/.test(d), "plain numbers, no scientific notation");
  assert.equal(plainNumber(1.8e-7), "0.00000018");
});
t("hosted: a signed mix/deposit request verifies after the trip through JSON; changed numbers don't", () => {
  const kp = Keypair.generate(), me = kp.publicKey.toBase58();
  // the page cleans first, signs that, and sends the cleaned values
  const { options } = cleanHostedOptions({ mix: "both", deposit: { sol: 1.23456789012345, coin: 2e6, price: 1 / 3e7, at: 1765000000123.4 } });
  const msg = hostedMessage("enroll", { owner: me, pool: POOL, at: 9, ...options });
  const sig = ed25519.sign(new TextEncoder().encode(msg), kp.secretKey.slice(0, 32));
  const body = JSON.parse(JSON.stringify({ action: "enroll", owner: me, pool: POOL, at: 9, ...options }));
  const again = cleanHostedOptions(body);
  assert.equal(again.error, null);
  assert.deepEqual(again.options, options, "cleaning is idempotent");
  const ok = (o: any) => ed25519.verify(sig, new TextEncoder().encode(hostedMessage("enroll", { owner: me, pool: POOL, at: 9, ...o })), kp.publicKey.toBytes());
  assert.ok(ok(again.options));
  assert.ok(!ok({ ...again.options, mix: "sol" }));
  assert.ok(!ok({ ...again.options, deposit: { ...again.options.deposit, sol: 2 } }));
  assert.ok(!ok({}), "options can't be dropped from a signed request");
  assert.deepEqual(hostedSettingsSummary(options), { mix: "both", deposit: options.deposit });
});
t("hosted: junk mix / deposit is refused", () => {
  for (const b of [{ mix: "all" }, { mix: 1 }, { mix: "" }, { deposit: "1,2,3" }, { deposit: [1, 2] }, { deposit: { sol: -1 } }, { deposit: { sol: "abc" } },
    { deposit: { sol: Infinity } }, { deposit: { coin: 1e30 } }, { deposit: { price: { x: 1 } } }, { deposit: { at: -5 } }, { deposit: true }])
    assert.ok(cleanHostedOptions(b).error, JSON.stringify(b));
  assert.equal(cleanHostedOptions({ mix: "sol", deposit: { sol: "0.5" } }).error, null, "numeric strings are fine");
  assert.deepEqual(cleanHostedOptions({ deposit: { sol: "0.5" } }).options.deposit, { sol: 0.5, coin: 0, price: 0, at: 0 });
});
t("policy export: exits forced off, neutral genes without results", () => {
  const lp = exportPolicy("lp", { generatedAt: "G", setup: { candle: "30m" }, evolved: { risk: { exitDrawdown: 0.042, reenterCooldownSteps: 121, reenterCalm: 0.008, coinCap: 0.368, trendTilt: 0.275, deriskSpeed: 6, pumpWidth: 1.625, pumpSlow: 0.203, pumpCoinCap: 0.259, quietMove: "out", exitTo: "half" } } });
  assert.equal(lp.genes.exitDrawdown, 0); assert.equal(lp.allowExit, false); assert.equal(lp.genes.quietMove, "stay");
  assert.equal(lp.source, "evolved:G"); assert.equal(lp.genes.reenterCooldownHours, 60.5); assert.equal(lp.genes.coinCap, 0.368);
  const n = exportPolicy("coin", null);
  assert.equal(n.source, "neutral:no-results"); assert.equal(n.genes.exitDrawdown, 0); assert.equal(n.allowExit, false);
});
console.log(`\n${passed} passed`);
