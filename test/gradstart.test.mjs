// Phase 12, "Set up for graduation": reading the launch curve and the graduated pool, when a waiting keeper may start, the
// signed option, waiting spots, the checks before a wallet or the Guardian signs, and /launch's steps. Offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { coinStage, marketPrice, startDecision, addReading, checkSyncTx, labCpmmPda, guardianHasGrad, START, GRAD_NOT_CURVE, GRAD_NOT_SOL, GRAD_OLD_AMM, GRAD_PLATFORM } from "../netlify/lib/gradstart.mjs";
import { checkPoolTx, checkShareTx, cleanPct } from "../netlify/lib/gradcheck.mjs";
import { buildShareTx } from "../netlify/lib/gradshare.mjs";
import { SOL, PROGRAM_OF, pumpCurvePda, pumpSwapPoolPda, launchLabPoolPda } from "../netlify/lib/venues.mjs";
import { GRAD_ALONE, GRAD_PRESS, hostedMessage, cleanHostedOptions, hostedSettingsSummary, takesPlace, waitsForGrad, waitRefusal, capRefusal, WAITING_MAX, WAITING_PER_OWNER } from "../netlify/lib/hosted.mjs";
import { hostedKeeperSettings, startHosted } from "../guardian-src/hosted.mjs";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";
import { gateOpt, gateWhy, GATE_LATER } from "../keeper-src/gradgate.mjs";
import { gradSteps, startConfirm, shareConfirm } from "../site/launch-grad.mjs";
import { statusView, startOptions } from "../site/hosted-flow.mjs";
import policy from "../site/policy/launch.json" with { type: "json" };

const STAND_IN = `import { writeFileSync } from "node:fs"; const launchGate = 1; const f = () => writeFileSync("idle.json", JSON.stringify({ at: 0, until: 9e15, pid: process.pid })); f(); setInterval(f, 1000);`;
const realTimeout = globalThis.setTimeout;
/** Stop a Guardian's keepers under a faked clock: real time for the process to end, faked time for the loop waiting on it. */
const stop = async (t, g) => { let done = false; g.stopAll().then(() => { done = true; }); while (!done) { await new Promise((r) => realTimeout(r, 50)); t.mock.timers.tick(500); } };
const key = () => Keypair.generate().publicKey, MINT = key().toBase58(), OWNER = key().toBase58(), KEEPER = key().toBase58(), POOL = key().toBase58();
const put = (b, o, k) => new PublicKey(k).toBuffer().copy(b, o);
const curve = ({ complete = false, quote = null, creator = OWNER } = {}) => {
  const b = Buffer.alloc(151); Buffer.from([23, 183, 248, 55, 96, 216, 172, 96]).copy(b);
  b.writeBigUInt64LE(1_000_000_000_000_000n, 8); b.writeBigUInt64LE(30_000_000_000n, 16); b[48] = complete ? 1 : 0; put(b, 49, creator); if (quote) put(b, 83, quote); return b;
};
const RAY = "4Bu96XjU84XjPDSpveTVf6LYGCkfW5FK7SNkREWcEfV4", STONK = "4E876qZTE9FJMrBzgVtBrSrzz2TLivB5Y5QXPjB4gZL7", CFG = key().toBase58(), OWNW = key().toBase58();
const plat = (own = "11111111111111111111111111111111", at = 16) => { const b = Buffer.alloc(944); put(b, at, own); put(b, 688, CFG); return b; };
const lab = ({ status = 0, type = 1, creator = OWNER, platform = RAY } = {}) => {
  const b = Buffer.alloc(429); b[17] = status; b[18] = 6; b[19] = 9; b[20] = type;
  b.writeBigUInt64LE(1_000_000_000_000_000n, 37); b.writeBigUInt64LE(30_000_000_000n, 45); put(b, 173, platform); put(b, 205, MINT); put(b, 237, SOL); put(b, 333, creator); return b;
};
const swap = (virtual = 0n) => { const b = Buffer.alloc(301); put(b, 43, MINT); put(b, 75, SOL); put(b, 139, VB); put(b, 171, VQ); b.writeBigUInt64LE(virtual, 245); return b; };
const cpmm = (creator = OWNER) => { const b = Buffer.alloc(637); put(b, 40, creator); put(b, 72, VQ); put(b, 104, VB); put(b, 168, SOL); put(b, 200, MINT); return b; };
const VB = key().toBase58(), VQ = key().toBase58();
const acc = (program, data) => ({ owner: new PublicKey(PROGRAM_OF[program]), data });
const conn = (map, bal = { [VB]: ["200000000000000", 6], [VQ]: ["80000000000", 9] }) => ({
  getMultipleAccountsInfo: async (ks) => ks.map((k) => map[k.toBase58()] || null), getAccountInfo: async (k) => map[k.toBase58()] || null,
  getTokenAccountBalance: async (k) => ({ value: { amount: bal[k.toBase58()][0], decimals: bal[k.toBase58()][1] } }) });

test("stage: pump.fun curve, graduating, graduated; other quotes are refused; an unread chain throws", async () => {
  const C = pumpCurvePda(MINT), S = pumpSwapPoolPda(MINT, SOL);
  const a = await coinStage(conn({ [C]: acc("pumpfun", curve()) }), MINT);
  assert.deepEqual([a.stage, a.launchpad, a.creator, a.why], ["curve", "pump.fun", OWNER, null]);
  assert.ok(Math.abs(a.price - 3e-8) < 1e-15);
  assert.equal((await coinStage(conn({ [C]: acc("pumpfun", curve({ complete: true })) }), MINT)).stage, "graduating");
  const g = await coinStage(conn({ [C]: acc("pumpfun", curve({ complete: true })), [S]: acc("pumpswap", swap()) }), MINT);
  assert.deepEqual([g.stage, g.pool], ["graduated", S]);
  // an account at the pool's address that isn't PumpSwap's never counts
  assert.equal((await coinStage(conn({ [C]: acc("pumpfun", curve({ complete: true })), [S]: acc("orca", swap()) }), MINT)).stage, "graduating");
  assert.equal((await coinStage(conn({ [C]: acc("pumpfun", curve({ quote: POOL })) }), MINT)).why, GRAD_NOT_SOL);
  assert.equal((await coinStage(conn({}), MINT)).why, GRAD_NOT_CURVE);
  await assert.rejects(coinStage({ getMultipleAccountsInfo: async () => { throw new Error("429"); } }, MINT), /429/);
});
test("stage: LaunchLab; its graduated pool must carry the coin creator's name; the old AMM is refused", async () => {
  const L = launchLabPoolPda(MINT, SOL), P = labCpmmPda(MINT, CFG);
  const a = await coinStage(conn({ [L]: acc("launchlab", lab()) }), MINT);
  assert.equal(a.stage, "curve"); assert.ok(Math.abs(a.price - 3e-8) < 1e-15);
  assert.equal((await coinStage(conn({ [L]: acc("launchlab", lab({ status: 1 })) }), MINT)).stage, "graduating");
  const at = (platform, own, by, off) => coinStage(conn({ [L]: acc("launchlab", lab({ status: 2, platform })), [platform]: acc("launchlab", plat(own, off)), [P]: acc("raydium-cpmm", cpmm(by)) }), MINT);
  for (const [platform, own, by] of [[RAY, undefined, OWNER], [RAY, undefined, "WLHv2UAZm6z4KyaaELi5pjdbJh6RESMva1Rnn8pJVVh"], [STONK, OWNW, OWNW]]) { const s = await at(platform, own, by); assert.deepEqual([s.stage, s.pool, s.why], ["graduated", P, null]); }
  assert.equal((await at(RAY, undefined, "11111111111111111111111111111111")).stage, "graduating"); assert.equal((await at(STONK, OWNW, KEEPER)).stage, "graduating");
  assert.equal((await at(STONK, OWNW, OWNW, 800)).stage, "graduated", "a platform whose pool wallet isn't its fee wallet");
  assert.equal((await at(KEEPER, OWNW, OWNW)).why, GRAD_PLATFORM, "a platform nobody checked is refused, on the curve too");
  assert.equal((await coinStage(conn({ [L]: acc("launchlab", lab({ type: 0 })) }), MINT)).why, GRAD_OLD_AMM);
  // the real graduated coin this was checked against on 2026-12-22
  assert.equal(labCpmmPda("B4mZYEhe19Q3BsFB8ukG7sf8f3AKcA6CoRp7pPDBUray", "D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2"), "5z6q9YCsrnxkbuM8Mhnit2G9NHYUpjPZfiEtoaKfWk4c");
});
test("market price: from the pool's own vaults, with PumpSwap's virtual SOL; another coin's pool is nothing", async () => {
  const p = async (a) => marketPrice(conn({ [POOL]: a }), { mint: MINT, pool: POOL });
  assert.deepEqual(await p(acc("pumpswap", swap())), { price: 4e-7, sol: 80 });
  assert.deepEqual(await p(acc("pumpswap", swap(20_000_000_000n))), { price: 5e-7, sol: 80 });
  assert.deepEqual(await p(acc("raydium-cpmm", cpmm())), { price: 4e-7, sol: 80 });
  assert.equal(await marketPrice(conn({ [POOL]: acc("pumpswap", swap()) }), { mint: KEEPER, pool: POOL }), null);
  assert.equal(await p(acc("orca", swap())), null);
});

const T = 1_800_000_000_000;
const calm = (now, price = 1e-6, sol = 80) => [...Array(8)].map((_, i) => ({ at: now - (7 - i) * 30_000, price, sol }));
const ready = (o = {}) => ({ stage: "graduated", go: true, samples: calm(T), poolPrice: 1.01e-6, ...o });
test("start: only after graduation and the owner's Start, in a real and steady market, with the pool at its price", () => {
  const w = (s, now = T) => { const d = startDecision(s, now); return d.go ? "go" : d.wait; };
  assert.equal(w(ready()), "go");
  assert.equal(w(ready({ stage: "curve" })), "curve"); assert.equal(w(ready({ stage: "graduating" })), "graduating"); assert.equal(w({ samples: [] }), "graduating");
  for (const go of [false, undefined, 1, "true"]) assert.equal(w(ready({ go })), "press", "never without its owner");
  assert.equal(startDecision(ready({ go: false }), T).note, GRAD_PRESS);
  assert.equal(w(ready({ samples: calm(T, 1e-6, 5) })), "thin"); assert.equal(w(ready({ samples: [] })), "steady");
  assert.equal(w(ready({ samples: calm(T).slice(-2) })), "steady", "too few readings");
  assert.equal(w(ready({ samples: calm(T).slice(0, -1).concat({ at: T, price: 1.12e-6, sol: 80 }) })), "steady");
  assert.equal(w(ready(), T + START.freshMs + 1000), "steady", "old readings never start a keeper");
  assert.equal(w(ready({ poolPrice: 1.05e-6 })), "pool"); assert.equal(w(ready({ poolPrice: null })), "pool"); assert.match(startDecision(ready({ poolPrice: 9, blocked: true }), T).note, /someone's liquidity/);
  for (const s of [ready({ stage: "curve" }), ready({ stage: "graduating" }), ready({ go: false }), ready({ samples: [] }), ready({ samples: calm(T, 1e-6, 1) }), ready({ samples: calm(T).map((x, i) => ({ ...x, price: 1 + (i % 2) })) }), ready({ poolPrice: 9 }), ready({ poolPrice: 9, blocked: true })]) assert.ok(startDecision(s, T).note.length <= 160, "fits the public note");
  let list = []; for (let i = 0; i < 400; i++) list = addReading(list, { price: 1, sol: 1 }, T + i * 30_000);
  assert.ok(list.length <= 21, "old readings are dropped");
});

test("signed option: its own line only when chosen, enroll only, only ever true", () => {
  const base = { owner: OWNER, pool: POOL, at: 1 };
  assert.match(hostedMessage("enroll", { ...base, gradStart: true }), /\nStart: only when I press Start after the coin graduates from its launch curve \(until then my SOL waits in my keeper wallet\)\ntime: 1$/);
  assert.equal(hostedMessage("enroll", { ...base, gradStart: undefined }), hostedMessage("enroll", base));
  assert.deepEqual(cleanHostedOptions({ gradStart: true }).options, { gradStart: true });
  for (const o of [{ sniper: true }, { dlmmPro: POOL }, { router: true, routerPools: [POOL] }]) assert.equal(cleanHostedOptions({ gradStart: true, ...o }).error, GRAD_ALONE, JSON.stringify(o));
  for (const v of [false, 1, "true", {}]) { assert.match(cleanHostedOptions({ gradStart: v }).error, /gradStart/); assert.match(cleanHostedOptions({ gradGo: v }).error, /gradGo/); }
  assert.match(hostedMessage("resume", { ...base, gradGo: true }), /\nStart now: [^\n]+\ntime: 1$/); assert.deepEqual(cleanHostedOptions({ gradGo: true }).options, { gradGo: true }); assert.deepEqual(hostedSettingsSummary({ gradGo: true }), { gradGo: true });
  assert.deepEqual(hostedSettingsSummary({ gradStart: true }), { gradStart: true }); assert.deepEqual(hostedSettingsSummary({ gradStart: "x" }), {});
  assert.deepEqual(startOptions({ mix: "sol", gradStart: true }), { mix: "sol", gradStart: true }); assert.deepEqual(startOptions({ mix: "sol" }), { mix: "sol" });
  assert.equal(guardianHasGrad("1.5.0"), false); assert.equal(guardianHasGrad("1.6.0"), true);
});
test("places: a waiting keeper takes none until it runs; waiting spots are limited", () => {
  const now = Date.now(), rec = (o) => ({ owner: OWNER, pool: key().toBase58(), keeper: KEEPER, status: "ready", createdAt: now, updatedAt: now, settings: { gradStart: true }, ...o });
  assert.equal(takesPlace(rec()), false); assert.equal(takesPlace(rec({ status: "running" })), true); assert.equal(takesPlace(rec({ settings: {} })), true);
  assert.equal(waitsForGrad(rec({ status: "running" })), false);
  assert.equal(capRefusal(Array(9).fill(0).map(() => rec()), OWNER, { total: 3, perOwner: 2 }), null);
  assert.match(waitRefusal(Array(WAITING_PER_OWNER).fill(0).map(() => rec()), OWNER), /most one wallet/);
  assert.match(waitRefusal(Array(WAITING_MAX).fill(0).map(() => rec({ owner: key().toBase58() })), OWNER), /Too many/);
  const old = Array(WAITING_MAX).fill(0).map(() => rec({ createdAt: now - 3 * 3_600_000 }));
  assert.match(waitRefusal(old, OWNER), /most one wallet/); assert.equal(waitRefusal(old, OWNER, new Set([KEEPER])), null, "wallets nobody funded give their spot back after 2 hours");
  assert.match(waitRefusal(old.map((r) => ({ ...r, createdAt: now })), OWNER, new Set([KEEPER])), /most one wallet/);
});
test("settings.json: unchanged without the option; after a graduation start the launch window opens at the graduation", () => {
  const rec = { owner: OWNER, pool: POOL, coin: MINT, keeper: KEEPER, settings: { mix: "sol" } }, o = { site: "https://x", dir: "/x", launchPolicy: { armor: { hours: 4, widen: 1.8 } } };
  assert.deepEqual(hostedKeeperSettings(rec, o).launchArmor, { enabled: true });
  assert.deepEqual(hostedKeeperSettings({ ...rec, settings: { mix: "sol", gradStart: true } }, o).launchGate, { offPct: 3 }); assert.ok(!("launchGate" in hostedKeeperSettings(rec, o)));
  assert.deepEqual(hostedKeeperSettings({ ...rec, grad: { at: 5 } }, o).launchArmor, { enabled: true }, "not started yet");
  assert.deepEqual(hostedKeeperSettings({ ...rec, grad: { at: 5, startedAt: 9 } }, o).launchArmor, { enabled: true, launchedAt: 5, hours: 4, widen: 1.8 });
});

test("before signing: the price move, the new pool and the fee setup are exactly what was asked", async () => {
  const G = key(), D = new PublicKey(PROGRAM_OF["meteora-dlmm"]), go = Buffer.from([146, 72, 174, 224, 40, 253, 84, 174, 1, 0, 0, 0]);
  const tx = (ixs, payer) => Object.assign(new Transaction().add(...ixs), { feePayer: payer });
  const ix = (data, keys, programId = D) => new TransactionInstruction({ programId, keys: keys.map(([k, s]) => ({ pubkey: new PublicKey(k), isSigner: !!s, isWritable: true })), data });
  const want = { pool: POOL, payer: G.toBase58() };
  assert.equal(checkSyncTx(tx([ix(go, [[POOL]])], G), want), true);
  assert.throws(() => checkSyncTx(tx([ix(go, [[KEEPER]])], G), want), /another pool/);
  assert.throws(() => checkSyncTx(tx([ix(Buffer.alloc(12), [[POOL]])], G), want), /unexpected/);
  assert.throws(() => checkSyncTx(tx([ix(go, [[POOL]]), SystemProgram.transfer({ fromPubkey: G, toPubkey: key(), lamports: 1 })], G), want), /unexpected/);
  const me = new PublicKey(OWNER), create = ix(Buffer.from([73, 59, 36, 120, 237, 83, 108, 198]), [[POOL], [MINT], [SOL], [OWNER, true]]);
  assert.equal(checkPoolTx(tx([create], me), { owner: OWNER, mint: MINT }), true);
  assert.throws(() => checkPoolTx(tx([create, SystemProgram.transfer({ fromPubkey: me, toPubkey: key(), lamports: 1 })], me), { owner: OWNER, mint: MINT }), /unexpected program/);
  assert.throws(() => checkPoolTx(tx([create], me), { owner: OWNER, mint: KEEPER }), /isn't for this coin/);
  assert.throws(() => checkPoolTx(tx([ix(Buffer.alloc(8), [[POOL], [MINT], [SOL], [OWNER, true]])], me), { owner: OWNER, mint: MINT }), /unexpected step/, "a swap names the same coin");
  assert.throws(() => checkPoolTx(tx([create, ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5e9 })], me), { owner: OWNER, mint: MINT }), /fee is too high/);
  for (const pct of [1, 50, 100]) {
    const t = Object.assign(await buildShareTx({ mint: MINT, creator: OWNER, keeper: KEEPER, pct }), { feePayer: me });
    assert.equal(checkShareTx(t, { owner: OWNER, mint: MINT, keeper: KEEPER, pct }), true);
    assert.throws(() => checkShareTx(t, { owner: OWNER, mint: POOL, keeper: KEEPER, pct }), /unexpected step/, "another coin");
    const buy = ix(Buffer.from([102, 6, 61, 18, 1, 218, 235, 234]), [[MINT], [OWNER, true]], new PublicKey(PROGRAM_OF.pumpfun));
    assert.throws(() => checkShareTx(Object.assign(new Transaction().add(...t.instructions, buy), { feePayer: me }), { owner: OWNER, mint: MINT, keeper: KEEPER, pct }), /unexpected step/, "a buy slipped in");
    assert.throws(() => checkShareTx(t, { owner: OWNER, mint: MINT, keeper: POOL, pct }), /doesn't name/);
    assert.throws(() => checkShareTx(t, { owner: OWNER, mint: MINT, keeper: KEEPER, pct: pct === 1 ? 2 : pct - 1 }), /doesn't name/);
    t.add(SystemProgram.transfer({ fromPubkey: me, toPubkey: key(), lamports: 1 })); assert.throws(() => checkShareTx(t, { owner: OWNER, mint: MINT, keeper: KEEPER, pct }), /unexpected step/);
  }
  assert.deepEqual([0, 101, 1.5, "x", "", null, "50"].map(cleanPct), [null, null, null, null, null, null, 50]);
});

test("/launch steps: one open at a time, never offered twice, money and permanence said plainly", () => {
  const grad = { stage: "curve", why: null, ready: true, creator: OWNER, share: { can: true, why: null } }, me = OWNER, up = { ...grad, stage: "graduated" };
  const open = (s) => gradSteps({ grad, me, ...s }).steps.filter((x) => x.open).map((x) => x.id);
  const k = (o = {}) => ({ keeper: KEEPER, status: "ready", settings: { gradStart: true }, note: "Waiting: x", ...o });
  assert.deepEqual(open({}), ["setup"]); assert.deepEqual(open({ pool: POOL }), ["setup"]);
  assert.deepEqual(open({ pool: POOL, keeper: { status: "creating", settings: { gradStart: true } } }), []);
  assert.deepEqual(open({ pool: POOL, keeper: { status: "failed", settings: { gradStart: true } } }), ["setup"], "a wallet that was never made can be asked for again");
  assert.deepEqual(open({ pool: POOL, keeper: k(), funds: { state: "empty" } }), ["deposit"]);
  assert.deepEqual(open({ pool: POOL, keeper: k(), funds: { state: "wallet", sol: 0.15 } }), ["deposit"], "too little isn't a deposit");
  const paid = { pool: POOL, keeper: k(), funds: { state: "wallet", sol: 1 } };
  assert.deepEqual(open(paid), [], "nothing to press while it's on its curve"); assert.deepEqual(open({ ...paid, grad: up }), ["start"]);
  assert.deepEqual(open({ ...paid, grad: up, keeper: k({ settings: { gradStart: true, gradGo: true } }) }), []); assert.deepEqual(open({ ...paid, grad: up, keeper: k({ status: "running" }) }), []);
  assert.equal(gradSteps({ grad, me, ...paid }).fees.open, true); assert.equal(gradSteps({ grad, ...paid, me: POOL }).fees, null, "only the creator sets fees"); assert.equal(gradSteps({ grad, me }).fees, null);
  for (const s of [{ grad: null }, { grad: { ...grad, ready: false } }, { grad: up }, { grad: { ...grad, why: GRAD_NOT_CURVE } }, { keeper: k({ settings: {} }) }, { keeper: k({ status: "withdrawn" }) }])
    { const r = gradSteps({ grad, me, pool: POOL, ...s }); assert.equal(r.steps.length, 0); assert.ok(r.note); }
  assert.match(shareConfirm(40, KEEPER), /permanent[\s\S]*60% stays/); assert.match(startConfirm(), /worse on average than just holding SOL/);
  assert.equal(statusView(k({ note: GRAD_PRESS }), null, null, 1, { state: "wallet", sol: 1, token: 0 }).label, "Ready: press Start");
  // a press the Guardian never took: the button comes back instead of "Starting" for good
  const lost = (ago) => k({ note: GRAD_PRESS, settings: { gradStart: true, gradGo: true }, updatedAt: Date.now() - ago }), f = { state: "wallet", sol: 1, token: 0 };
  assert.deepEqual(open({ ...paid, grad: up, keeper: lost(30_000) }), []); assert.deepEqual(open({ ...paid, grad: up, keeper: lost(150_000) }), ["start"]);
  assert.equal(statusView(lost(30_000), null, null, Date.now(), f).label, "Starting…"); assert.equal(statusView(lost(150_000), null, null, Date.now(), f).label, "Ready: press Start");
  assert.equal(statusView(k(), null, null, 1, { state: "wallet", sol: 1, token: 0 }).label, "Waiting for graduation");
  assert.equal(statusView(k({ settings: {} }), null, null, 1, { state: "wallet", sol: 1, token: 0 }).label, "Deposit received, going into the pool");
});
test("wiring: checks run before every signature; the guardian gates the start", () => {
  const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8"), l = src("site/launch.ts"), g = src("guardian-src/hosted.mjs");
  assert.ok(l.indexOf("checkPoolTx(tx") > 0 && l.indexOf("checkPoolTx(tx") < l.indexOf("await sendOne(tx, w, from); }"));
  assert.match(l, /checkShareTx\(tx, \{ owner: from, mint, keeper, pct \}\); same\(\);\s+gradSay[^\n]*await sendOne/);
  assert.match(g, /checkSyncTx\(tx,[\s\S]{0,300}tx\.sign\(guardianKp\)/);
  assert.ok(g.indexOf("else if (waits) {\n          const g = gradRead(rec)".replace(/\n/g, g.includes("\r\n") ? "\r\n" : "\n")) < g.indexOf("rec = { ...rec, grad: { ...rec.grad, startedAt"));
});

// ---- Morph Guardian's own loop, with the site, the chain and the clock faked ----
test("guardian loop: waits on the curve and for its owner's Start, moves the empty pool's price, waits for a place, starts once", async (t) => {
  const t0 = Date.now(); t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: t0 });
  const dir = mkdtempSync(join(tmpdir(), "grad-g-")), sites = ["https://a.test"], K = Keypair.generate(), keeper = key().toBase58();
  mkdirSync(join(dir, "hosted")); mkdirSync(join(dir, "keeper"));
  writeFileSync(join(dir, "keeper", "morph-keeper.mjs"), STAND_IN); // a stand-in keeper that only stays alive and says it's between rounds
  writeFileSync(join(dir, "turnkey-key.json"), JSON.stringify({ publicKey: "02" + randomBytes(32).toString("hex"), privateKey: randomBytes(32).toString("hex") }));
  writeFileSync(join(dir, "guardian-key.json"), JSON.stringify([...K.secretKey])); // made up in this test's own folder
  const rec = () => JSON.parse(readFileSync(file, "utf8"));
  const OWN = Keypair.generate(), OWNER = OWN.publicKey.toBase58(), file = join(dir, "hosted", `${OWNER}_${POOL}.json`);
  const press = () => { const b = { action: "resume", owner: OWNER, pool: POOL, at: Date.now(), gradGo: true }; listed.signed = { ...b, sig: bs58.encode(ed25519.sign(new TextEncoder().encode(hostedMessage("resume", b)), OWN.secretKey.slice(0, 32))) }; };
  writeFileSync(file, JSON.stringify({ owner: OWNER, pool: POOL, keeper, subOrgId: "x", coin: MINT, coinProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", mintX: MINT, mintY: SOL, createdAt: t0, stopped: false, handled: 1, settings: { mix: "sol", gradStart: true } }));
  const listed = { owner: OWNER, pool: POOL, status: "ready", keeper, note: "Send SOL to your keeper wallet. It waits there until the coin graduates.", settings: { gradStart: true }, signed: null, updatedAt: t0 }, posts = [];
  const other = () => ({ owner: key().toBase58(), pool: key().toBase58(), status: "running", keeper: key().toBase58(), settings: {} });
  let keepers = [listed, other(), other(), other()], funded = true, price = 1.5e-6, synced = 0, blocked = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.startsWith(sites.at(-1))) return new Promise(() => {}); // a Guardian that was stopped stays stopped
    if (u.endsWith("?guardian=1")) return new Response(JSON.stringify({ keepers: [listed], caps: { total: keepers.length > 1 ? 0 : 3, perOwner: 2 } }));
    if (init.method === "POST") { const up = JSON.parse(init.body).update; posts.push(up); listed.status = up.status; listed.note = up.note; return new Response("{}"); }
    return new Response(JSON.stringify({ positions: [] }));
  };
  const C = pumpCurvePda(MINT), S = pumpSwapPoolPda(MINT, SOL), map = { [C]: acc("pumpfun", curve()) };
  const bal = { [VB]: ["200000000000000", 6], [VQ]: ["80000000000", 9] }, chain = { ...conn(map, bal), getBalance: async () => (funded ? 1e9 : 0), getLatestBlockhash: async () => ({ blockhash: key().toBase58(), lastValidBlockHeight: 9 }),
    sendRawTransaction: async () => { synced++; price = 4e-7; return "sig"; }, confirmTransaction: async () => ({ value: { err: null } }) };
  const pool = { getActiveBin: async () => ({ binId: 1, pricePerToken: String(price) }), canSyncWithMarketPrice: () => !blocked,
    syncWithMarketPrice: async (p, payer) => { assert.equal(p, 4e-7); return Object.assign(new Transaction().add(new TransactionInstruction({ programId: new PublicKey(PROGRAM_OF["meteora-dlmm"]), keys: [{ pubkey: new PublicKey(POOL), isSigner: false, isWritable: true }], data: Buffer.from([146, 72, 174, 224, 40, 253, 84, 174, 1, 0, 0, 0]) })), { feePayer: payer }); } };
  const up = () => startHosted({ dir, cfg: { site: sites.at(-1), turnkeyOrgId: "test-org" }, me: Keypair.generate(), conn: chain, say: () => {}, loadPool: async () => pool });
  let g = up();
  const down = async () => { sites.push(`https://${sites.length}.test`); await settle(); await stop(t, g); };
  t.after(async () => { sites.push("https://off.test"); await stop(t, g); globalThis.fetch = realFetch; });
  const settle = async () => { for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r)); };
  const rounds = async (n) => { for (let i = 0; i < n; i++) { await settle(); t.mock.timers.tick(30_000); } await settle(); };
  await rounds(6);
  assert.match(listed.note, /still on its launch curve/); assert.equal(posts.length, 1, "said once, not every round"); assert.equal(rec().grad?.startedAt, undefined);
  // graduated: nothing happens until its owner presses Start, however long that takes
  map[C] = acc("pumpfun", curve({ complete: true })); map[S] = acc("pumpswap", swap());
  await rounds(6);
  assert.equal(listed.note, GRAD_PRESS); assert.ok(rec().grad.at > 0); assert.equal(synced, 0);
  await rounds(200); assert.equal(listed.note, GRAD_PRESS); assert.equal(synced, 0); assert.equal(rec().grad.startedAt, undefined);
  press(); await rounds(10); assert.ok(rec().grad.go > 0);
  assert.match(listed.note, /someone's liquidity holds/, "said when the pool's price can't be moved"); assert.equal(synced, 0);
  blocked = false; funded = false; await rounds(10);
  assert.match(listed.note, /Send at least 0\.6 SOL/); assert.equal(synced, 0, "nothing is spent for a wallet nobody funded"); assert.equal(rec().grad.startedAt, undefined);
  funded = true; await rounds(30);
  assert.equal(synced, 1, "the empty pool is moved to the market's price once"); assert.match(listed.note, /free place/); assert.equal(rec().grad.startedAt, undefined);
  assert.ok(posts.every((p) => p.status === "ready"));
  keepers = [listed];
  await rounds(3);
  assert.ok(rec().grad.startedAt > 0); assert.equal(listed.status, "running");
  assert.equal(posts.filter((p) => p.status === "running").length, 1);
  const s = JSON.parse(readFileSync(join(dir, "hosted", keeper, "settings.json"), "utf8"));
  // it runs but hasn't opened yet: its pool's price keeps being looked after
  price = 2e-6; await rounds(6); assert.equal(synced, 2);
  // its market dries up before it opened: it goes back to waiting
  await new Promise((r) => realTimeout(r, 1500)); map[S] = acc("pumpswap", swap()); const vault = bal[VQ]; bal[VQ] = ["5000000000", 9]; await rounds(3); for (let i = 0; i < 20 && listed.status !== "ready"; i++) { await new Promise((r) => realTimeout(r, 50)); await rounds(1); }
  assert.equal(listed.status, "ready"); assert.match(listed.note, /holds under 20 SOL/); bal[VQ] = vault;
  // the Guardian restarts before the first open, with the pool moved far off: judged again from the start, never just started
  await down(); price = 2e-6; blocked = true; posts.length = 0; g = up(); await rounds(6);
  assert.deepEqual(posts.filter((p) => p.status === "running"), []); assert.equal(listed.status, "ready");
  // once its positions have been open it's a keeper like any other
  await down(); writeFileSync(join(dir, "hosted", keeper, "state.json"), JSON.stringify({ gradOpened: true, legs: [{}] })); g = up(); await rounds(2);
  assert.equal(listed.status, "running");
  assert.equal(s.launchGate.offPct, 3); assert.equal(s.launchArmor.launchedAt, rec().grad.at); assert.equal(s.launchArmor.widen, policy.armor.widen);
});

test("guardian loop: a list without notes never starts a keeper whose coin is still on its curve", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "grad-n-")), keeper = key().toBase58(), realFetch = globalThis.fetch, posts = [];
  mkdirSync(join(dir, "hosted")); mkdirSync(join(dir, "keeper")); writeFileSync(join(dir, "keeper", "morph-keeper.mjs"), "setInterval(() => {}, 1000);");
  writeFileSync(join(dir, "turnkey-key.json"), JSON.stringify({ publicKey: "02" + randomBytes(32).toString("hex"), privateKey: randomBytes(32).toString("hex") }));
  writeFileSync(join(dir, "hosted", `${OWNER}_${POOL}.json`), JSON.stringify({ owner: OWNER, pool: POOL, keeper, coin: MINT, mintX: MINT, mintY: SOL, createdAt: Date.now(), stopped: false, handled: 1, settings: { mix: "sol", gradStart: true } }));
  globalThis.fetch = async (u, i = {}) => { if (i.method === "POST") { posts.push(JSON.parse(i.body).update); return new Response("{}"); } return new Response(JSON.stringify(String(u).includes("guardian=1") ? { keepers: [{ owner: OWNER, pool: POOL, status: "ready", keeper, signed: null }] } : { positions: [] })); };
  const g = startHosted({ dir, cfg: { site: "https://s.test", turnkeyOrgId: "o" }, me: Keypair.generate(), conn: { ...conn({ [pumpCurvePda(MINT)]: acc("pumpfun", curve()) }), getBalance: async () => 1e9 }, say: () => {}, loadPool: async () => { throw new Error("no"); } });
  t.after(async () => { globalThis.fetch = () => new Promise(() => {}); await stop(t, g); globalThis.fetch = realFetch; });
  for (let n = 0; n < 4; n++) { for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r)); t.mock.timers.tick(30_000); }
  assert.ok(posts.length && posts.every((p) => p.status === "ready"));
});
test("keeper: the first open waits until the empty pool's price is the market's, in the bin it was built for", () => {
  const pos = { price: 1e-6, activeBinId: 7 }, w = (o) => gateWhy({ pos, market: { price: 1.01e-6 }, offPct: 3, ...o });
  assert.equal(w(), null); assert.equal(w({ builtBin: 7 }), null);
  assert.match(w({ builtBin: 8 }), /moved while/); assert.match(w({ builtBin: NaN }), /moved while/, "a build that doesn't say its bin");
  assert.match(w({ pos: { price: 5e-6, activeBinId: 7 } }), /over 3% away/); assert.match(w({ pos: { price: 0.9e-6, activeBinId: 7 } }), /over 3% away/);
  for (const market of [null, {}, { price: 0 }, { price: "x" }]) assert.match(w({ market }), /couldn't check/); assert.match(gateWhy({}), /couldn't check/);
  assert.equal(gateWhy({ pos: { price: 1.08e-6 }, market: { price: 1e-6 }, offPct: GATE_LATER }), null); assert.match(gateWhy({ pos: { price: 5e-6 }, market: { price: 1e-6 }, offPct: GATE_LATER }), /over 10% away/);
  assert.equal(gateOpt({}), 0, "every other keeper: off"); assert.equal(gateOpt({ launchGate: { offPct: 3 } }), 3); assert.equal(gateOpt({ launchGate: {} }), 3); assert.equal(gateOpt({ launchGate: { offPct: 900 } }), 3);
  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8");
  assert.ok(src.indexOf("if (!s && gateOn()") > 0 && src.indexOf("if (!s && gateOn()") < src.indexOf("await hostedFirstDeploy(pos);"));
  const send = src.indexOf("openGate(txs.length"); assert.ok(send > 0 && send < src.indexOf("sendSigned(await signTx(tx)); left(i + 1)"), "checked again right before the opens are sent");
  const re = src.indexOf("offPct: GATE_LATER })"); assert.ok(re > 0 && re < src.indexOf("sendSigned(await signTx(batch[i]))"), "every later re-morph too");
});
