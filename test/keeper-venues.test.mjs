// Raydium CLMM / Orca in the self-run keeper (roadmap Phase 10 "Everywhere", beta, off by default): keeper-src/venuekeep.mjs.
// Off (no "venues" in settings): nothing runs, reads, sends or logs, and keeper-src/entry.mjs reaches it only behind the
// setting. The re-morph decision is pure and tested on its own; the round is driven with a mocked chain library, wallet
// and send, so nothing here touches a network or a real key.
// Run: node --test test/keeper-venues.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { venuesOpts, describeVenues, venueGeometry, decideVenue, splitBudget, venueRound, venuesPending, venuesHeld } from "../keeper-src/venuekeep.mjs";
import { remorphOpts, recordRemorph } from "../keeper-src/remorph.mjs";
import { legsOf, initialGenome } from "../keeper-src/swarm.mjs";

const seed = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => n));
const ME = seed(1), POOL = seed(2).publicKey.toBase58(), POOL2 = seed(3).publicKey.toBase58(), COIN = seed(4).publicKey.toBase58();
const RPC = "https://rpc.example.invalid", MIN = 60_000, HOUR = 60 * MIN, T0 = 1_800_000_000_000;
const untouchable = (name) => new Proxy(() => {}, { get: (_, k) => { if (k === "then") return undefined; throw new Error(`${name}.${String(k)} touched while off`); }, apply: () => { throw new Error(`${name}() called while off`); } });
const RM = remorphOpts({});

// ---- off = unchanged ---------------------------------------------------------------------------------------------------
test("off without a \"venues\" entry (or with none enabled), with no reason to log", () => {
  for (const cfg of [{}, { venues: null }, { venues: undefined }, { venues: [] }, { venues: [{ pool: POOL }] }, { venues: [{ pool: POOL, enabled: false }] }, { venues: [{ pool: POOL, enabled: "true" }] }, { venues: [null, 5] }])
    assert.deepEqual(venuesOpts({ ...cfg, rpc: RPC, pool: "x" }), { on: false });
  const o = venuesOpts({ rpc: RPC, venues: [{ pool: POOL, enabled: true }] });
  assert.equal(venuesPending({}, o), false); assert.equal(venuesPending(undefined, o), false); assert.equal(venuesPending({ venues: { [POOL]: { pending: null } } }, o), false);
  assert.equal(venuesPending({ venues: { [POOL]: { pending: { phase: "open" } } } }, o), true);
  // a pool no longer listed (or off) holds nothing back
  assert.equal(venuesPending({ venues: { [POOL2]: { pending: { phase: "open" } } } }, o), false); assert.equal(venuesPending({ venues: { [POOL]: { pending: { phase: "open" } } } }, { on: false }), false);
  const held = { venues: { [POOL]: { pending: { sol: "1500000000", coin: "2500000", mint: COIN, dec: 6 } }, [POOL2]: { pending: { sol: "9000000000" } } } };
  assert.deepEqual(venuesHeld(held, o, COIN), { sol: 1.5, coin: 2.5 }); assert.deepEqual(venuesHeld(held, o, POOL2), { sol: 1.5, coin: 0 }); assert.deepEqual(venuesHeld(held, { on: false }, COIN), { sol: 0, coin: 0 });
});

test("refused with a plain reason: hosted keeper, no rpc, bad or repeated pool, not a list", () => {
  const on = { rpc: RPC, pool: "meteora", venues: [{ pool: POOL, enabled: true }] };
  const o = venuesOpts(on);
  assert.equal(o.on, true); assert.deepEqual(o.pools, [{ pool: POOL }]);
  assert.ok(o.reserveSol >= 0.13, "never under the keeper's gas floor");
  assert.match(describeVenues(o), /only when the fees they earn pay for the move/);
  for (const [extra, re] of [[{ hosted: { keeper: "k" } }, /hosted/], [{ rpc: undefined }, /rpc/], [{ rpc: "nope" }, /rpc/], [{ venues: [{ pool: "bad", enabled: true }] }, /isn't a Raydium/],
    [{ venues: [{ pool: "meteora", enabled: true }] }, /Meteora pool/], [{ pool: POOL }, /Meteora pool/], [{ venues: [{ pool: POOL, enabled: true }, { pool: POOL, enabled: true }] }, /twice/], [{ venues: { pool: POOL } }, /list/]]) {
    const r = venuesOpts({ ...on, ...extra });
    assert.equal(r.on, false); assert.match(r.refused, re); assert.match(describeVenues(r), /off \(/);
  }
  // per-pool options are only taken when valid
  assert.deepEqual(venuesOpts({ ...on, venues: [{ pool: POOL, enabled: true, payback: 0, adopt: true }, { pool: POOL2, enabled: true, venue: "x", binStep: 0.5 }] }).pools,
    [{ pool: POOL, payback: 0, adopt: true }, { pool: POOL2 }]);
});

test("off: a round touches nothing (no chain, wallet, state, log or send)", async () => {
  const io = { me: ME.publicKey.toBase58(), lib: untouchable("lib"), conn: untouchable("conn"), signer: untouchable("signer"), send: untouchable("send"), get: untouchable("get"), put: untouchable("put"), say: untouchable("say") };
  assert.deepEqual(await venueRound({ ...io, o: { on: false } }), { sent: 0 });
  assert.deepEqual(await venueRound({ ...io, o: venuesOpts({ rpc: RPC, hosted: { keeper: "k" }, venues: [{ pool: POOL, enabled: true }] }) }), { sent: 0 });
  assert.deepEqual(await venueRound({ ...io, o: venuesOpts({}) }), { sent: 0 });
});

test("off: entry.mjs reaches it only behind the setting, and loads its chain code (venue builders, Raydium SDK) only on demand", () => {
  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("const venOpt = venuesOpts(cfg);"));
  assert.ok(src.includes("if (venOpt.on || venOpt.refused) say(describeVenues(venOpt));"));
  assert.ok(src.includes("if (venOpt.on && SENT === sent0 && !state.mid) { try { await venuesStep(); }"), "one step, only in a round where nothing else was sent");
  assert.ok(src.includes("&& !(venOpt.on && venuesPending(state, venOpt))) {"), "the idle-SOL sweep leaves a stopped move's funds alone, and is unchanged when off");
  // the Sniper, DLMM Pro and market-maker top-ups leave a stopped move's funds alone; off, they read the wallet as before
  // (also wrapped when the owner kept creator fees: creatorFeesPct, test/creatorfees-pct.test.mjs)
  assert.ok(src.includes("const wrap = venOpt.on || Number(state.cfKept) > 0;") && src.includes("chain: !wrap ? atlas.sniper : {") && src.includes("wallet: !wrap ? atlas.wallet : async"));
  assert.ok(src.includes("(venOpt.on ? venuesHeld(state, venOpt, cfg.coin || COIN).coin : 0)"));
  // every other use of the venue code sits behind those gates
  assert.equal(src.match(/venuesStep\(/g).length, 2, "defined once, called once");
  assert.equal(src.match(/venueRound\(/g).length, 1); assert.equal(src.match(/venuesPending\(/g).length, 1); assert.equal(src.match(/describeVenues\(/g).length, 1);
  assert.equal(src.match(/venuesHeld\(/g).length, 2);
  assert.equal(src.match(/venOpt/g).length, 13, "venOpt: made once, read only in the gates above and the round's own call");
  assert.ok(!/state\.venues/.test(src), "entry never reads or writes state.venues itself");
  assert.ok(src.includes('(await import("./venuechain.mjs")).venueLib'));
  assert.ok(!/^import .*venuechain/m.test(src));
  // the module itself: no SDK, no fs, no network, no settings writes
  const mod = readFileSync(new URL("../keeper-src/venuekeep.mjs", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(!/from "\.\.\/netlify\/lib\//.test(mod) && !/raydium-sdk|spl-token/.test(mod));
  for (const bad of ["fetch(", "node:fs", "writeFile", "process.", "saveState", "api("]) assert.ok(!mod.includes(bad), bad);
  // start-up graph (static imports only): no Raydium SDK, no venue builders, no token library
  const r = buildSync({ entryPoints: [fileURLToPath(new URL("../keeper-src/entry.mjs", import.meta.url))], bundle: true, platform: "node", format: "esm", write: false, metafile: true, logLevel: "silent", outdir: "/tmp/venues-graph-check" });
  const ins = r.metafile.inputs, seen = new Set(), todo = Object.keys(ins).filter((k) => k.endsWith("keeper-src/entry.mjs"));
  while (todo.length) { const k = todo.pop(); if (seen.has(k)) continue; seen.add(k); for (const i of ins[k]?.imports || []) if (i.kind !== "dynamic-import" && !i.external) todo.push(i.path); }
  const stat = [...seen];
  assert.ok(stat.some((p) => p.endsWith("keeper-src/venuekeep.mjs")));
  for (const bad of ["keeper-src/venuechain.mjs", "@raydium-io", "netlify/lib/venue-raydium", "netlify/lib/venue-orca", "@solana/spl-token"]) assert.ok(!stat.some((p) => p.includes(bad)), `start-up loads ${bad}`);
});

// ---- the decision ------------------------------------------------------------------------------------------------------
const POS = [{ tickLower: -1200, tickUpper: -600 }, { tickLower: -600, tickUpper: 600 }, { tickLower: 600, tickUpper: 1200 }];
const watched = (over = {}) => ({ base: { at: T0 - 6 * HOUR, feesSol: 0 }, ...over });
const decide = (o) => decideVenue({ positions: POS, tickSpacing: 60, tickCurrent: 0, feesSol: 0.06, st: watched(), now: T0, trigger: 0.6, rm: RM, horizonH: 6, estCostSol: 0.002, ...o });

test("geometry: out = price outside [lower, upper); due = out or past trigger × half; the anchor counts while the span matches", () => {
  assert.deepEqual(venueGeometry({ positions: POS, tickCurrent: 0, tickSpacing: 60 }), { lo: -1200, hi: 1200, centre: 0, half: 1200, drift: 0, out: false, due: false });
  assert.equal(venueGeometry({ positions: POS, tickCurrent: 700, tickSpacing: 60 }).due, false);
  assert.equal(venueGeometry({ positions: POS, tickCurrent: 721, tickSpacing: 60 }).due, true);
  const up = venueGeometry({ positions: POS, tickCurrent: 1200, tickSpacing: 60 });
  assert.equal(up.out, true, "the upper tick is outside"); assert.equal(venueGeometry({ positions: POS, tickCurrent: -1200, tickSpacing: 60 }).out, false);
  // a one-sided shape opened beside price: measured from where it was centred, not from its own middle
  const wall = [{ tickLower: -1200, tickUpper: -60 }];
  assert.equal(venueGeometry({ positions: wall, tickCurrent: 0, tickSpacing: 60, anchor: { tick: 0, lo: -1200, hi: -60 } }).drift, 0);
  assert.equal(venueGeometry({ positions: wall, tickCurrent: 0, tickSpacing: 60, anchor: { tick: 0, lo: -1260, hi: -60 } }).centre, -630, "an anchor for another span is ignored");
});

test("decision: in range and centred → nothing; out of range or past the trigger → due, and goes ahead when it pays", () => {
  assert.deepEqual([decide({}).due, decide({}).ok], [false, false]);
  const out = decide({ tickCurrent: 1300 });
  assert.equal(out.due, true); assert.equal(out.ok, true); assert.equal(out.kind, "pays");
  // fee rate 0.01 SOL/h over 6h, whole shape (price outside): 0.06 expected vs 1.5 × 0.002 cost
  assert.ok(Math.abs(out.expectedSol - 0.06) < 1e-9);
  // past the trigger but in range: only the share of the shape price has left counts
  const drift = decide({ tickCurrent: 900 });
  assert.equal(drift.due, true); assert.ok(Math.abs(drift.expectedSol - 0.06 * 0.75) < 1e-9); assert.equal(drift.ok, true);
});

test("decision: the limits hold (minMinutes, maxPerDay, failed-attempt backoff)", () => {
  const soon = decide({ tickCurrent: 1300, st: watched({ remorph: recordRemorph(undefined, { now: T0 - 10 * MIN }) }) });
  assert.equal(soon.ok, false); assert.equal(soon.kind, "soon"); assert.match(soon.why, /at least 30 min/);
  let rem; for (let i = 8; i >= 1; i--) rem = recordRemorph(rem, { now: T0 - i * 2 * HOUR });
  const cap = decide({ tickCurrent: 1300, st: watched({ remorph: rem }) });
  assert.equal(cap.ok, false); assert.equal(cap.kind, "cap");
  const failed = decide({ tickCurrent: 1300, st: watched({ remorph: { failHoldUntil: T0 + 5 * MIN, fails: 1 } }) });
  assert.equal(failed.ok, false); assert.equal(failed.kind, "failed");
});

test("decision: only when expected fees pay for the move, new tick-array rent included; out of range never skips this", () => {
  // Raydium: a new tick array is about 0.072 SOL of rent the pool keeps; with it the same move no longer pays
  const rent = 0.072;
  assert.equal(decide({ tickCurrent: 1300, estCostSol: 0.002 }).ok, true);
  const dear = decide({ tickCurrent: 1300, estCostSol: 0.002 + rent });
  assert.equal(dear.ok, false); assert.equal(dear.kind, "payback"); assert.match(dear.why, /tick-array rent/);
  // out of range for hours with no fees earned: still waits (no "out of range anyway" here)
  let st = watched({ base: { at: T0 - 6 * HOUR, feesSol: 0.06 } });
  for (const t of [T0 - 3 * HOUR, T0]) { const d = decide({ tickCurrent: 1300, st, now: t }); st = d.st; assert.equal(d.ok, false); assert.equal(d.kind, "payback"); }
  // payback 0 for this pool (the owner's choice): it goes ahead
  assert.equal(decide({ tickCurrent: 1300, st, rm: { ...RM, payback: 0 } }).ok, true);
  // not priced yet (null): everything but the cost is checked
  assert.equal(decide({ tickCurrent: 1300, estCostSol: null }).ok, true);
});

test("decision: the fee rate is measured from when it first sees the positions (or its last re-morph there)", () => {
  const first = decide({ tickCurrent: 1300, st: {}, feesSol: 5 });
  assert.equal(first.ok, false, "fees from before it watched don't count"); assert.deepEqual(first.st.base, { at: T0, feesSol: 5 });
  const later = decide({ tickCurrent: 1300, st: first.st, feesSol: 5.06, now: T0 + 6 * HOUR });
  assert.equal(later.ok, true); assert.ok(Math.abs(later.expectedSol - 0.06) < 1e-9);
  // how long price has been out is kept
  assert.equal(first.st.remorph.outSince, T0);
});

test("budget split: SOL by the legs' SOL share, coin by their coin share, never more than given", () => {
  const legs = legsOf(initialGenome());
  const out = splitBudget(legs, 1_000_000_000n, 777_777_777n);
  assert.equal(out.length, legs.length);
  const sol = out.reduce((a, l) => a + BigInt(l.solLamports), 0n), coin = out.reduce((a, l) => a + BigInt(l.coinRaw), 0n);
  assert.ok(sol <= 1_000_000_000n && sol > 999_000_000n); assert.ok(coin <= 777_777_777n && coin > 777_000_000n);
  out.forEach((l, i) => { if (legs[i].fromOffset > 0) assert.equal(l.solLamports, "0", "above price: coin only"); if (legs[i].toOffset < 0) assert.equal(l.coinRaw, "0", "below price: SOL only"); });
  assert.deepEqual(splitBudget([{ fromOffset: -3, toOffset: -1, xValueShare: 0, yValueShare: 0 }], 5n, 5n), [{ fromOffset: -3, toOffset: -1, solLamports: "0", coinRaw: "0" }]);
});

// ---- the round, with a mocked chain library --------------------------------------------------------------------------
const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/** A transaction the owner signs (a stand-in for a builder's: the guard is mocked too). */
function fakeTx(tag) {
  const tx = new Transaction({ feePayer: ME.publicKey, recentBlockhash: seed(9).publicKey.toBase58() });
  tx.add(new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: ME.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(tag) }));
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
}
const tagOf = (b64) => Buffer.from(Transaction.from(Buffer.from(b64, "base64")).instructions[0].data).toString();
/**
 * A world: positions in a Raydium pool (coin = token A, so sol = token B), a wallet whose balance rises by what each
 * close returns, and a send that records what it got. opts.tickCurrent: price; opts.fees: SOL-side fees per position.
 */
function world({ tickCurrent = 1300, positions = 2, fees = 30_000_000n, wallet = { lamports: 2_000_000_000n, coin: 0n }, refuse = null, sendFail = null, deployRent = 0n, venue = "raydium", stale = 0 } = {}) {
  const log = [], sent = [], guards = [], deploys = [];
  let bal = { ...wallet }, lastClose = null, prev = bal, staleLeft = 0;
  // refuse: "close" / "deploy" (always), or (kind, nth check of that kind) → true
  const seen = { close: 0, deploy: 0 };
  const refused = (kind) => { seen[kind]++; return typeof refuse === "function" ? refuse(kind, seen[kind]) : refuse === kind; };
  const pos = Array.from({ length: positions }, (_, i) => ({ nftMint: seed(20 + i).publicKey.toBase58(), tickLower: -1200 + i * 1200, tickUpper: i * 1200, liquidity: 10n ** 12n, held: { a: 1_000_000n, b: 100_000_000n }, fees: { a: 0n, b: fees } }));
  let live = pos.slice();
  const read = () => ({ venue, pool: POOL, p: { tickCurrent, tickSpacing: 60, vaultA: "VA", vaultB: "VB" }, w: { tickCurrent, tickSpacing: 60, vaultA: "VA", vaultB: "VB" }, solIsA: false, coin: COIN, programA: "TA", programB: "TB", coinDecimals: 6, coinPriceSol: 0.0001, positions: live.slice() });
  const L = {
    read: async () => read(),
    close: async ({ read: r }) => ({ positions: r.positions.map((x) => ({ nftMint: x.nftMint, expected: { solLamports: String(x.held.b + x.fees.b), coinRaw: String(x.held.a) }, ctx: { nftMint: x.nftMint, owner: "builder", pool: "builder" } })), txs: r.positions.map((x) => fakeTx(`close:${x.nftMint}`)) }),
    deploy: async (a) => {
      deploys.push(a);
      const sol = a.legs.reduce((s, l) => s + BigInt(l.solLamports), 0n), coin = a.legs.reduce((s, l) => s + BigInt(l.coinRaw), 0n);
      if (sol === 0n && coin === 0n) throw Object.assign(new Error("nothing to deposit: every leg is zero"), { refusal: true });
      return { mintA: COIN, mintB: "So11111111111111111111111111111111111111112", tickSpacing: 60, tickCurrent, solIsA: false, tickArrayRentLamports: String(deployRent),
        positions: [{ tickLower: tickCurrent - 600, tickUpper: tickCurrent + 600, solLamports: String(sol), coinRaw: String(coin), liquidity: "5", lowPct: -6, highPct: 6 }], txs: [fakeTx("open")] };
    },
    checkClose: (tx, ctx) => { guards.push(["close", ctx]); return refused("close") ? ["a refused close"] : []; },
    checkDeploy: (tx, ctx) => { guards.push(["deploy", ctx]); return refused("deploy") ? ["a refused open"] : []; },
  };
  const lib = {
    venueOf: async () => venue,
    // stale: this many readings right after each close still show the balance from before it
    wallet: async () => (staleLeft > 0 ? (staleLeft--, { ...prev }) : { ...bal }),
    raydium: venue === "raydium" ? L : null,
    orca: venue === "orca" ? { ...L, checkClose: (tx, ctx) => (L.checkClose(tx, ctx).length ? "a refused close" : null), checkDeploy: (tx, ctx) => (L.checkDeploy(tx, ctx).length ? "a refused open" : null) } : null,
  };
  let state = {};
  const send = async (b64) => {
    const tx = Transaction.from(Buffer.from(b64, "base64"));
    assert.ok(tx.verifySignatures(), "signed by the keeper");
    const tag = tagOf(b64);
    if (sendFail && sendFail(tag, sent.length)) throw new Error("send failed");
    sent.push(tag);
    if (tag.startsWith("close:")) { prev = bal; staleLeft = stale; const m = tag.slice(6), x = pos.find((p) => p.nftMint === m); bal = { lamports: bal.lamports + x.held.b + x.fees.b + 9_000_000n - 6_000n, coin: bal.coin + x.held.a }; live = live.filter((p) => p.nftMint !== m); lastClose = m; }
    return `sig${sent.length}`;
  };
  // the positions were opened on the site: "adopt" lets the keeper manage them (the default, keeper-opened only, is tested below)
  const io = (over = {}) => ({ o: venuesOpts({ rpc: RPC, venues: [{ pool: POOL, enabled: true, adopt: true }] }), me: ME.publicKey.toBase58(), lib, conn: {}, signer: ME, send, say: (m) => log.push(m),
    get: () => state, put: (patch) => { state = { ...state, ...patch }; }, legs: legsOf(initialGenome()), binStep: async () => 100, txCost: () => 0.0001,
    trigger: 0.6, rm: RM, horizonH: 6, pause: async () => {}, ...over });
  return { io, log, sent, guards, deploys, st: () => state.venues?.[POOL], setState: (s) => { state = s; }, bal: () => bal, read, lastClose: () => lastClose };
}

test("round: a due re-morph closes every position, then opens the shape from what came back, each checked with this wallet and pool", async () => {
  const W = world();
  // first sight: the fee baseline starts now, so nothing yet
  assert.deepEqual(await venueRound(W.io({ now: T0 })), { sent: 0 });
  assert.equal(W.sent.length, 0); assert.equal(W.st().base.at, T0);
  // six hours later the positions earned 0.06 SOL (2 × 0.03): out of range, it pays
  W.setState({ venues: { [POOL]: { ...W.st(), base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  W.guards.length = 0;
  const r = await venueRound(W.io({ now: T0 }));
  assert.deepEqual(W.sent, [`close:${seed(20).publicKey.toBase58()}`, `close:${seed(21).publicKey.toBase58()}`, "open"]);
  assert.equal(r.sent, 3);
  // every guard ran with this keeper's wallet and pool, not the builder's
  for (const [, ctx] of W.guards) { assert.equal(ctx.owner, ME.publicKey.toBase58()); assert.equal(ctx.pool, POOL); }
  // once on the whole move before anything is sent, then again on each transaction as it is signed
  assert.deepEqual(W.guards.map((g) => g[0]), ["close", "close", "deploy", "close", "close", "deploy"]);
  // the open puts in exactly what the closes were expected to return (the wallet's rise was more: rent came back too)
  const last = W.deploys[W.deploys.length - 1], put = last.legs.reduce((a, l) => a + BigInt(l.solLamports), 0n);
  assert.ok(put <= 2n * 130_000_000n && put > 2n * 129_000_000n, String(put));
  assert.equal(last.pool, POOL); assert.equal(last.owner, ME.publicKey.toBase58()); assert.equal(last.binStep, 100); assert.equal(last.coin, COIN);
  const st = W.st();
  assert.equal(st.pending, null); assert.equal(st.remorph.total, 1); assert.deepEqual(st.base, { at: T0, feesSol: 0 });
  assert.deepEqual(st.anchor, { tick: 1300, lo: 700, hi: 1900 });
  assert.ok(W.log.some((m) => /re-morphing on Raydium: price has left the positions/.test(m)) && W.log.some((m) => /re-morphed on Raydium\./.test(m)));
});

test("round: never puts in more than came back, nor the wallet's reserve", async () => {
  // the wallet reads show less than expected came back (a slow RPC, or less paid out): only that much goes in
  const W = world({ wallet: { lamports: 200_000_000n, coin: 0n } });
  W.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(W.io({ now: T0 }));
  const put = W.deploys[W.deploys.length - 1].legs.reduce((a, l) => a + BigInt(l.solLamports), 0n);
  const reserve = BigInt(Math.round(venuesOpts({ rpc: RPC, venues: [{ pool: POOL, enabled: true }] }).reserveSol * 1e9));
  assert.ok(put <= W.bal().lamports - reserve, "never the last reserveSol");
});

test("round: the keeper's own checks run on the whole move before anything is sent: a refusal closes nothing", async () => {
  for (const kind of ["close", "deploy"]) {
    const A = world({ refuse: kind });
    A.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
    await venueRound(A.io({ now: T0 }));
    assert.deepEqual(A.sent, [], kind); assert.equal(A.st().pending, undefined);
    assert.ok(A.log.some((m) => new RegExp(`would refuse to sign it \\(a refused ${kind === "close" ? "close" : "open"}\\); nothing is closed`).test(m)), kind);
  }
});

test("round: a close refused at signing sends nothing more and leaves nothing to finish; an open refused at signing keeps the funds counted", async () => {
  // the dry run's checks pass (first two close checks), the signing check of the first close refuses
  const A = world({ refuse: (kind, n) => kind === "close" && n === 3 });
  A.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(A.io({ now: T0 }));
  assert.deepEqual(A.sent, []); assert.equal(A.st().pending, null); assert.ok(A.st().remorph.failHoldUntil > T0);
  assert.ok(A.log.some((m) => /refusing to sign a Raydium transaction \(a refused close\)/.test(m)));
  const B = world({ refuse: (kind, n) => kind === "deploy" && n === 2 });
  B.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(B.io({ now: T0 }));
  assert.equal(B.sent.length, 2, "both closes landed, the open was refused");
  assert.equal(B.st().pending.phase, "open"); assert.ok(BigInt(B.st().pending.sol) > 0n);
  assert.ok(B.log.some((m) => /the open stopped .*a refused open/.test(m)));
  // next round (after the backoff) the funds go back in
  await venueRound(B.io({ now: B.st().remorph.failHoldUntil + 1 }));
  assert.deepEqual(B.sent.slice(2), ["open"]); assert.equal(B.st().pending, null);
});

test("round: a move that stops halfway is finished next round (after the backoff), whatever price does then", async () => {
  let failed = false;
  const W = world({ sendFail: (tag, n) => n === 1 && !failed && (failed = true) }); // the second close fails, once
  W.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(W.io({ now: T0 }));
  assert.equal(W.sent.length, 1); assert.equal(W.st().pending.phase, "close"); assert.equal(W.st().pending.closed, 1);
  assert.ok(BigInt(W.st().pending.sol) > 0n, "what the first close returned is counted");
  const hold = W.st().remorph.failHoldUntil;
  // during the backoff: nothing is sent
  await venueRound(W.io({ now: T0 + MIN, send: async (b64) => { throw new Error(`sent during backoff: ${tagOf(b64)}`); } }));
  assert.equal(W.sent.length, 1);
  // after it: the last close, then the open
  await venueRound(W.io({ now: hold + 1 }));
  assert.deepEqual(W.sent.slice(1), [`close:${seed(21).publicKey.toBase58()}`, "open"]);
  assert.equal(W.st().pending, null); assert.equal(W.st().remorph.total, 1);
});

test("round: in range → nothing built; no positions → said once; a shape that can't be opened → nothing closed", async () => {
  const A = world({ tickCurrent: 0 });
  A.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(A.io({ now: T0 }));
  assert.equal(A.sent.length, 0); assert.equal(A.deploys.length, 0);
  const B = world({ positions: 0 });
  await venueRound(B.io({ now: T0 })); await venueRound(B.io({ now: T0 + MIN }));
  assert.equal(B.log.filter((m) => /no Morph positions with liquidity/.test(m)).length, 1);
  const C = world();
  C.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(C.io({ now: T0, legs: [] }));
  assert.equal(C.sent.length, 0); assert.ok(C.log.some((m) => /can't be opened here .*nothing is closed/.test(m)));
  // the move doesn't pay once new tick-array rent is counted: nothing closed
  const D = world({ deployRent: 72_161_280n });
  D.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(D.io({ now: T0 }));
  assert.equal(D.sent.length, 0); assert.ok(D.log.some((m) => /waiting: .*tick-array rent/.test(m)));
});

test("round: Orca pools go through the Orca guards the same way", async () => {
  const W = world({ venue: "orca" });
  W.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(W.io({ now: T0 }));
  assert.equal(W.sent.length, 3); assert.equal(W.st().venue, "orca");
  assert.ok(W.log.some((m) => /re-morphed on Orca\./.test(m)));
});

test("round: a wallet reading from before a close landed is read again, so what came back is counted", async () => {
  const W = world({ stale: 2 });
  W.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(W.io({ now: T0 }));
  const put = W.deploys[W.deploys.length - 1].legs.reduce((a, l) => a + BigInt(l.solLamports), 0n);
  assert.ok(put > 2n * 129_000_000n, String(put));
});

test("ownership: only positions this keeper opened, or adopted with \"adopt\": true; opened mints kept, closed ones dropped", async () => {
  const mints = [seed(20).publicKey.toBase58(), seed(21).publicKey.toBase58()];
  const off = venuesOpts({ rpc: RPC, venues: [{ pool: POOL, enabled: true }] });
  assert.match(describeVenues(off), /only positions it opened itself \(add "adopt": true/);
  assert.deepEqual(venuesOpts({ rpc: RPC, venues: [{ pool: POOL, enabled: true, adopt: "yes" }] }).pools, [{ pool: POOL }]);
  // without "adopt": positions it didn't open are left alone, said once
  const A = world();
  A.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(A.io({ now: T0, o: off })); await venueRound(A.io({ now: T0 + MIN, o: off }));
  assert.deepEqual(A.sent, []); assert.equal(A.log.filter((m) => /2 others here left alone: add "adopt": true/.test(m)).length, 1);
  // one of them recorded as its own: only that one is closed, then the new one is kept
  const B = world();
  B.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 }, mints: [mints[1]] } } });
  await venueRound(B.io({ now: T0, o: off }));
  assert.deepEqual(B.sent, [`close:${mints[1]}`, "open"]);
  assert.ok(!B.st().mints.includes(mints[1]) && !B.st().mints.includes(mints[0]));
  // with "adopt": all are taken over and remembered; the opened position's mint is kept (before it is sent)
  const C = world(), opened = seed(40).publicKey.toBase58();
  C.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  const io = C.io({ now: T0 });
  const L = io.lib.raydium, deploy = L.deploy;
  L.deploy = async (a) => { const r = await deploy(a); r.positions[0].nftMint = opened; return r; };
  const send = io.send;
  await venueRound({ ...io, send: async (b64) => { if (tagOf(b64) === "open") assert.ok(C.st().mints.includes(opened), "kept before it is sent"); return send(b64); } });
  assert.deepEqual(C.sent, [`close:${mints[0]}`, `close:${mints[1]}`, "open"]);
  assert.deepEqual(C.st().mints, [opened]);
});

test("open check: never wraps more SOL than the position may take, whatever the venue's own check says", async () => {
  const W = world();
  W.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  const io = W.io({ now: T0 }), L = io.lib.raydium, deploy = L.deploy;
  L.deploy = async (a) => {
    const r = await deploy(a), tx = Transaction.from(Buffer.from(r.txs[0], "base64"));
    tx.add(SystemProgram.transfer({ fromPubkey: ME.publicKey, toPubkey: seed(41).publicKey, lamports: BigInt(r.positions[0].solLamports) + 1n }));
    r.txs[0] = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
    return r;
  };
  await venueRound(io);
  assert.deepEqual(W.sent, []); assert.ok(W.log.some((m) => /would refuse to sign it \(it would move more SOL than this position may take\); nothing is closed/.test(m)));
});

test("open: a send reported failed (it may still land) is counted as put in: never opened twice from the wallet's other funds", async () => {
  let failed = false;
  const W = world({ wallet: { lamports: 50_000_000_000n, coin: 0n }, sendFail: (tag) => tag === "open" && !failed && (failed = true) });
  W.setState({ venues: { [POOL]: { base: { at: T0 - 6 * HOUR, feesSol: 0 } } } });
  await venueRound(W.io({ now: T0 }));
  assert.equal(W.sent.length, 2, "both closes landed; the open's send threw");
  assert.equal(W.st().pending.sol, "0", "its whole amount already counted as put in");
  await venueRound(W.io({ now: W.st().remorph.failHoldUntil + 1 }));
  assert.equal(W.sent.length, 2, "nothing opened again"); assert.equal(W.st().pending, null);
  assert.ok(W.log.some((m) => /too small for a position; it stays in the wallet/.test(m)));
});
