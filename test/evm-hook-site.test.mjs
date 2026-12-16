// Morph Hook (beta), site side: the pure helpers /evm, /live and /keeper share (site/evm-hook-lib.mjs),
// checked against the server's (netlify/lib/evm-hook.mjs) and the keeper's (keeper-evm/hook.mjs) own code where they overlap.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DYNAMIC_FEE_FLAG, ZERO, HOOK_CHAINS, mergeChains, toHexQty, txRequest, toUnits, fromUnits, plainDecimal, feeLabel, coinPriceAtTick,
  poolKeyFor, lockUntilFor, lockStatus, keeperUrl, liveUrl, hookSettings, normalizeHookState, truthCard, rangeBars, tapeLabel, txLink, addrLink, fmtNum,
  REF, ticksToPct, refSpeedPctPerHour, referenceGap, betaLabel, claimTargets, explainHookError, HOOK_ERROR_SELECTORS, HOOK_ERROR_TEXT, DRIFT_CHOICES, pctToTicks, bandWorstCasePct,
} from "../site/evm-hook-lib.mjs";
import { readFileSync } from "node:fs";
import { id as keccakId } from "ethers";
import * as H from "../netlify/lib/evm-hook.mjs";
import { poolKeyOf } from "../keeper-evm/hook.mjs";

const HOOK = "0x1111111111111111111111111111111111110080";
const COIN = "0xabcdef0123456789abcdef0123456789abcdef01";
const ME = "0x2222222222222222222222222222222222222222";

test("chains: server list over defaults; a chain is deployed only with a real hook address", () => {
  const c = mergeChains({ base: { id: 8453, name: "Base", native: "ETH", explorer: "https://basescan.org", hook: HOOK }, bsc: { id: 56, name: "BNB Chain", native: "BNB", hook: null }, robinhood: { id: 4663, hook: ZERO } });
  assert.equal(c.base.deployed, true); assert.equal(c.base.hook, HOOK); assert.equal(c.base.chainId, 8453);
  assert.equal(c.bsc.deployed, false); assert.equal(c.bsc.native, "BNB");
  assert.equal(c.robinhood.deployed, false, "address(0) is not a deployment"); assert.equal(c.robinhood.name, "Robinhood Chain");
  const none = mergeChains(null);
  assert.deepEqual(Object.keys(none).sort(), ["base", "bsc", "robinhood"]);
  assert.ok(Object.values(none).every((x) => !x.deployed));
});

test("wallet requests: hex quantities from whatever the server sends", () => {
  assert.equal(toHexQty("0x0"), "0x0"); assert.equal(toHexQty(0), "0x0"); assert.equal(toHexQty(undefined), "0x0");
  assert.equal(toHexQty("0x0de0b6b3a7640000"), "0xde0b6b3a7640000");
  assert.equal(toHexQty("1000000000000000000"), "0xde0b6b3a7640000");
  assert.equal(toHexQty(10n ** 18n), "0xde0b6b3a7640000");
  assert.throws(() => toHexQty("-1")); assert.throws(() => toHexQty("1.5")); assert.throws(() => toHexQty(-3));
  const tx = H.build.deposit(8453, HOOK, H.hookKey({ coin: COIN, tickSpacing: 60, hook: HOOK }), 10n ** 17n, 5n, "d");
  const r = txRequest(tx, ME);
  assert.deepEqual(Object.keys(r).sort(), ["data", "from", "to", "value"]);
  assert.equal(r.from, ME); assert.equal(r.to.toLowerCase(), HOOK.toLowerCase()); assert.equal(BigInt(r.value), 10n ** 17n, "native goes as the value");
  assert.throws(() => txRequest({ to: "nope", data: "0x" }, ME));
});

test("amounts: plain decimals for the server, exact units, no scientific notation", () => {
  assert.equal(plainDecimal(" 1,000.50 "), "1000.5"); assert.equal(plainDecimal(".5"), "0.5"); assert.equal(plainDecimal("007"), "7");
  assert.equal(plainDecimal(""), "0"); assert.equal(plainDecimal("2."), "2"); assert.equal(plainDecimal("0.000"), "0");
  for (const bad of ["1e5", "-1", "abc", "1.2.3", "."]) assert.throws(() => plainDecimal(bad), bad);
  for (const v of ["1000.5", "0.5", "7", "0.000001"]) assert.match(v, /^\d+(\.\d+)?$/, "matches the server's positive-decimal rule");
  assert.equal(toUnits("1.5", 18), "1500000000000000000"); assert.equal(toUnits("0.000001", 6), "1"); assert.throws(() => toUnits("0.0000001", 6));
  assert.equal(toUnits("1.5", 18), H.toUnits("1.5", 18).toString(), "same as the server");
  assert.equal(fromUnits("1500000000000000000", 18), 1.5);
  assert.doesNotMatch(fmtNum(0.00000018), /e/i); assert.equal(Number(fmtNum(0.00000018)), 0.00000018); assert.equal(fmtNum(1234567), "1.23M"); assert.equal(fmtNum(0), "0");
  assert.equal(feeLabel(2500), "0.25%"); assert.equal(feeLabel(500), "0.05%"); assert.equal(feeLabel(20000), "2%"); assert.equal(feeLabel(100), "0.01%"); assert.equal(feeLabel(null), "—");
});

test("prices at ticks match the server's, coin on either side", () => {
  for (const tick of [-120000, -887, 0, 6000, 92160]) for (const coinIs0 of [true, false]) for (const [dc, dq] of [[18, 18], [6, 18], [9, 18]]) {
    const mine = coinPriceAtTick(tick, coinIs0 ? 0 : 1, dc, dq), theirs = H.coinPriceAtTick(tick, coinIs0, dc, dq);
    assert.ok(Math.abs(mine / theirs - 1) < 1e-9, `${tick} ${coinIs0} ${dc}`);
  }
});

test("pool key: native first, dynamic-fee flag, same key as the server builds and the keeper accepts", () => {
  const k = poolKeyFor(COIN, HOOK, 60);
  assert.equal(k.currency0, ZERO); assert.equal(k.currency1, COIN); assert.equal(k.fee, DYNAMIC_FEE_FLAG); assert.equal(k.fee, 0x800000); assert.equal(k.hooks, HOOK);
  const srv = H.hookKey({ coin: COIN, tickSpacing: 60, hook: HOOK });
  assert.equal(srv.currency0.toLowerCase(), k.currency0.toLowerCase()); assert.equal(srv.currency1.toLowerCase(), k.currency1.toLowerCase());
  assert.equal(srv.fee, k.fee); assert.equal(srv.tickSpacing, k.tickSpacing); assert.equal(srv.hooks.toLowerCase(), k.hooks.toLowerCase());
});

test("keeper settings: hook mode settings.json is what keeper-evm/hook.mjs reads", () => {
  const s = hookSettings({ chain: "base", hook: HOOK, coin: COIN, keeper: ME, owner: "0x3333333333333333333333333333333333333333", tickSpacing: 60, extra: { gasReserve: 0.002, dynamicFee: { enabled: true }, trigger: 0.6 } });
  assert.equal(s.mode, "hook"); assert.equal(s.chain, "base"); assert.equal(s.hook, HOOK.toLowerCase()); assert.equal(s.wallet, ME.toLowerCase(), "the keeper wallet the keeper checks its key against");
  assert.deepEqual(s.pool, { currency0: ZERO, currency1: COIN, fee: 8388608, tickSpacing: 60, hooks: HOOK.toLowerCase() });
  // a mixed-case address with a wrong checksum (a typo) is still read by the keeper: everything is written lowercase
  const typo = hookSettings({ chain: "base", hook: HOOK, coin: "0xaBcDEF0123456789abCDef0123456789aBCDef01", tickSpacing: 60 });
  assert.doesNotThrow(() => poolKeyOf(JSON.parse(JSON.stringify(typo))));
  assert.equal(s.dynamicFee.enabled, true); assert.equal(s.trigger, 0.6);
  const key = poolKeyOf(JSON.parse(JSON.stringify(s)));
  assert.equal(key.hooks.toLowerCase(), HOOK.toLowerCase()); assert.equal(key.fee, 8388608); assert.equal(key.tickSpacing, 60);
  assert.throws(() => hookSettings({ chain: "base", hook: "0x12", coin: COIN, tickSpacing: 60 }), /hook/);
  assert.throws(() => hookSettings({ chain: "base", hook: HOOK, coin: COIN, tickSpacing: 0 }), /tick spacing/);
  assert.throws(() => hookSettings({ chain: "mars", hook: HOOK, coin: COIN, tickSpacing: 60 }), /unknown chain/);
  assert.equal(hookSettings({ chain: "local", hook: HOOK, coin: COIN, tickSpacing: 10, extra: { allowChain: true } }).allowChain, undefined, "allowChain isn't written to settings");
  const noKeeper = hookSettings({ chain: "bsc", hook: HOOK, coin: COIN, tickSpacing: 200 });
  assert.equal("wallet" in noKeeper, false);
});

test("links: /keeper and /live carry the hook settings", () => {
  const u = new URL(keeperUrl({ chain: "base", hook: HOOK, coin: COIN, owner: ME, keeper: ME, tickSpacing: 60 }), "https://x.test");
  assert.equal(u.pathname, "/keeper");
  assert.deepEqual(Object.fromEntries(u.searchParams), { mode: "hook", chain: "base", hook: HOOK, coin: COIN, owner: ME, keeper: ME, ts: "60" });
  const l = new URL(liveUrl({ chain: "bsc", hook: HOOK, coin: COIN }), "https://x.test");
  assert.deepEqual(Object.fromEntries(l.searchParams), { chain: "bsc", hook: HOOK, coin: COIN });
  assert.equal(new URL(liveUrl({ chain: "bsc", hook: HOOK, coin: COIN, tickSpacing: 200 }), "https://x.test").searchParams.get("ts"), "200");
  const tx = "0x" + "ab".repeat(32);
  assert.equal(txLink("https://basescan.org/", tx), `https://basescan.org/tx/${tx}`); assert.equal(txLink("", tx), ""); assert.equal(txLink("https://basescan.org", "0x12"), "");
  assert.equal(addrLink("https://bscscan.com", HOOK), `https://bscscan.com/address/${HOOK}`);
});

test("lock: N days from now, only ever longer; status in words", () => {
  const now = 1_800_000_000;
  assert.deepEqual(lockUntilFor(30, now, 0), { until: now + 30 * 86400, extends: true });
  assert.equal(lockUntilFor(30, now, now + 90 * 86400).extends, false, "a 30-day lock can't shorten a 90-day one");
  assert.equal(lockUntilFor(365, now, now + 90 * 86400).extends, true);
  assert.equal(lockStatus(0, now).locked, false);
  assert.match(lockStatus(now + 86400 * 10, now).text, /10 days left/);
  assert.match(lockStatus(now - 5, now).text, /Lock ended/);
});

// a GET /api/evm-hook answer as netlify/functions/evm-hook.mjs builds it (coin = currency1, native = currency0)
function serverState() {
  const coinIs0 = false, dC = 18, dQ = 18, tick = 69082; // ~0.001 ETH per coin
  const sq = H.sqrtX96ForPrice(H.coinPriceAtTick(tick, coinIs0, dC, dQ), coinIs0, dC, dQ);
  const E = 10n ** 18n;
  const vault = { owner: ME, keeper: HOOK.replace("80", "81"), fee: 3000, minFee: 500, maxFee: 20000, lockUntil: 1_900_000_000, paused: false,
    idle0: E / 100n, idle1: 5n * E, deposited0: E, deposited1: 1000n * E, feesEarned0: E / 50n, feesEarned1: 10n * E, lastReshape: 1_800_000_000, lastFeeChange: 1_800_000_100 };
  const held = { amount0: (6n * E) / 10n, amount1: 900n * E };
  const truth = H.truthCard({ vault, held, sqrtPriceX96: sq, coinIs0, decCoin: dC, decQuote: dQ, coinSymbol: "TEST", quoteSymbol: "ETH",
    feeEvents: [{ block: 10, tx: "0x" + "01".repeat(32), oldFee: 2500, newFee: 3000 }], reshapeEvents: [{ block: 12, tx: "0x" + "02".repeat(32), ranges: [], idle0: 0n, idle1: 0n, fees0: 0n, fees1: 0n }] });
  const human = (a0, a1) => ({ coin: H.fromUnits(coinIs0 ? a0 : a1, dC), quote: H.fromUnits(coinIs0 ? a1 : a0, dQ) });
  return JSON.parse(JSON.stringify({
    chain: "base", hook: HOOK, official: true, coin: { address: COIN, symbol: "TEST", decimals: 18 }, quote: { address: ZERO, symbol: "ETH", decimals: 18, kind: "native" },
    key: { currency0: ZERO, currency1: COIN, fee: 8388608, tickSpacing: 60, hooks: HOOK }, poolId: "0x" + "99".repeat(32), coinIs0, exists: true,
    pool: { sqrtPriceX96: sq.toString(), tick, price: H.coinPrice(sq, coinIs0, dC, dQ) },
    vault: { owner: vault.owner, keeper: vault.keeper, fee: 3000, feePct: 0.3, minFee: 500, maxFee: 20000, lockUntil: vault.lockUntil, locked: true, paused: false,
      idle: human(vault.idle0, vault.idle1), deposited: human(vault.deposited0, vault.deposited1), feesEarned: human(vault.feesEarned0, vault.feesEarned1), lastReshape: vault.lastReshape, lastFeeChange: vault.lastFeeChange },
    ranges: [{ tickLower: 69000, tickUpper: 69120, weightBps: 6000, liquidity: "5000", coin: 500, quote: 0.6 }, { tickLower: 69120, tickUpper: 70020, weightBps: 4000, liquidity: "2000", coin: 400, quote: 0 }],
    truthCard: truth,
    history: { fromBlock: 0, toBlock: 20, complete: true, deposits: [{ block: 5, tx: "0x" + "03".repeat(32), from: ME, coin: 1000, quote: 1 }], feeChanges: 1, reshapes: 1 },
  }, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

test("pool state: reads the server's answer, coin and native on the right sides", () => {
  const raw = serverState(), s = normalizeHookState(raw);
  assert.equal(s.exists, true); assert.equal(s.coinIs, 1); assert.equal(s.native.symbol, "ETH"); assert.equal(s.coin.symbol, "TEST"); assert.equal(s.tickSpacing, 60);
  assert.ok(Math.abs(s.price / 0.001 - 1) < 0.01, `price ${s.price}`);
  assert.equal(s.owner, ME); assert.equal(s.fee, 3000); assert.equal(s.minFee, 500); assert.equal(s.lockUntil, 1_900_000_000);
  assert.deepEqual(s.deposited, { coin: 1000, native: 1 }); assert.deepEqual(s.idle, { coin: 5, native: 0.01 }); assert.deepEqual(s.feesEarned, { coin: 10, native: 0.02 });
  assert.deepEqual(s.inPositions, { coin: 900, native: 0.6 }, "summed from the ranges");
  assert.equal(s.ranges.length, 2); assert.equal(s.ranges[0].liquidity, 5000);
  assert.deepEqual(s.feeHistory.map((f) => [f.from, f.fee, f.block]), [[2500, 3000, 10]]);
  assert.deepEqual(s.tape.map((e) => tapeLabel(e.kind)).sort(), ["Deposit", "Fee changed", "Reshaped: liquidity moved to new ranges"]);
  const dep = s.tape.find((e) => e.kind === "Deposited");
  assert.deepEqual(dep.data.amounts, { coin: 1000, native: 1 });
  assert.equal(normalizeHookState({ exists: false, coin: { address: COIN, symbol: "T", decimals: 18 }, quote: { symbol: "BNB", decimals: 18 }, market: { price: 0.5, source: "v2 pair" } }).market.price, 0.5);
  // the keeper's own vaultOf field names (raw units) read too
  const r2 = normalizeHookState({ coin: { address: COIN, decimals: 6 }, coinIs0: false, pool: { tick: 0 }, vault: { owner: ME, idle0: "1000000000000000000", idle1: "2000000", deposited0: "0", deposited1: "0" } });
  assert.deepEqual(r2.idle, { coin: 2, native: 1 });
});

test("Truth Card: the server's card when there is one, the same numbers computed when not", () => {
  const s = normalizeHookState(serverState());
  const a = truthCard(s);
  assert.equal(a.source, "server");
  const p = s.price;
  assert.ok(Math.abs(a.value - (0.6 + 0.01 + (900 + 5) * p)) < 1e-9, "value now = held + idle at today's price");
  assert.ok(Math.abs(a.hold - (1 + 1000 * p)) < 1e-9, "holding = what was deposited at today's price");
  assert.ok(Math.abs(a.vs - (a.value - a.hold)) < 1e-9);
  assert.ok(Math.abs(a.fees - (0.02 + 10 * p)) < 1e-9);
  const b = truthCard({ ...s, truth: null });
  assert.equal(b.source, "computed");
  for (const k of ["value", "hold", "vs", "vsPct", "fees"]) assert.ok(Math.abs(a[k] - b[k]) < 1e-9, k);
  assert.equal(truthCard({ ...s, truth: null, price: null }), null);
});

test("range bars: overlapping ranges stack, the window includes the price", () => {
  const { bars, min, max } = rangeBars([{ tickLower: -120, tickUpper: 60, liquidity: 10, weightBps: 5000 }, { tickLower: 0, tickUpper: 120, liquidity: 5, weightBps: 5000 }], 300);
  assert.deepEqual(bars.map((b) => [b.tickLower, b.tickUpper, b.liquidity]), [[-120, 0, 10], [0, 60, 15], [60, 120, 5]]);
  assert.ok(min < -120 && max > 300);
  assert.deepEqual(rangeBars([], null).bars, []);
  assert.deepEqual(rangeBars([{ tickLower: 60, tickUpper: 60, liquidity: 1 }]).bars, [], "empty ranges are skipped");
});

test("defaults name the three chains Morph Hook targets", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(HOOK_CHAINS).map(([k, c]) => [k, c.chainId])), { base: 8453, bsc: 56, robinhood: 4663 });
});

// ---------- after the security review (evm-hook/INTERFACE.md): slow reference, beta allow-list, exit + claim, new errors ----------
const ART = JSON.parse(readFileSync(new URL("../evm-hook/artifacts/MorphHook.json", import.meta.url), "utf8"));
const ABI = ART.abi || ART;

test("error selectors match the contract's ABI, and every error a user can hit has plain words", () => {
  const errs = ABI.filter((x) => x.type === "error").map((x) => x.name);
  for (const n of errs) {
    const sel = keccakId(`${n}()`).slice(0, 10);
    assert.equal(HOOK_ERROR_SELECTORS[sel], n, `${n} selector`);
    assert.ok(HOOK_ERROR_TEXT[n], `${n} has a message`);
  }
  assert.equal(Object.keys(HOOK_ERROR_SELECTORS).length, errs.length, "no stale selectors (NoReference is gone)");
  for (const n of ["SideRule", "CoreTooThin", "NotAdmin", "NotAllowed", "BetaIsOpen", "NotExited", "WrongCurrency"]) assert.ok(errs.includes(n), `${n} in the ABI`);
});

test("errors in plain words: by name, by selector, inside PoolManager's WrappedError, else unchanged", () => {
  assert.equal(explainHookError(new Error("execution reverted: SideRule()")), HOOK_ERROR_TEXT.SideRule);
  assert.equal(explainHookError({ message: "execution reverted", data: keccakId("CoreTooThin()").slice(0, 10) }), HOOK_ERROR_TEXT.CoreTooThin);
  assert.equal(explainHookError({ message: "x", error: { data: { data: keccakId("NotExited()").slice(0, 10) } } }), HOOK_ERROR_TEXT.NotExited);
  // WrappedError(address target, bytes4 selector, bytes reason, bytes details) with reason = NotAllowed()
  const w = keccakId("WrappedError(address,bytes4,bytes,bytes)").slice(0, 10), na = keccakId("NotAllowed()").slice(2, 10);
  const word = (h) => h.padStart(64, "0"), right = (h) => h.padEnd(64, "0");
  const data = w + word(HOOK.slice(2)) + right(keccakId("afterInitialize(address,(address,address,uint24,int24,address),uint160,int24)").slice(2, 10)) + word("80") + word("c0") + word("4") + right(na) + word("0");
  assert.equal(explainHookError({ message: "execution reverted", data }), HOOK_ERROR_TEXT.NotAllowed);
  assert.equal(explainHookError(new Error("insufficient funds for gas")), "insufficient funds for gas");
  for (const n of ["NotAllowed", "BetaIsOpen", "NotAdmin", "WrongCurrency"]) assert.doesNotMatch(HOOK_ERROR_TEXT[n], /audited/i);
});

test("slow reference: 30 ticks per 5 minutes (about 3.6% an hour); the 200-tick rule is gone (round 3)", () => {
  const c = (n) => ABI.find((x) => x.type === "function" && x.name === n);
  for (const n of ["referenceOf", "keeperBounds", "anchorOf", "ackReference", "setMaxAnchorDrift", "claimsOf", "exit", "claim", "openBeta", "betaOpen", "allowedInitializer", "pendingOwnerOf", "acceptOwnership"])
    assert.ok(c(n), `${n} in the ABI`);
  // round 4: keeperEdges and observationOf removed, constant getters gone (REF hard-codes INTERFACE.md's values)
  for (const n of ["keeperEdges", "observationOf", "MAX_REF_MOVE", "REF_PERIOD", "MIN_EDGE_BPS", "MAX_ANCHOR_DRIFT", "MIN_KEEPER_RESHAPE_INTERVAL", "CORE_MAX_WIDTH_SPACINGS"]) assert.equal(c(n), undefined, `${n} removed`);
  assert.deepEqual(c("keeperBounds").outputs.map((o) => o.name), ["ref", "tick", "d", "near", "bidEdge", "askEdge", "spotCovered"]);
  assert.deepEqual(c("anchorOf").outputs.map((o) => o.name), ["anchorTick", "maxAnchorDrift", "refUsed", "refBudget"]);
  assert.equal(c("MAX_RESHAPE_DEVIATION"), undefined); assert.ok(!ABI.some((x) => x.type === "error" && x.name === "ReferenceDeviation"));
  assert.equal(HOOK_ERROR_TEXT.ReferenceDeviation, undefined);
  assert.deepEqual(REF, { maxMove: 30, period: 300, minCoreBps: 2000, keeperIntervalSec: 600, coreMaxWidthSpacings: 8, minEdgeBps: 1000, defaultAnchorDrift: 300, minAnchorDrift: 60, maxAnchorDrift: 2000, refBudgetFactor: 2 });
  assert.ok(Math.abs(ticksToPct(30) - 0.3) < 0.01); assert.ok(Math.abs(ticksToPct(200) - 2.02) < 0.01);
  assert.ok(refSpeedPctPerHour() > 3.5 && refSpeedPctPerHour() < 3.7);
  assert.deepEqual(referenceGap(1000, 900), { ticks: 100, pct: ticksToPct(100) });
  assert.equal(referenceGap(-700, -200).ticks, 500);
  assert.equal(referenceGap(null, 5), null);
});

test("anchor band: GET's anchor and keeperEdges, drift choices inside 60..2000 ticks, AnchorSet on the tape, new errors in plain words", () => {
  const raw = serverState();
  raw.anchor = { tick: 69000, price: H.coinPriceAtTick(69000, false, 18, 18), drift: 300, driftPct: 3.05, band: { tickLower: 68700, tickUpper: 69300, priceLow: 0.00098, priceHigh: 0.00104 },
    spotInBand: true, waitingForOwner: false, limits: { min: 60, max: 2000, default: 300 } };
  raw.keeperEdges = { bidEdge: 69060, askEdge: 69120, spotCovered: true, bidPrice: 0.001, askPrice: 0.000998 };
  raw.reference = { tick: 69080, price: 0.001, advancedTo: 1, observationBlock: 2, deviation: 2, advancing: true, reshapeOk: true };
  raw.history.anchors = [{ block: 40, tx: "0x" + "09".repeat(32), anchorTick: 69000, maxAnchorDrift: 300, price: 0.001 }];
  let s = normalizeHookState(raw);
  assert.deepEqual({ t: s.anchor.tick, d: s.anchor.drift, pct: s.anchor.driftPct, lo: s.anchor.band.tickLower, hi: s.anchor.band.tickUpper, inb: s.anchor.spotInBand, w: s.anchor.waitingForOwner },
    { t: 69000, d: 300, pct: 3.05, lo: 68700, hi: 69300, inb: true, w: false });
  assert.deepEqual(s.anchor.limits, { min: 60, max: 2000, default: 300 });
  assert.equal(s.anchor.budget, null, "no budget block → null");
  assert.deepEqual(s.keeperEdges, { bidEdge: 69060, askEdge: 69120, spotCovered: true, bidPrice: 0.001, askPrice: 0.000998 });
  assert.equal(s.reference.advancing, true); assert.equal(s.reference.reshapeOk, true);
  const a = s.tape.find((e) => e.kind === "AnchorSet");
  assert.deepEqual(a.data, { anchorTick: 69000, drift: 300, price: 0.001 }); assert.match(tapeLabel("AnchorSet"), /anchor/);
  // the price walked out of the band: the keeper waits for the owner
  s = normalizeHookState({ ...raw, anchor: { ...raw.anchor, spotInBand: false, waitingForOwner: true }, reference: { ...raw.reference, reshapeOk: false, advancing: false } });
  assert.equal(s.anchor.waitingForOwner, true); assert.equal(s.reference.reshapeOk, false); assert.equal(s.reference.advancing, false);
  // missing → null, no guesses (no 200-tick fallback any more)
  const bare = normalizeHookState({ coin: { address: COIN }, reference: { tick: 5 } });
  assert.equal(bare.anchor, null); assert.equal(bare.keeperEdges, null); assert.equal(bare.reference.reshapeOk, null);
  // band choices for /evm: ± percent → ticks, within the hook's limits, the default 3% ≈ 296 ticks
  assert.deepEqual(DRIFT_CHOICES.map((c) => c.pct), [1, 2, 3, 5, 10, 20]);
  for (const c of DRIFT_CHOICES) { assert.ok(c.ticks >= 60 && c.ticks <= 2000); assert.ok(Math.abs(ticksToPct(c.ticks) - c.pct) < 0.06, `${c.pct}%`); }
  assert.equal(DRIFT_CHOICES.find((c) => c.pct === 3).ticks, 300, "±3% is the contract's default, 300 ticks");
  assert.equal(pctToTicks(3), 296); assert.equal(pctToTicks(1), 100);
  // new errors, by name and by selector
  for (const n of ["AnchorDrift", "EdgeGap", "BadDrift"]) assert.equal(explainHookError({ message: "reverted", data: keccakId(`${n}()`).slice(0, 10) }), HOOK_ERROR_TEXT[n]);
  assert.match(HOOK_ERROR_TEXT.AnchorDrift, /approves the new price level/); assert.match(HOOK_ERROR_TEXT.EdgeGap, /no gap/); assert.match(HOOK_ERROR_TEXT.BadDrift, /60 and 2000/);
});

test("pool state: reference, observation, beta, pending owner, claim targets and the full tape, as GET returns them", () => {
  const raw = serverState();
  raw.reference = { tick: 68900, price: H.coinPriceAtTick(68900, false, 18, 18), advancedTo: 1_800_000_000, observationBlock: 123, deviation: 182, reshapeOk: true };
  raw.beta = { open: false, admin: HOOK, caps: { coin: 1e9, quote: 10 }, wallet: ME, onAllowList: true, allowed: true };
  raw.vault.pendingOwner = "0x4444444444444444444444444444444444444444";
  Object.assign(raw.history, {
    withdrawals: [{ block: 30, tx: "0x" + "04".repeat(32), to: ME, coin: 2, quote: 0.5 }], locks: [{ block: 6, tx: "0x" + "05".repeat(32), lockUntil: 1_900_000_000 }],
    configs: [{ block: 7, tx: "0x" + "06".repeat(32), keeper: "0x0000000000000000000000000000000000000000", minFee: 500, maxFee: 20000 }],
    exits: [{ block: 28, tx: "0x" + "07".repeat(32), coin: 900, quote: 0.6 }], claims: [{ block: 29, tx: "0x" + "08".repeat(32), currency: COIN, symbol: "TEST", to: ME, amount: 900 }],
    pauses: [{ block: 28, tx: "0x" + "07".repeat(32), paused: true }],
  });
  const s = normalizeHookState(raw);
  assert.equal(s.reference.tick, 68900); assert.equal(s.reference.observationBlock, 123); assert.equal(s.reference.advancedTo, 1_800_000_000);
  assert.equal(s.reference.deviation, 182); assert.equal(s.reference.reshapeOk, true);
  assert.equal(s.reference.observation, null, "no observation since round 4");
  assert.ok(s.reference.price > s.price, "a lower tick is a higher coin price when the coin is currency1");
  assert.deepEqual(s.beta, { open: false, admin: HOOK, wallet: ME, onAllowList: true, allowed: true });
  assert.deepEqual(s.betaCap, { coin: 1e9, native: 10 });
  assert.equal(s.pendingOwner, "0x4444444444444444444444444444444444444444");
  assert.equal(s.claimReady, false, "ranges are placed: exit first");
  const t = claimTargets(s);
  assert.deepEqual(t.map((x) => [x.index, x.which, x.currency, x.symbol, x.idle, x.native]), [[0, "quote", ZERO, "ETH", 0.01, true], [1, "coin", COIN, "TEST", 5, false]]);
  assert.equal(normalizeHookState({ ...raw, ranges: [] }).claimReady, true);
  const kinds = s.tape.map((e) => e.kind).sort();
  assert.deepEqual(kinds, ["Claimed", "Configured", "Deposited", "Exited", "FeeSet", "LockExtended", "PausedSet", "Reshaped", "Withdrawn"]);
  const by = (k) => s.tape.find((e) => e.kind === k).data;
  assert.deepEqual(by("Deposited").amounts, { coin: 1000, native: 1 }); assert.deepEqual(by("Withdrawn").amounts, { coin: 2, native: 0.5 });
  assert.deepEqual(by("Exited").amounts, { coin: 900, native: 0.6 }); assert.equal(by("Claimed").amount, 900); assert.equal(by("Claimed").symbol, "TEST");
  assert.equal(by("LockExtended").until, 1_900_000_000); assert.equal(by("Configured").keeper, null, "address(0) = keeper cleared"); assert.equal(by("PausedSet").paused, true);
  // reshapeOk missing: not guessed (round 3: the anchor band decides, and only the server knows it)
  const r2 = normalizeHookState({ ...raw, reference: { tick: 68800 } });
  assert.equal(r2.reference.deviation, 282); assert.equal(r2.reference.reshapeOk, null);
  // nothing guessed: no beta block → all null; no reference → null; old guessed names are ignored
  const bare = normalizeHookState({ coin: { address: COIN }, betaOpen: true, allowed: true, pendingOwner: ME });
  assert.deepEqual(bare.beta, { open: null, admin: null, wallet: null, onAllowList: null, allowed: null });
  assert.equal(bare.reference, null); assert.equal(bare.pendingOwner, null); assert.equal(bare.canCreate, null);
  assert.equal(normalizeHookState({ coin: { address: COIN }, exists: false, canCreate: false }).canCreate, false);
  assert.equal(betaLabel(true), "Beta: open"); assert.equal(betaLabel(false), "Beta: allow-list"); assert.equal(betaLabel(null), "");
  assert.equal(tapeLabel("Exited"), "Exited: all ranges pulled into the vault"); assert.equal(tapeLabel("Claimed"), "Claimed from the vault");
  assert.match(tapeLabel("OwnershipTransferred"), /keeper cleared/);
});

// ---------- second review: claimsOf, keeperBounds (near / far), 10-minute keeper interval, time-weighted reference ----------
test("keeper bounds and claims: near / far, band, readiness; Claim amounts and the Truth Card include exited claims", () => {
  const raw = serverState();
  raw.keeperBounds = { ref: 69080, tick: 69082, d: 5, near: true, deviation: 2, reshapeOk: true,
    band: { tickLower: 69075, tickUpper: 69085, priceLow: 0.000999, priceHigh: 0.001 }, between: { tickLower: 69080, tickUpper: 69082, priceLow: 0.0009998, priceHigh: 0.001 }, keeperReadyAt: 1_800_000_600, keeperReady: false };
  let s = normalizeHookState(raw);
  assert.deepEqual({ ref: s.keeperBounds.ref, d: s.keeperBounds.d, near: s.keeperBounds.near, ok: s.keeperBounds.reshapeOk, at: s.keeperBounds.keeperReadyAt, ready: s.keeperBounds.keeperReady },
    { ref: 69080, d: 5, near: true, ok: true, at: 1_800_000_600, ready: false });
  assert.equal(s.keeperBounds.band.tickLower, 69075); assert.ok(s.keeperBounds.band.priceLow < s.keeperBounds.band.priceHigh);
  assert.deepEqual(s.claims, { coin: 0, native: 0 });
  // far: no 200-tick guess any more; reshapeOk only from the server
  const far = normalizeHookState({ ...raw, keeperBounds: { ref: 68800, tick: 69082, d: 5, near: false } });
  assert.equal(far.keeperBounds.near, false); assert.equal(far.keeperBounds.deviation, 282); assert.equal(far.keeperBounds.reshapeOk, null);
  assert.equal(normalizeHookState({ ...raw, keeperBounds: null }).keeperBounds, null);
  // after Exit: funds as PoolManager claims; Claim buttons pay claims + idle; the computed Truth Card counts them
  raw.ranges = []; raw.claims = { coin: 900, quote: 0.6 }; raw.history.exits = [{ block: 28, tx: "0x" + "07".repeat(32), coin: 900, quote: 0.6 }];
  s = normalizeHookState(raw);
  assert.deepEqual(s.claims, { coin: 900, native: 0.6 }); assert.equal(s.claimReady, true);
  assert.deepEqual(claimTargets(s).map((t) => [t.which, t.idle]), [["quote", 0.6 + 0.01], ["coin", 900 + 5]]);
  const c = truthCard({ ...s, truth: null });
  assert.ok(Math.abs(c.value - (0.6 + 0.01 + (900 + 5) * s.price)) < 1e-9, "positions (none) + idle + claims");
  assert.equal(REF.keeperIntervalSec, 600); assert.equal(REF.coreMaxWidthSpacings, 8);
  assert.match(explainHookError({ message: "execution reverted", data: keccakId("KeeperTooSoon()").slice(0, 10) }), /once every 10 minutes/);
  const exited = s.tape.find((e) => e.kind === "Exited");
  assert.deepEqual(exited.data.amounts, { coin: 900, native: 0.6 }, "Exited amounts = idle + claims, read from the API's { coin, quote }");
});

// ---------- round 4: the reference budget (2 × the band between approvals) and the honest worst case ----------
test("reference budget: read from GET's anchor.budget; warn and frozen states; worst case about 2× the band", () => {
  const raw = serverState();
  const anchor = (budget) => ({ tick: 69000, price: 0.001, drift: 300, driftPct: 3.05, band: { tickLower: 68700, tickUpper: 69300, priceLow: 0.00098, priceHigh: 0.00104 },
    spotInBand: true, waitingForOwner: !!budget.frozen, limits: { min: 60, max: 2000, default: 300 }, budget });
  let s = normalizeHookState({ ...raw, anchor: anchor({ used: 120, total: 600, pct: 20, frozen: false, warn: false }) });
  assert.deepEqual(s.anchor.budget, { used: 120, total: 600, pct: 20, frozen: false, warn: false });
  s = normalizeHookState({ ...raw, anchor: anchor({ used: 600, total: 600, pct: 100, frozen: true, warn: true }) });
  assert.equal(s.anchor.budget.frozen, true); assert.equal(s.anchor.waitingForOwner, true); assert.equal(s.anchor.spotInBand, true, "frozen is not out of band");
  // the honest bound the band picker shows: between approvals the reference moves at most 2 × the band
  assert.equal(bandWorstCasePct(300), 6.2); assert.equal(bandWorstCasePct(60), 1.2); assert.ok(bandWorstCasePct(2000) > 45);
  for (const c of DRIFT_CHOICES) assert.ok(Math.abs(bandWorstCasePct(c.ticks) - ticksToPct(2 * c.ticks)) < 0.06);
  assert.ok(DRIFT_CHOICES.every((c, i, a) => i === 0 || bandWorstCasePct(c.ticks) > bandWorstCasePct(a[i - 1].ticks)), "wider band, larger worst case");
});
