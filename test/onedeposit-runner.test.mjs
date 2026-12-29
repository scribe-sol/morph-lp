// One Deposit on Morph Guardian (guardian-src/onedeposit.mjs): the runner on a pretend chain (crashes, half-made walls, prices,
// withdraws with a broken pool), then the real builders and checks on an offline Meteora pool. node --test test/onedeposit-runner.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import BN from "bn.js";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { BIG } from "../netlify/lib/bigcoins.mjs";
import { cleanPools, oneMessage, oneUpdateMessage, wallLegs, KEEP_SOL, MAX_SOL } from "../netlify/lib/onedeposit.mjs";
import { chainOf, freeSol, openWhy, plainClose, poolWhy, startOne, LEGS, WALL_RENT } from "../guardian-src/onedeposit.mjs";
import { addresses, condition, P, SOL_MINT } from "../guardian-src/policy.mjs";
import { allows, refusedBy } from "./turnkey-eval.mjs";

const pk = () => Keypair.generate().publicKey.toBase58(), MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, RENT = 57_406_080, POOLS = cleanPools(BIG.slice(0, 5).map((c) => ({ pool: pk(), mint: c.mint })));
const poolOf = (i) => POOLS.find((p) => p.mint === BIG[i].mint).pool, signBy = (kp, m) => bs58.encode(ed25519.sign(new TextEncoder().encode(m), kp.secretKey.slice(0, 32)));

/** A pretend chain, site and clock. w: what is there; w.fail(what, x): throw from it to make a call fail. */
function world({ sol = 6, scores = [5, 4, 3, 2, 1] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "one-run-")), owner = Keypair.generate(), me = Keypair.generate(), log = [], posts = [];
  const w = { dir, owner, me, log, posts, now: 1_800_000_000_000, sol: 0, pos: [], coins: {}, sent: [], home: { sol: 0, coins: {} }, scores, bin: Object.fromEntries(POOLS.map((p) => [p.pool, 1000])), out: {}, fail: () => {}, k: null, ready: true, made: 0, unknown: 0 };
  const price = (pool) => 1.002 ** w.bin[pool] * 10 ** -1; // (8 decimals)
  w.setBin = (pool, b) => { w.bin[pool] = b; for (const p of w.pos) if (p.pool === pool) { const all = p.y + p.x * price(pool), up = b > p.hi, down = b < p.lo; if (up) { p.y = all; p.x = 0; } else if (down) { p.x = all / price(pool); p.y = 0; } else { p.y = all / 2; p.x = all / 2 / price(pool); } } };
  const wait = async (ms) => { w.now += ms; }, entry = (id) => w.pos.find((p) => p.id === id);
  const chain = {
    lastSent: () => w.unknown,
    basket: async (l) => { w.fail("basket"); return l.map((x) => ({ ...x, program: P.TOKEN, decimals: 8 })); },
    bins: async (l) => { w.fail("bins"); return new Map(l.map((p) => [p, { bin: w.bin[p], binStep: 20 }])); },
    lamports: async () => { w.fail("lamports"); return Math.round(w.sol * 1e9); },
    positions: async () => { w.fail("positions"); return w.pos.map((p) => ({ id: p.id, pool: p.pool, rent: RENT, hi: p.hi, empty: !(p.x + p.y > 0) })); },
    live: async (ids) => { w.fail("live"); return w.pos.filter((p) => ids.includes(p.id)).map((p) => ({ id: p.id, pool: p.pool, rent: RENT, hi: p.hi, empty: !(p.x + p.y > 0) })); }, wrapped: async () => false,
    wall: async (_r, pool, ids) => { w.fail("wall", pool); const l = ids.map(entry); return { bin: w.bin[pool], binStep: 20, lo: Math.min(...l.map((p) => p.lo)), hi: Math.max(...l.map((p) => p.hi)), x: l.reduce((t, p) => t + p.x, 0), y: l.reduce((t, p) => t + p.y, 0), fx: 0, fy: 0 }; },
    coins: async () => Object.entries(w.coins).filter(([, a]) => a > 0).map(([mint, amount]) => ({ mint, amount, raw: BigInt(Math.round(amount * 1e8)) })),
    openTxs: async (_r, pool, legs) => { w.fail("openTxs", pool); return { bin: w.bin[pool], txs: legs.map((l) => { const id = pk(); return { tx: { open: pool, l, at: w.bin[pool], id }, key: 1, id }; }) }; },
    closeTxs: async (_r, pool, id) => { w.fail("closeTxs", pool); return [{ close: id, pool }]; },
    send: async (_r, tx) => {
      w.fail("send", tx); w.sent.push(tx); await wait(3000);
      if (tx.open) { assert.ok(w.sol - tx.l.amountY - RENT / 1e9 >= 0.05, "never spends what a close needs"); w.sol -= tx.l.amountY + RENT / 1e9; w.pos.push({ id: tx.id, pool: tx.open, lo: tx.at + tx.l.fromOffset, hi: tx.at + tx.l.toOffset, x: 0, y: tx.l.amountY }); }
      if (tx.close) { const p = entry(tx.close); if (!w.shell) w.pos = w.pos.filter((x) => x !== p); w.sol += p.y + (w.shell ? 0 : RENT / 1e9); const m = POOLS.find((x) => x.pool === p.pool).mint; w.coins[m] = (w.coins[m] || 0) + p.x; if (w.shell) p.x = p.y = 0; }
      w.fail("after", tx); return bs58.encode(Buffer.alloc(64, w.sent.length));
    },
    coinHome: async (_r, m) => { w.fail("coinHome", m); if (!w.coins[m]) return null; w.home.coins[m] = (w.home.coins[m] || 0) + w.coins[m]; w.coins[m] = 0; return "c"; },
    unwrap: async () => null, someSolHome: async (_r, l) => { w.sol -= l / 1e9; w.home.sol += l / 1e9; return "s"; },
    solHome: async () => { w.fail("solHome"); w.home.sol += w.sol; w.sol = 0; return "s"; }, deposits: async (_k, _c, from) => { w.fail("deposits"); return { sol: from || sol, cursor: "x" }; },
    market: async (l) => { w.fail("market"); return new Map(l.map((m) => { const p = POOLS.find((x) => x.mint === m).pool; return [m, w.out[p] ?? price(p)]; })); },
    make: async () => { w.fail("make"); w.made++; return { subOrgId: "sub", keeper: pk(), ownerUserId: "o", daUserId: "d", policyId: "p" }; },
    subOrgs: async () => ["other", "sub"], adopt: async ({ keeper, subOrgId }) => { w.fail("adopt"); if (subOrgId !== "sub") throw new Error("another wallet"); return { keeper, subOrgId, ownerUserId: "o", daUserId: "d" }; },
  };
  const api = {
    list: async () => { w.fail("list"); return w.k ? [w.k] : []; },
    coins: async () => { w.fail("coins"); return BIG.slice(0, 5).map((c, i) => ({ ...c, pool: poolOf(i), bins: 60, score: w.scores[i], at: w.now - (w.old?.includes(i) ? 9 * HOUR : 1000) })); },
    post: async (b) => { assert.ok(ed25519.verify(bs58.decode(b.gsig), new TextEncoder().encode(oneUpdateMessage(b.update)), me.publicKey.toBytes())); assert.ok(JSON.stringify(b.update.view).length < 4096); posts.push(b.update); if (w.k) w.k = { ...w.k, status: b.update.status, keeper: b.update.keeper || undefined }; },
  };
  w.boot = () => { w.one = startOne({ dir, cfg: { site: "x" }, me, say: (m) => log.push(m), chain, api, ready: () => w.ready, now: () => w.now, wait, loop: false }); return w; };
  w.run = async (n, ms = MIN) => { for (let i = 0; i < n; i++) { await w.one.tick(); w.now += ms; } };
  w.ask = (action, { pools = POOLS, at = w.now, by = owner } = {}) => { const o = owner.publicKey.toBase58(); w.k = { owner: o, status: action === "start" ? "creating" : "withdrawing", pools, ...(action === "withdraw" ? { keeper: w.rec()?.keeper } : {}), signed: { action, owner: o, at, ...(action === "start" ? { pools } : {}), sig: signBy(by, oneMessage(action, { owner: o, at, pools })) } }; };
  w.rec = () => { try { return JSON.parse(readFileSync(join(dir, "hosted/one", `${owner.publicKey}.json`), "utf8")); } catch { return null; } };
  w.stFile = () => join(dir, "hosted/one", w.rec().keeper, "state.json"); w.walls = () => [...new Set(w.pos.map((p) => p.pool))]; w.last = () => posts.at(-1);
  w.start = async () => { w.boot(); w.ask("start"); await w.run(1); w.sol = sol; await w.run(25); return w; };
  w.end = () => rmSync(dir, { recursive: true, force: true });
  return w;
}
const on = (name, opt, fn) => test(name, async () => { const w = world(opt); try { await fn(w); } finally { w.end(); } });

on("start to finish: a wallet, three walls of the three best coins, then everything home", {}, async (w) => {
  await w.start(); assert.equal(w.made, 1); assert.deepEqual(w.walls().sort(), [0, 1, 2].map(poolOf).sort(), w.log.join("\n")); assert.equal(w.pos.length, 9);
  const put = (i) => w.pos.filter((p) => p.pool === poolOf(i)).reduce((t, p) => t + p.y, 0), share = (6 - KEEP_SOL - 3 * WALL_RENT) / 3; for (const i of [0, 1, 2]) assert.ok(Math.abs(put(i) - share) < 0.01, `${put(i)} ${share}`);
  assert.ok(w.sol >= KEEP_SOL); const v = w.last(); assert.equal(v.status, "running"); assert.ok(Math.abs(v.view.total - 6) < 0.001, JSON.stringify(v.view)); assert.equal(v.view.putIn, 6); assert.equal(v.view.walls.length, 3); assert.ok(v.view.walls.every((x) => !x.holds && x.symbol));
  const n = w.sent.length; await w.run(60); assert.equal(w.sent.length, n, "quiet: nothing is sent");
  w.setBin(poolOf(1), 900); await w.run(3); w.ask("withdraw"); await w.run(2);
  assert.equal(w.pos.length, 0); assert.equal(w.last().status, "withdrawn"); assert.equal(w.sol, 0); assert.ok(w.home.coins[BIG[1].mint] > 0); assert.equal(w.rec().withdrawn, true); assert.deepEqual(JSON.parse(readFileSync(w.stFile(), "utf8")).putIn, 0);
  const m = w.sent.length; await w.run(20); assert.equal(w.sent.length, m, "a withdrawn wallet is left alone");
  // again with the same pools: the same wallet; with others: a new one, the old record kept
  w.ask("start"); await w.run(1); assert.equal(w.made, 1); w.sol = 3; await w.run(25); assert.equal(w.walls().length, 3); w.ask("withdraw"); await w.run(2);
  w.ask("start", { pools: POOLS.slice(1) }); await w.run(1); assert.equal(w.made, 2); assert.equal(readdirSync(join(w.dir, "hosted/one")).filter((f) => /\.old-/.test(f)).length, 1); assert.equal(w.rec().basket.length, 4);
});
on("requests: only the owner's own, recent signature makes a wallet, once", {}, async (w) => {
  w.boot(); w.ask("start", { by: Keypair.generate() }); await w.run(1); assert.equal(w.made, 0); assert.equal(w.last().status, "failed");
  w.ask("start", { at: w.now - 2 * HOUR }); await w.run(1); assert.equal(w.made, 0);
  w.ask("start"); w.k.signed.pools = POOLS.slice(1); await w.run(1); assert.equal(w.made, 0, "other pools than signed");
  w.ready = false; w.ask("start"); await w.run(1); assert.equal(w.made, 0); assert.match(w.last().note, /isn't open/); w.ready = true;
  w.fail = (x) => { if (x === "make") throw new Error("Turnkey down"); }; w.now += 1; w.ask("start"); const k = { ...w.k }; await w.run(1); assert.equal(w.last().status, "failed"); w.fail = () => {}; w.k = k; await w.run(3); assert.equal(w.made, 0, "one try per signature");
  w.ask("start"); const k2 = { ...w.k }; await w.run(1); assert.equal(w.made, 1); w.k = k2; await w.run(6); assert.equal(w.made, 1); assert.ok(w.last().keeper, "a lost answer is said again");
  w.ask("withdraw", { by: Keypair.generate() }); await w.run(2); assert.equal(w.rec().stopped, false);
});
on("a crash after the first leg: never two walls, the part is taken back and made whole", {}, async (w) => {
  let n = 0; w.fail = (x) => { if (x === "after" && ++n === 1) throw new Error("killed"); };
  await w.start(); const st = JSON.parse(readFileSync(w.stFile(), "utf8")); assert.equal(w.pos.length, 9, w.log.join("\n")); assert.equal(w.walls().length, 3); assert.ok(st.moves.some((m) => /half-made/.test(m.text)));
});
on("a restart waits until nothing sent before it can still land, and a lost state file is safe", {}, async (w) => {
  await w.start(); const n = w.sent.length; rmSync(w.stFile()); w.setBin(poolOf(0), 1040); w.boot(); await w.run(1, 1000); assert.equal(w.sent.length, n);
  await w.run(100, 10 * MIN); assert.equal(w.sent.length, n, "a day goes by before a wall it knows nothing about moves"); await w.run(120, 5 * MIN); // (readings a minute apart are needed)
  await w.run(20); assert.equal(w.pos.length, 9); assert.ok(w.pos.filter((p) => p.pool === poolOf(0)).every((p) => p.lo >= 980 && p.hi < 1040), "moved up once"); assert.equal(w.sent.length, n + 6);
});
on("a withdraw whose state file can't be read, while the positions list answers empty for a while: not called done", {}, async (w) => {
  await w.start(); writeFileSync(w.stFile(), ""); assert.equal(w.pos.length, 9); w.ask("withdraw");
  const all = w.pos, t = w.now; let hid = true; Object.defineProperty(w, "pos", { configurable: true, get: () => { if (hid && w.now - t > 40_000) hid = false; return hid ? [] : all; }, set: (v) => { all.splice(0, all.length, ...v); } });
  await w.run(60); assert.equal(all.length, 0, "every position was closed"); assert.equal(w.last().status, "withdrawn");
});
on("an unconfirmed send: that wallet does nothing for 90 seconds", {}, async (w) => {
  await w.start(); const n = w.sent.length; w.unknown = w.now + 10 * MIN; w.ask("withdraw"); await w.run(9); assert.equal(w.sent.length, n); assert.equal(w.pos.length, 9); await w.run(6); assert.equal(w.pos.length, 0);
});
on("a wall that holds coin is never touched, whatever the ranking says", {}, async (w) => {
  await w.start(); w.setBin(poolOf(0), 960); w.scores = [-1, -1, -1, -1, -1]; const n = w.sent.length; await w.run(24 * 9, HOUR); await w.run(30);
  assert.deepEqual(w.walls(), [poolOf(0)]); assert.equal(w.sent.length, n + 6, "the two all-SOL walls went back once"); assert.equal(w.last().view.walls[0].holds, true); assert.match(w.last().note, /waits/);
});
on("a coin that couldn't be ranked keeps its wall; an old or missing ranking opens nothing", {}, async (w) => {
  await w.start(); w.old = [0]; w.scores = [5, -1, 3, -1, -1]; await w.run(24 * 8, HOUR); await w.run(20); assert.ok(w.walls().includes(poolOf(0)) && !w.walls().includes(poolOf(1)));
  const v = world(); try { v.old = [0, 1, 2, 3, 4]; await v.start(); assert.equal(v.sent.length, 0); assert.match(v.last().note, /fresh coin data/); v.old = null; v.fail = (x) => { if (x === "coins") throw new Error("down"); }; await v.run(20); assert.equal(v.sent.length, 0); } finally { v.end(); }
});
on("prices: a pool off the market, a jumping one, or one nobody can check gets nothing; the others still do", {}, async (w) => {
  w.out[poolOf(0)] = 1.002 ** 1000 * 0.1 * 0.95; await w.start(); assert.deepEqual(w.walls().sort(), [1, 2].map(poolOf).sort()); assert.match(w.last().note, /cbBTC pool's price is off/);
  delete w.out[poolOf(0)]; await w.run(20); assert.equal(w.walls().length, 3);
  // pushed up in one go: the wall doesn't follow while the price elsewhere stays
  w.out[poolOf(2)] = 1.002 ** 1000 * 0.1; w.now += 2 * DAY; w.setBin(poolOf(2), 1060); const n = w.sent.length; await w.run(40); assert.equal(w.sent.length, n); assert.match(w.last().note, /ETH pool's price is off/); w.setBin(poolOf(1), 1040); await w.run(40); assert.equal(w.sent.length, n + 6, "another wall still moves");
  const v = world(); try { v.fail = (x) => { if (x === "market") throw new Error("down"); }; await v.start(); assert.equal(v.sent.length, 0); } finally { v.end(); }
  const j = world(); try { let i = 0; j.fail = (x) => { if (x === "bins") for (const p of POOLS) j.bin[p.pool] = 1000 + 15 * (i++ % 2); }; await j.start(); assert.equal(j.sent.length, 0); } finally { j.end(); }
});
on("a pool where opens keep failing: three tries a day, no more, and another coin gets the slot", {}, async (w) => {
  w.fail = (x, t) => { if (x === "send" && t.open === poolOf(0) && t.l.toOffset !== -1) throw new Error("no"); }; await w.start(); await w.run(120);
  const tries = w.sent.filter((t) => t.open === poolOf(0)).length; assert.equal(tries, 3); assert.ok(!w.walls().includes(poolOf(0)) && w.walls().includes(poolOf(3)), w.log.slice(-9).join("\n"));
});
on("more than the most: 10 SOL works, the rest waits; too little opens nothing", { sol: 25 }, async (w) => {
  await w.start(); const inWalls = w.pos.reduce((t, p) => t + p.y, 0); assert.ok(inWalls <= MAX_SOL + 1e-6 && inWalls > MAX_SOL - 0.1, String(inWalls)); assert.ok(w.last().view.free > 14);
  const v = world({ sol: 0.5 }); try { await v.start(); assert.equal(v.sent.length, 0); assert.match(v.last().note, /at least 2 SOL/); v.ask("withdraw"); await v.run(2); assert.equal(v.home.sol, 0.5); } finally { v.end(); }
  assert.equal(freeSol(0.2, 0), 0); assert.ok(LEGS * RENT / 1e9 < WALL_RENT);
});
on("withdraw with a broken pool: the rest goes home at once, enough SOL stays, and it finishes by itself", {}, async (w) => {
  await w.start(); w.setBin(poolOf(1), 900); w.fail = (x, p) => { if ((x === "closeTxs" || x === "wall") && p === poolOf(1)) throw new Error("pool is broken"); };
  w.ready = false; w.ask("withdraw"); await w.run(2); // (also with the self-test, the ranking and the gate off)
  assert.deepEqual(w.walls(), [poolOf(1)]); assert.ok(Math.abs(w.sol - KEEP_SOL) < 1e-6); assert.ok(w.home.sol > 3.8); assert.equal(w.last().status, "withdrawing"); assert.match(w.last().note, /WBTC/);
  w.fail = (x) => { if (x === "list") throw new Error("site down"); }; w.boot(); await w.run(5); // the site is gone and the server restarted: it still finishes
  assert.equal(w.pos.length, 0); assert.ok(w.home.coins[BIG[1].mint] > 0); assert.equal(w.sol, 0); assert.equal(w.last().status, "withdrawn");
});
on("withdraw: a coin that can't be sent, or a failing last step, is tried until it works", {}, async (w) => {
  await w.start(); w.setBin(poolOf(0), 900); let n = 0; w.fail = (x, m) => { if (x === "coinHome" && m === BIG[0].mint && n++ < 2) throw new Error("no"); if (x === "solHome" && n++ < 5) throw new Error("no"); };
  w.ask("withdraw"); await w.run(40); assert.equal(w.last().status, "withdrawn"); assert.ok(w.home.coins[BIG[0].mint] > 0); assert.equal(w.sol, 0);
  const old = w.now - 5 * HOUR; w.ask("withdraw", { at: old }); w.k.status = "running"; await w.run(1); assert.equal(w.rec().wAt, 0, "an older request than the last one handled doesn't count");
});
on("the server's record is gone: read back from Turnkey, then everything home", {}, async (w) => {
  await w.start(); w.ask("withdraw"); rmSync(join(w.dir, "hosted"), { recursive: true }); w.now += 3 * HOUR; w.boot(); await w.run(4); assert.equal(w.pos.length, 0); assert.equal(w.last().status, "withdrawn"); assert.equal(w.sol, 0);
  const v = world(); try { await v.start(); v.ask("withdraw"); rmSync(join(v.dir, "hosted"), { recursive: true }); v.fail = (x) => { if (x === "adopt") throw new Error("policy was changed"); }; v.boot(); await v.run(4); assert.equal(v.rec(), null, "another wallet than Turnkey shows isn't used"); } finally { v.end(); }
});

// ---- the real builders on an offline pool: a real SDK instance whose reads are canned (as test/mcp.test.mjs does) ----
const MINT = BIG[0].mint, POOL = pk(), KEEPER = Keypair.generate(), OWNER = pk(), BH = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", LB = new PublicKey(P.DLMM), z = new BN(0);
const rec = { owner: OWNER, keeper: KEEPER.publicKey.toBase58(), subOrgId: "s", basket: [{ pool: POOL, mint: MINT, program: P.TOKEN, decimals: 8 }] };
const cond = condition(addresses({ keeper: rec.keeper, owner: OWNER, basket: rec.basket })), idls = { [P.DLMM]: (dlmmPkg.default ?? dlmmPkg).IDL ?? dlmmPkg.IDL };
function offline({ arrays = true, reward = null, pos = {} } = {}) {
  const conn = new Connection("http://127.0.0.1:1"), store = new Map(), program = dlmmPkg.createProgram(conn), sent = [];
  const here = (k) => store.get(new PublicKey(k).toBase58()) ?? null;
  Object.assign(conn, { getAccountInfo: async (k) => here(k), getMultipleAccountsInfo: async (ks) => ks.map(here), simulateTransaction: async () => ({ value: { err: null, unitsConsumed: 120_000, logs: [] } }), getLatestBlockhash: async () => ({ blockhash: BH, lastValidBlockHeight: 99 }), getRecentPrioritizationFees: async () => [], getSlot: async () => 5,
    sendRawTransaction: async (raw) => { sent.push(Transaction.from(raw)); return "sig"; }, getSignatureStatuses: async () => ({ value: [{ err: null, confirmationStatus: "confirmed" }] }) });
  if (arrays) for (let i = 10; i < 18; i++) store.set(dlmmPkg.deriveBinArray(new PublicKey(POOL), new BN(i), LB)[0].toBase58(), { data: Buffer.alloc(10), owner: LB, lamports: 1 });
  const none = PublicKey.default, lbPair = { status: 0, activationPoint: z, activationType: 0, binStep: 20, activeId: 1000, reserveX: new PublicKey(pk()), reserveY: new PublicKey(pk()), tokenXMint: new PublicKey(MINT), tokenYMint: NATIVE_MINT, rewardInfos: [{ mint: reward ? new PublicKey(reward) : none, vault: new PublicKey(pk()) }, { mint: none }] };
  const tok = (m, d) => ({ publicKey: new PublicKey(m), owner: TOKEN_PROGRAM_ID, mint: { decimals: d }, transferHookAccountMetas: [] }), DL = dlmmPkg.default ?? dlmmPkg;
  const dlmm = new DL(new PublicKey(POOL), program, lbPair, null, tok(MINT, 8), tok(SOL_MINT, 9), reward ? [{ publicKey: new PublicKey(reward), owner: TOKEN_PROGRAM_ID, mint: { decimals: 6 }, transferHookAccountMetas: [] }] : [], null, undefined); dlmm.getActiveBin = async () => ({ binId: 1000, pricePerToken: "0.7" });
  const mk = (o = {}) => {
    const key = Keypair.generate().publicKey, n = o.empty ? 0 : 20, st = { lbPair: new PublicKey(POOL), owner: KEEPER.publicKey, liquidityShares: Array.from({ length: 70 }, (_, i) => (i < n ? new BN(1e6) : z)), rewardInfos: Array.from({ length: 70 }, () => ({ rewardPerTokenCompletes: [z, z], rewardPendings: [z, z] })),
      feeInfos: Array.from({ length: 70 }, () => ({ feeXPerTokenComplete: z, feeYPerTokenComplete: z, feeXPending: z, feeYPending: z })), lowerBinId: 980, upperBinId: 999, lastUpdatedAt: z, totalClaimedFeeXAmount: z, totalClaimedFeeYAmount: z, totalClaimedRewards: [z, z], operator: none, lockReleasePoint: z, padding0: 0, feeOwner: none, version: 0, permissionlessOperationBits: 0, reserved: Array(85).fill(0), ...o.st };
    const { layout } = program.coder.accounts.accountLayouts.get("positionV2"), body = Buffer.alloc(layout.span); layout.encode(st, body);
    const account = { data: Buffer.concat([Buffer.from(dlmmPkg.getAccountDiscriminator("positionV2")), body]), owner: LB, lamports: RENT, executable: false }; store.set(key.toBase58(), account);
    return { pubkey: key, account, publicKey: key, positionData: { lowerBinId: 980, upperBinId: 999, totalXAmount: "0", totalYAmount: o.empty ? "0" : "2000000000", feeX: new BN(o.empty ? 0 : 5), feeY: z } };
  };
  const list = [mk(pos)]; dlmm.getPositionsByUserAndLbPair = async () => ({ activeBin: { binId: 1000 }, userPositions: list }); dlmm.getPosition = async (k) => list.find((p) => p.publicKey.equals(k)); conn.getProgramAccounts = async () => list;
  return { conn, dlmm, sent, store, list, mk, chain: chainOf({ cfg: {}, tk: {}, say: () => {}, conn, wait: async () => {}, load: async () => dlmm, sign: async ({ tx }) => { const t = Transaction.from(tx); t.partialSign(KEEPER); return t.serialize(); } }) };
}
const ok = (tx) => assert.ok(allows(cond, tx, { keeper: rec.keeper, idls }), refusedBy(cond, tx, { keeper: rec.keeper, idls }).join("\n"));
test("real opens: three legs, SOL only, signed by the position key and the keeper, and Turnkey's rules allow them", async () => {
  const { chain, sent } = offline(); for (const bins of [30, 60, 120]) {
    const legs = wallLegs(bins, 1.5), r = await chain.openTxs(rec, POOL, legs); assert.equal(r.bin, 1000); assert.equal(r.txs.length, LEGS);
    for (const { tx, key } of r.txs) { ok(tx); assert.equal(await chain.send(rec, tx, key), "sig"); assert.ok(sent.at(-1).verifySignatures()); ok(sent.at(-1)); assert.ok(sent.at(-1).serialize().length <= 1232); }
  }
  assert.equal(chain.lastSent(rec.keeper), 0);
});
test("real opens are refused: new bin arrays, another amount or position, a pool with rewards or switched off", async () => {
  await assert.rejects(offline({ arrays: false }).chain.openTxs(rec, POOL, wallLegs(60, 1)), /no room there yet/); await assert.rejects(offline({ reward: pk() }).chain.openTxs(rec, POOL, wallLegs(60, 1)), /farming rewards/);
  const o = offline(); o.dlmm.lbPair.status = 1; await assert.rejects(o.chain.openTxs(rec, POOL, wallLegs(60, 1)), /disabled/); o.dlmm.lbPair.status = 0;
  const { txs: [{ tx, key }] } = await o.chain.openTxs(rec, POOL, wallLegs(60, 1)), is = { keeper: rec.keeper, pool: POOL, position: key.publicKey.toBase58(), lamports: 1e8 };
  assert.equal(openWhy(tx, is), null); assert.ok(openWhy(tx, { ...is, lamports: 1e8 - 1 })); assert.ok(openWhy(tx, { ...is, position: pk() })); assert.ok(openWhy(tx, { ...is, pool: pk() })); assert.ok(openWhy(tx, { ...is, keeper: pk() }));
  tx.add(SystemProgram.transfer({ fromPubkey: KEEPER.publicKey, toPubkey: new PublicKey(pk()), lamports: 1 })); assert.ok(openWhy(tx, is));
  assert.match(await poolWhy({ ...o.dlmm.lbPair, tokenXMint: new PublicKey(pk()) }, MINT, async () => 1), /against SOL/); assert.match(await poolWhy(o.dlmm.lbPair, pk(), async () => 1), /big coins/);
});
test("real closes: allowed by Turnkey's rules, also when the pool's maker added farming rewards later", async () => {
  for (const reward of [null, pk()]) { const o = offline({ reward }), id = o.list[0].publicKey.toBase58(), txs = await o.chain.closeTxs(rec, POOL, id); assert.ok(txs.length); txs.forEach(ok); assert.deepEqual(await o.chain.closeTxs(rec, POOL, pk()), [], "one that's gone needs nothing"); }
});
test("positions: only its own, in its own pools; one with an operator, another fee owner or a lock is a stranger's", async () => {
  const get = async (pos) => offline({ pos }).chain.positions(rec); assert.equal((await get({})).length, 1); assert.equal((await get({}))[0].empty, false); assert.equal((await get({ empty: true }))[0].empty, true);
  for (const st of [{ operator: new PublicKey(pk()) }, { feeOwner: new PublicKey(pk()) }, { lockReleasePoint: new BN(9) }, { lbPair: new PublicKey(pk()) }, { owner: new PublicKey(pk()) }]) assert.equal((await get({ st })).length, 0, Object.keys(st)[0]);
  const o = offline(), id = o.list[0].publicKey.toBase58(), w = await o.chain.wall(rec, POOL, [id]); assert.deepEqual([w.bin, w.hi, w.x, w.y], [1000, 999, 0, 2]); assert.ok(w.fx > 0); await assert.rejects(o.chain.wall(rec, POOL, [id, pk()]), /changed/);
});
test("sending: a failure on chain is final, an unconfirmed one keeps the wallet waiting", async () => {
  const o = offline(), tx = () => new Transaction().add(SystemProgram.transfer({ fromPubkey: KEEPER.publicKey, toPubkey: new PublicKey(OWNER), lamports: 5 }));
  o.conn.getSignatureStatuses = async () => ({ value: [{ err: { x: 1 }, confirmationStatus: "confirmed" }] }); await assert.rejects(o.chain.send(rec, tx()), /failed on-chain/); assert.equal(o.chain.lastSent(rec.keeper), 0);
  o.conn.sendRawTransaction = async () => { throw new Error("timeout"); }; await assert.rejects(o.chain.send(rec, tx()), /timeout/); assert.ok(o.chain.lastSent(rec.keeper) > 0);
});
test("money home: the coin only to the owner's account, by Turnkey's rules; deposits are counted from the chain", async () => {
  const o = offline(), { keeperCoin } = addresses({ keeper: rec.keeper, owner: OWNER, basket: rec.basket }).basket[0], data = Buffer.alloc(165); data.writeBigUInt64LE(77n, 64); o.store.set(keeperCoin, { data, owner: TOKEN_PROGRAM_ID, lamports: 1 });
  assert.deepEqual((await o.chain.coins(rec)).map((c) => c.raw), [77n]); await o.chain.coinHome(rec, MINT); ok(o.sent[0]); await o.chain.someSolHome(rec, 5); ok(o.sent[1]);
  const T = (source, destination, lamports, more = []) => ({ transaction: { message: { instructions: [{ program: "system", parsed: { type: "transfer", info: { source, destination, lamports } } }, ...more] } } }), K = rec.keeper;
  const txs = { a: T(OWNER, K, 9e9), b: T(K, OWNER, 9e9), c: T(OWNER, K, 2e9), d: T(K, pk(), 1e9, [{ programId: LB }]), e: T(pk(), K, 1e9) };
  o.conn.getSignaturesForAddress = async (_k, { until }) => { const all = Object.keys(txs).reverse().map((signature) => ({ signature, err: null })); return until ? all.slice(0, all.findIndex((s) => s.signature === until)) : all; }; o.conn.getParsedTransaction = async (s) => txs[s];
  assert.deepEqual(await o.chain.deposits(K, null), { sol: 3, cursor: "e" }); assert.deepEqual(await o.chain.deposits(K, "d", 2), { sol: 3, cursor: "e" }); assert.deepEqual(await o.chain.deposits(K, "e", 3), { sol: 3, cursor: "e" });
});
on("a wall that won't close is tried three times a day and stays a wall; the others go on", {}, async (w) => {
  await w.start(); let n = 0; w.now += 2 * DAY; w.setBin(poolOf(0), 1040); w.setBin(poolOf(1), 1040); w.fail = (x, p) => { if (x === "closeTxs" && p === poolOf(0)) { n++; throw new Error("no"); } };
  await w.run(120); assert.equal(n, 3); assert.equal(w.pos.length, 9); assert.equal(Math.max(...w.pos.filter((p) => p.pool === poolOf(1)).map((p) => p.hi)), 1039); assert.match(w.last().note, /3 times today/);
});
on("a withdraw is known by its own signature: a start from a fast clock doesn't hold it up, a sent-again one doesn't stop a new run", {}, async (w) => {
  w.boot(); w.ask("start", { at: w.now + 9 * MIN }); await w.run(1); w.sol = 6; await w.run(5); w.ask("withdraw"); assert.ok(w.rec().handled < w.now); const old = w.k; await w.run(2); assert.equal(w.rec().withdrawn, true, w.log.join("\n")); assert.equal(w.sol, 0);
  w.now += 1; w.ask("start"); await w.run(1); assert.equal(w.rec().stopped, false, "nor does it hold up the next start"); w.k = { ...old, status: "running", keeper: w.rec().keeper }; await w.run(2); assert.equal(w.rec().stopped, false, "that one was handled");
  const late = w.now; await w.run(12); w.ask("start"); await w.run(1); w.ask("withdraw", { at: late }); const k = w.k; w.now += 40 * MIN; await w.run(1); assert.equal(w.rec().stopped, false, "never handled, older than the last request and past its time");
  w.ask("withdraw", { at: w.rec().handled - 5 * MIN }); w.k.signed = { ...k.signed, at: w.now - 5 * MIN, sig: signBy(w.owner, oneMessage("withdraw", { owner: k.owner, at: w.now - 5 * MIN })) }; await w.run(2); assert.equal(w.rec().withdrawn, true, "inside its time it always runs");
});
test("a pool that doesn't fit is named in the refusal", async () => {
  const o = offline(); await assert.rejects(o.chain.basket([{ pool: POOL, mint: MINT }]), /couldn't read cbBTC/);
  const data = Buffer.alloc(82); data[44] = 8; data[45] = 1; o.store.set(MINT, { data, owner: TOKEN_PROGRAM_ID, lamports: 1 }); await assert.rejects(o.chain.basket([{ pool: POOL, mint: MINT }]), new RegExp(`cbBTC pool ${POOL.slice(0, 4)}… isn't a Meteora`));
  assert.deepEqual(await o.chain.basket([{ pool: POOL, mint: MINT }], { check: false }), rec.basket);
});
on("positions Meteora won't close for their rewards: the money goes home, and the note says what stays and who can release it", {}, async (w) => {
  await w.start(); w.shell = true; w.ask("withdraw"); await w.run(3); assert.equal(w.last().status, "withdrawn"); assert.equal(w.sol, 0); assert.match(w.last().note, /9 empty positions couldn't be closed \(0\.51\d* SOL of rent\).*Morph can't release that; you can/); assert.doesNotMatch(w.last().note, /again/); assert.ok(w.last().note.length <= 200, String(w.last().note.length));
});
test("one position by its address: found without the list, and not closed for a move once it holds coin", async () => {
  const o = offline(), id = o.list[0].publicKey.toBase58(); o.conn.getProgramAccounts = async () => { throw new Error("refused"); }; o.dlmm.getPositionsByUserAndLbPair = async () => { throw new Error("refused"); };
  const [p] = await o.chain.live([id, pk()]); assert.deepEqual([p.id, p.pool, p.hi, p.empty], [id, POOL, 999, false]); (await o.chain.closeTxs(rec, POOL, id, { solOnly: true })).forEach(ok);
  o.list[0].positionData.totalXAmount = "3"; await assert.rejects(o.chain.closeTxs(rec, POOL, id, { solOnly: true }), (e) => e.fell === true); assert.ok((await o.chain.closeTxs(rec, POOL, id)).length, "a withdraw takes it as it is");
  assert.equal(await o.chain.wrapped(rec), false); o.store.set(addresses({ keeper: rec.keeper, owner: OWNER, basket: rec.basket }).keeperWsol, { data: Buffer.alloc(165), owner: TOKEN_PROGRAM_ID, lamports: 1 }); assert.equal(await o.chain.wrapped(rec), true);
});
