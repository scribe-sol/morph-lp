// Morph Hook server API (Uniswap v4): pure helpers + /api/evm-hook against a mocked JSON-RPC. Offline.
// Run: node --test test/evm-hook-api.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { AbiCoder, Interface, keccak256, solidityPackedKeccak256, getAddress } from "ethers";
import * as H from "../netlify/lib/evm-hook.mjs";
import { V4_CHAINS, MARKET_KEYS, NATIVE } from "../netlify/lib/evm-v4.mjs";
import handler from "../netlify/functions/evm-hook.mjs";
import { normalizeHookState, claimTargets, truthCard as siteTruthCard } from "../site/evm-hook-lib.mjs";

const abi = AbiCoder.defaultAbiCoder();
const KEYT = "tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key";
const RANGE = "tuple(int24 tickLower,int24 tickUpper,uint16 weightBps)";
// The plan's interface, written out by hand (plan-hook.md), to check the artifact-derived signatures against
const spec = new Interface([
  `function deposit(${KEYT}, uint256 amount0, uint256 amount1) payable`,
  `function configure(${KEYT}, address keeper, uint24 minFee, uint24 maxFee)`,
  `function setFee(${KEYT}, uint24 fee)`,
  `function reshape(${KEYT}, ${RANGE}[] ranges, uint160 minSqrtPriceX96, uint160 maxSqrtPriceX96)`,
  `function withdraw(${KEYT}, address to)`,
  `function extendLock(${KEYT}, uint64 until)`,
  `function transferOwnership(${KEYT}, address newOwner)`,
  `function acceptOwnership(${KEYT})`,
  `function pendingOwnerOf(${KEYT}) view returns (address)`,
  `function pause(${KEYT})`,
  `function unpause(${KEYT})`,
  `function vaultOf(${KEYT}) view returns (address owner, address keeper, uint24 fee, uint24 minFee, uint24 maxFee, uint64 lockUntil, bool paused, uint256 idle0, uint256 idle1, uint256 deposited0, uint256 deposited1, uint256 feesEarned0, uint256 feesEarned1, uint64 lastReshape, uint64 lastFeeChange)`,
  `function rangesOf(${KEYT}) view returns (${RANGE}[] ranges, uint128[] liquidity)`,
  `function positionAmounts(${KEYT}) view returns (uint256 amount0, uint256 amount1)`,
  // added after the security review (evm-hook/INTERFACE.md)
  `function exit(${KEYT})`,
  `function claim(${KEYT}, address currency, address to)`,
  `function referenceOf(${KEYT}) view returns (int24 tick, uint64 blockNumber, uint64 timestamp)`,
  // round 4: keeperEdges merged into keeperBounds, observationOf and the constant getters removed
  `function keeperBounds(${KEYT}) view returns (int24 ref, int24 tick, int24 d, bool near, int24 bidEdge, int24 askEdge, bool spotCovered)`,
  `function anchorOf(${KEYT}) view returns (int24 anchorTick, uint16 maxAnchorDrift, uint24 refUsed, uint24 refBudget)`,
  `function ackReference(${KEYT})`, `function setMaxAnchorDrift(${KEYT}, uint16 maxDrift)`,
  "function setAllowedInitializer(address account, bool allowed)", "function openBeta()", "function admin() view returns (address)",
  "function betaOpen() view returns (bool)", "function allowedInitializer(address) view returns (bool)",
]);
const ART = JSON.parse(readFileSync(new URL("../evm-hook/artifacts/MorphHook.json", import.meta.url), "utf8"));
// The real contract's ABI plus the Uniswap v4 / ERC-20 calls the server makes: what the mock chain answers with
const iface = new Interface([
  ...ART.abi.filter((f) => f.type !== "constructor" && f.type !== "receive" && f.type !== "fallback"),
  `function initialize(${KEYT}, uint160 sqrtPriceX96) returns (int24)`,
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
  "function extsload(bytes32 slot) view returns (bytes32)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const ethersPoolId = (k) => keccak256(abi.encode(["address", "address", "uint24", "int24", "address"], [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));
const kt = (k) => [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks];
const keyArgs = (p) => [...p.args.key].map(String);
const ktS = (k) => kt(k).map(String);
// HOOK with the case of one letter flipped: a mistyped checksum
const badCase = (a) => { const i = [...a].findIndex((c, j) => j > 1 && /[a-fA-F]/.test(c)); const c = a[i]; return a.slice(0, i) + (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()) + a.slice(i + 1); };

const HOOK = getAddress("0x5b0b4e3f1c2a7d9e8f6a1b2c3d4e5f6a7b8c1080");
const COIN = getAddress("0x3333333333333333333333333333333333333333");
const PM = getAddress("0x1111111111111111111111111111111111111111");
const SV = getAddress("0x2222222222222222222222222222222222222222");
const OWNER = getAddress("0x4444444444444444444444444444444444444444");
const OTHER = getAddress("0x5555555555555555555555555555555555555555");
const WETH = getAddress("0x6666666666666666666666666666666666666666");
const KEEPER = getAddress("0x7777777777777777777777777777777777777777");
const E18 = 10n ** 18n, E9 = 10n ** 9n;

// ---------------------------------------------------------------- pure helpers

test("poolId matches keccak256(abi.encode(PoolKey)) computed with ethers", () => {
  const k = H.hookKey({ coin: COIN, tickSpacing: 60, hook: HOOK });
  assert.equal(k.currency0, NATIVE); assert.equal(k.currency1, COIN); assert.equal(k.fee, 0x800000); assert.equal(k.coinIs0, false);
  assert.equal(H.poolId(k), ethersPoolId(k));
  assert.equal(H.encodeKey(k), abi.encode(["address", "address", "uint24", "int24", "address"], kt(k)));
  // a hookless static-fee key (pools.trade style) and a wrapped-quote key where the coin sorts first
  const plain = { currency0: NATIVE, currency1: COIN, fee: 2500, tickSpacing: 25, hooks: NATIVE };
  assert.equal(H.poolId(plain), ethersPoolId(plain));
  const w = H.hookKey({ coin: getAddress("0x0000000000000000000000000000000000000abc"), quote: WETH, tickSpacing: 200, hook: HOOK });
  assert.equal(w.coinIs0, true); assert.equal(H.poolId(w), ethersPoolId(w));
  // fixed vector (all-ones key), so a change to the encoding can't hide behind ethers
  const v = { currency0: NATIVE, currency1: getAddress("0x0000000000000000000000000000000000000001"), fee: 0x800000, tickSpacing: 60, hooks: getAddress("0x0000000000000000000000000000000000001080") };
  assert.equal(H.poolId(v), ethersPoolId(v));
});

test("pools[poolId] storage slot matches StateLibrary (keccak(poolId, 6))", () => {
  const id = H.poolId(H.hookKey({ coin: COIN, tickSpacing: 60, hook: HOOK }));
  assert.equal(H.poolStateSlot(id), solidityPackedKeccak256(["bytes32", "uint256"], [id, 6]));
});

test("slot0: packed extsload word and StateView.getSlot0 return both decode", () => {
  const sqrt = 79228162514264337593543950336n * 3n, tick = -12345, proto = 0, lp = 2500;
  const word = (BigInt(lp) << 208n) | (BigInt(proto) << 184n) | ((BigInt(tick) & 0xffffffn) << 160n) | sqrt;
  assert.deepEqual(H.decodeSlot0Word(word), { sqrtPriceX96: sqrt, tick, protocolFee: proto, lpFee: lp });
  const ret = iface.encodeFunctionResult("getSlot0", [sqrt, tick, 7, lp]);
  assert.deepEqual(H.decodeSlot0Return(ret), { sqrtPriceX96: sqrt, tick, protocolFee: 7, lpFee: lp });
});

test("price helpers: sqrtPriceX96 ↔ coin price ↔ tick, and v4's price limits", () => {
  for (const [p, coinIs0, dC, dQ] of [[0.000002, false, 9, 18], [1500, true, 18, 6], [3.5e-9, false, 18, 18]]) {
    const sq = H.sqrtX96ForPrice(p, coinIs0, dC, dQ);
    assert.ok(Math.abs(H.coinPrice(sq, coinIs0, dC, dQ) / p - 1) < 1e-9);
    const t = H.tickAtCoinPrice(p, coinIs0, dC, dQ);
    const lo = H.coinPriceAtTick(t, coinIs0, dC, dQ), hi = H.coinPriceAtTick(t + 1, coinIs0, dC, dQ);
    assert.ok(p >= Math.min(lo, hi) * 0.9999999 && p <= Math.max(lo, hi) * 1.0000001, `tick ${t} brackets ${p}`);
  }
  assert.throws(() => H.sqrtX96ForPrice(1e-60, true, 18, 18), /outside/);
  assert.throws(() => H.sqrtX96ForPrice(0, true, 18, 18), /positive/);
  assert.throws(() => H.sqrtX96ForPrice(NaN, true, 18, 18), /positive/);
});

test("amounts for liquidity: below range only token0, above only token1, inside both", () => {
  const L = 10n ** 18n, sq = BigInt(Math.floor(H.sqrtAtTick(0) * 2 ** 96));
  const above = H.amountsForLiquidity(L, sq, 600, 1200), below = H.amountsForLiquidity(L, sq, -1200, -600), inside = H.amountsForLiquidity(L, sq, -600, 600);
  assert.ok(above.amount0 > 0 && above.amount1 === 0);
  assert.ok(below.amount0 === 0 && below.amount1 > 0);
  assert.ok(inside.amount0 > 0 && inside.amount1 > 0);
  // L * (sqrt(1) - sqrt(1.0001^-600)) for the token1 side of the inside range
  assert.ok(Math.abs(inside.amount1 / (1e18 * (1 - Math.pow(1.0001, -300))) - 1) < 1e-9);
});

const VAULT = { owner: OWNER, keeper: NATIVE, fee: 2500, minFee: 500, maxFee: 20000, lockUntil: 0n, paused: false,
  idle0: E18 / 10n, idle1: 0n, deposited0: E18, deposited1: 500_000n * E9, feesEarned0: E18 / 100n, feesEarned1: 1000n * E9, lastReshape: 1_700_000_000n, lastFeeChange: 1_700_000_100n };
const vaultTuple = (v) => [v.owner, v.keeper, v.fee, v.minFee, v.maxFee, v.lockUntil, v.paused, v.idle0, v.idle1, v.deposited0, v.deposited1, v.feesEarned0, v.feesEarned1, v.lastReshape, v.lastFeeChange];
const RANGES = [[-600, 0, 6000], [0, 1200, 4000]], LIQ = [10n ** 15n, 2n * 10n ** 15n];

test("decode vaultOf / rangesOf / positionAmounts as the hook ABI-encodes them", () => {
  const k = H.hookKey({ coin: COIN, tickSpacing: 60, hook: HOOK });
  const v = H.decodeVault(iface.encodeFunctionResult("vaultOf", vaultTuple({ ...VAULT, keeper: KEEPER, paused: true, lockUntil: 1_900_000_000n })));
  assert.equal(v.owner, OWNER); assert.equal(v.keeper, KEEPER); assert.equal(v.fee, 2500); assert.equal(v.minFee, 500); assert.equal(v.maxFee, 20000);
  assert.equal(v.lockUntil, 1_900_000_000); assert.equal(v.paused, true); assert.equal(v.idle0, E18 / 10n); assert.equal(v.deposited1, 500_000n * E9);
  assert.equal(v.feesEarned1, 1000n * E9); assert.equal(v.lastFeeChange, 1_700_000_100);
  const r = H.decodeRanges(iface.encodeFunctionResult("rangesOf", [RANGES, LIQ]));
  assert.deepEqual(r, [{ tickLower: -600, tickUpper: 0, weightBps: 6000, liquidity: LIQ[0] }, { tickLower: 0, tickUpper: 1200, weightBps: 4000, liquidity: LIQ[1] }]);
  assert.deepEqual(H.decodeRanges(iface.encodeFunctionResult("rangesOf", [[], []])), []);
  assert.deepEqual(H.decodePair(iface.encodeFunctionResult("positionAmounts", [5n, 7n])), { amount0: 5n, amount1: 7n });
  void k;
});

test("events: topics match ethers and FeeSet / Reshaped / Deposited decode", () => {
  for (const [name, ev] of Object.entries(H.PARSED)) assert.equal(ev.topic0, iface.getEvent(name).topicHash, name);
  const id = H.poolId(H.hookKey({ coin: COIN, tickSpacing: 60, hook: HOOK }));
  const f = iface.encodeEventLog("FeeSet", [id, 2500, 5000, KEEPER]);
  assert.deepEqual(H.decodeLog(H.PARSED.FeeSet, f), { poolId: id, oldFee: 2500n, newFee: 5000n, by: KEEPER });
  const r = H.decodeLog(H.PARSED.Reshaped, iface.encodeEventLog("Reshaped", [id, RANGES, LIQ, 1n, 2n, 3n, 4n]));
  assert.deepEqual(r.ranges, [[-600n, 0n, 6000n], [0n, 1200n, 4000n]]); assert.deepEqual(r.liquidityPerRange, LIQ);
  assert.equal(r.idle0, 1n); assert.equal(r.fees1, 4n);
  const d = H.decodeLog(H.PARSED.Deposited, iface.encodeEventLog("Deposited", [id, OWNER, 9n, 10n]));
  assert.equal(d.from, OWNER); assert.equal(d.amount1, 10n);
});

test("Truth Card: value now vs holding what went in, at today's price", () => {
  const sq = H.sqrtX96ForPrice(0.000002, false, 9, 18);
  const card = H.truthCard({ vault: VAULT, held: { amount0: 6n * E18 / 10n, amount1: 300_000n * E9 }, sqrtPriceX96: sq, coinIs0: false, decCoin: 9, decQuote: 18, coinSymbol: "MOON", quoteSymbol: "ETH",
    feeEvents: [{ block: 5, tx: "0xab", oldFee: 2500, newFee: 5000 }] });
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
  near(card.price, 0.000002);
  near(card.now.quote, 0.7); near(card.now.coin, 300000); near(card.now.value, 1.3);   // 0.6 + 0.1 idle ETH, 300k coin × 0.000002
  near(card.hold.value, 2.0);                                                          // 1 ETH + 500k coin × 0.000002
  near(card.vsHold, -0.7); near(card.vsHoldPct, -35);
  near(card.fees.value, 0.012);                                                        // 0.01 ETH + 1000 coin × 0.000002
  assert.equal(card.feeNowPct, 0.25); assert.deepEqual(card.feeHistory[0], { block: 5, tx: "0xab", from: 2500, to: 5000, fromPct: 0.25, toPct: 0.5 });
  assert.doesNotMatch(card.note, /e[-+]\d/);
  const empty = H.truthCard({ vault: { ...VAULT, deposited0: 0n, deposited1: 0n, idle0: 0n, feesEarned0: 0n, feesEarned1: 0n }, held: null, sqrtPriceX96: sq, coinIs0: false, decCoin: 9, decQuote: 18 });
  assert.equal(empty.vsHoldPct, null);
});

test("tx builders encode the spec's selectors and arguments (decoded with ethers)", () => {
  const k = H.hookKey({ coin: COIN, tickSpacing: 60, hook: HOOK });
  for (const n of ["initialize", "deposit", "configure", "setFee", "reshape", "withdraw", "exit", "claim", "extendLock", "transferOwnership", "pause", "unpause", "vaultOf", "rangesOf", "positionAmounts", "referenceOf", "keeperBounds", "anchorOf", "ackReference", "setMaxAnchorDrift", "getSlot0", "getLiquidity", "extsload", "approve", "allowance", "balanceOf"])
    assert.equal(H.SELECTORS[n], iface.getFunction(n).selector, n);
  for (const f of spec.fragments) assert.equal(H.SELECTORS[f.name], f.selector, `plan signature of ${f.name}`);
  const dec = (t) => iface.parseTransaction({ data: t.data, value: BigInt(t.value) });
  let t = H.build.initialize(31337, PM, k, 123456789n, "x");
  let p = dec(t); assert.equal(p.name, "initialize"); assert.deepEqual(keyArgs(p), ktS(k)); assert.equal(p.args.sqrtPriceX96, 123456789n); assert.equal(t.to, PM); assert.equal(t.value, "0x0");
  t = H.build.deposit(31337, HOOK, k, 5n * E18, 7n, "x"); p = dec(t);
  assert.equal(p.name, "deposit"); assert.equal(p.args.amount0, 5n * E18); assert.equal(p.args.amount1, 7n); assert.equal(BigInt(t.value), 5n * E18, "native currency0 goes as value");
  const kw = H.hookKey({ coin: COIN, quote: WETH, tickSpacing: 60, hook: HOOK });
  assert.equal(H.build.deposit(1, HOOK, kw, 5n, 7n, "x").value, "0x0", "no value when both sides are ERC-20");
  p = dec(H.build.configure(1, HOOK, k, KEEPER, 500, 20000, "x")); assert.equal(p.args.keeper, KEEPER); assert.equal(p.args.minFee, 500n); assert.equal(p.args.maxFee, 20000n);
  p = dec(H.build.extendLock(1, HOOK, k, 1_900_000_000, "x")); assert.equal(p.args.until, 1_900_000_000n);
  p = dec(H.build.withdraw(1, HOOK, k, OTHER, "x")); assert.equal(p.args.to, OTHER); assert.deepEqual(keyArgs(p), ktS(k));
  p = dec(H.build.approve(1, COIN, HOOK, 99n, "x")); assert.equal(p.args.spender, HOOK); assert.equal(p.args.amount, 99n);
  p = dec(H.build.exit(1, HOOK, k, "x")); assert.equal(p.name, "exit"); assert.deepEqual(keyArgs(p), ktS(k));
  p = dec(H.build.claim(1, HOOK, k, COIN, OTHER, "x")); assert.equal(p.name, "claim"); assert.equal(p.args.currency, COIN); assert.equal(p.args.to, OTHER);
  const all = H.build.configure(8453, HOOK, k, KEEPER, 500, 20000, "Plain words");
  assert.deepEqual(Object.keys(all).sort(), ["chainId", "data", "description", "to", "value"]);
});

test("every MorphHook function, event and error the server uses comes from the artifact ABI", () => {
  const real = new Interface(ART.abi);
  for (const [n, sel] of Object.entries(H.SELECTORS)) { const f = real.getFunction(n); if (f) assert.equal(sel, f.selector, n); }
  for (const n of ["deposit", "configure", "withdraw", "exit", "claim", "extendLock", "vaultOf", "rangesOf", "positionAmounts", "referenceOf", "keeperBounds", "anchorOf", "betaOpen", "admin", "allowedInitializer", "betaCap0", "betaCap1"])
    assert.ok(real.getFunction(n) && H.SELECTORS[n] === real.getFunction(n).selector, n);
  // round 4: gone from the contract, and the server never calls them
  for (const n of ["keeperEdges", "observationOf", "MIN_EDGE_BPS", "MAX_ANCHOR_DRIFT", "DEFAULT_ANCHOR_DRIFT", "MIN_KEEPER_RESHAPE_INTERVAL", "FEE_FLOOR"]) {
    assert.equal(real.getFunction(n), null, `${n} removed`); assert.equal(H.SELECTORS[n], undefined, `${n} not called`);
  }
  assert.deepEqual([H.RULES.minAnchorDrift, H.RULES.maxAnchorDrift, H.RULES.defaultAnchorDrift, H.RULES.refBudgetFactor, H.RULES.minEdgeBps, H.RULES.minKeeperReshapeInterval], [60, 2000, 300, 2, 1000, 600]);
  assert.deepEqual(Object.keys(H.EVENTS).sort(), real.fragments.filter((f) => f.type === "event").map((f) => f.name).sort());
  for (const [name, ev] of Object.entries(H.PARSED)) assert.equal(ev.topic0, real.getEvent(name).topicHash, name);
  for (const n of ["Exited", "Claimed", "InitializerAllowed", "BetaOpened"]) assert.ok(H.EVENTS[n], n);
  for (const n of H.HISTORY_EVENTS) assert.equal(H.PARSED[n].inputs[0].indexed && H.PARSED[n].inputs[0].type, "bytes32", n);
  assert.equal(Number(ART.hookFlags), H.HOOK_FLAGS);
  assert.equal(real.getFunction("vaultOf").outputs.length, 15);
  assert.deepEqual(ART.constructorArgs.map((a) => a.split(" ")[1]), ["poolManager", "admin", "defaultFee", "betaCap0", "betaCap1"]);
});

test("custom errors: every MorphHook error has a plain-English hint; WrappedError is unwrapped", () => {
  const names = new Interface(ART.abi).fragments.filter((f) => f.type === "error").map((f) => f.name);
  for (const n of ["SideRule", "CoreTooThin", "NotAdmin", "NotAllowed", "BetaIsOpen", "NotExited", "WrongCurrency", "KeeperTooSoon", "AnchorDrift", "EdgeGap", "BadDrift", "Locked", "NotOwner", "CapExceeded"]) assert.ok(names.includes(n), n);
  assert.ok(!names.includes("NoReference")); assert.equal(H.HOOK_ERRORS.NoReference, undefined);
  assert.ok(!names.includes("ReferenceDeviation")); assert.equal(H.HOOK_ERRORS.ReferenceDeviation, undefined, "removed in round 3");
  for (const n of names) {
    assert.ok(H.HOOK_ERRORS[n] && !/refused it/.test(H.HOOK_ERRORS[n]), `hint for ${n}`);
    const data = new Interface(ART.abi).encodeErrorResult(n, []);
    assert.equal(H.explainRevert(data), `${H.HOOK_ERRORS[n]} (${n})`, n);
  }
  const E = (n) => new Interface(ART.abi).encodeErrorResult(n, []);
  assert.equal(H.explainRevert(E("Locked")), "your lock hasn't ended yet (Locked)");
  assert.equal(H.explainRevert(E("NotOwner")), "only the pool's owner wallet can do this (NotOwner)");
  assert.equal(H.explainRevert(E("CapExceeded")), "beta deposit cap reached (CapExceeded)");
  assert.match(H.explainRevert(E("NotAllowed")), /closed beta.*allow-list/);
  assert.match(H.explainRevert(E("NotExited")), /exit/);
  const W = new Interface(["error WrappedError(address target, bytes4 selector, bytes reason, bytes details)"]);
  assert.match(H.explainRevert(W.encodeErrorResult("WrappedError", [HOOK, "0x6fe7e6eb", E("NotDynamicFee"), "0x"])), /dynamic-fee flag \(NotDynamicFee\)/);
  assert.match(H.explainRevert(W.encodeErrorResult("WrappedError", [HOOK, "0x6fe7e6eb", E("NotAllowed"), "0x"])), /allow-list.*\(NotAllowed\)/);
  assert.match(H.explainRevert(new Interface(["error TickLiquidityOverflow(int24 tick)"]).encodeErrorResult("TickLiquidityOverflow", [60])), /wider/);
  assert.equal(H.explainRevert("0x93dafdf1"), `${H.HOOK_ERRORS.SafeCastOverflow} (SafeCastOverflow)`);
  assert.equal(H.explainRevert("0x08c379a0" + abi.encode(["string"], ["nope"]).slice(2)), "nope");
  assert.equal(H.explainRevert("0xdeadbeef"), "error 0xdeadbeef"); assert.equal(H.explainRevert("0x"), null);
});

test("validation rejects junk", () => {
  assert.equal(H.address(COIN.toLowerCase()), COIN);
  assert.equal(H.address(HOOK.toLowerCase()), HOOK); assert.equal(H.address("0x" + HOOK.slice(2).toUpperCase()), HOOK);
  assert.throws(() => H.address(badCase(HOOK)), /checksum/);
  for (const j of ["", "0x123", "hello", null, 12, "0xZZ33333333333333333333333333333333333333"]) assert.throws(() => H.address(j), /0x address/);
  assert.equal(H.toUnits("1.5", 18), 15n * 10n ** 17n); assert.equal(H.toUnits("0.000000001", 9), 1n); assert.equal(H.toUnits("42", 0), 42n);
  for (const j of ["1e5", "-1", "1.", ".5", "1,5", "0x10", "1.0000000001", " ", "Infinity"]) assert.throws(() => H.toUnits(j, 9), /amount/);
  assert.equal(H.feePips(2500), 2500); assert.equal(H.feePips(undefined, "0.25"), 2500); assert.equal(H.feePips("500"), 500);
  for (const [v, p] of [[99, undefined], [50001, undefined], [1.5, undefined], ["abc", undefined], [undefined, "6"], [undefined, "-1"], [undefined, "0.000001"]]) assert.throws(() => H.feePips(v, p), /fee/);
  assert.throws(() => H.hookKey({ coin: NATIVE, tickSpacing: 60, hook: HOOK }), /same/);
  assert.throws(() => H.hookKey({ coin: COIN, tickSpacing: 0, hook: HOOK }), /tick spacing/);
  assert.ok(H.hasHookFlags(HOOK)); assert.ok(!H.hasHookFlags(COIN));
  for (const x of [0.000000123, 1234.56789, 0.5, 1e-12]) assert.doesNotMatch(H.plain(x), /e/);
  assert.equal(H.plain(0.000002), "0.000002");
});

test("v4 chain config: Base, BNB Chain, Robinhood Chain, checksummed, hook slot empty until deployed", () => {
  assert.deepEqual(["base", "bsc", "robinhood"].map((k) => V4_CHAINS[k].id), [8453, 56, 4663]);
  for (const k of ["base", "bsc", "robinhood"]) {
    const c = V4_CHAINS[k];
    for (const f of ["poolManager", "positionManager", "stateView", "quoter", "universalRouter", "permit2", "wrappedNative"]) assert.equal(c[f], getAddress(c[f]), `${k}.${f}`);
    assert.ok(c.rpcs.length > 0);
    if (!process.env[`MORPH_HOOK_${k.toUpperCase()}`]) assert.equal(c.hook, null);
  }
  assert.equal(V4_CHAINS.robinhood.poolManager.toLowerCase(), "0x8366a39cc670b4001a1121b8f6a443a643e40951");
  assert.equal(V4_CHAINS.base.poolManager.toLowerCase(), "0x498581ff718922c3f8e6a244956af099b2652b2b");
  assert.equal(V4_CHAINS.bsc.poolManager.toLowerCase(), "0x28e2ea090877bf75740558f6bfb36a5ffee9e9df");
});

// ---------------------------------------------------------------- the API, against a mocked chain

const NOW = Math.floor(Date.now() / 1000);
V4_CHAINS.local = { id: 31337, name: "Local test chain", native: "ETH", explorer: "", rpcs: ["http://mock.rpc"], poolManager: PM, stateView: SV,
  positionManager: PM, quoter: PM, universalRouter: PM, permit2: PM, wrappedNative: WETH, dexes: {}, logRange: 1000, logChunks: 2, hook: HOOK, hookFromBlock: 0 };
const KEY60 = H.hookKey({ coin: COIN, tickSpacing: 60, hook: HOOK }), ID60 = H.poolId(KEY60);
const KEY200 = H.hookKey({ coin: COIN, tickSpacing: 200, hook: HOOK }), ID200 = H.poolId(KEY200);
const PRICE = 0.000002, SQ = H.sqrtX96ForPrice(PRICE, false, 9, 18);
const PT_ID = H.poolId({ currency0: NATIVE, currency1: COIN, fee: 2500, tickSpacing: 25, hooks: NATIVE }); // a pools.trade-style pool
let S;
function reset() {
  S = {
    slot0: { [ID60]: SQ, [PT_ID]: H.sqrtX96ForPrice(0.0000025, false, 9, 18) }, liq: { [ID60]: 3n * 10n ** 15n, [PT_ID]: 10n ** 18n },
    vault: { ...VAULT }, held: [6n * E18 / 10n, 300_000n * E9], caps: [10n * E18, 10n ** 30n],
    bal: 10n ** 30n, allow: 0n, eth: 50n * E18, revert: null, logsQueried: [],
    ref: [-4, 1990n, BigInt(NOW - 30)], betaOpen: false, allowed: new Set([OWNER]), admin: KEEPER, placed: true, pending: NATIVE, claims: [0n, 0n], kb: [-4, 0, 5, true, -60, 60, true],
    anchor: [0, 300, 120, 600],
  };
}
const ok = (result) => ({ result });
function rpcAnswer(method, params) {
  if (method === "eth_getCode") return ok(params[0].toLowerCase() === COIN.toLowerCase() || params[0].toLowerCase() === WETH.toLowerCase() ? "0x6080" : "0x");
  if (method === "eth_blockNumber") return ok("0x7d0");
  if (method === "eth_getBalance") return ok("0x" + S.eth.toString(16));
  if (method === "eth_getLogs") {
    const f = params[0]; S.logsQueried.push(f);
    if (f.topics[1] !== ID60 || getAddress(f.address) !== HOOK) return ok([]);
    const logs = [];
    const mk = (name, args, block, i) => ({ ...iface.encodeEventLog(name, args), blockNumber: "0x" + block.toString(16), logIndex: "0x" + i.toString(16), transactionHash: "0x" + String(block).padStart(64, "0") });
    if (Number(f.fromBlock) <= 1500 && Number(f.toBlock) >= 1500) logs.push(mk("Reshaped", [ID60, RANGES, LIQ, 1n, 2n, 3n * E18 / 1000n, 0n], 1500, 1), mk("FeeSet", [ID60, 2500, 5000, KEEPER], 1500, 0));
    if (Number(f.fromBlock) <= 900 && Number(f.toBlock) >= 900) logs.push(mk("Deposited", [ID60, OWNER, E18, 500_000n * E9], 900, 0));
    if (S.anchorLog && Number(f.fromBlock) <= 1700 && Number(f.toBlock) >= 1700) logs.push(mk("AnchorSet", [ID60, 120, 300], 1700, 0));
    if (Number(f.fromBlock) <= 1800 && Number(f.toBlock) >= 1800) logs.push(mk("Exited", [ID60, 2n * E18, 400_000n * E9], 1800, 0), mk("Claimed", [ID60, COIN, OWNER, 400_000n * E9], 1800, 1), mk("PausedSet", [ID60, true], 1800, 2));
    return ok(logs);
  }
  if (method !== "eth_call") return { error: { code: -32601, message: "method not found" } };
  const { to, data } = params[0], tx = iface.parseTransaction({ data });
  const T = getAddress(to);
  const R = (name, vals) => ok(iface.encodeFunctionResult(name, vals));
  if (T === COIN || T === WETH) {
    if (tx.name === "symbol") return R("symbol", [T === COIN ? "MOON" : "WETH"]);
    if (tx.name === "decimals") return R("decimals", [T === COIN ? 9 : 18]);
    if (tx.name === "balanceOf") return R("balanceOf", [S.bal]);
    if (tx.name === "allowance") return R("allowance", [S.allow]);
  }
  if (T === SV) {
    if (tx.name === "getSlot0") return R("getSlot0", [S.slot0[tx.args.poolId] ?? 0n, 0, 0, 0]);
    if (tx.name === "getLiquidity") return R("getLiquidity", [S.liq[tx.args.poolId] ?? 0n]);
  }
  if (S.revert && ["initialize", "deposit", "configure", "extendLock", "withdraw", "exit", "claim", "transferOwnership", "acceptOwnership", "ackReference", "setMaxAnchorDrift"].includes(tx.name)) return { error: { code: 3, message: "execution reverted", data: S.revert } };
  if (T === HOOK) {
    if (tx.name === "vaultOf") return R("vaultOf", H.poolId(Object.fromEntries(["currency0", "currency1", "fee", "tickSpacing", "hooks"].map((k, i) => [k, tx.args.key[i]]))) === ID60 ? vaultTuple(S.vault) : vaultTuple({ ...VAULT, owner: NATIVE }));
    if (tx.name === "rangesOf") return R("rangesOf", S.placed ? [RANGES, LIQ] : [[], []]);
    if (tx.name === "referenceOf") return R("referenceOf", S.ref);
    if (tx.name === "pendingOwnerOf") return R("pendingOwnerOf", [S.pending]);
    if (tx.name === "claimsOf") return R("claimsOf", S.claims);
    if (tx.name === "keeperBounds") return R("keeperBounds", S.kb);
    if (tx.name === "anchorOf") return R("anchorOf", S.anchor);
    if (tx.name === "betaOpen") return R("betaOpen", [S.betaOpen]);
    if (tx.name === "admin") return R("admin", [S.admin]);
    if (tx.name === "allowedInitializer") return R("allowedInitializer", [S.allowed.has(getAddress(tx.args[0]))]);
    if (tx.name === "positionAmounts") return R("positionAmounts", S.held);
    if (tx.name === "betaCap0") return R("betaCap0", [S.caps[0]]);
    if (tx.name === "betaCap1") return R("betaCap1", [S.caps[1]]);
    return ok("0x");
  }
  if (T === PM && tx.name === "initialize") return ok(abi.encode(["int24"], [0]));
  return { error: { code: 3, message: "execution reverted", data: "0x" } };
}
globalThis.fetch = async (url, init) => {
  assert.equal(url, "http://mock.rpc");
  const { method, params } = JSON.parse(init.body);
  const a = rpcAnswer(method, params);
  return { json: async () => ({ jsonrpc: "2.0", id: 1, ...a }) };
};
const get = async (qs) => { const r = await handler(new Request("http://x/api/evm-hook?" + qs)); return { status: r.status, body: await r.json() }; };
const post = async (body) => { const r = await handler(new Request("http://x/api/evm-hook", { method: "POST", body: JSON.stringify(body) })); return { status: r.status, body: await r.json() }; };
const base = { chain: "local", coin: COIN };

test("GET with no chain lists the chains and their v4 contracts", async () => {
  reset();
  const { status, body } = await get("");
  assert.equal(status, 200);
  assert.equal(body.chains.robinhood.id, 4663); assert.equal(body.chains.base.stateView, V4_CHAINS.base.stateView);
  assert.equal(body.dynamicFeeFlag, 0x800000); assert.deepEqual(body.feeBounds, [100, 50000]); assert.equal(body.defaultTickSpacing, 60);
});

test("GET an existing hook pool: state, vault, ranges, Truth Card and history", async () => {
  reset();
  const { status, body } = await get(`chain=local&coin=${COIN.toLowerCase()}`);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.exists, true); assert.equal(body.poolId, ID60); assert.equal(body.official, true);
  assert.deepEqual(body.key, { currency0: NATIVE, currency1: COIN, fee: 0x800000, tickSpacing: 60, hooks: HOOK });
  assert.equal(body.coin.symbol, "MOON"); assert.equal(body.coin.decimals, 9); assert.equal(body.quote.symbol, "ETH");
  assert.ok(Math.abs(body.pool.price - PRICE) < 1e-12);
  assert.equal(body.vault.owner, OWNER); assert.equal(body.vault.keeper, null); assert.equal(body.vault.feePct, 0.25); assert.equal(body.vault.locked, false);
  assert.ok(Math.abs(body.vault.deposited.coin - 500000) < 1e-6 && Math.abs(body.vault.deposited.quote - 1) < 1e-12);
  assert.equal(body.ranges.length, 2); assert.equal(body.ranges[0].weightBps, 6000);
  assert.ok(body.ranges[0].priceLow < body.ranges[0].priceHigh);
  // value now and holding both at the hook's reference price (keeperBounds.ref), not the spot price
  assert.equal(body.truthCard.priceBasis, "reference"); assert.ok(Math.abs(body.truthCard.price / H.coinPriceAtTick(-4, false, 9, 18) - 1) < 1e-12);
  assert.ok(Math.abs(body.truthCard.spotPrice - PRICE) < 1e-12);
  { const pr = body.truthCard.price, nowV = 0.6 + 0.1 + (300000 + 0) * pr, holdV = 1 + 500000 * pr;
    assert.ok(Math.abs(body.truthCard.vsHold - (nowV - holdV)) < 1e-9, `${body.truthCard.vsHold} vs ${nowV - holdV}`); }
  assert.equal(body.truthCard.feeHistory.length, 1); assert.equal(body.truthCard.feeHistory[0].toPct, 0.5);
  assert.equal(body.truthCard.reshapes.length, 1); assert.equal(body.truthCard.reshapes[0].ranges[1].tickUpper, 1200);
  assert.equal(body.history.deposits.length, 1); assert.equal(body.history.deposits[0].from, OWNER); assert.ok(Math.abs(body.history.deposits[0].coin - 500000) < 1e-6);
  assert.deepEqual({ ...body.reference, price: undefined }, { tick: -4, price: undefined, advancedTo: NOW - 30, observationBlock: 1990, deviation: 4, advancing: true, reshapeOk: true });
  assert.ok(Math.abs(body.reference.price / H.coinPriceAtTick(-4, false, 9, 18) - 1) < 1e-12);
  assert.equal(body.observation, undefined, "observationOf is gone (round 4)");
  assert.equal(body.beta.open, false); assert.equal(body.beta.admin, KEEPER); assert.ok(Math.abs(body.beta.caps.quote - 10) < 1e-12); assert.equal(body.beta.allowed, undefined);
  assert.equal(body.history.exits.length, 1); assert.ok(Math.abs(body.history.exits[0].quote - 2) < 1e-12); assert.ok(Math.abs(body.history.exits[0].coin - 400000) < 1e-6);
  assert.deepEqual(body.history.claims[0], { block: 1800, tx: "0x" + "1800".padStart(64, "0"), currency: COIN, symbol: "MOON", to: OWNER, amount: 400000 });
  assert.equal(body.history.pauses[0].paused, true);
  assert.equal(body.history.fromBlock, 1); assert.equal(body.history.toBlock, 2000); assert.equal(body.history.complete, true);
  // bounded: 2 chunks of 1000 blocks, filtered to this hook and this pool
  assert.equal(S.logsQueried.length, 2);
  for (const f of S.logsQueried) { assert.ok(Number(f.toBlock) - Number(f.fromBlock) < 1000); assert.equal(f.topics[1], ID60); assert.equal(f.topics[0].length, H.HISTORY_EVENTS.length); }
});

test("GET a pool that doesn't exist yet suggests the price from the coin's hookless v4 pool", async () => {
  reset();
  const { body } = await get(`chain=local&coin=${COIN}&tickSpacing=200`);
  assert.equal(body.exists, false); assert.equal(body.canCreate, false, "closed beta, no wallet given"); assert.equal(body.poolId, ID200);
  assert.match(body.market.source, /v4 pool \(fee 0.25%, no hook\)/); assert.ok(Math.abs(body.market.price - 0.0000025) < 1e-12);
  assert.equal(MARKET_KEYS[0].join(), "2500,25");
  assert.match(body.note, /closed beta/);
  let r = await get(`chain=local&coin=${COIN}&tickSpacing=200&wallet=${OWNER.toLowerCase()}`);
  assert.deepEqual({ open: r.body.beta.open, wallet: r.body.beta.wallet, onAllowList: r.body.beta.onAllowList, allowed: r.body.beta.allowed, canCreate: r.body.canCreate }, { open: false, wallet: OWNER, onAllowList: true, allowed: true, canCreate: true });
  r = await get(`chain=local&coin=${COIN}&tickSpacing=200&wallet=${OTHER}`);
  assert.equal(r.body.beta.allowed, false); assert.equal(r.body.canCreate, false);
  S.betaOpen = true;
  r = await get(`chain=local&coin=${COIN}&tickSpacing=200&wallet=${OTHER}`);
  assert.equal(r.body.beta.allowed, true); assert.equal(r.body.beta.onAllowList, false); assert.doesNotMatch(r.body.note, /closed beta/);
  assert.equal((await get(`chain=local&coin=${COIN}&wallet=0xnope`)).status, 400);
});

test("GET junk: unknown chain, bad coin, bad tick spacing, non-contract coin, unflagged hook is marked unofficial", async () => {
  reset();
  assert.equal((await get(`chain=solana&coin=${COIN}`)).status, 400);
  assert.equal((await get(`chain=local&coin=0x1234`)).status, 400);
  assert.equal((await get(`chain=local&coin=${COIN}&tickSpacing=61`)).status, 400);
  assert.equal((await get(`chain=local&coin=${OTHER}`)).status, 400);
  assert.equal((await get(`chain=local&coin=${COIN}&quote=usdc`)).status, 400);
  const r = await get(`chain=local&coin=${COIN}&hook=${OTHER}&history=0`);
  assert.equal(r.status, 200); assert.equal(r.body.official, false); assert.equal(r.body.hook, OTHER);
});

test("POST create: PoolManager.initialize with the hook key at the given or market price", async () => {
  reset();
  let { status, body } = await post({ ...base, action: "create", from: OWNER, tickSpacing: 200, price: "0.000003" });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.txs.length, 1); const t = body.txs[0];
  assert.equal(t.to, PM); assert.equal(t.chainId, 31337); assert.equal(t.value, "0x0"); assert.match(t.description, /0\.000003 ETH per MOON/);
  const p = iface.parseTransaction({ data: t.data });
  assert.equal(p.name, "initialize"); assert.deepEqual(keyArgs(p), ktS(KEY200));
  assert.equal(p.args.sqrtPriceX96, H.sqrtX96ForPrice(0.000003, false, 9, 18));
  ({ status, body } = await post({ ...base, action: "create", from: OWNER, tickSpacing: 200 }));
  assert.equal(status, 200); assert.match(body.priceSource, /v4 pool/); assert.ok(Math.abs(body.price - 0.0000025) < 1e-12);
  assert.equal((await post({ ...base, action: "create", from: OWNER })).status, 400, "already exists at tickSpacing 60");
  ({ status, body } = await post({ ...base, action: "create", from: OTHER, tickSpacing: 200, price: "0.000003" }));
  assert.equal(status, 400); assert.match(body.error, /allow-list.*\(NotAllowed\)/);
  S.betaOpen = true; assert.equal((await post({ ...base, action: "create", from: OTHER, tickSpacing: 200, price: "0.000003" })).status, 200, "open beta: anyone");
  S.betaOpen = false;
  for (const price of ["-1", "0", "abc", "1e-6"]) assert.equal((await post({ ...base, action: "create", from: OWNER, tickSpacing: 200, price })).status, 400, price);
});

test("POST deposit: owner only, approvals first, native ETH as value, beta cap", async () => {
  reset();
  assert.equal((await post({ ...base, action: "deposit", from: OTHER, amountCoin: "1000" })).status, 403);
  let { status, body } = await post({ ...base, action: "deposit", from: OWNER, amountCoin: "1000.5", amountQuote: "0.25" });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.txs.length, 2);
  const [ap, dep] = body.txs;
  let p = iface.parseTransaction({ data: ap.data }); assert.equal(ap.to, COIN); assert.equal(p.name, "approve"); assert.equal(p.args.spender, HOOK); assert.equal(p.args.amount, 10005n * E9 / 10n);
  p = iface.parseTransaction({ data: dep.data, value: BigInt(dep.value) });
  assert.equal(dep.to, HOOK); assert.equal(p.name, "deposit"); assert.equal(p.args.amount0, E18 / 4n); assert.equal(p.args.amount1, 10005n * E9 / 10n);
  assert.equal(BigInt(dep.value), E18 / 4n); assert.match(dep.description, /1000\.5 MOON and 0\.25 ETH/);
  S.allow = 10n ** 30n;
  ({ body } = await post({ ...base, action: "deposit", from: OWNER, amountCoin: "1" })); assert.equal(body.txs.length, 1);
  ({ body } = await post({ ...base, action: "approve", from: OWNER, amountCoin: "1" })); assert.equal(body.txs.length, 0); assert.match(body.note, /Already approved/);
  ({ status, body } = await post({ ...base, action: "deposit", from: OWNER, amountQuote: "9.5" })); assert.equal(status, 400); assert.match(body.error, /beta cap/);
  S.bal = 0n; assert.equal((await post({ ...base, action: "deposit", from: OWNER, amountCoin: "1" })).status, 400);
  for (const j of [{}, { amountCoin: "0" }, { amountCoin: "1e3" }, { amountCoin: "-5" }, { amountCoin: "0.0000000001" }]) assert.equal((await post({ ...base, action: "deposit", from: OWNER, ...j })).status, 400, JSON.stringify(j));
});

test("POST configure / extendLock / withdraw build the right calls and refuse bad input", async () => {
  reset();
  let { status, body } = await post({ ...base, action: "configure", from: OWNER, keeper: KEEPER, minFeePct: "0.05", maxFee: 30000 });
  assert.equal(status, 200, JSON.stringify(body));
  let p = iface.parseTransaction({ data: body.txs[0].data });
  assert.equal(p.name, "configure"); assert.equal(p.args.keeper, KEEPER); assert.equal(p.args.minFee, 500n); assert.equal(p.args.maxFee, 30000n);
  assert.match(body.txs[0].description, /between 0.05% and 3%/);
  for (const j of [{ minFee: 5000, maxFee: 1000 }, { maxFee: 60000 }, { minFee: 50 }, { keeper: "0xnope" }, { keeper: HOOK }]) assert.equal((await post({ ...base, action: "configure", from: OWNER, ...j })).status, 400, JSON.stringify(j));
  ({ body } = await post({ ...base, action: "configure", from: OWNER, keeper: "" })); assert.equal(iface.parseTransaction({ data: body.txs[0].data }).args.keeper, NATIVE);

  ({ status, body } = await post({ ...base, action: "extendLock", from: OWNER, days: 30 }));
  assert.equal(status, 200); p = iface.parseTransaction({ data: body.txs[0].data });
  assert.ok(Math.abs(Number(p.args.until) - (NOW + 30 * 86400)) < 60);
  for (const j of [{ until: String(NOW - 10) }, { until: String(Date.now() + 1e7) }, { until: "soon" }, { days: "-1" }, { days: 99999 }, {}]) assert.equal((await post({ ...base, action: "extendLock", from: OWNER, ...j })).status, 400, JSON.stringify(j));
  S.vault.lockUntil = BigInt(NOW + 1000);
  assert.equal((await post({ ...base, action: "extendLock", from: OWNER, until: String(NOW + 500) })).status, 400, "can only extend");
  ({ status, body } = await post({ ...base, action: "withdraw", from: OWNER })); assert.equal(status, 400); assert.match(body.error, /locked until/);
  S.vault.lockUntil = 0n;
  ({ status, body } = await post({ ...base, action: "withdraw", from: OWNER, to: OTHER.toLowerCase() }));
  assert.equal(status, 200); p = iface.parseTransaction({ data: body.txs[0].data }); assert.equal(p.name, "withdraw"); assert.equal(p.args.to, OTHER);
  assert.equal((await post({ ...base, action: "withdraw", from: OTHER })).status, 403);
});

test("POST exit then claim: after the lock, owner only, claim needs exit first and a pool currency", async () => {
  reset();
  S.vault.lockUntil = BigInt(NOW + 1000);
  let { status, body } = await post({ ...base, action: "exit", from: OWNER }); assert.equal(status, 400); assert.match(body.error, /locked until/);
  S.vault.lockUntil = 0n;
  assert.equal((await post({ ...base, action: "exit", from: OTHER })).status, 403);
  ({ status, body } = await post({ ...base, action: "exit", from: OWNER }));
  assert.equal(status, 200); let p = iface.parseTransaction({ data: body.txs[0].data });
  assert.equal(p.name, "exit"); assert.deepEqual(keyArgs(p), ktS(KEY60)); assert.equal(body.txs[0].to, HOOK); assert.match(body.txs[0].description, /Nothing leaves the hook/);
  ({ status, body } = await post({ ...base, action: "claim", from: OWNER, currency: "coin" })); assert.equal(status, 400); assert.match(body.error, /exit\), then claim \(NotExited\)/);
  S.placed = false;
  ({ status, body } = await post({ ...base, action: "claim", from: OWNER, currency: "coin" })); assert.equal(status, 400); assert.match(body.error, /no MOON in the vault/);
  ({ status, body } = await post({ ...base, action: "claim", from: OWNER, currency: "quote", to: OTHER }));
  assert.equal(status, 200, JSON.stringify(body)); p = iface.parseTransaction({ data: body.txs[0].data });
  assert.equal(p.name, "claim"); assert.equal(p.args.currency, NATIVE); assert.equal(p.args.to, OTHER); assert.equal(body.amount, 0.1); assert.match(body.txs[0].description, /0\.1 ETH/);
  S.vault.idle1 = 5n * E9;
  ({ body } = await post({ ...base, action: "claim", from: OWNER, currency: COIN.toLowerCase() })); p = iface.parseTransaction({ data: body.txs[0].data });
  assert.equal(p.args.currency, COIN); assert.equal(p.args.to, OWNER);
  ({ status, body } = await post({ ...base, action: "claim", from: OWNER, currency: WETH })); assert.equal(status, 400); assert.match(body.error, /WrongCurrency/);
  for (const currency of ["", "eth", "0x12", undefined]) assert.equal((await post({ ...base, action: "claim", from: OWNER, currency })).status, 400, String(currency));
  S.revert = new Interface(ART.abi).encodeErrorResult("TransferFailed", []);
  ({ status, body } = await post({ ...base, action: "claim", from: OWNER, currency: "coin" })); assert.equal(status, 400); assert.match(body.error, /token transfer failed \(TransferFailed\)/);
});

test("GET: claims after exit, keeperBounds (near/far, d), anchor band, keeperEdges; reshapeOk from the band; Truth Card counts claims", async () => {
  reset();
  let { body } = await get(`chain=local&coin=${COIN}&history=0&t=kb1`);
  assert.deepEqual(body.claims, { coin: 0, quote: 0 });
  const kb = body.keeperBounds;
  assert.deepEqual({ ref: kb.ref, tick: kb.tick, d: kb.d, near: kb.near, deviation: kb.deviation, reshapeOk: kb.reshapeOk }, { ref: -4, tick: 0, d: 5, near: true, deviation: 4, reshapeOk: true });
  assert.equal(kb.band.tickLower, -9); assert.equal(kb.band.tickUpper, 1); assert.ok(kb.band.priceLow < kb.band.priceHigh);
  assert.equal(kb.between.tickLower, -4); assert.equal(kb.between.tickUpper, 0);
  // the owner's anchor band (anchorOf): ±300 ticks around tick 0, price inside → the keeper may reshape
  const a = body.anchor;
  assert.equal(a.tick, 0); assert.equal(a.drift, 300); assert.equal(a.driftPct, 3.05); assert.equal(a.spotInBand, true); assert.equal(a.waitingForOwner, false);
  assert.deepEqual([a.band.tickLower, a.band.tickUpper], [-300, 300]); assert.ok(a.band.priceLow < a.price && a.price < a.band.priceHigh);
  assert.deepEqual(a.limits, { min: 60, max: 2000, default: 300 });
  assert.deepEqual(a.budget, { used: 120, total: 600, pct: 20, frozen: false, warn: false });
  assert.deepEqual({ ...body.keeperEdges, bidPrice: undefined, askPrice: undefined }, { bidEdge: -60, askEdge: 60, spotCovered: true, bidPrice: undefined, askPrice: undefined });
  assert.ok(Number.isFinite(body.keeperEdges.bidPrice) && Number.isFinite(body.keeperEdges.askPrice));
  assert.equal(body.reference.reshapeOk, true); assert.equal(body.reference.deviation, 4); assert.equal(body.reference.advancing, true);
  const n0 = body.truthCard.now;
  // the price walks out of the anchor band: the keeper waits for the owner (AnchorDrift), whatever the 200-tick distance
  S.kb = [-30, 0, 5, false, -60, 60, false]; S.anchor = [-700, 300, 120, 600]; S.claims = [E18, 1000n * E9];
  ({ body } = await get(`chain=local&coin=${COIN}&history=0&t=kb2`));
  assert.equal(body.keeperBounds.near, false); assert.equal(body.anchor.spotInBand, false); assert.equal(body.anchor.waitingForOwner, true);
  assert.equal(body.keeperBounds.reshapeOk, false); assert.equal(body.reference.reshapeOk, false); assert.equal(body.reference.advancing, false, "price outside the vault's ranges: the reference doesn't move");
  assert.deepEqual(body.claims, { coin: 1000, quote: 1 });
  assert.ok(Math.abs(body.truthCard.now.quote - n0.quote - 1) < 1e-12 && Math.abs(body.truthCard.now.coin - n0.coin - 1000) < 1e-6, "claims count in value now");
  // the keeper's 10-minute clock: lastReshape + 600 s
  assert.equal(body.keeperBounds.keeperReadyAt, Number(VAULT.lastReshape) + 600);
  // claim pays claims + idle
  S.placed = false; S.vault.idle1 = 0n; S.claims = [0n, 7n * E9];
  const r = await post({ ...base, action: "claim", from: OWNER, currency: "coin" });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.amount, 7); assert.match(r.body.txs[0].description, /7 MOON/);
  assert.equal(H.RULES.minKeeperReshapeInterval, 600); assert.equal(H.RULES.coreMaxWidthSpacings, 8); assert.equal(H.RULES.minEdgeBps, 1000); assert.equal(H.RULES.maxReshapeDeviation, undefined);
  assert.match(H.explainRevert(new Interface(ART.abi).encodeErrorResult("KeeperTooSoon", [])), /once every 10 minutes: it waits and retries \(KeeperTooSoon\)/);
  assert.match(H.explainRevert(new Interface(ART.abi).encodeErrorResult("AnchorDrift", [])), /anchor band.*approves the new price level \(AnchorDrift\)/);
});

test("GET anchor budget: 2 × the band between approvals; warn at 80%; frozen when spent (the reference stops, the keeper waits for the owner)", async () => {
  reset();
  S.anchor = [0, 300, 480, 600];
  let { body } = await get(`chain=local&coin=${COIN}&history=0&t=b1`);
  assert.deepEqual(body.anchor.budget, { used: 480, total: 600, pct: 80, frozen: false, warn: true });
  assert.equal(body.anchor.waitingForOwner, false); assert.equal(body.reference.advancing, true);
  S.anchor = [0, 300, 600, 600];
  ({ body } = await get(`chain=local&coin=${COIN}&history=0&t=b2`));
  assert.deepEqual(body.anchor.budget, { used: 600, total: 600, pct: 100, frozen: true, warn: true });
  assert.equal(body.anchor.spotInBand, true); assert.equal(body.anchor.waitingForOwner, true, "frozen reference: the owner should compare and approve");
  assert.equal(body.reference.advancing, false, "a spent budget freezes the reference even with liquidity at the price");
  assert.equal(body.keeperBounds.reshapeOk, true, "nothing reverts: shapes still pass around the frozen reference");
});

test("POST ackReference and setMaxAnchorDrift: owner only, drift 60..2000 ticks", async () => {
  reset();
  let { status, body } = await post({ ...base, action: "ackReference", from: OWNER });
  assert.equal(status, 200, JSON.stringify(body));
  let p = iface.parseTransaction({ data: body.txs[0].data });
  assert.equal(p.name, "ackReference"); assert.deepEqual(keyArgs(p), ktS(KEY60)); assert.equal(body.txs[0].to, HOOK); assert.equal(body.txs[0].value, "0x0");
  assert.match(body.txs[0].description, /new anchor.*checking the market/);
  assert.equal((await post({ ...base, action: "ackReference", from: OTHER })).status, 403);
  ({ status, body } = await post({ ...base, action: "setMaxAnchorDrift", from: OWNER, drift: 600 }));
  assert.equal(status, 200, JSON.stringify(body)); p = iface.parseTransaction({ data: body.txs[0].data });
  assert.equal(p.name, "setMaxAnchorDrift"); assert.equal(p.args.maxDrift, 600n); assert.equal(body.drift, 600); assert.equal(body.driftPct, 6.18);
  assert.match(body.txs[0].description, /±600 ticks \(about ±6.18%\)/);
  ({ body } = await post({ ...base, action: "setMaxAnchorDrift", from: OWNER, maxDrift: "60" })); assert.equal(iface.parseTransaction({ data: body.txs[0].data }).args.maxDrift, 60n);
  ({ body } = await post({ ...base, action: "setMaxAnchorDrift", from: OWNER, drift: 2000 })); assert.equal(iface.parseTransaction({ data: body.txs[0].data }).args.maxDrift, 2000n);
  for (const drift of [59, 2001, 0, -300, "3%", "300.5", "", undefined, 65536]) assert.equal((await post({ ...base, action: "setMaxAnchorDrift", from: OWNER, drift })).status, 400, String(drift));
  ({ status, body } = await post({ ...base, action: "setMaxAnchorDrift", from: OWNER, drift: 59 })); assert.match(body.error, /BadDrift/);
  assert.equal((await post({ ...base, action: "setMaxAnchorDrift", from: OTHER, drift: 300 })).status, 403);
  S.revert = new Interface(ART.abi).encodeErrorResult("NotOwner", []);
  ({ status, body } = await post({ ...base, action: "ackReference", from: OWNER })); assert.equal(status, 400); assert.match(body.error, /NotOwner/);
});

test("GET history includes AnchorSet", async () => {
  reset(); S.anchorLog = true;
  const { body } = await get(`chain=local&coin=${COIN}&t=anch`);
  assert.equal(body.history.anchors.length, 1);
  assert.deepEqual({ ...body.history.anchors[0], price: undefined }, { block: 1700, tx: "0x" + "1700".padStart(64, "0"), anchorTick: 120, maxAnchorDrift: 300, price: undefined });
  assert.ok(Math.abs(body.history.anchors[0].price / H.coinPriceAtTick(120, false, 9, 18) - 1) < 1e-12);
});

test("GET shows the pending owner (null when none)", async () => {
  reset();
  let { body } = await get(`chain=local&coin=${COIN}&history=0`);
  assert.equal(body.vault.pendingOwner, null);
  S.pending = OTHER;
  ({ body } = await get(`chain=local&coin=${COIN}&history=0&t=1`));
  assert.equal(body.vault.pendingOwner, OTHER);
});

test("POST transferOwnership (owner only) then acceptOwnership (built for the pending owner only)", async () => {
  reset();
  let { status, body } = await post({ ...base, action: "transferOwnership", from: OWNER, newOwner: OTHER.toLowerCase() });
  assert.equal(status, 200, JSON.stringify(body));
  let p = iface.parseTransaction({ data: body.txs[0].data });
  assert.equal(p.name, "transferOwnership"); assert.deepEqual(keyArgs(p), ktS(KEY60)); assert.equal(p.args.newOwner, OTHER);
  assert.equal(body.txs[0].to, HOOK); assert.equal(body.txs[0].value, "0x0"); assert.equal(body.newOwner, OTHER); assert.match(body.txs[0].description, /keeper is cleared/);
  assert.equal((await post({ ...base, action: "transferOwnership", from: OTHER, newOwner: KEEPER })).status, 403, "only the owner names a new owner");
  for (const newOwner of [undefined, "", "0xnope", NATIVE, OWNER, HOOK, badCase(getAddress("0x8ba1f109551bd432803012645ac136ddd64dba72"))]) assert.equal((await post({ ...base, action: "transferOwnership", from: OWNER, newOwner })).status, 400, String(newOwner));

  ({ status, body } = await post({ ...base, action: "acceptOwnership", from: OTHER })); assert.equal(status, 400, "nobody named yet"); assert.match(body.error, /no new owner/);
  S.pending = OTHER;
  ({ status, body } = await post({ ...base, action: "acceptOwnership", from: OTHER }));
  assert.equal(status, 200, JSON.stringify(body));
  p = iface.parseTransaction({ data: body.txs[0].data });
  assert.equal(p.name, "acceptOwnership"); assert.deepEqual(keyArgs(p), ktS(KEY60)); assert.equal(body.txs[0].to, HOOK); assert.match(body.txs[0].description, /keeper is cleared/);
  ({ status, body } = await post({ ...base, action: "acceptOwnership", from: OWNER })); assert.equal(status, 403, "the current owner can't accept for the pending one"); assert.match(body.error, /NotPendingOwner/);
  assert.equal((await post({ ...base, action: "acceptOwnership", from: KEEPER })).status, 403);
  // the pending owner gets nothing else: every other action is still owner-only
  for (const action of ["exit", "configure", "extendLock", "withdraw", "transferOwnership"]) assert.equal((await post({ ...base, action, from: OTHER, newOwner: KEEPER, days: 1 })).status, 403, action);
  S.revert = new Interface(ART.abi).encodeErrorResult("NotPendingOwner", []);
  ({ status, body } = await post({ ...base, action: "acceptOwnership", from: OTHER })); assert.equal(status, 400); assert.match(body.error, /NotPendingOwner/);
});

test("the site reads the real GET answer: reference, anchor budget, beta, pending owner, tape, and claims with what it reads", async () => {
  reset(); S.pending = OTHER;
  const { body } = await get(`chain=local&coin=${COIN}&wallet=${OWNER}&t=site`);
  const st = normalizeHookState(body);
  assert.equal(st.exists, true); assert.equal(st.coinIs, 1); assert.equal(st.coin.symbol, "MOON"); assert.equal(st.native.symbol, "ETH"); assert.equal(st.tickSpacing, 60);
  assert.equal(st.reference.tick, -4); assert.equal(st.reference.observationBlock, 1990); assert.equal(st.reference.advancedTo, NOW - 30);
  assert.equal(st.reference.deviation, body.reference.deviation); assert.equal(st.reference.reshapeOk, true);
  assert.equal(st.reference.observation, null, "no observation view since round 4");
  assert.deepEqual(st.anchor.budget, { used: 120, total: 600, pct: 20, frozen: false, warn: false });
  assert.deepEqual(st.beta, { open: false, admin: KEEPER, wallet: OWNER, onAllowList: true, allowed: true });
  assert.ok(Math.abs(st.betaCap.native - 10) < 1e-12);
  assert.equal(st.pendingOwner, OTHER); assert.equal(st.owner, OWNER);
  assert.ok(Math.abs(st.deposited.coin - 500000) < 1e-6);
  assert.deepEqual([...new Set(st.tape.map((e) => e.kind))].sort(), ["Claimed", "Deposited", "Exited", "FeeSet", "PausedSet", "Reshaped"]);
  assert.deepEqual({ ref: st.keeperBounds.ref, tick: st.keeperBounds.tick, d: st.keeperBounds.d, near: st.keeperBounds.near, ok: st.keeperBounds.reshapeOk }, { ref: -4, tick: 0, d: 5, near: true, ok: true });
  assert.deepEqual(st.claims, { coin: 0, native: 0 });
  assert.ok(st.keeperBounds.band.priceLow < st.keeperBounds.band.priceHigh);
  assert.deepEqual({ t: st.anchor.tick, d: st.anchor.drift, inb: st.anchor.spotInBand, w: st.anchor.waitingForOwner }, { t: 0, d: 300, inb: true, w: false });
  assert.deepEqual({ b: st.keeperEdges.bidEdge, a: st.keeperEdges.askEdge, c: st.keeperEdges.spotCovered }, { b: -60, a: 60, c: true });
  assert.equal(st.reference.advancing, true); assert.equal(st.reference.reshapeOk, true);
  const tc = siteTruthCard(st); assert.equal(tc.source, "server"); assert.ok(Math.abs(tc.vs - body.truthCard.vsHold) < 1e-12);
  // the Claim buttons send what the API takes: currency "quote" / "coin"
  S.placed = false; S.vault.idle1 = 5n * E9;
  const st2 = normalizeHookState((await get(`chain=local&coin=${COIN}&history=0&t=site2`)).body);
  assert.equal(st2.claimReady, true);
  for (const t of claimTargets(st2)) {
    const { status, body: b } = await post({ ...base, action: "claim", from: OWNER, currency: t.which, to: OWNER });
    assert.equal(status, 200, `${t.which}: ${JSON.stringify(b)}`);
    assert.equal(iface.parseTransaction({ data: b.txs[0].data }).args.currency, t.currency === NATIVE ? NATIVE : getAddress(t.currency));
  }
});

test("POST: a revert in the dry-run becomes a plain 400; junk requests are refused", async () => {
  reset();
  S.revert = "0x08c379a0" + abi.encode(["string"], ["Locked"]).slice(2);
  let { status, body } = await post({ ...base, action: "configure", from: OWNER, minFee: 500, maxFee: 20000 });
  assert.equal(status, 400); assert.match(body.error, /would reject this: Locked/);
  S.revert = new Interface(["error Locked()"]).encodeErrorResult("Locked", []);
  ({ body } = await post({ ...base, action: "withdraw", from: OWNER })); assert.match(body.error, /would reject this: your lock hasn't ended yet \(Locked\)/);
  S.revert = iface.getFunction("vaultOf").selector; // an unknown selector stays raw
  ({ body } = await post({ ...base, action: "withdraw", from: OWNER })); assert.match(body.error, /would reject this: error 0x/);
  reset();
  assert.equal((await post({ ...base, action: "rugpull", from: OWNER })).status, 400);
  assert.equal((await post({ ...base, action: "deposit", amountCoin: "1" })).status, 400, "no from");
  assert.equal((await post({ ...base, action: "deposit", from: badCase(HOOK), amountCoin: "1" })).status, 400, "bad checksum");
  assert.equal((await post({ ...base, action: "deposit", from: OWNER, hook: OTHER, amountCoin: "1" })).status, 400, "only the chain's own hook");
  assert.equal((await post({ ...base, action: "deposit", from: OWNER, tickSpacing: 200, amountCoin: "1" })).status, 400, "pool not created");
  const r = await handler(new Request("http://x/api/evm-hook", { method: "POST", body: "not json" })); assert.equal(r.status, 400);
  const r2 = await handler(new Request("http://x/api/evm-hook", { method: "PUT", body: "{}" })); assert.equal(r2.status, 405);
  const saved = V4_CHAINS.local.hook; V4_CHAINS.local.hook = null;
  ({ status, body } = await post({ ...base, action: "create", from: OWNER, price: "1" })); assert.equal(status, 400); assert.match(body.error, /isn't deployed/);
  ({ body } = await get(`chain=local&coin=${COIN}`)); assert.equal(body.hook, null); assert.match(body.note, /isn't deployed/);
  V4_CHAINS.local.hook = saved;
});
