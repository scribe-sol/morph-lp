// Creator fees into the SOL-only wall (keeper-src/cfadd.mjs, settings policy.creatorFeeMode "add"). Off (the default):
// nothing runs, reads or sends, and keeper-src/entry.mjs only reaches it behind the setting. On: the add is built with
// the real builders (pump.fun's claim, Meteora's add_liquidity_by_strategy2, offline on a mocked chain), checked on the
// exact message bytes, simulated, signed as those bytes, and booked once. Nothing here touches a network or a real key.
// Run: node --test test/keeper-cfadd.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import bs58 from "bs58";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { trimCreatorClaim } from "../netlify/lib/creatorfees.mjs";
import { cfAddOpts, describeCfAdd, planCfAdd, checkCfAddTx, cfAddMessage, checkCfAddSim, decodeAdd, cfAddRound, cfResolve, bookCf, cfAddReport, initCf, WSOL } from "../keeper-src/cfadd.mjs";
import { composeAddTx, addIxOf } from "../keeper-src/cfaddchain.mjs";
import { poolInfo } from "../keeper-src/sniperguard.mjs";
import { checkTx, PROGRAMS } from "../keeper-src/txguard.mjs";
import { solBelowOpts, initLedger } from "../keeper-src/solbelow.mjs";
import { initTruth } from "../keeper-src/armor.mjs";

const { OnlinePumpSdk } = createRequire(import.meta.url)("@pump-fun/pump-sdk");
const seed = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => n));
const ME = seed(1), PAIR = seed(2).publicKey, COIN = seed(3).publicKey, STRANGER = seed(4).publicKey;
const POS_A = seed(10).publicKey.toBase58(), POS_B = seed(11).publicKey.toBase58();
const POOL = PAIR.toBase58(), RPC = "https://rpc.example.invalid";
const DLMM = dlmmPkg.default ?? dlmmPkg;
const TOKEN = new PublicKey(PROGRAMS.TOKEN);
const me = ME.publicKey.toBase58();
const ata = (owner, mint, prog = PROGRAMS.TOKEN) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(prog).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(PROGRAMS.ATA))[0];
const MY_WSOL = ata(ME.publicKey, WSOL).toBase58(), MY_COIN = ata(ME.publicKey, COIN).toBase58();
const SETTINGS = { pool: POOL, rpc: RPC, coin: COIN.toBase58(), policy: { mode: "coin", solBelow: true, reoffer: true, creatorFeeMode: "add" } };
const O = () => cfAddOpts(SETTINGS, solBelowOpts(SETTINGS).on);
const T0 = 1_750_000_000_000;

// ---------------------------------------------------------------------------------------------------------------------
// a Meteora pool, offline: the real SDK class with a connection that is never reached (its reads are stubbed)
function pool({ activeId = 1000 } = {}) {
  const conn = new Connection("http://127.0.0.1:9");
  conn.getLatestBlockhash = async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 4242 });
  conn.getAccountInfo = async () => null; // no token accounts yet: the SDK adds its own create (dropped: only its add is used)
  conn.simulateTransaction = async () => ({ value: { err: null, unitsConsumed: 150_000, logs: [] } }); // its compute estimate
  const d = Object.create(DLMM.prototype);
  Object.assign(d, { program: dlmmPkg.createProgram(conn), pubkey: PAIR, opt: {}, binArrayBitmapExtension: null,
    lbPair: { activeId, binStep: 100, reserveX: seed(6).publicKey, reserveY: seed(7).publicKey, tokenXMint: COIN, tokenYMint: new PublicKey(WSOL), parameters: { functionType: 2 }, rewardInfos: [] },
    tokenX: { publicKey: COIN, mint: { address: COIN, decimals: 6 }, owner: TOKEN, transferHookAccountMetas: [] },
    tokenY: { publicKey: new PublicKey(WSOL), mint: { address: new PublicKey(WSOL), decimals: 9 }, owner: TOKEN, transferHookAccountMetas: [] },
    createBinArraysIfNeeded: async () => [] });
  return d;
}
// pump.fun's creator-fee claim, built by its SDK exactly as netlify/lib/creatorfees.mjs does (both vaults)
const tokenAcct = { owner: { equals: (p) => p.toBase58() === PROGRAMS.TOKEN, toBase58: () => PROGRAMS.TOKEN }, data: Buffer.alloc(165), lamports: 2_039_280, executable: false };
async function claimIxs(owner = ME.publicKey) {
  const conn = { rpcEndpoint: "http://mock", commitment: "confirmed", getMultipleAccountsInfo: async (ks) => ks.map((_, i) => (i === 0 ? tokenAcct : null)) };
  return trimCreatorClaim(await new OnlinePumpSdk(conn).collectCoinCreatorFeeInstructions(owner, owner), owner);
}
async function realBuild(dlmm, plan, { tamper } = {}) {
  const sdkTx = await dlmm.addLiquidityByStrategy({ positionPubKey: new PublicKey(plan.position), totalXAmount: new BN(0), totalYAmount: new BN(String(plan.lamports)),
    strategy: { minBinId: plan.minBin, maxBinId: plan.maxBin, strategyType: dlmmPkg.StrategyType.Spot }, user: ME.publicKey, slippage: 2.5 });
  const tx = composeAddTx({ me, claimIxs: await claimIxs(), addIx: addIxOf(sdkTx), lamports: plan.lamports, blockhash: "11111111111111111111111111111111" });
  if (tamper) tamper(tx);
  return { tx, lastValidBlockHeight: 4242 };
}
const addIx = (tx) => tx.instructions.find((ix) => ix.programId.toBase58() === PROGRAMS.DLMM);
const PINFO = () => poolInfo(pool());
const PLAN = { position: POS_A, minBin: 950, maxBin: 999, lamports: 80_000_000, sol: 0.08 };

// ---------------------------------------------------------------------------------------------------------------------
test("off by default: no setting, no reason, nothing said, no report field", () => {
  for (const cfg of [{}, { policy: { solBelow: true } }, { ...SETTINGS, policy: { ...SETTINGS.policy, creatorFeeMode: "remorph" } }, { ...SETTINGS, policy: { ...SETTINGS.policy, creatorFeeMode: undefined } }]) {
    const o = cfAddOpts(cfg, true);
    assert.deepEqual(o, { on: false });
    assert.equal(describeCfAdd(o), null);
    assert.equal(cfAddReport({ totalSol: 1 }, o), undefined);
  }
});

test("on only next to the SOL-only wall, and refused (with a plain reason) where it can't run", () => {
  const o = O();
  assert.equal(o.on, true);
  assert.deepEqual({ minSol: o.minSol, maxSol: o.maxSol, everyMin: o.everyMin, maxPerDay: o.maxPerDay }, { minSol: 0.05, maxSol: 1, everyMin: 30, maxPerDay: 12 });
  assert.match(describeCfAdd(o), /without a re-morph/);
  for (const [cfg, sbOn, re] of [[SETTINGS, false, /SOL-only wall/], [{ ...SETTINGS, hosted: { keeper: "k" } }, true, /hosted/], [{ ...SETTINGS, rpc: undefined }, true, /rpc/],
    [{ ...SETTINGS, rpc: "nope" }, true, /rpc/], [{ ...SETTINGS, creatorFeesToPool: false }, true, /creatorFeesToPool/], [{ ...SETTINGS, creatorFees: "launchlab" }, true, /LaunchLab/],
    [{ ...SETTINGS, policy: { ...SETTINGS.policy, enabled: false } }, true, /switched off/], [{ ...SETTINGS, pool: "x" }, true, /pool/]]) {
    const r = cfAddOpts(cfg, sbOn);
    assert.equal(r.on, false); assert.match(r.refused, re); assert.match(describeCfAdd(r), /off/);
  }
  // the wall itself off (solBelowOpts) means the mode is off too
  assert.equal(cfAddOpts({ ...SETTINGS, policy: { ...SETTINGS.policy, solBelow: false } }, solBelowOpts({ ...SETTINGS, policy: { ...SETTINGS.policy, solBelow: false } }).on).on, false);
  // numbers are clamped, the cap never under the threshold
  const c = cfAddOpts({ ...SETTINGS, policy: { ...SETTINGS.policy, creatorFeeAddAtSol: 0.0001, creatorFeeAddMaxSol: 999, creatorFeeAddEveryMinutes: 0, creatorFeeAddMaxPerDay: 500 } }, true);
  assert.deepEqual([c.minSol, c.maxSol, c.everyMin, c.maxPerDay], [0.01, 10, 5, 48]);
  assert.equal(cfAddOpts({ ...SETTINGS, policy: { ...SETTINGS.policy, creatorFeeAddAtSol: 0.4, creatorFeeAddMaxSol: 0.1 } }, true).maxSol, 0.4);
});

const LEDGER = { coin: 0, cost: 0, snap: { sol: 9, coin: 0, ledger: 0, price: 0.0001 } };
const POSITIONS = [{ address: POS_B, lowerBinId: 880, upperBinId: 949 }, { address: POS_A, lowerBinId: 950, upperBinId: 1003 }];
test("plan: only above the threshold, never past the cap, never above price or the wall's top", () => {
  const o = O(), base = { claimable: 0.1, walletSol: 0.5, floorSol: 0.13, positions: POSITIONS, activeBinId: 1000, wallTop: 1000, ledger: LEDGER };
  const p = planCfAdd(o, base);
  assert.equal(p.add, true);
  assert.equal(p.position, POS_A); assert.equal(p.minBin, 950); assert.equal(p.maxBin, 999, "at most the bin under the active one");
  assert.equal(p.lamports, 98_000_000, "everything waiting less 2%");
  assert.equal(planCfAdd(o, { ...base, claimable: 0.05 }).add, false, "0.049 after the margin: under 0.05");
  assert.equal(planCfAdd(o, { ...base, claimable: 0.052 }).add, true);
  const over = planCfAdd(o, { ...base, claimable: 2 });
  assert.equal(over.add, false); assert.equal(over.over, true); assert.match(over.why, /next re-morph/);
  assert.match(planCfAdd(o, { ...base, walletSol: 0.1 }).why, /gas floor/);
  // price climbed above the wall (inside the chase band): nothing goes above the wall's top (the ledger's snap price)
  const up = planCfAdd(o, { ...base, activeBinId: 1010, wallTop: 996 });
  assert.equal(up.maxBin, 996);
  // price fell into the wall: under price only, into the position there
  const down = planCfAdd(o, { ...base, activeBinId: 940 });
  assert.deepEqual([down.position, down.minBin, down.maxBin], [POS_B, 880, 939]);
  // under the whole wall, no wall yet, a stale or damaged ledger: nothing
  assert.match(planCfAdd(o, { ...base, activeBinId: 870 }).why, /under the wall/);
  assert.match(planCfAdd(o, { ...base, wallTop: undefined }).why, /no SOL-only wall/);
  assert.match(planCfAdd(o, { ...base, ledger: { ...LEDGER, snap: { ...LEDGER.snap, stale: true } } }).why, /can't be trusted/);
  assert.match(planCfAdd(o, { ...base, ledger: "junk" }).why, /can't be trusted/);
  assert.equal(planCfAdd({ on: false }, base).add, false);
});

test("the real builders' transaction passes the add guard and the keeper's own guard; it adds no coin and nothing above the plan", async () => {
  const dlmm = pool();
  const { tx } = await realBuild(dlmm, PLAN);
  const chk = cfAddMessage(tx, PLAN, { me, pool: poolInfo(dlmm), guard: (v) => checkTx(v, { me, pools: [POOL] }) });
  assert.equal(chk.why, null, chk.why);
  const a = decodeAdd(addIx(chk.view).data);
  assert.equal(a.amountX, 0n); assert.equal(a.amountY, 80_000_000n);
  assert.ok(a.minBin >= 950 && a.maxBin <= 999 && a.maxBin < dlmm.lbPair.activeId);
  const progs = chk.view.instructions.map((ix) => ix.programId.toBase58());
  assert.ok(progs.includes(PROGRAMS.PUMP) && progs.includes(PROGRAMS.PUMP_AMM), "both creator-fee claims");
  assert.equal(progs.filter((p) => p === PROGRAMS.DLMM).length, 1, "one Meteora instruction: the add");
  assert.ok(chk.bytes.length + 65 <= 1232, `fits one transaction (${chk.bytes.length + 65} bytes)`);
});

test("the add guard refuses anything else", async () => {
  const dlmm = pool(), P = poolInfo(dlmm);
  const refuse = async (tamper, re, plan = PLAN) => {
    const { tx } = await realBuild(dlmm, PLAN, { tamper });
    const why = cfAddMessage(tx, plan, { me, pool: P }).why;
    assert.ok(why, "refused"); assert.match(why, re);
  };
  const setData = (off, write) => (tx) => { const ix = addIx(tx); const d = Buffer.from(ix.data); write(d, off); ix.data = d; };
  await refuse(setData(8, (d, o) => d.writeBigUInt64LE(1000n, o)), /would add coin/);
  await refuse(setData(16, (d, o) => d.writeBigUInt64LE(80_000_001n, o)), /more SOL than planned/);
  await refuse(setData(36, (d, o) => d.writeInt32LE(1000, o)), /outside the planned/);
  await refuse(setData(32, (d, o) => d.writeInt32LE(900, o)), /outside the planned/);
  await refuse(setData(40, (d, o) => { d[o] = 8; }), /Spot strategy/);
  await refuse(setData(41, (d, o) => { d[o] = 1; }), /Spot strategy/);
  await refuse(() => {}, /position other than the planned/, { ...PLAN, position: POS_B });
  await refuse((tx) => { addIx(tx).keys[1].pubkey = STRANGER; }, /pool that isn't this keeper's/);
  await refuse((tx) => { addIx(tx).keys[4].pubkey = ata(STRANGER, WSOL); }, /aren't this wallet's/);
  await refuse((tx) => { tx.add(SystemProgram.transfer({ fromPubkey: ME.publicKey, toPubkey: STRANGER, lamports: 1 })); }, /SOL transfer other than/);
  await refuse((tx) => { tx.instructions.splice(3, 0, SystemProgram.transfer({ fromPubkey: ME.publicKey, toPubkey: new PublicKey(MY_WSOL), lamports: 5 })); }, /wraps more SOL than planned/);
  await refuse((tx) => { const ix = addIx(tx); tx.add(new TransactionInstruction({ programId: ix.programId, keys: ix.keys, data: Buffer.concat([Buffer.from("0a333d2370691855", "hex"), Buffer.alloc(8)]) })); }, /other than adding liquidity/);
  await refuse((tx) => { tx.add(new TransactionInstruction({ programId: new PublicKey(PROGRAMS.DLMM), keys: [], data: Buffer.from("235613b94ed44bd3" + "00".repeat(8), "hex") })); }, /other than adding liquidity/);
  await refuse((tx) => { const ix = addIx(tx); tx.add(new TransactionInstruction({ programId: ix.programId, keys: ix.keys, data: ix.data })); }, /more than one add/);
  await refuse((tx) => { tx.add(new TransactionInstruction({ programId: TOKEN, keys: [{ pubkey: new PublicKey(MY_COIN), isSigner: false, isWritable: true }, { pubkey: STRANGER, isSigner: false, isWritable: true }, { pubkey: ME.publicKey, isSigner: true, isWritable: false }], data: Buffer.from([3, 1, 0, 0, 0, 0, 0, 0, 0]) })); }, /token instruction 3/);
  await refuse((tx) => { tx.add(new TransactionInstruction({ programId: SystemProgram.programId, keys: [{ pubkey: STRANGER, isSigner: true, isWritable: true }], data: Buffer.alloc(4) })); }, /SOL transfer other than|someone other/);
  await refuse((tx) => { tx.feePayer = STRANGER; }, /not paid by this wallet/);
  // a pool with SOL as token X (the wall's sides the wrong way round)
  const { tx } = await realBuild(dlmm, PLAN);
  assert.match(cfAddMessage(tx, PLAN, { me, pool: { ...P, mintX: WSOL, mintY: COIN.toBase58() } }).why, /coin as token X/);
  // transfer-hook accounts in the add: refused
  const d = Buffer.from(addIx(tx).data); d[110] = 1; addIx(tx).data = d;
  assert.match(cfAddMessage(tx, PLAN, { me, pool: P }).why, /transfer-hook/);
});

test("the simulation must leave the coin untouched and take no more of the wallet's SOL than the fee", () => {
  const coinAcct = (amt) => { const b = Buffer.alloc(165); b.writeBigUInt64LE(amt, 64); return { lamports: 2_039_280, data: [b.toString("base64"), "base64"] }; };
  const pre = { lamports: 500_000_000, coin: 1_000_000n };
  assert.equal(checkCfAddSim({ err: null, accounts: [{ lamports: 501_000_000 }, coinAcct(1_000_000n), null] }, { pre, maxFeeLamports: 50_000 }), null);
  assert.equal(checkCfAddSim({ err: null, accounts: [{ lamports: 499_960_000 }, coinAcct(1_000_000n), null] }, { pre, maxFeeLamports: 50_000 }), null, "the fee only");
  assert.match(checkCfAddSim({ err: null, accounts: [{ lamports: 420_000_000 }, coinAcct(1_000_000n), null] }, { pre, maxFeeLamports: 50_000 }), /wallet's own SOL/);
  assert.match(checkCfAddSim({ err: null, accounts: [{ lamports: 501_000_000 }, coinAcct(999_999n), null] }, { pre, maxFeeLamports: 50_000 }), /coin/);
  // wrapped SOL already in the wallet's account: the add closes it into the wallet, which must not hide own SOL going in
  const preW = { ...pre, wsolLamports: 100_000_000 };
  assert.match(checkCfAddSim({ err: null, accounts: [{ lamports: 590_000_000 }, coinAcct(1_000_000n), null] }, { pre: preW, maxFeeLamports: 50_000 }), /wallet's own SOL/);
  assert.equal(checkCfAddSim({ err: null, accounts: [{ lamports: 601_000_000 }, coinAcct(1_000_000n), null] }, { pre: preW, maxFeeLamports: 50_000 }), null);
  assert.match(checkCfAddSim({ err: null, accounts: [{ lamports: 501_000_000 }, coinAcct(1_000_000n)] }, { pre, maxFeeLamports: 50_000 }), /didn't show/, "the wrapped-SOL account must be read");
  assert.match(checkCfAddSim({ err: { InstructionError: [5, "Custom"] }, logs: ["x", "slippage"], accounts: [] }, { pre, maxFeeLamports: 50_000 }), /failed.*slippage/);
  assert.match(checkCfAddSim({ err: null, accounts: [] }, { pre, maxFeeLamports: 50_000 }), /didn't show/);
  assert.equal(checkCfAddSim({ err: null, accounts: [{ lamports: 501_000_000 }, null, null] }, { pre: { lamports: 500_000_000, coin: null }, maxFeeLamports: 50_000 }), null, "no coin account before or after");
});

// ---------------------------------------------------------------------------------------------------------------------
// the round, on a mocked chain, with the real builders
const untouchable = (what) => new Proxy({}, { get: () => { throw new Error(`${what} touched`); } });
const coinData = (amt) => { const b = Buffer.alloc(165); b.writeBigUInt64LE(amt, 64); return [b.toString("base64"), "base64"]; };
const RESERVE_Y = seed(7).publicKey.toBase58();
function chainOf({ claimable = 0.1, walletLamports = 500_000_000, sim, status = () => ({ state: null }), height = 100, build, reads, added } = {}) {
  const dlmm = pool();
  const c = { reads: 0, builds: 0, sims: 0,
    read: async () => { c.reads++; if (reads) reads(); return { dlmm, pool: poolInfo(dlmm), activeBinId: 1000, walletSol: walletLamports / 1e9, claimable, coinAta: MY_COIN, wsolAta: MY_WSOL, positions: POSITIONS, pre: { lamports: walletLamports, coin: 5_000_000n, wsolLamports: 0 } }; },
    build: async (d, plan) => { c.builds++; return build ? build(d, plan) : realBuild(d, plan); },
    simulate: async (bytes, addrs) => { c.sims++; assert.deepEqual(addrs, [me, MY_COIN, MY_WSOL]); return sim ? sim(bytes) : { err: null, logs: [], accounts: [{ lamports: walletLamports + 1_900_000 }, { lamports: 2_039_280, data: coinData(5_000_000n) }, null] }; },
    status: async (sig) => status(sig), blockHeight: async () => height,
    added: async (sig, reserveY) => { assert.equal(reserveY, RESERVE_Y, "read at this pool's SOL reserve"); return added ? added(sig) : 98_000_000; } };
  return c;
}
function io(state0, extra = {}) {
  let state = state0; const said = [], sent = [];
  return { said, sent, st: () => state, o: O(), me, signer: ME, say: (m) => said.push(m), get: () => state, put: (p) => { state = { ...state, ...p }; }, now: T0, floorSol: 0.13, truthOn: true,
    guard: (v) => checkTx(v, { me, pools: [POOL] }),
    send: async (b64) => { const tx = Transaction.from(Buffer.from(b64, "base64")); assert.ok(tx.verifySignatures(), "signature valid"); sent.push(tx); return bs58.encode(tx.signatures[0].signature); }, ...extra };
}
const truth0 = () => initTruth(null, { sol: 9, coin: 0, price: 0.0001, feesTotal: 0, now: T0 - 3_600_000 });
const state0 = () => ({ sbWall: { bin: 1000, price: 0.0001 }, solBelow: { ...LEDGER, snap: { ...LEDGER.snap } }, truth: truth0(), ls: { bank: 0.2 } });
const CTX = { waiting: 0.1, price: 0.0001, sbOn: true, hold: false, restoring: false, switching: false, busy: false };

test("round: nothing runs, reads or sends when off, without the wall, or under the threshold", async () => {
  const x = io(state0());
  const chain = async () => untouchable("chain");
  assert.deepEqual(await cfAddRound(CTX, { ...x, o: { on: false }, chain }), { sent: 0 });
  assert.deepEqual(await cfAddRound(null, { ...x, chain }), { sent: 0 });
  for (const c of [{ sbOn: false }, { waiting: 0.05 }, { waiting: 0 }, { busy: true }, { hold: true }, { restoring: true }, { switching: true }])
    assert.equal((await cfAddRound({ ...CTX, ...c }, { ...x, chain })).sent, 0, JSON.stringify(c));
  const noWall = io({ ...state0(), sbWall: undefined });
  assert.equal((await cfAddRound(CTX, { ...noWall, chain })).sent, 0);
  assert.deepEqual(x.st(), state0(), "state untouched");
  assert.equal(x.said.length, 0);
});

test("round: above the threshold, one add is sent, signed as the checked bytes, and booked exactly once", async () => {
  const x = io(state0()), ch = chainOf();
  const r = await cfAddRound(CTX, { ...x, chain: async () => ch });
  assert.equal(r.sent, 1); assert.equal(x.sent.length, 1);
  const tx = x.sent[0];
  assert.equal(tx.signatures.length, 1); assert.equal(tx.signatures[0].publicKey.toBase58(), me);
  assert.equal(checkCfAddTx(tx, { position: POS_A, minBin: 950, maxBin: 999, lamports: 98_000_000 }, { me, pool: PINFO() }), null);
  const a = decodeAdd(addIx(tx).data);
  assert.equal(a.amountX, 0n, "no coin"); assert.equal(a.amountY, 98_000_000n); assert.ok(a.maxBin <= 999);
  const s = x.st();
  assert.equal(s.truth.creatorFeesSol, 0.098, "Truth Card: creator fees put in");
  assert.equal(s.truth.addedSol, 0, "not counted as the owner's own SOL put in");
  assert.equal(initLedger(s.solBelow).snap.sol, 9.098, "the wall's ledger knows the SOL is in the pool");
  assert.equal(initLedger(s.solBelow).snap.price, 0.0001, "snap price unchanged");
  assert.equal(s.ls.bank, 0.2 + 0.098);
  assert.deepEqual([s.cfAdd.count, s.cfAdd.totalSol, s.cfAdd.pending, s.cfAdd.lastAt], [1, 0.098, null, T0]);
  assert.equal(x.said.filter((m) => /^Creator fees into the wall: claiming 0\.0980 SOL/.test(m)).length, 1, "one plain line");
  assert.ok(x.said.some((m) => m.startsWith("  added 0.0980 SOL  https://solscan.io/tx/")), "and its transaction, indented");
  assert.ok(!x.said.some((m) => /e-\d/.test(m)), "no scientific notation");
  // nothing pending: resolving books nothing more
  assert.deepEqual(await cfResolve({ chain: untouchable("chain"), get: x.get, put: x.put, say: x.say, now: T0 }), { pending: false });
  // spaced: right after, nothing (no read at all)
  assert.equal((await cfAddRound(CTX, { ...x, chain: async () => untouchable("chain"), now: T0 + 60_000 })).sent, 0);
  assert.equal(x.st().truth.creatorFeesSol, 0.098, "still booked once");
  // later it can add again; a day's limit holds
  const later = await cfAddRound(CTX, { ...x, chain: async () => chainOf(), now: T0 + 31 * 60_000 });
  assert.equal(later.sent, 1);
  assert.equal(Math.round(x.st().truth.creatorFeesSol * 1e9) / 1e9, 0.196);
  const full = io({ ...state0(), cfAdd: { times: Array.from({ length: 12 }, (_, i) => T0 - i * 3_600_000), lastAt: T0 - 3_600_000 } });
  assert.equal((await cfAddRound(CTX, { ...full, chain: async () => untouchable("chain") })).sent, 0, "12 a day at most");
});

test("round: the fresh reading decides (claimable under the threshold or over the cap: nothing sent, said once)", async () => {
  const x = io(state0());
  assert.equal((await cfAddRound(CTX, { ...x, chain: async () => chainOf({ claimable: 0.03 }) })).sent, 0);
  assert.equal(x.said.length, 0, "a threshold not reached isn't worth a line");
  x.put({ cfAdd: { ...x.st().cfAdd, holdUntil: 0 } });
  const ch = chainOf({ claimable: 3 });
  assert.equal((await cfAddRound(CTX, { ...x, chain: async () => ch })).sent, 0);
  assert.equal((await cfAddRound(CTX, { ...x, chain: async () => untouchable("chain"), now: T0 + 60_000 })).held, true, "no chain reads every round");
  assert.equal((await cfAddRound(CTX, { ...x, chain: async () => ch, now: T0 + 11 * 60_000 })).sent, 0);
  assert.equal(x.said.filter((m) => /next re-morph/.test(m)).length, 1, "said once");
  assert.equal(x.st().cfAdd.fails, 0, "not a failure");
  assert.equal(ch.builds, 0);
  assert.equal(x.st().truth.creatorFeesSol, 0);
});

test("round: a refused build, a failed simulation or a failed read backs off, sends nothing and books nothing", async () => {
  for (const [name, mk, re] of [
    ["sim err", () => chainOf({ sim: () => ({ err: "BlockhashNotFound", logs: [], accounts: [] }) }), /simulation failed/],
    ["sim takes wallet SOL", () => chainOf({ sim: () => ({ err: null, logs: [], accounts: [{ lamports: 400_000_000 }, { data: coinData(5_000_000n) }, null] }) }), /wallet's own SOL/],
    ["sim moves coin", () => chainOf({ sim: () => ({ err: null, logs: [], accounts: [{ lamports: 600_000_000 }, { data: coinData(4_000_000n) }, null] }) }), /coin/],
    ["tampered build", () => chainOf({ build: (d, p) => realBuild(d, p, { tamper: (tx) => { const ix = addIx(tx); const b = Buffer.from(ix.data); b.writeBigUInt64LE(7n, 8); ix.data = b; } }) }), /would add coin/],
    ["read fails", () => chainOf({ reads: () => { throw new Error("rpc down"); } }), /rpc down/],
  ]) {
    const x = io(state0()), ch = mk();
    const r = await cfAddRound(CTX, { ...x, chain: async () => ch });
    assert.equal(r.sent, 0, name); assert.equal(r.error, true, name);
    assert.equal(x.sent.length, 0, name);
    assert.ok(x.said.some((m) => re.test(m)), `${name}: ${x.said.join(" | ")}`);
    const s = x.st();
    assert.equal(s.truth.creatorFeesSol, 0, name); assert.equal(initLedger(s.solBelow).snap.sol, 9, name); assert.equal(s.ls.bank, 0.2, name);
    assert.deepEqual([s.cfAdd.fails, s.cfAdd.holdUntil, s.cfAdd.pending], [1, T0 + 60_000, null], name);
    // held: no read at all until the back-off ends, then it doubles on the next failure
    assert.equal((await cfAddRound(CTX, { ...x, chain: async () => untouchable("chain"), now: T0 + 30_000 })).held, true, name);
    await cfAddRound(CTX, { ...x, chain: async () => mk(), now: T0 + 31 * 60_000 });
    assert.deepEqual([x.st().cfAdd.fails, x.st().cfAdd.holdUntil], [2, T0 + 31 * 60_000 + 120_000], name);
  }
  // a success afterwards clears the back-off
  const x = io({ ...state0(), cfAdd: { fails: 3, holdUntil: T0 - 1 } });
  assert.equal((await cfAddRound(CTX, { ...x, chain: async () => chainOf() })).sent, 1);
  assert.deepEqual([x.st().cfAdd.fails, x.st().cfAdd.holdUntil], [0, 0]);
});

test("round: failed on-chain books nothing; not confirmed stays pending and is booked once (or dropped once expired)", async () => {
  // failed on-chain: nothing added
  const f = io(state0(), { send: async () => { throw new Error("failed on-chain: {\"InstructionError\":[5,{\"Custom\":6004}]}"); } });
  assert.equal((await cfAddRound(CTX, { ...f, chain: async () => chainOf() })).error, true);
  assert.equal(f.st().cfAdd.pending, null); assert.equal(f.st().truth.creatorFeesSol, 0); assert.ok(f.st().cfAdd.holdUntil > T0);

  // not confirmed in time: pending, nothing booked, no new add meanwhile
  let sig = null;
  const p = io(state0(), { send: async (b64) => { sig = bs58.encode(Transaction.from(Buffer.from(b64, "base64")).signatures[0].signature); throw new Error(`not confirmed after 60s: ${sig}`); } });
  const r = await cfAddRound(CTX, { ...p, chain: async () => chainOf() });
  assert.equal(r.pending, true);
  const pend = p.st().cfAdd.pending;
  assert.equal(pend.sig, sig, "the signature known before sending"); assert.equal(pend.sol, 0.098); assert.equal(pend.lvbh, 4242);
  assert.equal(p.st().truth.creatorFeesSol, 0);
  assert.equal((await cfAddRound(CTX, { ...p, chain: async () => untouchable("chain"), now: T0 + 3_600_000 })).pending, true, "no second add while one is pending");
  // still unknown, blockhash still valid: keeps waiting; seen (processed) by the network: never dropped, even past expiry
  assert.deepEqual(await cfResolve({ chain: chainOf({ height: 4000 }), get: p.get, put: p.put, say: p.say, now: T0 + 90_000 }), { pending: true });
  assert.deepEqual(await cfResolve({ chain: chainOf({ height: 9000, status: () => ({ state: "seen" }) }), get: p.get, put: p.put, say: p.say, now: T0 + 95_000 }), { pending: true });
  assert.ok(p.st().cfAdd.pending);
  // landed: booked once
  const landed = chainOf({ status: (s) => { assert.equal(s, sig); return { state: "confirmed" }; } });
  assert.equal((await cfResolve({ chain: landed, get: p.get, put: p.put, say: p.say, now: T0 + 120_000 })).booked, true);
  assert.equal(p.st().truth.creatorFeesSol, 0.098); assert.equal(initLedger(p.st().solBelow).snap.sol, 9.098); assert.equal(p.st().cfAdd.count, 1);
  assert.deepEqual(await cfResolve({ chain: landed, get: p.get, put: p.put, say: p.say, now: T0 + 180_000 }), { pending: false });
  assert.equal(p.st().truth.creatorFeesSol, 0.098, "once");

  // expired without landing: dropped, nothing booked
  const e = io(state0(), { send: async () => { throw new Error("HTTP 502"); } });
  await cfAddRound(CTX, { ...e, chain: async () => chainOf() });
  assert.ok(e.st().cfAdd.pending);
  await cfResolve({ chain: chainOf({ height: 5000 }), get: e.get, put: e.put, say: e.say, now: T0 + 300_000 });
  assert.equal(e.st().cfAdd.pending, null); assert.equal(e.st().truth.creatorFeesSol, 0); assert.equal(e.st().cfAdd.count, 0);
  // failed on-chain, seen later: dropped
  const g = io(state0(), { send: async () => { throw new Error("not confirmed after 60s: x"); } });
  await cfAddRound(CTX, { ...g, chain: async () => chainOf() });
  await cfResolve({ chain: chainOf({ status: () => ({ state: "failed" }) }), get: g.get, put: g.put, say: g.say, now: T0 + 300_000 });
  assert.equal(g.st().cfAdd.pending, null); assert.equal(g.st().truth.creatorFeesSol, 0);
});

test("booking: a re-morph since the add re-read the pool, so the wall's snap isn't grown twice; the Truth Card still counts it", () => {
  const st = { ...state0(), solBelow: { ...LEDGER, snap: { sol: 9.5, coin: 0, ledger: 0, price: 0.00011 } } };
  const p = bookCf(st, { sol: 0.1, price: 0.0001, snapSol: 9, snapPrice: 0.0001, now: T0 });
  assert.equal(p.solBelow, undefined, "snap left as the re-morph wrote it");
  assert.equal(p.truth.creatorFeesSol, 0.1);
  assert.equal(st.truth.creatorFeesSol, 0, "the old state object isn't changed");
  // Armor off: no Truth Card to book into
  assert.equal(bookCf(st, { sol: 0.1, snapSol: 9, truthOn: false }).truth, undefined);
  // a damaged record reads as fresh
  assert.deepEqual(initCf("junk"), initCf(null));
  assert.equal(initCf({ pending: { sig: 5 } }).pending, null);
});

test("keeper-src/entry.mjs reaches it only behind the setting, and loads its SDK code only on demand", () => {
  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("const cfOpt = cfAddOpts(cfg, sbOpt.on);"));
  assert.ok(src.includes("if (cfOpt.on || cfOpt.refused) say(describeCfAdd(cfOpt));"));
  assert.ok(src.includes("if (cfOpt.on && cfCtx && SENT === sent0 && !state.mid) { try { await cfAddRound(cfCtx, cfIo()); }"), "only in a round where nothing else was sent");
  assert.ok(src.includes("if (cfOpt.on) cfCtx = {"));
  assert.ok(src.includes("if (cfOpt.on && state.cfAdd?.pending)"));
  // no re-morph while an add may still land (at most 3 min), placed right before the re-morph itself
  assert.ok(src.includes(`else if (cfOpt.on && state.cfAdd?.pending && Date.now() - state.cfAdd.pending.at < 180_000) say("Re-morph waits: the creator-fee add sent earlier hasn't landed or expired yet.");\n        else remorphRun: {`));
  assert.ok(src.includes("creatorFeeAdd: cfOpt.on ? cfAddReport(state.cfAdd, cfOpt) : undefined,"));
  assert.equal(src.match(/cfAddRound\(/g).length, 1, "called once");
  assert.ok(src.includes('(await import("./cfaddchain.mjs"))'), "chain code by await import");
  assert.ok(!/^import .*cfaddchain/m.test(src));
  // the add never touches the re-morph clock, the daily count or a re-morph's own bookkeeping
  const cf = readFileSync(new URL("../keeper-src/cfadd.mjs", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  for (const k of ["lastRemorphAt", "remorph", "done.push", "restore"]) assert.ok(!cf.includes(k), k);
  // start-up graph (static imports only): no Meteora or pump.fun SDK, no chain code for this mode
  const r = buildSync({ entryPoints: [fileURLToPath(new URL("../keeper-src/entry.mjs", import.meta.url))], bundle: true, platform: "node", format: "esm", write: false, metafile: true, logLevel: "silent", outdir: "/tmp/cfadd-graph-check" });
  const ins = r.metafile.inputs, seen = new Set(), todo = Object.keys(ins).filter((k) => k.endsWith("keeper-src/entry.mjs"));
  while (todo.length) { const k = todo.pop(); if (seen.has(k)) continue; seen.add(k); for (const i of ins[k]?.imports || []) if (i.kind !== "dynamic-import" && !i.external) todo.push(i.path); }
  const stat = [...seen];
  assert.ok(stat.some((p) => p.endsWith("keeper-src/cfadd.mjs")));
  for (const bad of ["keeper-src/cfaddchain.mjs", "@pump-fun", "@meteora-ag/dlmm", "netlify/lib/creatorfees.mjs", "@solana/spl-token"]) assert.ok(!stat.some((p) => p.includes(bad)), `start-up loads ${bad}`);
});

test("booked at what the pool really gained (read back), never more than planned; planned only if unreadable, and said so", async () => {
  const a = io(state0());
  assert.equal((await cfAddRound(CTX, { ...a, chain: async () => chainOf({ added: () => 97_999_990 }) })).sol, 0.09799999);
  assert.equal(a.st().truth.creatorFeesSol, 0.09799999); assert.equal(initLedger(a.st().solBelow).snap.sol, 9.09799999); assert.equal(a.st().cfAdd.totalSol, 0.09799999);
  const b = io(state0());
  await cfAddRound(CTX, { ...b, chain: async () => chainOf({ added: () => 500_000_000 }) });
  assert.equal(b.st().truth.creatorFeesSol, 0.098, "capped at the plan");
  const c = io(state0());
  await cfAddRound(CTX, { ...c, chain: async () => chainOf({ added: () => null }) });
  assert.equal(c.st().truth.creatorFeesSol, 0.098);
  assert.ok(c.said.some((m) => /booked as planned/.test(m)));
  // a late confirmation is read back the same way
  const d = io(state0(), { send: async () => { throw new Error("not confirmed after 60s: x"); } });
  await cfAddRound(CTX, { ...d, chain: async () => chainOf() });
  await cfResolve({ chain: chainOf({ status: () => ({ state: "confirmed" }), added: () => 90_000_000 }), get: d.get, put: d.put, say: d.say, now: T0 + 120_000 });
  assert.equal(d.st().truth.creatorFeesSol, 0.09); assert.equal(d.st().ls.bank, 0.2 + 0.09);
});
