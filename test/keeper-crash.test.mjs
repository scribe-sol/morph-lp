// Crash guard (keeper-src/crash.mjs): the rule alone, against the study's own model, and in the real keeper on a mock site
// with a real ledger (test/keeper-mock.mjs). No real chain.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { crashArmed, crashOpts, describeCrash, firedLine, judgeCrash, jumped, marketAgrees, notReal, tickCrash, withSol } from "../keeper-src/crash.mjs";
import { keeperFunds, statusView } from "../site/hosted-flow.mjs";
import { hostedKeeperSettings } from "../guardian-src/hosted.mjs";
import { withCalm } from "../netlify/lib/calmwall.mjs";
import { runKeeper } from "./keeper-mock.mjs";

const BAR = 300_000, DAY = 86_400_000, T0 = 6000 * BAR, o = crashOpts({});
/** Five one-minute reads a candle, the last two at its close; → the index of the candle the guard fires on (-1: never). */
const replay = (closes, opt = o) => {
  let st = null;
  for (let i = 0; i <= closes.length; i++) for (let m = 0; m < 5; m++) {
    const a = closes[Math.max(0, i - 1)], b = closes[Math.min(i, closes.length - 1)], now = T0 + i * BAR + m * 60_000;
    st = tickCrash(st, m > 2 ? b : a, now, opt);
    if (judgeCrash(st, now, opt).hit) return i - 1;
  }
  return -1;
};

test("settings: defaults, clamps, the calm wall keeps its own rule; age: young on, old or unknown off", () => {
  assert.deepEqual(o, { mode: "auto", drop: 30, windowMin: 60, backIn: null });
  assert.deepEqual(crashOpts({ crashGuard: true, crashDrop: 1, crashWindowMin: 9999, crashBackIn: 2 }), { mode: true, drop: 10, windowMin: 240, backIn: "2" });
  assert.deepEqual(crashOpts({ crashDrop: null, crashWindowMin: "x" }), o);
  assert.equal(crashOpts({ crashGuard: false }).mode, false);
  assert.equal(crashOpts(withCalm({ crashGuard: true }, 60)).mode, false);
  const now = 1e12;
  assert.ok(crashArmed(o, now - 2.9 * DAY, now));
  for (const born of [now - 3 * DAY, now - 40 * DAY, 0, null]) assert.ok(!crashArmed(o, born, now));
  assert.ok(crashArmed(crashOpts({ crashGuard: true }), 0, now)); assert.ok(!crashArmed(crashOpts({ crashGuard: false }), now, now));
  assert.match(describeCrash(o), /less than 3 days old/);
  assert.match(firedLine({ dropPct: 34 }, 1.5, true, 1), /^Crash guard pulled your SOL at -34%\. It's safe in your keeper wallet/);
});

test("fires on the same candles as the study's model", () => {
  // the study's own run(), cut out of the browser script, told to note the candle it triggers on
  const src = readFileSync(new URL("../research/crashguard/study.js", import.meta.url), "utf8").replace("trigAt = -1; const [u, v]", "window.fired = i; trigAt = -1; const [u, v]");
  const window = {}; new Function("window", src)(window); assert.ok(window.CG.run);
  let z = 11; const rnd = () => ((z = (z * 1664525 + 1013904223) % 4294967296) / 4294967296);
  let fired = 0; const N = 400;
  for (let k = 0; k < N; k++) {
    const drop = [20, 30, 40][k % 3], windowMin = [30, 60, 120][Math.floor(k / 3) % 3], c = []; let p = 1e-6 * (1 + rnd());
    for (let i = 0; i < 150; i++) { const op = p; p *= Math.exp((rnd() + rnd() - 1.01) * 0.16); if (rnd() < 0.01) p *= 0.6; c.push([T0 / 1000 + i * 300, op, Math.max(op, p), Math.min(op, p), p, 1000]); }
    window.fired = -1;
    window.CG.run(c, 0, Infinity, { start: "sol", step: 100, fee: 0.02, E: 250, usd: 200, g: { D: drop, W: windowMin }, follow: true });
    assert.equal(replay(c.map((x) => x[4]), crashOpts({ crashDrop: drop, crashWindowMin: windowMin })), window.fired, `path ${k}, ${drop}% in ${windowMin} min`);
    if (window.fired >= 0) fired++;
  }
  assert.ok(fired > N * 0.3 && fired < N, `${fired} of ${N} fired`);
});

test("one wrong price never fires it, low or high; a slow slide out of the window doesn't either", () => {
  const run = (f, n = 90, far = () => null) => { let st = null, hit = false; for (let m = 0; m < n; m++) { const now = T0 + m * 60_000, p = f(m); st = tickCrash(st, p, now, o, jumped(st, p) && notReal(far(m))); hit ||= judgeCrash(st, now, o).hit; } return hit; };
  for (let at = 0; at < 12; at++) { // whatever minute of the candle it comes in
    assert.ok(!run((m) => (m === 30 + at ? 0.2 : 1)), `low read at ${at}`);
    assert.ok(!run((m) => (m === 30 + at ? 9 : 1)), `high read at ${at}`);
    assert.ok(!run((m) => (m === 30 + at ? 0 : 1)), "no price");
  }
  assert.ok(!run((m) => (m === 0 ? 5 : 1)), "the very first read is wrong");
  assert.ok(run((m) => (m < 30 ? 1 : 0.65)), "a real one fires");
  // an empty pool jumps and stays up for minutes: the wider market says it isn't real, so it is no high to fall from
  assert.ok(!run((m) => (m >= 30 && m < 45 ? 20 : 1), 90, (m) => (m >= 30 && m < 45 ? 1900 : 0)));
  assert.ok(run((m) => (m >= 30 && m < 45 ? 20 : 1), 90, () => 0), "a real pump and dump does fire");
  assert.ok(!run((m) => 0.997 ** m, 400), "-17% an hour, all day");
  // about to fire: the market has to be down too
  assert.ok(!marketAgrees(0.6, -40, 0.7)); assert.ok(marketAgrees(0.6, -5, 0.7)); assert.ok(marketAgrees(0.6, null, 0.7));
});

test("a restart keeps the high; the time it was off never counts as two reads", () => {
  let st = null; for (let m = 0; m < 20; m++) st = tickCrash(st, 1, T0 + m * 60_000, o);
  st = JSON.parse(JSON.stringify(st));
  let at = T0 + 31 * 60_000; st = tickCrash(st, 0.5, at, o); assert.ok(!judgeCrash(st, at, o).hit, "first read after it");
  let hit = -1; for (let m = 32; m < 45 && hit < 0; m++) { st = tickCrash(st, 0.5, T0 + m * 60_000, o); if (judgeCrash(st, T0 + m * 60_000, o).hit) hit = m; }
  assert.equal(hit, 35, "at that candle's close");
  at = T0 + 5 * 3_600_000; st = tickCrash(st, 0.1, at, o); assert.ok(!judgeCrash(st, at, o).hit, "hours later: an old high is gone");
  assert.deepEqual(withSol({ activeBinId: 10, positions: [{ address: "a", lowerBinId: 11 }, { address: "b", lowerBinId: 10 }, { address: "c", lowerBinId: -5 }] }), ["b", "c"]);
});

// ---- the real keeper. 4 SOL in the pool: 3 under price, 1 (and 1M coin) across it, 2M coin above. The wallet's own 3 SOL + 5M coin.
const Y = (a, b, w = 0.5) => ({ fromOffset: a, toOffset: b, xValueShare: 0, yValueShare: w }), X = (a, b, w = 0.5) => ({ fromOffset: a, toOffset: b, xValueShare: w, yValueShare: 0 });
const base = { baseVersion: 2, baseLegs: [Y(-60, -31, 0.4), Y(-30, -1, 0.6), X(1, 60, 1)] };
const positions = [{ lo: 40, hi: 80, x: 0, y: 3 }, { lo: 81, hi: 120, x: 1e6, y: 1 }, { lo: 121, hi: 160, x: 2e6, y: 0 }];
/** state with a high of 1e-6 and a finished candle at the crash price, on the keeper's clock */
const crashed = (more = {}, ageDays = 1) => () => { const now = Date.now(), s = Math.floor(now / BAR); return { ...base, poolCreatedAt: now - ageDays * DAY, crash: { px: 6e-7, prev: 6e-7, ok: 6e-7, bars: [[s - 3, 1e-6, 1e-6], [s - 2, 1e-6, 1e-6], [s - 1, 6e-7, 6e-7]] }, ...more }; };
const start = { sol: 3, token: 5e6, price: 6e-7, active: 100, positions, state: crashed(), ms: 6000 };
const near = (a, b, d, what) => assert.ok(Math.abs(a - b) <= d, `${what}: ${a}, not ${b}`);
const out = (r, what = "") => {
  near(r.pool.sol, 0, 1e-9, `${what} SOL in the pool\n${r.log}`); near(r.pool.coin, 2e6, 1, `${what} coin above price stays`); assert.equal(r.pool.n, 1, what);
  near(r.w.sol, 7 + 2 * 0.0574, 0.002, `${what} wallet SOL`); near(r.w.token, 6e6, 1, `${what} wallet coin`);
  assert.ok(!r.sent.includes("open"), `${what}: nothing goes back in ${r.sent}\n${r.log}`); assert.ok(!r.state.mid && r.state.crash.fired.said, `${what} settled\n${r.log}`);
  near(r.state.restore.sol, 4.115, 0.01, `${what} the pool's SOL is counted`); near(r.state.restore.coin, 1e6, 6000, `${what} the pool's coin is counted`);
  assert.doesNotMatch(r.log, /Problem:.*(undefined|not a function|not defined|null)/, what);
};

test("the whole way: price holds, then crashes 40%: the SOL comes out, the coin above price stays, and nothing puts it back", async () => {
  const settings = { crashGuard: true, creatorFeesToPool: true, topUpAtSol: 0.05, walletSolReserve: 0.05, sweepMinSol: 0.2, optionalRemorphHours: 0, trigger: 0.9, remorph: { outMinutes: 0, minMinutes: 100000 } };
  const r = await runKeeper({ ...start, price: 1e-6, state: base, settings, waiting: 0, ms: 23000, move: (t, w) => { if (t < 7 * 60_000) return null; if (!w.pos.some((p) => p.y > 0)) w.waiting = 0.5; return { price: 6e-7, active: 100 }; } });
  assert.match(r.log, /Crash guard: price is down 40%/); assert.match(r.log, /Crash guard pulled your SOL at -40%\. It's safe in your wallet: 4\.\d+ SOL\. Nothing was sold/);
  out(r, "end to end"); assert.equal(r.w.waiting, 0.5, "creator fees stay unclaimed");
  assert.equal(r.manage.length, 1); assert.deepEqual(r.sent, ["withdraw", "withdraw"]);
});

test("nothing puts it back: creator fees, idle SOL, funds of a stopped re-morph, the Swarm, sleep, price out of range; the report says so", async () => {
  const settings = { swarm: { enabled: true, generationMinutes: 15 }, creatorFeesToPool: true, topUpAtSol: 0.05, walletSolReserve: 0.05, sweepMinSol: 0.02, optionalRemorphHours: 0, marketMaker: { enabled: true } };
  const r = await runKeeper({ ...start, settings, waiting: 1, state: crashed({ quiet: { on: true, sleep: true }, swarmPending: true }), ms: 9000, move: (t) => (t > 180_000 ? { price: 3e-7, active: 20 } : null) });
  out(r, "everything on"); assert.equal(r.rebalance.length + r.build.length, 0);
});

test("cut off at any point of the pull, or the answer lost: it finishes the pull and still stays out", async () => {
  await Promise.all(["crash", "die", "502", "late", "reject", "failed"].flatMap((how) => [0, 1].map(async (at) => out(await runKeeper({ ...start, send: (k, i) => (i === at ? how : null), ms: 12000 }), `${how} at ${at + 1}`))));
});

test("the fee split still gets its part, once, and it isn't counted as the pool's", async () => {
  const fees = positions.map((p, i) => ({ ...p, fy: i === 0 ? 0.4 : 0 })), settings = { feeSplit: { pool: 0.5, owner: 0.4, treasury: 0.1, treasuryWallet: "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX" } };
  await Promise.all([() => null, (k, i) => (i === 0 ? "crash" : null)].map(async (send) => {
    const r = await runKeeper({ ...start, positions: fees, settings, send, ms: 9000 });
    near(r.state.split.owedSol, 0.04, 1e-6, r.log); near(r.state.split.toOwner, 0.16, 1e-6, "owner"); near(r.state.restore.sol, 4.315, 0.01, "the pool's part");
    assert.match(r.log, /treasury share not sent yet/, "it tries to send it (this mock can't build it)");
  }));
});

test("the 2% pool's SOL comes out too, its coin stays", async () => {
  const r = await runKeeper({ ...start, bp: [{ lo: 0, hi: 40, x: 0, y: 2 }, { lo: 161, hi: 200, x: 3e6, y: 0 }], settings: ({ bp }) => ({ backstopPool: { enabled: true, pool: bp } }), state: (at) => ({ ...crashed()(), bpMigrated: true, bpPool: at.bp, bpCenter: 100 }), ms: 9000 });
  near(r.bp.sol, 0, 1e-9, r.log); near(r.bp.coin, 3e6, 1, "bp coin"); near(r.pool.sol, 0, 1e-9, "main"); near(r.w.sol, 9.172, 0.01, "wallet"); near(r.state.restore.sol, 6.17, 0.02, "counted");
});

test("SOL-only wall: the bought coin above price stays in the wall's count, what came out is the wallet's, nothing twice", async () => {
  // 6.7 SOL opened as the wall; since then it bought 3M coin for 2.7 SOL
  const now = Date.now(), solBelow = { coin: 0, cost: 0, snap: { sol: 6.7, coin: 0, ledger: 0, price: 1e-6 }, parked: 0, wal: 0, at: now };
  const settings = { policy: { mode: "coin", solBelow: true, reoffer: true } };
  for (const send of [() => null, (k, i) => (i === 0 ? "crash" : null)]) {
    const r = await runKeeper({ ...start, price: 6e-7, settings, send, state: crashed({ solBelow, sbWall: { bin: 160, price: 1e-6 } }), ms: 9000 }), L = r.state.solBelow;
    near(r.pool.sol, 0, 1e-9, r.log); near(r.w.sol, 7.115, 0.002, "wallet");
    if (send()) continue; // (cut off partway: the ledger is stale and its split unproven, as after any stopped re-morph)
    near(L.coin, 3e6, 1, `all bought coin counted\n${r.log}`); near(L.snap.ledger, 2e6, 1, "in the pool"); near(L.parked, 0, 1, "parked"); assert.equal(L.snap.stale, true, "nothing is offered from it"); near(r.state.restore.sol, 4.115, 0.01, "SOL counted"); near(r.state.restore.coin, 0, 1, "coin is the ledger's");
  }
});

test("readings that are behind: an empty one never passes for \"it's out\", and a new one has to show the crash too", async () => {
  const none = { summary: null, positions: [] }; let n = 0, b = 0;
  // the first fresh reading is the one it fires on, the second (the withdraw's) comes back empty; so does the 2% pool's first
  const r = await runKeeper({ ...start, bp: [{ lo: 0, hi: 40, x: 0, y: 2 }], settings: ({ bp }) => ({ backstopPool: { enabled: true, pool: bp } }), state: (at) => ({ ...crashed()(), bpMigrated: true, bpPool: at.bp, bpCenter: 100 }), ms: 14000,
    see: (a, { fresh, bp }) => (fresh && (bp ? ++b === 1 : ++n === 2) ? { ...a, ...none } : a) });
  near(r.pool.sol, 0, 1e-9, r.log); near(r.bp.sol, 0, 1e-9, r.log); near(r.w.sol, 9.172, 0.01, "all of it in the wallet"); assert.ok(r.state.crash.fired.said);
  const q = await runKeeper({ ...start, settings: { remorph: { outMinutes: 0, minMinutes: 100000 }, trigger: 0.9 }, see: (a, { fresh }) => (fresh ? { ...a, price: 1e-6 } : a) });
  assert.equal(q.manage.length, 0, "the old reading was wrong"); assert.ok(!q.state.crash.fired);
});

test("a withdraw that keeps failing isn't sent again every round, and the report never says it's out before it is", async () => {
  const r = await runKeeper({ ...start, settings: { swarm: { enabled: true } }, send: () => "failed", ms: 12000 });
  assert.ok(r.manage.length >= 2 && r.manage.length <= 4, `${r.manage.length} tries in 12 minutes\n${r.log}`);
  assert.ok(!r.reports.some((x) => x.crash?.out)); near(r.pool.sol, 4, 1e-9, "still in the pool");
});

test("a put-back that stopped with an open that landed after all: the crash guard counts that money once", async () => {
  // 4 SOL went back in as 3 + 1; the second open's answer was lost, so the note still says 1 SOL waits
  const state = (at) => { const s = crashed()(), now = Date.now(); return { ...s, legs: base.baseLegs, sol: 4, coin: 3e6, restore: { sol: 1, coin: 0, landed: 1, plan: [{ sol: 3, coin: 0 }, { sol: 1, coin: 0 }], put: { sol: 4, coin: 0 }, wallet: { sol: 7, token: 5e6 }, at: now } }; };
  const r = await runKeeper({ ...start, state, ms: 9000 });
  near(r.pool.sol, 0, 1e-9, r.log); near(r.state.restore.sol, 4.115, 0.02, `once\n${r.log}`);
});

test("going back in: only when the owner says so, with the pool's money and not the wallet's own", async () => {
  const f = { at: Date.now(), said: Date.now(), dropPct: 40, key: null, main: [], bp: null, gone: [] }, state = { ...base, crash: { fired: f, bars: [] }, legs: base.baseLegs, sol: 4, coin: 3e6, restore: { sol: 4, coin: 1e6 } };
  const left = [positions[2]], w = { ...start, sol: 7, token: 6e6, positions: left, state };
  let r = await runKeeper(w); assert.equal(r.sent.length, 0, `a restart stays out\n${r.log}`);
  r = await runKeeper({ ...w, settings: { crashBackIn: 1 }, ms: 8000 }); near(r.pool.sol, 4, 0.05, r.log); near(r.pool.coin, 3e6, 2e4, "coin"); assert.ok(!r.state.crash?.fired && !r.state.restore);
  r = await runKeeper({ ...w, positions: [], state: { ...state, sol: 9 }, settings: { crashGuard: false }, ms: 8000 }); near(r.pool.sol, 4, 0.05, `an empty pool\n${r.log}`);
  r = await runKeeper({ ...w, state: { ...state, crash: { fired: { ...f, key: "1" } } }, settings: { crashBackIn: 1 } }); assert.equal(r.sent.length, 0, "a number already used does nothing");
});

test("off for older coins (Morph's own), an unknown age, crashGuard false; a pool that lists SOL first is left alone", async () => {
  const none = async (o, re) => { const r = await runKeeper({ ...start, ms: 4000, settings: { remorph: { outMinutes: 0, minMinutes: 100000 }, trigger: 0.9 }, ...o }); assert.equal(r.manage.length, 0, r.log); assert.ok(!r.state.crash?.fired); if (re) assert.match(r.log, re); return r; };
  const r = await none({ state: crashed({}, 3.1) }); assert.ok(!r.state.crash, "nothing kept for an older coin"); assert.doesNotMatch(r.log, /Crash guard: (price|off for now)/);
  await none({ state: () => ({ ...crashed()(), poolCreatedAt: undefined }) }, /this coin's age can't be read yet/);
  await none({ state: () => ({ ...crashed()(), coinBornAt: Date.now() - 9 * DAY }) }); // a new pool of an old coin
  await none({ settings: { crashGuard: false } }, /Crash guard: off/);
  await none({ solFirst: true }, /lists SOL first/);
});

test("a stopped re-morph's money waiting for an empty pool doesn't go in during a crash", async () => {
  const r = await runKeeper({ ...start, sol: 7, positions: [], state: crashed({ legs: base.baseLegs, sol: 4, coin: 0 }), ms: 4000 });
  assert.equal(r.sent.length, 0, r.log); assert.match(r.log, /doesn't go back into the pool yet/); assert.ok(!r.state.crash.fired);
});

test("hosted: the default is on; the pages say the SOL is out", async () => {
  const s = hostedKeeperSettings({ keeper: "k", owner: "o", pool: "p", coin: "c", settings: { mix: "sol" } }, { site: "s", dir: "/d" });
  assert.equal(crashOpts(s).mode, "auto");
  const rec = { pool: "p", keeper: "k", mintX: "c", mintY: "So11111111111111111111111111111111111111112", status: "running", updatedAt: 1000, note: "Running." }, rep = { at: 2000, crash: { out: true, dropPct: 34, at: 1500 } };
  const funds = (r) => keeperFunds(rec, async (u) => ({ ok: true, json: async () => (u.startsWith("/api/balance") ? { sol: 4, token: 0 } : u.startsWith("/api/swarm") ? r : { positions: [] }) }));
  const v = statusView(rec, null, null, 3000, await funds(rep));
  assert.equal(v.label, "Crash guard: SOL is out"); assert.ok(v.crash && !v.ok && v.canWithdraw); assert.match(v.lastAction, /at -34%\. It's safe in your keeper wallet/);
  assert.ok(!statusView(rec, null, null, 3000, await funds({ ...rep, at: 900 })).crash, "a report from before the last start");
});
