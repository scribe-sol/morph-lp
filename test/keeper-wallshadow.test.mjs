// Wall settings on paper (keeper-src/wallshadow.mjs, settings policy.wallShadow). Off (the default): nothing is recorded,
// run, logged or reported, and keeper-src/entry.mjs reaches it only behind the setting. On: the SOL-only wall's own rules
// replayed on the keeper's recorded price path, fills only where price really moved, costs per re-morph, a pick chosen on
// the oldest window and judged only on the newer ones. Pure: nothing here touches a network, a key or a transaction.
// Run: node --test test/keeper-wallshadow.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { WS, wallShadowOpts, describeWallShadow, initShadow, decodeRing, recordSample, shadowPool, shadowDue, inferBinStep, gridOf, shapeOf, replayWall, candidates, judge, runShadow, shadowReport } from "../keeper-src/wallshadow.mjs";
import { solBelowOpts } from "../keeper-src/solbelow.mjs";
import { remorphOpts } from "../keeper-src/remorph.mjs";
import { armorOpts } from "../keeper-src/armor.mjs";

const MIN = 60_000, DAY = 86_400_000;
const T0 = 1_797_000_000_000;
const B0 = 1000, P0 = 0.000002, STEP = 1.01;
const price = (b) => P0 * STEP ** (b - B0);
const LEGS = [{ fromOffset: -20, toOffset: 0, xValueShare: 0, yValueShare: 1 }, { fromOffset: 1, toOffset: 20, xValueShare: 1, yValueShare: 0 }];
const SHAPE = shapeOf(LEGS, 20);
const ctxOf = (over = {}) => ({ shape: SHAPE, wallSol: 1, costSol: 0.003, fee: 0.01, price, rmOpt: remorphOpts({}), armor: armorOpts({}), cap: 24, trigger: 0.6, gapH: 6, ...over });
const gridFrom = (bins) => ({ bins: Int32Array.from(bins), live: new Uint8Array(bins.length).fill(1), from: T0, dt: MIN, coverage: 1 });
const CUR = { on: true, chaseBins: 5, chasePct: 2.5, reoffer: true };
const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} vs ${b}`);

// synthetic paths (one bin per minute)
const flat = (n, b = B0) => Array(n).fill(b);
const pump = (n, every = 10, from = B0) => Array.from({ length: n }, (_, i) => from + Math.floor(i / every));
function chop(cycles, depth = 5, from = B0) { const out = [from]; for (let c = 0; c < cycles; c++) { for (let k = 1; k <= depth; k++) out.push(from - k); for (let k = depth - 1; k >= 0; k--) out.push(from - k); } return out; }
// a ring as the keeper records it: one sample a round (every minute here)
function ringOf(bins, { t0 = T0, step = STEP } = {}) {
  let st = {};
  for (let i = 0; i < bins.length; i++) st = recordSample(st, { now: t0 + i * MIN, bin: bins[i], price: P0 * step ** (bins[i] - B0) });
  return st;
}
const RUN = (st, over = {}) => runShadow(st, { now: T0 + 8 * DAY + 2 * MIN, current: CUR, legs: LEGS, anchor: { bin: B0, lo: B0 - 20 }, wallSol: 1, costSol: 0.05, positions: 1, cfg: {}, every: 60, clock: () => 0, ...over });
// (clock: () => 0 keeps the verdict tests independent of how fast the machine is; the time budget has its own test)

// ---------------------------------------------------------------------------------------------------------------------
test("replay, flat: nothing fills, nothing re-morphs, the wall is worth what went in", () => {
  const r = replayWall(CUR, gridFrom(flat(2880)), ctxOf());
  assert.equal(r.remorphs, 0); assert.equal(r.boughtSol, 0); assert.equal(r.valueSol, 1);
  for (const c of candidates(CUR)) assert.equal(replayWall(c, gridFrom(flat(2880)), ctxOf()).valueSol, 1);
});

test("replay, dump: the wall buys every bin price fell through at that bin's price, then is held (never re-morphed)", () => {
  const path = [...Array.from({ length: 41 }, (_, i) => B0 - i), ...flat(2000, B0 - 40)];
  const r = replayWall(CUR, gridFrom(path), ctxOf());
  assert.equal(r.remorphs, 0, "a spent wall is held");
  close(r.boughtSol, 1);
  // by hand: 21 bins of 1/21 SOL each, bought at its own bin's price, plus the base fee in coin, valued at the end price
  let want = 0; for (let b = B0 - 20; b <= B0; b++) want += (1 / 21 / price(b)) * 1.01 * price(B0 - 40);
  close(r.valueSol, want);
  close(r.coin, want / price(B0 - 40));
  for (const c of candidates(CUR)) close(replayWall(c, gridFrom(path), ctxOf()).valueSol, want);
});

test("replay, pump: SOL below price never fills; each follow costs exactly its re-morph cost; a wider chase follows less", () => {
  const g = gridFrom(pump(2880)), ctx = ctxOf({ fee: 0, costSol: 0.01 });
  const counts = {};
  for (const b of [3, 5, 8, 10, 15]) {
    const r = replayWall({ on: true, chaseBins: b, chasePct: 1.5, reoffer: true }, g, ctx);
    close(r.valueSol, 1 - r.remorphs * 0.01);
    assert.equal(r.boughtSol, 0);
    counts[b] = r.remorphs;
  }
  assert.ok(counts[3] >= counts[5] && counts[5] >= counts[8] && counts[8] >= counts[10] && counts[10] >= counts[15], JSON.stringify(counts));
  assert.ok(counts[15] > 0 && counts[3] > counts[15], JSON.stringify(counts));
  // never more than the daily limits allow (8 a day + 6 Range Rescues)
  assert.ok(counts[3] <= 2 * 14, JSON.stringify(counts));
  // chasePct binds when it is the larger step: 3 bins of a 1% bin step is ~3%, under 5%
  const r35 = replayWall({ on: true, chaseBins: 3, chasePct: 5, reoffer: true }, g, ctx).remorphs;
  assert.ok(r35 <= counts[3], `${r35} vs ${counts[3]}`);
});

test("replay, chop inside the wall: bins price crossed both ways round-trip at the same price and earn the base fee; never a re-morph", () => {
  const cycles = 40, path = chop(cycles, 5);
  const r = replayWall(CUR, gridFrom(path), ctxOf());
  assert.equal(r.remorphs, 0);
  // by hand: bins B0-4..B0-1 round-trip each cycle (the bin price sits in is never counted as filled); bin B0 is bought
  // once and still held at the end (at its own price); fees: SOL on each sale, coin on each buy (valued at the end price)
  const s = 1 / 21, pe = price(B0);
  let want = 1 + 0.01 * (s / price(B0)) * pe;
  for (let b = B0 - 4; b <= B0 - 1; b++) want += cycles * (0.01 * s + 0.01 * (s / price(b)) * pe);
  close(r.valueSol, want);
  assert.ok(r.valueSol > 1);
  for (const c of candidates(CUR)) close(replayWall(c, gridFrom(path), ctxOf()).valueSol, want);
});

test("replay: bought coin goes back on offer above price only with reoffer on and at or above its cost (solbelow offerPlan)", () => {
  // down 10 bins (the wall buys), back up through them (sold back at the same prices) to far above the wall (a follow:
  // the coin LP fees are claimed at today's price, so they are at cost), then on up through what was offered
  const up = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const path = [...Array.from({ length: 11 }, (_, i) => B0 - i), ...up(B0 - 9, B0 + 25), ...flat(40, B0 + 25), ...up(B0 + 26, B0 + 60), ...flat(40, B0 + 60)];
  const o = { ...CUR, chaseBins: 3, chasePct: 1.5 };
  const on = replayWall(o, gridFrom(path), ctxOf()), off = replayWall({ ...o, reoffer: false }, gridFrom(path), ctxOf());
  assert.ok(on.remorphs >= 1 && off.remorphs >= 1);
  assert.equal(off.offers, 0, "reoffer off: never offered");
  assert.ok(on.offers >= 1, "reoffer on: the fee coin (at cost) went back on offer");
  assert.ok(off.coin > 1e-3, "held in the wallet");
  assert.ok(on.coin < off.coin, "offered coin sold as price climbed through it");
  // below its cost it is never offered: the same climb after a dump that leaves price under the average cost
  const below = [...Array.from({ length: 21 }, (_, i) => B0 - i), ...flat(60, B0 - 20)];
  assert.equal(replayWall(o, gridFrom(below), ctxOf()).offers, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
test("no peeking: the pick is chosen on the oldest window only; what the test windows say never changes it", () => {
  const C = [{ chaseBins: 8, chasePct: 2.5, reoffer: true }, { chaseBins: 15, chasePct: 5, reoffer: true }, { chaseBins: 3, chasePct: 1.5, reoffer: true }];
  const d = [[0.10, -0.01, -0.01, -0.01], [-0.05, 0.5, 0.5, 0.5], [0, 0, 0, 0]];
  const j = judge(C, d, { testWindows: 3, marginSol: 0.005, current: CUR });
  assert.equal(j.pick, 0, "chosen on the first window");
  assert.equal(j.status, "current", "and it lost the windows it is judged on: B's big test results don't make it the pick");
  for (let k = 0; k < 50; k++) {
    const d2 = d.map((row) => [row[0], ...row.slice(1).map(() => Math.random() - 0.5)]);
    assert.equal(judge(C, d2, { testWindows: 3, marginSol: 0.005, current: CUR }).pick, 0);
  }
  // nothing beats the current settings on the window used to choose: no pick, however the newer windows went
  const none = judge(C, [[-0.01, 1, 1, 1], [0, 1, 1, 1], [-0.2, 1, 1, 1]], { testWindows: 3, marginSol: 0.005, current: CUR });
  assert.equal(none.pick, null); assert.equal(none.status, "current");
});

test("no peeking, replayed: newer windows that favour another setting don't promote it when the choosing window didn't", () => {
  const st = ringOf([...flat(2880), ...pump(3 * 2880 + 4)]);
  const r = RUN(st);
  assert.equal(r.st.board.status, "current");
  assert.equal(r.st.board.pick, null);
  assert.match(r.line, /^Wall settings on paper: your current chase 5 bins \/ 2\.5% is best so far \(29 other settings replayed on the last 8 days of this pool's prices\)\. Nothing was changed\.$/);
});

test("promotion: beats the current settings in each of the last 3 windows AND by 0.5% of the wall's SOL in total", () => {
  const C = [{ chaseBins: 8, chasePct: 2.5, reoffer: true }];
  assert.equal(judge(C, [[0.1, 0.02, 0.02, 0.02]], { marginSol: 0.05, current: CUR }).status, "proven");
  const small = judge(C, [[0.1, 0.02, 0.02, 0.02]], { marginSol: 0.07, current: CUR });
  assert.equal(small.status, "current"); assert.match(small.why, /margin/);
  const lost = judge(C, [[0.1, 0.5, -0.001, 0.5]], { marginSol: 0.005, current: CUR });
  assert.equal(lost.status, "current"); assert.match(lost.why, /each/);
  // ties on the choosing window go to the smallest change from the current settings
  const T = [{ chaseBins: 15, chasePct: 5, reoffer: false }, { chaseBins: 8, chasePct: 2.5, reoffer: true }];
  assert.equal(judge(T, [[0.1, 1, 1, 1], [0.1, 1, 1, 1]], { current: CUR }).pick, 1);
});

test("promotion, replayed: a pump in every window, the wider chase saves re-morphs each time; the log says what to set, nothing changes", () => {
  const st = ringOf(pump(4 * 2880 + 4));
  const r = RUN(st);
  const b = r.st.board;
  assert.equal(b.status, "proven", r.line);
  assert.ok(b.pick.chaseBins > 5);
  assert.equal(b.pick.reoffer, true, "no reason to change reoffer: the smallest change wins a tie");
  assert.ok(b.pick.testSol.every((x) => x > 0));
  assert.ok(b.pick.totalSol >= 0.005);
  assert.deepEqual(b.windows.map((w) => w.use), ["choose", "test", "test", "test"]);
  assert.match(r.line, new RegExp(`^Wall settings on paper: chase ${b.pick.chaseBins} bins / ${b.pick.chasePct}% has beaten your current chase 5 bins / 2\\.5% in each of the last 3 two-day windows \\(\\+[\\d.]+ SOL after costs, on past prices\\)\\. To use it, set chaseBins ${b.pick.chaseBins} and chasePct ${b.pick.chasePct} in settings\\.json and restart\\. Nothing was changed\\.$`));
  assert.ok(!/e-\d/.test(r.line), "plain numbers");
  // the report carries the scoreboard
  const rep = shadowReport(r.st);
  assert.equal(rep.status, "proven"); assert.equal(rep.samples, r.st.n); assert.equal(rep.line, r.line);
});

test("not enough history: collecting, said plainly; holes in a window: not scored", () => {
  const r = RUN(ringOf(flat(3 * 1440)), { now: T0 + 3 * DAY });
  assert.equal(r.st.board.status, "collecting");
  assert.match(r.line, /^Wall settings on paper: collecting prices \(3\.0 of 8 days so far\)\. Nothing was changed\.$/);
  // the keeper was off for a day in the middle: that window isn't scored
  let st = {};
  for (let i = 0; i <= 8 * 1440 + 2; i++) { if (i > 3 * 1440 && i < 4 * 1440) continue; st = recordSample(st, { now: T0 + i * MIN, bin: B0 + (i % 7), price: price(B0 + (i % 7)) }); }
  const g = RUN(st);
  assert.equal(g.st.board.status, "gaps"); assert.match(g.line, /not scored this time/);
});

// ---------------------------------------------------------------------------------------------------------------------
test("cadence: at most every 6 hours (a failed run counts), and 8 days of 60 s samples replay within the 5 s budget", () => {
  assert.equal(shadowDue({}, T0), true);
  assert.equal(shadowDue({ at: T0 }, T0 + 5 * 3_600_000), false);
  assert.equal(shadowDue({ at: T0 }, T0 + 6 * 3_600_000), true);
  // worst case: the active bin moves every single round for 8 days (a choppy walk with a trend)
  let b = B0, x = 7; const path = [];
  for (let i = 0; i <= 8 * 1440 + 2; i++) { x = (x * 1103515245 + 12345) % 2147483648; b += (x % 7) - 3 + (i % 97 === 0 ? 4 : 0); if (path.length && b === path[path.length - 1]) b++; path.push(b); }
  const st = ringOf(path);
  assert.ok(st.n >= 11_500 && st.n <= WS.maxSamples, String(st.n));
  const t = performance.now();
  // the verdict on the fixed clock (RUN's): with the real one a busy machine hit the 5 s budget and the test failed
  // now and then. The wall time is only checked loosely, so a busy test machine can't fail it.
  const r = RUN(st, { costSol: 0.003, wallSol: 10 });
  const ms = performance.now() - t;
  assert.ok(["current", "proven"].includes(r.st.board.status), r.line);
  assert.ok(ms < 30_000, `${ms.toFixed(0)} ms (about 2 s on an idle machine; the keeper's budget is 5 s)`);
  assert.equal(r.st.at, T0 + 8 * DAY + 2 * MIN);
  // a slow machine: the time budget stops it, said once, never thrown
  let fake = 0;
  const slow = RUN(st, { clock: () => (fake += 1000) });
  assert.equal(slow.st.board.status, "skipped"); assert.match(slow.line, /took too long/); assert.ok(slow.st.at > 0);
});

test("the ring stays bounded (9 days, 13,000 samples, small in state.json) and only grows when price moves or every 10 min", () => {
  let st = {};
  for (let i = 0; i < 30; i++) st = recordSample(st, { now: T0 + i * MIN, bin: B0, price: price(B0) });
  assert.equal(st.n, 3, "same bin: one sample every 10 min");
  st = recordSample(st, { now: T0 + 30 * MIN, bin: B0 + 1, price: price(B0 + 1) });
  assert.equal(st.n, 4);
  assert.equal(recordSample(st, { now: T0 + 30 * MIN, bin: B0 + 2, price: 1 }).n, 4, "never two samples in one second / out of order");
  const big = ringOf(Array.from({ length: 10 * 1440 }, (_, i) => B0 + (i % 50)));
  assert.ok(big.n <= WS.maxSamples);
  assert.ok(big.tl - big.t0 <= 9 * 86_400 + 6 * 3600);
  assert.ok(JSON.stringify(big, null, 2).length < 160_000, String(JSON.stringify(big, null, 2).length));
  const px = decodeRing(big);
  assert.equal(px.length, big.n); assert.equal(px[px.length - 1][1], big.bl);
  // the bin step is read from the prices seen, or from pool economics when it has read it
  assert.equal(inferBinStep(big.pts), 100);
  assert.equal(shadowPool(big, { binStep: 80, feePct: 2 }).binStep, 80);
  assert.equal(shadowPool(big, { binStep: NaN, feePct: -1 }).feePct, undefined);
});

// ---------------------------------------------------------------------------------------------------------------------
test("off: nothing runs, records or reports; entry.mjs reaches it only behind policy.wallShadow", () => {
  const on = { pool: "x", coin: "y", policy: { mode: "coin", solBelow: true, reoffer: true, chaseBins: 5, chasePct: 2.5 } };
  assert.deepEqual(wallShadowOpts(on, solBelowOpts(on)), { on: false });
  assert.deepEqual(wallShadowOpts({ ...on, policy: { ...on.policy, wallShadow: "true" } }, solBelowOpts(on)), { on: false });
  assert.deepEqual(wallShadowOpts({}, solBelowOpts({})), { on: false });
  assert.equal(describeWallShadow({ on: false }), null);
  const noWall = { policy: { wallShadow: true } };
  const ref = wallShadowOpts(noWall, solBelowOpts(noWall));
  assert.equal(ref.on, false); assert.match(describeWallShadow(ref), /not used, the SOL-only wall/);
  const yes = { ...on, policy: { ...on.policy, wallShadow: true } };
  assert.equal(wallShadowOpts(yes, solBelowOpts(yes)).on, true);
  assert.match(describeWallShadow(wallShadowOpts(yes, solBelowOpts(yes))), /Paper only: it never signs, sends or changes a setting\./);

  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("const wsOpt = wallShadowOpts(cfg, sbOpt);"));
  assert.ok(src.includes("if (wsOpt.on || wsOpt.refused) say(describeWallShadow(wsOpt));"));
  assert.ok(src.includes("      if (wsOpt.on) wsRound(pos);\n"));
  assert.ok(src.includes("recordSample(state.wallShadow, { now, bin: pos?.activeBinId, price: px, pool: cfg.pool });"), "the record is tied to this pool");
  assert.ok(src.includes("if (wsOpt.on) state = { ...state, wallShadow: shadowPool(state.wallShadow, { binStep: ein.binStepBps, feePct: ein.feePct }) };"));
  assert.ok(src.includes("wallShadow: wsOpt.on ? shadowReport(state.wallShadow) : undefined,"));
  assert.equal(src.match(/wsRound\(/g).length, 2, "defined once, called once");
  for (const f of ["recordSample(", "runShadow(", "shadowDue("]) assert.equal(src.split(f).length - 1, 1, f);
  assert.equal(src.match(/state\.wallShadow/g).length, 3, "read only where gated");
  // an undefined field leaves the signed report's text exactly as before
  assert.equal(JSON.stringify({ a: 1, wallShadow: undefined, b: 2 }), JSON.stringify({ a: 1, b: 2 }));
  // paper only: no I/O, no signing, no sending, no settings writes in the module
  const mod = readFileSync(new URL("../keeper-src/wallshadow.mjs", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  for (const bad of ["fetch(", "node:fs", "writeFile", "readFile", "signTx", ".sign(", "sendSigned", "send(", "api(", "process.", "Keypair", "Transaction", "saveState", /cfg(\?)?\.\w+ = /]) assert.ok(typeof bad === "string" ? !mod.includes(bad) : !bad.test(mod), String(bad));
});

test("damaged state is tolerated: bad rings start over, bad numbers are dropped, nothing throws", () => {
  for (const junk of [null, undefined, "junk", 5, [], [1, 2], { s: 5 }, { s: "1,2;x", n: 2, t0: 1, tl: 2, bl: 3 }, { s: "", n: 1 }, { at: "x", binStep: -4, feePct: 99, board: [], pts: "x" }]) {
    const st = initShadow(junk);
    assert.equal(typeof st.s, "string");
    assert.deepEqual(decodeRing(junk), decodeRing(junk));
    assert.equal(st.binStep, undefined); assert.equal(st.board, undefined);
    assert.doesNotThrow(() => recordSample(junk, { now: T0, bin: B0, price: price(B0) }));
    assert.equal(recordSample(junk, { now: T0, bin: B0, price: price(B0) }).n >= 1, true);
    assert.doesNotThrow(() => shadowReport(junk));
    const r = runShadow(junk, { now: T0 });
    assert.equal(r.st.board.status, "collecting"); assert.match(r.line, /^Wall settings on paper: /);
  }
  // a ring whose text doesn't add up to its own header is not trusted: it starts over
  const ok = ringOf(flat(100).map((b, i) => b + (i % 3)));
  assert.equal(decodeRing({ ...ok, s: ok.s.replace(/;60,1/, ";60,9") }).length, 0);
  assert.equal(decodeRing({ ...ok, tl: ok.tl + 1 }).length, 0);
  assert.equal(recordSample({ ...ok, s: "x" }, { now: T0 + 999 * MIN, bin: B0, price: price(B0) }).n, 1);
  const bad = runShadow({ ...ok, tl: ok.tl + 1 }, { now: T0 + 999 * MIN });
  assert.equal(bad.st.n, 0, "a run on a record that doesn't add up starts it over"); assert.equal(bad.st.board.status, "collecting");
  // bad samples in: ignored
  for (const bad of [{ now: NaN, bin: B0, price: 1 }, { now: T0, bin: 1.5, price: 1 }, { now: T0, bin: B0, price: 0 }, { now: T0, bin: B0, price: -1 }, {}]) assert.equal(recordSample({}, bad).n, 0);
  // a damaged shape or missing settings still replays (fallback: a flat wall)
  for (const legs of [null, "x", [], [{}], [{ fromOffset: "a" }]]) {
    const sh = shapeOf(legs, null);
    assert.ok(sh.lower.length > 0 && sh.upper.length > 0);
    close(sh.lower.reduce((a, x) => a + x[1], 0), 1);
  }
  const st = ringOf(pump(4 * 2880 + 4));
  assert.doesNotThrow(() => RUN(st, { legs: "junk", anchor: "junk", cfg: null, current: null, wallSol: NaN, costSol: "x", every: "x" }));
  // the saved scoreboard: only its known fields, none past 4 KB
  const kept = initShadow({ board: { status: "current", line: "x", evil: 1, at: 5 } }).board;
  assert.deepEqual(kept, { status: "current", line: "x", at: 5 });
  assert.equal(initShadow({ board: { status: "current", line: "x".repeat(5000) } }).board, undefined);
  assert.equal(initShadow({ board: { status: "nope" } }).board, undefined);
  // a record kept for another pool (settings changed) starts over
  const a = recordSample(ok, { now: T0 + 999 * MIN, bin: B0, price: price(B0), pool: "PoolA" });
  assert.equal(a.n, 1); assert.equal(a.pool, "PoolA");
  const a2 = recordSample({ ...a, at: T0, board: { status: "current", line: "x" } }, { now: T0 + 1010 * MIN, bin: B0 + 1, price: price(B0 + 1), pool: "PoolA" });
  assert.equal(a2.n, 2); assert.equal(a2.at, T0);
  const b = recordSample(a2, { now: T0 + 1020 * MIN, bin: B0, price: price(B0), pool: "PoolB" });
  assert.equal(b.n, 1); assert.equal(b.pool, "PoolB"); assert.equal(b.at, undefined); assert.equal(b.board, undefined);
  // grid: carried forward, holes marked
  const g = gridOf([[100, 5], [160, 6], [2000, 7]], { from: 100_000, to: 2_100_000, dt: MIN, holeMs: 15 * MIN });
  assert.equal(g.bins[0], 5); assert.equal(g.bins[1], 6); assert.equal(g.live[20], 0); assert.equal(g.bins[g.bins.length - 1], 7);
});
