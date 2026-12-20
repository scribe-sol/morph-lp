// Roadmap 3 Phase 10: DLMM Pro out of beta (one position, up to 45 ranges), and three small /run fixes.
// Offline only: the mocked DLMM Pro chain from test/dlmmpro-mock.mjs; nothing touches a network or a real key.
// Run: node --test test/dlmmpro-ga.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import bs58 from "bs58";
import { Keypair, Transaction } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { buildOpenPosition, DLMM_PRO_PROGRAM_ID } from "../netlify/lib/dlmmpro.mjs";
import { compileShape, MAX_RANGES } from "../netlify/lib/dlmmpro-shape.mjs";
import { dlmmProKeeperOpts, describeDlmmPro, dlmmProRound, halfDoneLine } from "../keeper-src/dlmmprorun.mjs";
import { proLib } from "../keeper-src/dlmmprochain.mjs";
import { firstDepositLine } from "../keeper-src/dust.mjs";
import { HOSTED_PRO_MAX_RANGES } from "../guardian-src/hosted.mjs";
import { setupStep, SETUP_WAIT_TEXT } from "../site/hosted-flow.mjs";
import { world, withPosition, sdk, bell, seeded, acct, program, mockConn } from "./dlmmpro-mock.mjs";

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const OWNER = Keypair.fromSeed(new Uint8Array(32).fill(2)); // the mock world's owner
const nftOf = (n) => Keypair.fromSeed(new Uint8Array(32).fill(n));
const RPC = "https://rpc.example.invalid";
const nameOf = (ix) => { try { return program.coder.instruction.decode(ix.data)?.name; } catch { return null; } };
const proNames = (tx) => tx.instructions.filter((ix) => ix.programId.equals(DLMM_PRO_PROGRAM_ID)).map(nameOf);

function io(state0 = {}) {
  let state = state0; const said = [], sent = [];
  return { said, sent, st: () => state, me: OWNER.publicKey.toBase58(), signer: OWNER, say: (m) => said.push(m), get: () => state, put: (p) => { state = { ...state, ...p }; },
    send: async (b64) => { const tx = Transaction.from(Buffer.from(b64, "base64")); assert.ok(tx.verifySignatures(), "every signature valid"); sent.push(tx); return bs58.encode(tx.signatures[0].signature); } };
}
const shape = (w, n) => compileShape({ weights: bell, binStepBps: 100, tickSpacing: w.tickSpacing, currentTick: w.tickCurrentId, maxRanges: n });
// a keeper shape with a value per bin (the bell), so it compiles to many ranges
const bellLegs = bell.map((v, i) => ({ fromOffset: i - 34, toOffset: i - 34, xValueShare: i >= 34 ? v : 0, yValueShare: i < 34 ? v : 0 }));
const open = (w, compiled, extra = {}) => buildOpenPosition({ client: w.client, pool: w.pool, owner: w.owner, nftMint: seeded(4), compiled, amountX: "5000000000", amountY: "20000000000", ...extra });

test("45 ranges is the program's own limit; one transaction holds 5 on every tick spacing, so the hosted cap stays 5", async () => {
  assert.equal(sdk.POSITION_MAX_RANGE, 45, "the pinned SDK's IDL constant POSITION_MAX_RANGE_U64");
  assert.equal(MAX_RANGES, 45);
  assert.equal(dlmmProKeeperOpts({ rpc: RPC, dlmmPro: { enabled: true, pool: seeded(1).toBase58(), maxRanges: 99 } }).maxRanges, 45, "self-run: up to 45");
  assert.equal(dlmmProKeeperOpts({ rpc: RPC, dlmmPro: { enabled: true, pool: seeded(1).toBase58() } }).maxRanges, 20, "self-run default unchanged");
  assert.equal(HOSTED_PRO_MAX_RANGES, 5, "hosted cap unchanged (its Turnkey policy: open + fund in one transaction, no expand_position)");
  for (const tickSpacing of [1, 10, 64]) {
    const w = await world({ tickSpacing });
    const r = await open(w, shape(w, 5), { oneTx: true });
    assert.equal(r.txs.length, 1, `5 ranges in one transaction at spacing ${tickSpacing}`);
    // 45 ranges: opened, then filled, in as few transactions as fit
    const big = await open(w, shape(w, 45));
    assert.equal(big.slots.length, 45);
    assert.ok(big.txs.length >= 2, "45 ranges need more than one transaction");
  }
  // the finest spacing is the worst case: a 6th range no longer fits one transaction
  const w1 = await world({ tickSpacing: 1 });
  await assert.rejects(open(w1, shape(w1, 6), { oneTx: true }), (e) => e.code === "ONE_TX");
});

test("open refuses a pool with liquidity-mining rewards (Morph can't close a position there yet)", async () => {
  const w = await world({ tickSpacing: 10 });
  const conn = mockConn();
  const info = await w.conn.getAccountInfo(w.pool);
  const data = Buffer.from(info.data);
  const st = program.coder.accounts.decode("pool", data);
  const withRewards = Buffer.concat([Buffer.from(await program.coder.accounts.encode("pool", { ...st, extensions: 1 })), Buffer.alloc(4096)]);
  conn.set(w.pool, acct(DLMM_PRO_PROGRAM_ID, withRewards));
  conn.set(w.tokenX, await w.conn.getAccountInfo(w.tokenX));
  conn.set(NATIVE_MINT, await w.conn.getAccountInfo(NATIVE_MINT));
  const client = proLib.proClient(conn);
  assert.equal((await proLib.loadProPool(client, w.pool)).withReward, true);
  await assert.rejects(buildOpenPosition({ client, pool: w.pool, owner: w.owner, nftMint: seeded(4), compiled: shape(w, 5), amountX: "1", amountY: "1000000" }), /liquidity-mining rewards/);
});

test("self-run keeper: an open that stops halfway is said once and left as it is; the owner's Open is refused, Close closes it whole", async () => {
  const w = await world({ tickSpacing: 1 });
  const coin = w.tokenX.toBase58(), nft = nftOf(70), T = 1_750_000_000_000;
  const x = io();
  const wallet = async () => ({ sol: 3, coin: 5000, decimals: 6 });
  const cfg = (extra) => dlmmProKeeperOpts({ rpc: RPC, dlmmPro: { enabled: true, pool: w.pool.toBase58(), open: { id: "o1", sol: 1, coin: 1000 }, ...extra } });
  let n = 0;
  const failSecond = async (b64) => { if (++n === 2) throw new Error("blockhash not found"); return x.send(b64); };
  const base = { ...x, coin, lib: proLib, conn: w.conn, wallet, legs: bellLegs, newKeypair: () => nft };
  await assert.rejects(dlmmProRound({ ...base, o: cfg(), send: failSecond, now: T }), /^Error: DLMM Pro: the open stopped after 1 of \d+ transactions; the position holds what landed.*ask for a close.*\(blockhash not found\)$/);
  assert.equal(x.sent.length, 1);
  assert.equal(x.st().dlmmPro.nftMint, nft.publicKey.toBase58(), "the position stays on record");
  assert.equal("partial" in x.st().dlmmPro, false, "said once (in the error), then unmarked");
  // its first transaction landed: the position is on chain, with only part of its slots funded
  await withPosition(w, [{ lo: -1300, hi: -1240, liquidity: "1000000" }, { lo: -1240, hi: -1220 }], { nftMint: nft.publicKey });
  // later rounds, however long after: nothing is sent and nothing more is said about it (never pulled by itself)
  const said0 = x.said.length;
  for (const t of [T + 60_000, T + 3_600_000]) assert.deepEqual(await dlmmProRound({ ...base, o: cfg(), now: t }), { sent: 0 });
  assert.equal(x.sent.length, 1);
  assert.ok(!x.said.slice(said0).some((s) => /stopped after|clos/.test(s)), x.said.slice(said0).join(" | "));
  // the owner asks to open again: one position per keeper, so it is refused with the reason (no second position)
  assert.deepEqual(await dlmmProRound({ ...base, o: cfg({ open: { id: "o2", sol: 1, coin: 1000 } }), now: T + 3_700_000 }), { sent: 0 });
  assert.ok(x.said.some((s) => /open "o2": this keeper already has a DLMM Pro position; ask for a close first/.test(s)));
  assert.ok(x.st().dlmmPro.done.includes("o2"));
  // the owner asks to close: claimed, withdrawn and closed whole (the unfunded slot too), signed by this wallet alone
  const r = await dlmmProRound({ ...base, o: cfg({ close: { id: "c1" } }), now: T + 3_800_000 });
  assert.ok(r.sent >= 1);
  const back = x.sent.slice(1);
  assert.equal(back.length, r.sent);
  for (const tx of back) {
    assert.deepEqual(tx.signatures.map((s) => s.publicKey.toBase58()), [OWNER.publicKey.toBase58()]);
    assert.ok(proNames(tx).every((m) => ["refreshFeesAndRewards", "claimFee", "removeLiquidityByBps", "removePosition", "closePosition"].includes(m)), proNames(tx).join(","));
  }
  const names = back.flatMap(proNames);
  assert.ok(names.includes("removePosition") && names.includes("closePosition"), names.join(","));
  assert.equal(x.st().dlmmPro.nftMint, null);
  assert.ok(x.said.some((s) => /position closed; everything is back in the wallet/.test(s)));
});

test("self-run keeper: a half-done mark left by a restart is said once when the position shows; a whole open just says open", async () => {
  const w = await world({ tickSpacing: 1 });
  const coin = w.tokenX.toBase58(), T = 1_750_000_000_000;
  const o = dlmmProKeeperOpts({ rpc: RPC, dlmmPro: { enabled: true, pool: w.pool.toBase58() } });
  const round = (x, now) => dlmmProRound({ ...x, o, coin, lib: proLib, conn: w.conn, wallet: async () => ({ sol: 3, coin: 0, decimals: 6 }), legs: bellLegs, send: async () => { throw new Error("must not send"); }, now });
  // part of it landed (2 of 3 ranges there, 1 funded)
  const half = await withPosition(w, [{ lo: -1300, hi: -1240, liquidity: "1000000" }, { lo: -1240, hi: -1220 }], { nftMint: nftOf(71).publicKey });
  const x = io({ dlmmPro: { done: ["o1"], nftMint: half.toBase58(), openedAt: T, partial: { landed: 1, of: 3, ranges: 3 }, tries: {} } });
  assert.deepEqual(await round(x, T + 60_000), { sent: 0 });
  assert.deepEqual(x.said.filter((s) => /stopped after/.test(s)), [halfDoneLine({ landed: 1, of: 3 })]);
  assert.equal("partial" in x.st().dlmmPro, false);
  await round(x, T + 120_000);
  assert.equal(x.said.filter((s) => /stopped after/.test(s)).length, 1, "said once");
  assert.equal(x.st().dlmmPro.nftMint, half.toBase58(), "left on record, for the owner to close");
  // the first send didn't confirm but landed after all (landed 0 on record): at least 1 of the transactions went through
  const y = io({ dlmmPro: { done: ["o1"], nftMint: half.toBase58(), openedAt: T, partial: { landed: 0, of: 3, ranges: 3 }, tries: {} } });
  await round(y, T + 60_000);
  assert.ok(y.said.includes(halfDoneLine({ landed: 1, of: 3 })));
  // everything landed before the restart was recorded: every range there and funded, so no half-done line
  const whole = await withPosition(w, [{ lo: -1300, hi: -1240, liquidity: "1000000" }, { lo: -1240, hi: -1220, liquidity: "500000" }], { nftMint: nftOf(72).publicKey });
  const z = io({ dlmmPro: { done: ["o1"], nftMint: whole.toBase58(), openedAt: T, partial: { landed: 1, of: 2, ranges: 2 }, tries: {} } });
  await round(z, T + 60_000);
  assert.ok(z.said.includes("DLMM Pro: position open.") && !z.said.some((s) => /stopped after/.test(s)), z.said.join(" | "));
  assert.equal("partial" in z.st().dlmmPro, false);
  // a mark in an old shape (true, from a build that never shipped) is dropped, not trusted
  const old = io({ dlmmPro: { done: [], nftMint: whole.toBase58(), openedAt: T, partial: true } });
  await round(old, T + 60_000);
  assert.equal("partial" in old.st().dlmmPro, false);
});

test("an open that lands whole leaves nothing half-done; a hosted open (one transaction) is never half-done", async () => {
  const w = await world({ tickSpacing: 1 });
  const coin = w.tokenX.toBase58(), T = 1_750_000_000_000;
  const x = io(), marks = [];
  const put = (p) => { marks.push(p.dlmmPro?.partial); x.put(p); };
  const base = { ...x, put, coin, lib: proLib, conn: w.conn, wallet: async () => ({ sol: 3, coin: 5000, decimals: 6 }), legs: bellLegs };
  const r = await dlmmProRound({ ...base, o: dlmmProKeeperOpts({ rpc: RPC, dlmmPro: { enabled: true, pool: w.pool.toBase58(), open: { id: "o1", sol: 1, coin: 1000 } } }), newKeypair: () => nftOf(72), now: T });
  assert.ok(r.sent > 1, "several transactions");
  assert.equal("partial" in x.st().dlmmPro, false);
  // marked before the first send, counted as each lands, unmarked at the end
  const seen = marks.filter(Boolean);
  assert.deepEqual(seen.map((m) => m.landed), [...Array(r.sent + 1).keys()]);
  assert.ok(seen.every((m) => m.of === r.sent));
  // the first of several didn't confirm: the mark stays (landed 0), so it is said once if that position shows up after all
  const f = io();
  await assert.rejects(dlmmProRound({ ...base, ...f, o: dlmmProKeeperOpts({ rpc: RPC, dlmmPro: { enabled: true, pool: w.pool.toBase58(), open: { id: "o1", sol: 1, coin: 1000 } } }), newKeypair: () => nftOf(74), send: async () => { throw new Error("timeout"); }, now: T }), /first transaction didn't confirm/);
  assert.deepEqual([f.st().dlmmPro.partial.landed, f.st().dlmmPro.partial.of], [0, r.sent]);
  // hosted: one transaction; a failed send leaves no half-done mark (nothing can be half-done)
  const h = io(), pool = w.pool.toBase58();
  const oh = dlmmProKeeperOpts({ rpc: RPC, hosted: { dlmmPro: true, proPool: pool }, dlmmPro: { enabled: true, pool, maxRanges: HOSTED_PRO_MAX_RANGES, open: { id: "h1", sol: 1, coin: 1000 } } });
  assert.equal(oh.oneTx, true);
  await assert.rejects(dlmmProRound({ ...base, ...h, o: oh, newKeypair: () => nftOf(73), send: async () => { throw new Error("timeout"); }, now: T }), /first transaction didn't confirm/);
  assert.equal("partial" in h.st().dlmmPro, false);
});

test("no (beta) on DLMM Pro: /run, the keeper's log lines, the docs; the Sniper and the SOL-only wall keep theirs", () => {
  const pool = seeded(1).toBase58();
  assert.equal(describeDlmmPro({ refused: "x" }), "DLMM Pro: off (x).");
  assert.ok(!/beta/i.test(describeDlmmPro(dlmmProKeeperOpts({ rpc: RPC, dlmmPro: { enabled: true, pool } }))));
  const run = src("site/run.ts"), docs = src("site/docs.html");
  assert.match(run, /const SNIPER_LABEL = "Sniper \(beta\)", PRO_LABEL = "DLMM Pro";/);
  assert.match(src("netlify/lib/solwall.mjs"), /SOL_WALL_LABEL = "SOL-only wall \(beta\)"/);
  assert.ok(!/DLMM Pro[^<]{0,12}\(beta/.test(docs), "docs: no DLMM Pro beta label");
  assert.match(docs, /<h3 id="dlmm-pro">DLMM Pro position \(off by default\)<\/h3>/);
  assert.match(docs, /up to 45 price ranges/);
  assert.match(docs, /If an open stops halfway<\/b>:[^<]*doesn't close or finish it by itself/, "a half-done open is never pulled by itself");
  assert.match(docs, /Sniper: limit orders \(beta, off by default\)/);
  assert.match(docs, /SOL-only wall \(beta\)/);
  assert.ok(!/audited/i.test(docs.slice(docs.indexOf('id="dlmm-pro"'), docs.indexOf('id="graduation"'))));
  for (const f of ["keeper-src/dlmmprorun.mjs", "keeper-src/entry.mjs"]) assert.ok(!/DLMM Pro \(beta\)/.test(src(f)), f);
});

test("/run: the DLMM Pro pool box is full width, not checkbox-sized", () => {
  const css = src("site/genome-ui.ts");
  assert.match(css, /\.gopt input\{width:18px;height:18px/, "checkboxes keep their size");
  assert.match(css, /\.gopt input\[type=text\]\{width:100%;height:auto/);
  assert.match(src("site/run.ts"), /<small id="h-pro-pool-l"[^>]*>DLMM Pro pool address <input id="h-pro-pool" type="text"/);
});

test("/run after Start again (a new keeper wallet): waits until a record with a NEW keeper address shows, then says ready", () => {
  const POOL = seeded(5).toBase58(), OLD = seeded(6).toBase58(), NEW = seeded(7).toBase58(), t0 = 1_000_000;
  const step = (list, oldKeeper) => setupStep({ list, pool: POOL, startedAt: t0, now: t0 + 10_000, oldKeeper });
  const stale = [{ pool: POOL, status: "withdrawn", keeper: OLD }];
  assert.deepEqual(step(stale, OLD), { done: false, state: "waiting", rec: null, text: SETUP_WAIT_TEXT }, "the old withdrawn record is not the answer");
  assert.equal(step([{ pool: POOL, status: "running", keeper: OLD }], OLD).done, false, "nor is the old keeper in any status");
  assert.equal(step([{ pool: POOL, status: "creating", keeper: null }], OLD).state, "creating");
  const ready = step([{ pool: POOL, status: "ready", keeper: NEW }], OLD);
  assert.deepEqual([ready.done, ready.state, ready.rec.keeper], [true, "ready", NEW]);
  assert.match(ready.text, /ready\. Send SOL/);
  assert.equal(step([{ pool: POOL, status: "failed", keeper: null, note: "no" }], OLD).state, "failed");
  // a plain Start (no renew) on a pool that already has a keeper wallet: still says so at once
  assert.match(step(stale, null).text, /already have a keeper wallet/);
  assert.equal(setupStep({ list: stale, pool: POOL, startedAt: t0, now: t0 + 180_000, oldKeeper: OLD }).state, "timeout");
});

test("hosted first deposit: the log says what the wallet has, what goes in and what is kept back, and the put-back matches it", () => {
  // the retest: 0.6 SOL sent, 2 pieces -> kept back 2 × 0.0575 + 2 × 0.0715 + 0.05 = 0.308
  const bal = 0.6, positions = 2, reserve = positions * 0.0575 + 2 * 0.0715 + 0.05, sol = Math.max(0, bal - reserve);
  const line = firstDepositLine({ walletSol: bal, sol, positions });
  assert.match(line, /^First deposit: the keeper wallet has 0\.6000 SOL\. Into the pool: 0\.2920 SOL\. Kept back: 0\.3080 SOL, for Meteora's refundable position deposits \(2 × 0\.0575 SOL\), up to 2 new bin arrays \(2 × 0\.0715 SOL, not refundable\) and network fees \(0\.05 SOL\)/);
  assert.ok(!/\de[-+]?\d/.test(line), "plain numbers");
  assert.match(firstDepositLine({ walletSol: 0.2, sol: 0, coin: 12345, positions: 2 }), /Into the pool: 0\.0000 SOL \+ 12,345 coin\. Kept back: 0\.2000 SOL/);
  // the bug it had: state.sol was sol + 0.08, and redeploy puts in min(state.sol, wallet - 0.08) = 0.372 (more than the
  // line said, and 0.08 SOL less kept back than the rent needs). Now state.sol is exactly sol.
  const e = src("keeper-src/entry.mjs"), first = e.slice(e.indexOf("async function hostedFirstDeploy("), e.indexOf("// ---- The Backstop's own pool"));
  assert.match(first, /state = \{ \.\.\.state, legs: lg, sol, coin \}; saveState\(state\);/);
  assert.ok(!/sol \+ 0\.08/.test(first.replace(/\/\/.*$/gm, "")), "no + 0.08 in the code");
  assert.match(e, /const sol = Math\.max\(0, Math\.min\(state\.sol, bal\.sol - 0\.08\)\)/, "redeploy's own rule, unchanged");
  assert.ok(Math.abs(Math.min(sol, bal - 0.08) - sol) < 1e-12, "so the put-back is the same 0.2920 the line said");
  assert.match(first, /await redeploy\(undefined, true\);/);
  assert.match(e, /\$\{first \? "Opening the pool positions" : "Putting the liquidity back"\}/);
});
