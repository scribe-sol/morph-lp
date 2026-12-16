// Morph Hook keeper (keeper-evm/hook.mjs, hookfee.mjs, guard.mjs hook mode): offline tests.
import test from "node:test";
import assert from "node:assert/strict";
import { Interface, Wallet, AbiCoder, ZeroAddress, toBeHex, getAddress } from "ethers";
import { hookRanges, checkKeeperRanges, WAIT_ERRORS, bandTicks, bandPctOf, hookErrorName, ANCHOR_ALERT, BUDGET_ALERT, HOOK_RULES, edgesOf, toBps, poolIdOf, poolKeyOf, decodeSlot0, sqrtBand, feeGrowthInside, feesSince, sidesOf, truthCard, reshapeReason, buildReshape, buildSetFee, hookKeeper, HOOK_ABI, priceOf, DYNAMIC_FEE_FLAG } from "../keeper-evm/hook.mjs";
import { decideFee, volatility, targetFee, addSample, feeOpts, feePct } from "../keeper-evm/hookfee.mjs";
import { checkTx, checkHookTx, HOOK_SELECTORS, NPM_ABI } from "../keeper-evm/guard.mjs";
import { initialGenome } from "../keeper-src/swarm.mjs";

const rnd = () => Wallet.createRandom().address;
const coin = "0x" + "c".repeat(40), hook = getAddress("0x" + "0".repeat(36) + "2080"); // low bits: afterInitialize + beforeSwap
const key = { currency0: ZeroAddress, currency1: getAddress(coin), fee: DYNAMIC_FEE_FLAG, tickSpacing: 60, hooks: hook };

// ---------- ranges ----------
const sumW = (rs) => rs.reduce((t, r) => t + r.weightBps, 0);
const aligned = (rs, ts) => rs.every((r) => r.tickLower % ts === 0 && r.tickUpper % ts === 0 && r.tickLower < r.tickUpper);

test("near the reference: ≤ 8 aligned ranges, weights 10000, one narrow straddle holds price and ref, no gaps", () => {
  for (const ts of [1, 10, 60, 200]) for (const tick of [0, 12345, -54321, -1, 199]) {
    const { ranges, half, near } = hookRanges(initialGenome(), { tick, tickSpacing: ts });
    assert.equal(near, true);
    assert.ok(ranges.length > 0 && ranges.length <= 8, `count ${ranges.length}`);
    assert.ok(aligned(ranges, ts), `aligned at ts ${ts}`);
    assert.equal(sumW(ranges), 10000);
    const on = ranges.filter((r) => r.tickLower <= tick && tick < r.tickUpper);
    assert.equal(on.length, 1); assert.equal(on[0].agent, "scalper"); assert.ok(on[0].tickUpper - on[0].tickLower <= 8 * ts, "straddle ≤ 8 spacings");
    for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i].tickLower, ranges[i - 1].tickUpper, "contiguous: no gap anywhere");
    assert.ok(half > 0 && half <= 20000);
    assert.equal(checkKeeperRanges(ranges, tick, tick, ts), null);
    // each currency splits about by the agents' weights (the straddle may be raised a little for the core rule)
    const above = ranges.filter((r) => r.tickUpper > tick), w = {};
    for (const r of above) w[r.agent] = (w[r.agent] || 0) + r.weightBps;
    const t = above.reduce((a, r) => a + r.weightBps, 0);
    assert.ok(Math.abs(w.scalper / t - 0.4) < 0.03 && Math.abs(w.flank / t - 0.35) < 0.03 && Math.abs(w.backstop / t - 0.25) < 0.03, JSON.stringify(w));
  }
});

test("away from the reference: bids end exactly at the hook's bid edge, asks start exactly at its ask edge, nothing on the price", () => {
  for (const ts of [1, 10, 60, 200]) for (const d of [-300, -37, -6, 6, 120, 300]) for (const sides of [{}, { have0: false }, { have1: false }]) {
    const ref = 5000, tick = ref + d, sh = hookRanges(initialGenome(), { tick, ref, near: false, tickSpacing: ts, ...sides }), e = edgesOf(tick, ref, ts);
    assert.equal(sh.near, false); assert.ok(sh.ranges.length <= 8); assert.equal(sumW(sh.ranges), 10000); assert.ok(aligned(sh.ranges, ts));
    assert.ok(!sh.ranges.some((r) => r.tickLower <= tick && tick < r.tickUpper), "nothing holds the price");
    assert.ok(sh.ranges.some((r) => r.tickUpper === e.bidEdge) && sh.ranges.some((r) => r.tickLower === e.askEdge), "both edges, even one-sided");
    assert.ok(sh.ranges.every((r) => r.tickUpper <= e.bidEdge || r.tickLower >= e.askEdge));
    assert.ok(sh.ranges.filter((r) => r.tickUpper === e.bidEdge || r.tickLower === e.askEdge).every((r) => r.tickUpper - r.tickLower <= 8 * ts), "dense edge ranges");
    assert.equal(checkKeeperRanges(sh.ranges, tick, ref, ts, { d: 5 }), null);
  }
  assert.deepEqual(edgesOf(150, 100, 60), { bidEdge: 60, askEdge: 180 });
  assert.deepEqual(edgesOf(120, 200, 60), { bidEdge: 120, askEdge: 240 }, "an aligned price: the ask starts above it");
});

test("one-sided vaults: the Swarm sits on the funded side (near: plus the straddle)", () => {
  for (const tick of [0, 61, -61, 120, 777]) {
    const below = hookRanges(initialGenome(), { tick, tickSpacing: 60, have0: false, have1: true }).ranges;
    assert.equal(sumW(below), 10000); assert.ok(aligned(below, 60));
    assert.ok(below.every((r) => r.tickUpper <= tick || (r.tickLower <= tick && tick < r.tickUpper)), "bids + the straddle");
    assert.ok(below.filter((r) => r.tickUpper <= tick).length === 3);
    assert.equal(checkKeeperRanges(below, tick, tick, 60), null);
    const above = hookRanges(initialGenome(), { tick, tickSpacing: 60, have0: true, have1: false }).ranges;
    assert.ok(above.filter((r) => r.tickLower > tick).length === 3 && above.every((r) => r.tickLower > tick || r.tickLower <= tick));
    assert.equal(checkKeeperRanges(above, tick, tick, 60), null);
  }
  assert.deepEqual(hookRanges(initialGenome(), { tick: 0, tickSpacing: 60, have0: false, have1: false }).ranges, []);
});

test("ranges stay within the hook's max tick distance and the pool's usable ticks; widen makes them wider", () => {
  const g = initialGenome(); g.widths = { scalper: 40, flank: 60, backstop: 60 };
  for (const tick of [0, 887000, -887000]) {
    const { ranges } = hookRanges(g, { tick, tickSpacing: 60, widen: 2, maxDistance: 5000 });
    assert.ok(ranges.length >= 1 && ranges.length <= 8);
    assert.equal(sumW(ranges), 10000);
    for (const r of ranges) { assert.ok(r.tickLower >= tick - 5000 && r.tickUpper <= tick + 5000); assert.ok(r.tickLower >= -887272 && r.tickUpper <= 887272); }
  }
  const a = hookRanges(initialGenome(), { tick: 0, tickSpacing: 60 }).half, b = hookRanges(initialGenome(), { tick: 0, tickSpacing: 60, widen: 1.5 }).half;
  assert.ok(b > a);
});

test("ranges keep a margin of one price band + one tick spacing inside the hook's max distance", () => {
  const g = initialGenome(); g.widths = { scalper: 40, flank: 60, backstop: 60 }; // wide enough to hit the limit
  for (const bandPct of [0.5, 0.99]) for (const ts of [1, 60, 200]) for (const tick of [0, 1234, -98765]) {
    const { ranges } = hookRanges(g, { tick, tickSpacing: ts, widen: 2, maxDistance: 20000, bandPct });
    const m = 20000 - bandTicks(bandPct) - ts;
    assert.ok(ranges.some((r) => r.tickLower <= tick - m + ts || r.tickUpper >= tick + m - ts), "the limit is reached");
    // still valid if price moves a whole band either way before the tx lands
    for (const moved of [tick - bandTicks(bandPct), tick + bandTicks(bandPct)])
      for (const r of ranges) assert.ok(r.tickLower >= moved - 20000 && r.tickUpper <= moved + 20000, `edge range at ${moved}`);
  }
  assert.equal(bandTicks(0.5), 100);
});

test("sweep: shapes pass the hook's keeper rules in both regimes, across spacings, fee floors and sides", () => {
  const g = initialGenome(), thin = initialGenome(); thin.weights = { scalper: 0.1, flank: 0.45, backstop: 0.45 };
  let checked = 0;
  for (const genome of [g, thin]) for (const nd of [1, 5, 30, 200, 500]) for (const ts of [1, 10, 60, 200]) for (const ref of [0, 138600, -5000]) for (const dv of [-450, -200, -61, -6, -5, -1, 0, 1, 5, 6, 59, 120, 200, 450]) for (const sides of [{}, { have0: false }, { have1: false }]) {
    const tick = ref + dv, near = Math.abs(dv) <= nd, sh = hookRanges(genome, { tick, ref, near, tickSpacing: ts, ...sides });
    const bad = checkKeeperRanges(sh.ranges, tick, ref, ts, { d: nd });
    // near with price and ref more than 7 spacings apart, no straddle can be ≤ 8 spacings: the keeper waits then
    const wide = Math.floor(Math.max(tick, ref) / ts) - Math.floor(Math.min(tick, ref) / ts) + 1 > 8;
    if (!(near && wide)) { assert.equal(bad, null, `d ${nd} ts ${ts} ref ${ref} tick ${tick} ${JSON.stringify(sides)}: ${JSON.stringify(bad)}`); checked++; }
    else assert.equal(bad?.error, "CoreTooThin");
  }
  assert.ok(checked > 4000, `${checked}`);
});

test("local keeper-rule check matches the hook", () => {
  const R = (a, b, w = 10000) => ({ tickLower: a, tickUpper: b, weightBps: w });
  assert.equal(checkKeeperRanges([R(-120, 120)], 0, 0, 60), null);
  assert.equal(checkKeeperRanges([R(-120, 120)], 301, 300, 60, { anchor: { tick: 0, maxDrift: 300 } }).error, "AnchorDrift");
  assert.equal(checkKeeperRanges([R(-120, 120)], 10, 0, 60).error, "SideRule", "holds the price while away from ref (d 5)");
  assert.equal(checkKeeperRanges([R(-120, 120)], 10, 0, 60, { d: 20 }), null, "near with d 20");
  assert.equal(checkKeeperRanges([R(60, 600)], 100, 0, 60, { d: 200 }).error, "SideRule", "holds price but not ref");
  // gap-free: bids may end at min(tick, ref), asks start at max(tick + 1, ref)
  assert.equal(checkKeeperRanges([R(-60, 60, 5000), R(-600, -60, 2500), R(60, 600, 2500)], 0, 0, 60), null);
  assert.equal(checkKeeperRanges([R(-60, 60, 5000), R(-600, 0, 5000)], 30, 0, 60).error, "SideRule", "a bid can't end above ref");
  assert.equal(checkKeeperRanges([R(-60, 60, 1000), R(-1200, -60, 9000)], 0, 0, 60).error, "CoreTooThin");
  assert.equal(checkKeeperRanges([R(-600, 600, 3000), R(-1200, -600, 7000)], 0, 0, 60).error, "CoreTooThin", "a straddle wider than 8 spacings isn't core");
  assert.equal(checkKeeperRanges([R(-1200, -60, 5000), R(-1200, 0, 0 || 1), R(600, 1200, 4999)], 60, 0, 60).error, "EdgeGap", "away: the ask must start right at the edge");
  assert.equal(checkKeeperRanges([R(-480, 0, 5000), R(120, 600, 5000)], 60, 0, 60), null, "away: both edges");
  assert.equal(checkKeeperRanges([R(-600, 0, 5000), R(120, 600, 5000)], 60, 0, 60).error, "EdgeGap", "an edge range wider than 8 spacings doesn't count");
  assert.equal(checkKeeperRanges([R(-480, 0, 400), R(-1200, -480, 4600), R(120, 600, 5000)], 60, 0, 60).error, "EdgeGap", "away: the edge bid needs 10% of its currency");
  assert.equal(checkKeeperRanges([R(-480, 0, 4000), R(-20040, -480, 1000), R(120, 600, 5000)], 60, 0, 60).error, "BadRanges", "distance is from ref too");
  assert.ok(["KeeperTooSoon", "AnchorDrift", "EdgeGap", "SideRule", "CoreTooThin", "PriceOutOfBand", "TickLiquidityOverflow"].every((e) => WAIT_ERRORS.has(e)) && !WAIT_ERRORS.has("BadRanges"));
});

test("toBps always adds to exactly 10000", () => {
  for (const ws of [[1, 1, 1], [0.4, 0.35, 0.35, 0.25, 0.25], [0.333, 0.333, 0.334], [7, 0, 3]]) assert.equal(toBps(ws).reduce((t, x) => t + x, 0), 10000);
});

test("side detection treats a dust side as empty", () => {
  assert.deepEqual(sidesOf(10, 0.01), { have0: true, have1: false });
  assert.deepEqual(sidesOf(5, 5), { have0: true, have1: true });
  assert.deepEqual(sidesOf(0, 0), { have0: false, have1: false });
});

// ---------- chain encodings ----------
test("slot0 decoding, pool id, sqrt band, settings key", () => {
  const sqrt = 79228162514264337593543950336n, tick = -12345, word = (BigInt(3000) << 208n) | (BigInt.asUintN(24, BigInt(tick)) << 160n) | sqrt;
  const d = decodeSlot0(toBeHex(word, 32));
  assert.equal(d.sqrtPriceX96, sqrt); assert.equal(d.tick, tick); assert.equal(d.lpFee, 3000);
  assert.equal(poolIdOf(key), poolIdOf({ ...key })); assert.notEqual(poolIdOf(key), poolIdOf({ ...key, tickSpacing: 200 }));
  assert.equal(poolIdOf(key).length, 66);
  const b = sqrtBand(sqrt, 0.5);
  assert.equal(b.min, (sqrt * 9950n) / 10000n); assert.equal(b.max, (sqrt * 10050n) / 10000n);
  assert.equal(Math.round(priceOf(sqrt).human * 1e9), 1e9);
  // the widest band the settings allow still passes the guard (priceBandPct is kept ≤ 0.99)
  for (const pct of [0.99, 1, 5]) {
    assert.equal(bandPctOf(pct), 0.99);
    const tx = buildReshape(hook, key, hookRanges(initialGenome(), { tick: 0, tickSpacing: 60 }).ranges, sqrtBand(sqrt, pct), 8453);
    assert.equal(checkHookTx(tx, { mode: "hook", hook, key, chainId: 8453 }).ok, true, `band ${pct}`);
  }
  assert.deepEqual(poolKeyOf({ hook, pool: { currency0: ZeroAddress, currency1: coin, fee: 8388608, tickSpacing: 60, hooks: hook } }), key);
  assert.throws(() => poolKeyOf({ hook, pool: { currency0: ZeroAddress, currency1: coin, fee: 3000, tickSpacing: 60, hooks: hook } }), /dynamic-fee/);
  assert.throws(() => poolKeyOf({ hook, pool: { currency0: ZeroAddress, currency1: coin, fee: 8388608, tickSpacing: 60, hooks: rnd() } }), /same address/);
  assert.throws(() => poolKeyOf({ hook, pool: { currency0: coin, currency1: ZeroAddress, fee: 8388608, tickSpacing: 60, hooks: hook } }), /sort/);
});

test("fee growth inside and fees since a snapshot (mod 2^256)", () => {
  const Q = 1n << 128n, U = (1n << 256n) - 1n;
  assert.deepEqual(feeGrowthInside(5, 0, 10, [100n, 200n], [10n, 20n], [5n, 5n]), [85n, 175n]);
  assert.deepEqual(feeGrowthInside(-1, 0, 10, [100n, 200n], [10n, 20n], [5n, 5n]), [5n, 15n]);
  assert.deepEqual(feeGrowthInside(10, 0, 10, [100n, 200n], [10n, 20n], [5n, 5n]), [U - 4n, U - 14n]);
  assert.deepEqual(feesSince(1000n, [3n * Q, 0n], [Q, U]), [2000n, 0n]); // wrap-around counts as 1 unit of growth → 0 after >>128
});

test("truth card: value now vs holding deposits", () => {
  const e = 10n ** 18n;
  const c = truthCard({ native: 0, price: 1000, dec0: 18, dec1: 18, amounts: [0n, 0n], unclaimed: [0n, 0n],
    vault: { idle0: 2n * e, idle1: 1000n * e, deposited0: 1n * e, deposited1: 2000n * e, feesEarned0: e / 10n, feesEarned1: 0n } });
  assert.equal(c.valueNow, 3); assert.equal(c.holdValue, 3); assert.equal(c.vsHold, 0); assert.equal(c.feesEarned, 0.1);
});

// ---------- dynamic fee ----------
const MIN = 60_000;
function series(movePct, n, t0 = 1_700_000_000_000) {
  let s = [], p = 1; for (let i = 0; i < n; i++) { p *= i % 2 ? 1 + movePct / 100 : 1 / (1 + movePct / 100); s = addSample(s, t0 + i * 5 * MIN, p); }
  return { s, now: t0 + (n - 1) * 5 * MIN + 1000 };
}
const V = { fee: 2500, minFee: 500, maxFee: 20000, lastFeeChange: 0 };

test("fee: learns first, then calm lowers it and volatile raises it, inside bounds", () => {
  const few = series(1, 3); assert.equal(decideFee(few.s, V, few.now).fee, null);
  assert.match(decideFee(few.s, V, few.now).why, /learning/);
  const calm = series(0.2, 13), d = decideFee(calm.s, V, calm.now);
  assert.ok(d.fee < 2500 && d.fee >= 1250, `calm ${d.fee}`); assert.equal(d.mood, "calm"); assert.match(d.why, /Lowering/);
  const wild = series(5, 13), u = decideFee(wild.s, V, wild.now);
  assert.equal(u.fee, 5000, "at most double per step"); assert.match(u.why, /at most double/);
  assert.equal(targetFee(0.5, V), 20000, "never above maxFee"); const lo = targetFee(0.00001, V); assert.ok(lo >= 500 && lo <= 630, `floor ${lo}`);
  const wilder = series(20, 13); assert.equal(decideFee(wilder.s, { ...V, fee: 20000 }, wilder.now).fee, null, "already at the cap: no change");
});

test("fee: never below the hook's 0.01% floor, even with a lower minFee", () => {
  const calm = series(0.01, 13), o = feeOpts({ dynamicFee: { baseFee: 200 } }); // calm target 50 pips, under the floor
  assert.equal(targetFee(0, { minFee: 10, maxFee: 20000 }, o), 100);
  assert.equal(decideFee(calm.s, { fee: 400, minFee: 10, maxFee: 20000, lastFeeChange: 0 }, calm.now, o).fee, 200, "halving step");
  assert.equal(decideFee(calm.s, { fee: 120, minFee: 10, maxFee: 20000, lastFeeChange: 0 }, calm.now, o).fee, 100, "stops at the floor");
  assert.equal(decideFee(calm.s, { fee: 100, minFee: 10, maxFee: 20000, lastFeeChange: 0 }, calm.now, o).fee, null);
});

test("fee: halving limit, 10% threshold, 5-minute spacing, owner bounds, off switch", () => {
  const calm = series(0.05, 13);
  assert.equal(decideFee(calm.s, { ...V, fee: 8000 }, calm.now).fee, 4000, "at most half per step");
  const normal = series(1, 13);
  assert.equal(decideFee(normal.s, { ...V, fee: 2400 }, normal.now).fee, null, "under 10% away: no change");
  const wild = series(5, 13);
  const soon = decideFee(wild.s, { ...V, lastFeeChange: Math.floor(wild.now / 1000) - 120 }, wild.now);
  assert.equal(soon.fee, null); assert.match(soon.why, /min ago/);
  assert.equal(decideFee(normal.s, { ...V, fee: 30000, maxFee: 10000 }, normal.now).fee <= 10000, true, "back inside new bounds");
  assert.equal(decideFee(wild.s, V, wild.now, feeOpts({ dynamicFee: { enabled: false } })).fee, null);
  assert.equal(feePct(2500), "0.25%"); assert.equal(volatility([], 0), null);
});

// ---------- guard ----------
const ranges = hookRanges(initialGenome(), { tick: 0, tickSpacing: 60 }).ranges;
const band = sqrtBand(79228162514264337593543950336n);
const ctx = { mode: "hook", hook, key, chainId: 8453 };
const H = new Interface(HOOK_ABI);
const KEYT = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const other = new Interface([`function deposit(${KEYT},uint256,uint256) payable`, `function withdraw(${KEYT},address)`, `function configure(${KEYT},address,uint24,uint24)`, `function transferOwnership(${KEYT},address)`,
  `function exit(${KEYT})`, `function claim(${KEYT},address,address)`, `function acceptOwnership(${KEYT})`, "function setAllowedInitializer(address,bool)", "function openBeta()", `function unpause(${KEYT})`]);

test("guard (hook mode): only reshape/setFee to the hook, no value, right chain, right pool", () => {
  const ok = buildReshape(hook, key, ranges, band, 8453), fee = buildSetFee(hook, key, 3000, 8453);
  assert.deepEqual(checkTx(ok, ctx), { ok: true, kind: "reshape" });
  assert.deepEqual(checkHookTx(fee, ctx), { ok: true, kind: "setFee" });
  assert.equal(HOOK_SELECTORS.reshape, H.getFunction("reshape").selector);
  const bad = [
    ["other address", { ...ok, to: rnd() }],
    ["value", { ...ok, value: 1n }],
    ["wrong chain", { ...ok, chainId: 56 }],
    ["no chain", { ...ok, chainId: undefined }],
    ["deposit", { ...ok, data: other.encodeFunctionData("deposit", [key, 1, 1]) }],
    ["withdraw", { ...ok, data: other.encodeFunctionData("withdraw", [key, rnd()]) }],
    ["configure", { ...ok, data: other.encodeFunctionData("configure", [key, rnd(), 100, 50000]) }],
    ["transferOwnership", { ...ok, data: other.encodeFunctionData("transferOwnership", [key, rnd()]) }],
    ["exit", { ...ok, data: other.encodeFunctionData("exit", [key]) }],
    ["claim", { ...ok, data: other.encodeFunctionData("claim", [key, ZeroAddress, rnd()]) }],
    ["acceptOwnership", { ...ok, data: other.encodeFunctionData("acceptOwnership", [key]) }],
    ["setAllowedInitializer", { ...ok, data: other.encodeFunctionData("setAllowedInitializer", [rnd(), true]) }],
    ["openBeta", { ...ok, data: other.encodeFunctionData("openBeta", []) }],
    ["unpause", { ...ok, data: other.encodeFunctionData("unpause", [key]) }],
    ["other pool", buildReshape(hook, { ...key, currency1: getAddress("0x" + "d".repeat(40)) }, ranges, band, 8453)],
    ["setFee other pool", buildSetFee(hook, { ...key, tickSpacing: 200 }, 3000, 8453)],
    ["weights", buildReshape(hook, key, ranges.map((r, i) => ({ ...r, weightBps: i ? r.weightBps : r.weightBps + 1 })), band, 8453)],
    ["9 ranges", buildReshape(hook, key, Array.from({ length: 9 }, (_, i) => ({ tickLower: i * 60, tickUpper: i * 60 + 60, weightBps: i ? 1111 : 1112 })), band, 8453)],
    ["unaligned", buildReshape(hook, key, [{ tickLower: -30, tickUpper: 60, weightBps: 10000 }], band, 8453)],
    ["wide band", buildReshape(hook, key, ranges, { min: band.min / 2n, max: band.max }, 8453)],
    ["no band", buildReshape(hook, key, ranges, { min: 0n, max: band.max }, 8453)],
    ["trailing bytes", { ...ok, data: ok.data + "00" }],
    ["v3 mint", { ...ok, data: new Interface(NPM_ABI).encodeFunctionData("refundETH", []) }],
  ];
  for (const [n, tx] of bad) assert.equal(checkTx(tx, ctx).ok, false, n);
  // without hook mode, hook calls are refused by the v3 guard (it only knows the position manager)
  assert.equal(checkTx(ok, { me: rnd(), npm: rnd(), coin: rnd(), weth: rnd(), maxValue: 0n, maxApprove: 0n }).ok, false);
});

// ---------- cost gate wiring ----------
test("reshape reasons", () => {
  const R = [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }];
  assert.equal(reshapeReason({ liquidity: [], ranges: [], idleValue: 1, lastReshape: 0, tick: 0 }).reason, "first-deploy");
  assert.equal(reshapeReason({ liquidity: [0n], ranges: R, idleValue: 1, lastReshape: 5, tick: 0 }).reason, "redeploy");
  assert.equal(reshapeReason({ liquidity: [], ranges: [], idleValue: 0, lastReshape: 0, tick: 0 }), null);
  assert.equal(reshapeReason({ liquidity: [1n], ranges: R, idleValue: 0, tick: 700 }).reason, "out-of-range");
  assert.equal(reshapeReason({ liquidity: [1n], ranges: R, idleValue: 0, tick: 400, anchor: 0, half: 600 }).reason, "drift");
  assert.equal(reshapeReason({ liquidity: [1n], ranges: R, idleValue: 0, tick: 100, anchor: 0, half: 600 }), null);
  assert.equal(reshapeReason({ liquidity: [1n], ranges: R, idleValue: 0, tick: 100, anchor: 0, half: 600, swarmPending: true }).reason, "optional");
});

// A fake chain: answers the hook's views and PoolManager extsload, and applies reshape / setFee like the hook would.
function fakeChain({ tick = 0, chainId = 31337 } = {}) {
  const coder = AbiCoder.defaultAbiCoder();
  const pm = getAddress("0x" + "9".repeat(40));
  const st = { tick, ref: { tick, block: 1 }, time: 1_700_000_000, fee: 2500, minFee: 500, maxFee: 20000, idle0: 10n ** 18n, idle1: 10n ** 18n, dep0: 10n ** 18n, dep1: 10n ** 18n,
    fe0: 0n, fe1: 0n, last: 0, lastFee: 0, ranges: [], liq: [], growth: 0n, keeper: null, owner: rnd(), sent: [], gasUsed: 400_000n };
  const sqrtOf = (t) => BigInt(Math.floor(Math.sqrt(1.0001 ** t) * 2 ** 96));
  const pmI = new Interface(["function extsload(bytes32[] slots) view returns (bytes32[])"]);
  const erc = new Interface(["function decimals() view returns (uint8)", "function symbol() view returns (string)"]);
  const provider = {
    async call(tx) {
      const to = getAddress(tx.to), sel = tx.data.slice(0, 10);
      if (to === hook) {
        const d = H.parseTransaction({ data: tx.data });
        if (d.name === "poolManager") return H.encodeFunctionResult("poolManager", [pm]);
        if (d.name === "vaultOf") return H.encodeFunctionResult("vaultOf", [st.owner, st.keeper, st.fee, st.minFee, st.maxFee, 0, false, st.idle0, st.idle1, st.dep0, st.dep1, st.fe0, st.fe1, st.last, st.lastFee]);
        if (d.name === "rangesOf") return H.encodeFunctionResult("rangesOf", [st.ranges, st.liq]);
        if (d.name === "positionAmounts") return H.encodeFunctionResult("positionAmounts", [0n, 0n]);
        if (d.name === "referenceOf" && st.ref) return H.encodeFunctionResult("referenceOf", [st.ref.tick, st.ref.block, st.time]);
        if (d.name === "anchorOf" && st.anchor) return H.encodeFunctionResult("anchorOf", [st.anchor.tick, st.anchor.maxDrift, st.anchor.used || 0, 2 * st.anchor.maxDrift]);
        if (d.name === "keeperBounds" && st.ref && st.bounds) {
          const dd = Math.max(1, Math.floor(st.minFee / 100)), e = edgesOf(st.tick, st.ref.tick, key.tickSpacing), cov = st.ranges.some((r, i) => st.liq[i] > 0n && r.tickLower <= st.tick && st.tick < r.tickUpper);
          return H.encodeFunctionResult("keeperBounds", [st.ref.tick, st.tick, dd, Math.abs(st.tick - st.ref.tick) <= dd, e.bidEdge, e.askEdge, cov]);
        }
        if (d.name === "claimsOf" && st.claims) return H.encodeFunctionResult("claimsOf", st.claims);
      }
      if (to === pm && sel === pmI.getFunction("extsload").selector) {
        const [slots] = pmI.decodeFunctionData("extsload", tx.data);
        const w = slots.map((_, i) => (i === 0 && slots.length === 1 ? toBeHex((BigInt.asUintN(24, BigInt(st.tick)) << 160n) | sqrtOf(st.tick), 32) : i < 2 ? toBeHex(st.growth, 32) : toBeHex(0, 32)));
        return pmI.encodeFunctionResult("extsload", [w]);
      }
      if (to === getAddress(coin)) return sel === erc.getFunction("decimals").selector ? erc.encodeFunctionResult("decimals", [18]) : erc.encodeFunctionResult("symbol", ["COIN"]);
      throw new Error("unexpected call " + to + " " + sel);
    },
    async getBlock() { return { timestamp: st.time }; },
    async estimateGas(tx) {
      if (st.estErr && tx.data?.startsWith(H.getFunction("reshape").selector)) { const e = new Error("execution reverted"); e.data = H.encodeErrorResult(st.estErr, []); throw e; }
      return st.gasUsed;
    },
    async getFeeData() { return { gasPrice: 1_000_000_000n }; },
    async send() { return null; },
  };
  const wallet = {
    address: rnd(),
    async sendTransaction(req) {
      st.sent.push(req);
      const d = H.parseTransaction({ data: req.data });
      if (d.name === "setFee") { st.fee = Number(d.args.fee); st.lastFee = st.time; }
      if (d.name === "reshape") {
        // compound: all unclaimed fees (growth × liquidity) go to idle and feesEarned
        const f = st.liq.reduce((t, l) => t + ((l * st.growth) >> 128n), 0n);
        st.fe0 += f; st.idle0 += f; st.growth = 0n;
        st.ranges = d.args.ranges.map((r) => ({ tickLower: Number(r.tickLower), tickUpper: Number(r.tickUpper), weightBps: Number(r.weightBps) }));
        st.liq = st.ranges.map(() => 10n ** 18n); st.last = st.time;
      }
      return { hash: "0x" + "ab".repeat(32), wait: async () => ({ status: 1, gasUsed: st.gasUsed, gasPrice: 1_000_000_000n }) };
    },
  };
  st.keeper = wallet.address;
  return { st, provider, wallet, chain: { id: chainId, name: "test", native: "ETH", explorer: "" } };
}

test("keeper cycle: keeper reshapes ≥ 10 min apart (waits, no failure), far-from-ref shape, claims in the Truth Card", async () => {
  const F = fakeChain(); F.st.bounds = true; assert.equal(HOOK_RULES.keeperReshapeSec, 600);
  let saved = {}, rep = null;
  const k = await hookKeeper({ cfg: { chain: "local", mode: "hook", hook, pool: key, trigger: 0.01, remorph: { minMinutes: 0, payback: 0 } }, provider: F.provider, wallet: F.wallet, chain: F.chain,
    say: () => {}, loadState: () => ({}), saveState: (s) => { saved = JSON.parse(JSON.stringify(s, (k, v) => (typeof v === "bigint" ? v.toString() : v))); }, writeReport: (r) => { rep = r; } });
  const r1 = await k.cycle(); assert.equal(r1.reshape.done, true);
  assert.ok(F.st.ranges.some((r) => r.tickLower <= 0 && 0 < r.tickUpper), "near: a core straddle on the price");
  // drift 300 s later: the hook would say KeeperTooSoon; the keeper waits without sending or counting a failure
  F.st.time += 300; F.st.tick = 9000; F.st.ref = { tick: 8950, block: 5 }; // price left the vault's ranges
  const r2 = await k.cycle(); assert.equal(r2.reshape.waiting, "KeeperTooSoon"); assert.equal(F.st.sent.length, 1); assert.equal(saved.remorph.fails, 0);
  // 10 min after the last one: reshapes, and with the price 50 ticks from ref (d 5) nothing sits on the price
  F.st.time += 400;
  const r3 = await k.cycle(); assert.equal(r3.reshape.done, true, JSON.stringify(r3.reshape));
  assert.ok(!F.st.ranges.some((r) => r.tickLower <= 9000 && 9000 < r.tickUpper), "away: shape clear of the price");
  assert.ok(F.st.ranges.every((r) => r.tickUpper <= 8940 || r.tickLower >= 9060), "bids end at the bid edge, asks start at the ask edge");
  // funds held as PoolManager claims count in the Truth Card
  const before = rep.truthCard.valueNow; F.st.claims = [10n ** 18n, 0n]; F.st.time += 30; await k.cycle();
  assert.ok(Math.abs(rep.truthCard.valueNow - before - 1) < 0.01, `${before} -> ${rep.truthCard.valueNow}`);
});

test("keeper cycle: first deploy goes through, drift waits for fees to cover gas, then compounds", async () => {
  const F = fakeChain();
  let saved = {}; const logs = [];
  const k = await hookKeeper({ cfg: { chain: "local", mode: "hook", hook, pool: key, remorph: { minMinutes: 0, payback: 1.5 } }, provider: F.provider, wallet: F.wallet, chain: F.chain,
    say: (m) => logs.push(m), loadState: () => ({}), saveState: (s) => { saved = JSON.parse(JSON.stringify(s, (k, v) => (typeof v === "bigint" ? v.toString() : v))); }, writeReport: (r) => { F.report = r; } });
  const r1 = await k.cycle();
  assert.equal(r1.reshape.done, true); assert.equal(r1.reshape.reason, "first-deploy");
  assert.equal(F.st.sent.length, 1); assert.ok(F.st.sent.every((t) => getAddress(t.to) === hook && t.value === 0n && t.chainId === 31337));
  assert.equal(F.st.ranges.reduce((t, r) => t + r.weightBps, 0), 10000);
  // price drifts but no fees yet: the cost gate holds it (0.0004 ETH gas, nothing earned)
  F.st.time += 600; F.st.tick = 6000; F.st.ref = { tick: 6000, block: 9 }; // the reference caught up (near): an ordinary drift, held to the cost gate
  const r2 = await k.cycle();
  assert.ok(r2.reshape.blocked, "held by the cost gate"); assert.match(r2.reshape.blocked, /ETH/); assert.equal(F.st.sent.length, 1);
  // swaps pay fees: growth inside every range → fees since > 1.5 × gas
  F.st.time += 600; F.st.growth = (1n << 128n) / 1000n; // 0.001 per unit of liquidity → 0.001 ETH per range
  const r3 = await k.cycle();
  assert.equal(r3.reshape.done, true, JSON.stringify(r3.reshape)); assert.equal(r3.reshape.reason, "drift");
  assert.ok(F.st.fe0 > 0n, "fees compounded"); assert.ok(r3.reshape.fees > 0);
  assert.equal(F.report.mode, "hook"); assert.ok(F.report.truthCard.feesEarned > 0); assert.equal(F.report.ranges.length, F.st.ranges.length);
  assert.ok(saved.remorph.times.length === 2 && saved.costs.length === 2);
  // within the hook's 60s reshape spacing nothing is sent
  F.st.tick = 20000; F.st.ref = { tick: 20000, block: 10 }; const n = F.st.sent.length; await k.cycle(); assert.equal(F.st.sent.length, n);
});

test("keeper cycle: anchor alert + wait; wait errors; away → reshapes every 10-minute window (cost gate or not); budget alert; owner exempt", async () => {
  const F = fakeChain(); F.st.bounds = true; F.st.anchor = { tick: 0, maxDrift: 300 };
  let saved = {}, rep = null; const logs = [];
  const k = await hookKeeper({ cfg: { chain: "local", mode: "hook", hook, pool: key, remorph: { minMinutes: 0, payback: 100 } }, provider: F.provider, wallet: F.wallet, chain: F.chain,
    say: (m) => logs.push(m), loadState: () => ({}), saveState: (s) => { saved = JSON.parse(JSON.stringify(s, (k, v) => (typeof v === "bigint" ? v.toString() : v))); }, writeReport: (r) => { rep = r; } });
  F.st.tick = 500; F.st.ref = { tick: 300, block: 3 }; // price past anchor ± 300
  const r1 = await k.cycle();
  assert.equal(r1.reshape.waiting, "AnchorDrift"); assert.ok(logs.some((l) => l.startsWith(ANCHOR_ALERT))); assert.equal(F.st.sent.length, 0);
  assert.match(ANCHOR_ALERT, /ack the new level with ackReference from your owner wallet, or run the keeper as owner/);
  assert.equal(saved.remorph.fails, 0); assert.equal(saved.remorph.failHoldUntil, null); assert.equal(rep.anchor.alert, ANCHOR_ALERT);
  // inside the band, away from ref (d 5): the hook refuses at estimate with a "skip and wait" error → waits, no failure
  F.st.tick = 250; F.st.ref = { tick: 240, block: 7 };
  for (const e of ["SideRule", "EdgeGap", "CoreTooThin", "AnchorDrift", "PriceOutOfBand", "TooSoon", "KeeperTooSoon"]) {
    F.st.estErr = e; const r = await k.cycle();
    assert.equal(r.reshape.waiting, e); assert.equal(saved.remorph.fails, 0, e);
  }
  F.st.estErr = "BadRanges"; assert.equal((await k.cycle()).reshape.failed, "BadRanges"); assert.equal(saved.remorph.fails, 1);
  F.st.estErr = null; F.st.time += 3600; // past the failure back-off
  const r3 = await k.cycle();
  assert.equal(r3.reshape.done, true, JSON.stringify(r3.reshape)); assert.equal(F.st.sent.length, 1); assert.equal(rep.anchor.alert, null);
  assert.ok(F.st.ranges.some((r) => r.tickUpper === 240) && F.st.ranges.some((r) => r.tickLower === 300), "edges at 240 / 300");
  assert.ok(!F.st.ranges.some((r) => r.tickLower <= 250 && 250 < r.tickUpper));
  assert.ok(F.st.ranges.filter((r) => r.tickUpper === 240 || r.tickLower === 300).every((r) => r.tickUpper - r.tickLower <= 8 * 60), "dense edges");
  // the price trades into the vault's bids, still away from ref: reshape in the next allowed window anyway (security
  // policy: never sit on stale ranges while away), even though the cost gate (payback 100×) would hold it
  F.st.time += 300; F.st.tick = 200;
  assert.equal((await k.cycle()).reshape.waiting, "KeeperTooSoon");
  F.st.time += 300;
  const r4 = await k.cycle(); assert.equal(r4.reshape.done, true, JSON.stringify(r4.reshape)); assert.equal(r4.reshape.reason, "away"); assert.equal(F.st.sent.length, 2);
  assert.ok(F.st.ranges.some((r) => r.tickUpper === 180) && F.st.ranges.some((r) => r.tickLower === 240), "new edges 180 / 240");
  // next window, nothing changed: the shape is already in place
  F.st.time += 600; const r4b = await k.cycle(); assert.equal(r4b.reshape.same, true); assert.equal(F.st.sent.length, 2);
  // the reference budget is used up: owner alert in the log and the report, and the keeper keeps reshaping around it
  F.st.anchor.used = 600; F.st.tick = 150; F.st.time += 600;
  const r4c = await k.cycle(); assert.equal(r4c.reshape.done, true); assert.equal(F.st.sent.length, 3);
  assert.ok(logs.some((l) => l.includes(BUDGET_ALERT))); assert.equal(rep.anchor.budgetAlert, BUDGET_ALERT);
  assert.match(BUDGET_ALERT, /reference budget used up — compare the reference with the outside market, then ackReference from your owner wallet/);
  // the keeper running as the owner skips the keeper rules (anchor included)
  F.st.owner = F.wallet.address; F.st.tick = 900; F.st.time += 700; F.st.liq = F.st.liq.map(() => 0n); // a redeploy, outside the anchor band
  const r5 = await k.cycle(); assert.equal(r5.reshape.done, true, JSON.stringify(r5.reshape)); assert.equal(F.st.sent.length, 4);
  // custom errors decode by name
  assert.equal(hookErrorName({ data: H.encodeErrorResult("AnchorDrift", []) }), "AnchorDrift");
  assert.equal(hookErrorName({ info: { error: { data: H.encodeErrorResult("BadRanges", []) } } }), "BadRanges");
});

test("keeper cycle: not the vault's keeper → does nothing", async () => {
  const F = fakeChain(); F.st.keeper = rnd();
  const k = await hookKeeper({ cfg: { chain: "local", mode: "hook", hook, pool: key }, provider: F.provider, wallet: F.wallet, chain: F.chain, say: () => {}, loadState: () => ({}), saveState: () => {} });
  assert.equal((await k.cycle()).status, "not-keeper"); assert.equal(F.st.sent.length, 0);
});
