// Morph Hook mode (Uniswap v4): the keeper drives a Morph Hook vault instead of its own v3 positions.
//
// The vault's funds sit inside the Morph Hook contract (deposited by the owner's wallet). The keeper wallet can only
// ask the hook to do two things, and guard.mjs refuses everything else:
//   reshape  move ALL of the vault's liquidity into up to 8 new ranges (the Swarm's shape) around the current price,
//            with a ±0.5% sqrtPrice band so a sandwich can't move the price first. Funds never leave the hook.
//   setFee   the pool's dynamic swap fee, inside the [minFee, maxFee] the owner set (hookfee.mjs decides it).
// The keeper reads the chain itself (PoolManager extsload or StateView, and the hook's views) and builds both calls
// itself; Morph's site is not involved. Every reshape must pay for itself (keeper-src/remorph.mjs cost gate): the
// fees earned since the last one must cover its gas, measured from the keeper's own receipts. Exception (security
// policy, INTERFACE.md round 4): while the price is away from the hook's reference it reshapes in every allowed
// 10-minute window, cost gate or not.
//
// Settings (settings.json):
//   { "chain": "base", "mode": "hook", "hook": "0x…",
//     "pool": { "currency0": "0x0000000000000000000000000000000000000000", "currency1": "0x…coin", "fee": 8388608,
//               "tickSpacing": 200, "hooks": "0x…same as hook" },
//     "native": optional wrapped-native address when neither currency is address(0),
//     "poolManager" / "stateView": optional (the PoolManager is read from the hook itself when not given),
//     "trigger": 0.6, "binPct": 1, "priceBandPct": 0.5, "checkEverySeconds": 60,
//     "swarm": {...}, "jarvis": {...}, "remorph": {...}, "dynamicFee": {...} }
import { AbiCoder, Interface, Contract, keccak256, concat, toBeHex, solidityPacked, getAddress, ZeroAddress, formatUnits } from "ethers";
import { checkHookTx, HOOK_KEEPER_ABI } from "./guard.mjs";
import { decideFee, addSample, feeOpts, feePct } from "./hookfee.mjs";
import { initialGenome, evolve, report } from "../keeper-src/swarm.mjs";
import { jarvisOpts, review as jarvisReview, jarvisReport, describe as describeJarvis } from "../keeper-src/jarvis.mjs";
import { remorphOpts, remorphGate, recordRemorph, recordFailed, recordBlocked, remorphReport, remorphWiden, tickOut, initRemorph, describeRemorph } from "../keeper-src/remorph.mjs";

export const DYNAMIC_FEE_FLAG = 0x800000; // 8388608: the pool's fee is set by the hook
export const MIN_TICK = -887272, MAX_TICK = 887272;
const Q96 = 2 ** 96, Q128 = 1n << 128n, U256 = (1n << 256n) - 1n;

// Chains the hook keeper signs on. The site cannot change these. (Uniswap v4 contracts are read from the hook itself.)
export const HOOK_CHAINS = {
  robinhood: { id: 4663, name: "Robinhood Chain", native: "ETH", rpc: "https://rpc.mainnet.chain.robinhood.com", explorer: "https://robinhoodchain.blockscout.com/tx/" },
  bsc: { id: 56, name: "BNB Chain", native: "BNB", rpc: "https://bsc-dataseed.bnbchain.org", explorer: "https://bscscan.com/tx/" },
  base: { id: 8453, name: "Base", native: "ETH", rpc: "https://mainnet.base.org", explorer: "https://basescan.org/tx/" },
};

const KEY = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
export const HOOK_ABI = [
  ...HOOK_KEEPER_ABI,
  `function vaultOf(${KEY} key) view returns (address owner,address keeper,uint24 fee,uint24 minFee,uint24 maxFee,uint64 lockUntil,bool paused,uint256 idle0,uint256 idle1,uint256 deposited0,uint256 deposited1,uint256 feesEarned0,uint256 feesEarned1,uint64 lastReshape,uint64 lastFeeChange)`,
  `function rangesOf(${KEY} key) view returns ((int24 tickLower,int24 tickUpper,uint16 weightBps)[] ranges,uint128[] liquidity)`,
  `function positionAmounts(${KEY} key) view returns (uint256 amount0,uint256 amount1)`,
  "function poolManager() view returns (address)",
  `function anchorOf(${KEY} key) view returns (int24 anchorTick,uint16 maxAnchorDrift,uint24 refUsed,uint24 refBudget)`,
  `function keeperBounds(${KEY} key) view returns (int24 ref,int24 tick,int24 d,bool near,int24 bidEdge,int24 askEdge,bool spotCovered)`,
  `function claimsOf(${KEY} key) view returns (uint256 claim0,uint256 claim1)`,
  `function referenceOf(${KEY} key) view returns (int24 tick,uint64 blockNumber,uint64 timestamp)`,
  // the hook's custom errors, so a refused call decodes by name
  ...["NotPoolManager", "NotOwner", "NotKeeperOrOwner", "NotPendingOwner", "UnknownPool", "NotDynamicFee", "Reentrancy", "IsPaused", "BadFee", "TooSoon",
    "BadRanges", "PriceOutOfBand", "AnchorDrift", "EdgeGap", "BadDrift", "SideRule", "CoreTooThin", "Locked", "LockNotIncreased", "BadAmount", "CapExceeded",
    "TransferFailed", "ZeroAddress", "NotAdmin", "NotAllowed", "BetaIsOpen", "NotExited", "WrongCurrency", "KeeperTooSoon", "SafeCastOverflow"].map((e) => `error ${e}()`),
  "error TickLiquidityOverflow(int24 tick)", // PoolManager-side, bubbles up through the hook
];
/** Reshape reverts that mean "skip and wait, try again next check" (evm-hook/INTERFACE.md L-3), never a failure. */
export const WAIT_ERRORS = new Set(["KeeperTooSoon", "AnchorDrift", "EdgeGap", "SideRule", "CoreTooThin", "PriceOutOfBand", "TooSoon", "IsPaused", "SafeCastOverflow", "TickLiquidityOverflow"]);
/** The hook's custom error name from a failed call/estimate, if it is one of ours. */
export function hookErrorName(e) {
  for (const d of [e?.data, e?.info?.error?.data, e?.error?.data, e?.revert?.data]) {
    const hex = typeof d === "string" ? d : typeof d?.data === "string" ? d.data : null;
    if (!hex || hex.length < 10) continue;
    try { const p = hookI.parseError(hex); if (p) return p.name; } catch {}
  }
  return e?.revert?.name || null;
}
const PM_ABI = ["function extsload(bytes32[] slots) view returns (bytes32[])"];
const SV_ABI = ["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96,int24 tick,uint24 protocolFee,uint24 lpFee)"];
const ERC20_ABI = ["function decimals() view returns (uint8)", "function symbol() view returns (string)"];
const hookI = new Interface(HOOK_ABI);
const coder = AbiCoder.defaultAbiCoder();

// ---------- pure helpers ----------

/** settings.json → a checked PoolKey (the hook address must be the pool's hooks, and the fee the dynamic-fee flag). */
export function poolKeyOf(cfg) {
  const p = cfg?.pool || {};
  if (!cfg?.hook) throw new Error('settings.json "hook" (the Morph Hook address) is missing');
  const hook = getAddress(cfg.hook);
  const key = { currency0: getAddress(p.currency0 || ZeroAddress), currency1: getAddress(p.currency1 || ZeroAddress), fee: Number(p.fee ?? DYNAMIC_FEE_FLAG), tickSpacing: Number(p.tickSpacing), hooks: getAddress(p.hooks || hook) };
  if (key.hooks !== hook) throw new Error('settings.json "pool.hooks" must be the same address as "hook"');
  if (BigInt(key.currency0) >= BigInt(key.currency1)) throw new Error('settings.json "pool": currency0 must sort before currency1');
  if (key.fee !== DYNAMIC_FEE_FLAG) throw new Error(`settings.json "pool.fee" must be ${DYNAMIC_FEE_FLAG} (the dynamic-fee flag)`);
  if (!Number.isInteger(key.tickSpacing) || key.tickSpacing < 1 || key.tickSpacing > 32767) throw new Error('settings.json "pool.tickSpacing" must be a whole number from 1 to 32767');
  return key;
}

/** PoolId = keccak256(abi.encode(PoolKey)). */
export function poolIdOf(key) {
  return keccak256(coder.encode(["address", "address", "uint24", "int24", "address"], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
}

const add = (slot, k) => toBeHex(BigInt(slot) + BigInt(k), 32);
/** PoolManager storage slots (v4-core StateLibrary): pools mapping at slot 6. */
export function poolSlots(poolId) {
  const s = keccak256(concat([poolId, toBeHex(6, 32)]));
  return { state: s, feeGrowth0: add(s, 1), feeGrowth1: add(s, 2), liquidity: add(s, 3), ticks: add(s, 4), positions: add(s, 6) };
}
/** The hook's position for range index i: salt = keccak256(abi.encode(poolId, i)), owner = the hook. */
export function positionSlot(poolId, hook, r, i) {
  const salt = keccak256(coder.encode(["bytes32", "uint256"], [poolId, i]));
  const pk = keccak256(solidityPacked(["address", "int24", "int24", "bytes32"], [hook, r.tickLower, r.tickUpper, salt]));
  return keccak256(concat([pk, poolSlots(poolId).positions]));
}
export function tickSlot(poolId, tick) {
  return keccak256(concat([toBeHex(BigInt.asUintN(256, BigInt(tick)), 32), poolSlots(poolId).ticks]));
}

/** Decode the packed Slot0 word: sqrtPriceX96 (160) | tick (24) | protocolFee (24) | lpFee (24). */
export function decodeSlot0(word) {
  const v = BigInt(word);
  const sqrtPriceX96 = v & ((1n << 160n) - 1n);
  let tick = Number((v >> 160n) & 0xffffffn); if (tick >= 0x800000) tick -= 0x1000000;
  return { sqrtPriceX96, tick, protocolFee: Number((v >> 184n) & 0xffffffn), lpFee: Number((v >> 208n) & 0xffffffn) };
}

/** Raw price (currency1 per currency0, smallest units) and human price (per whole token). */
export function priceOf(sqrtPriceX96, dec0 = 18, dec1 = 18) {
  const r = Number(sqrtPriceX96) / Q96, raw = r * r;
  return { raw, human: raw * 10 ** (dec0 - dec1) };
}
/** How many ticks the price can move inside a ±bandPct% sqrtPrice band (price moves twice as much as sqrtPrice). */
export const bandTicks = (bandPct = 0.5) => Math.ceil((2 * Math.log(1 + bandPctOf(bandPct) / 100)) / Math.log(1.0001));
export const tickPrice = (tick, dec0 = 18, dec1 = 18) => 1.0001 ** tick * 10 ** (dec0 - dec1);

/** The sandwich guard: sqrtPriceX96 × (1 ± bandPct%), integer maths. bandPct is kept within 0.01 to 0.99 (the guard
 * refuses a band wider than max/min = 1.0202, and ±0.99% gives 1.01/0.99 ≈ 1.019998). */
export const MAX_BAND_PCT = 0.99;
export const bandPctOf = (x) => Math.min(MAX_BAND_PCT, Math.max(0.01, Number(x) || 0.5));
export function sqrtBand(sqrtPriceX96, bandPct = 0.5) {
  const bps = BigInt(Math.round(bandPctOf(bandPct) * 100)); // 0.5% → 50 bps
  return { min: (sqrtPriceX96 * (10000n - bps)) / 10000n, max: (sqrtPriceX96 * (10000n + bps)) / 10000n };
}

/** Fee growth inside [lo, hi] (v4-core StateLibrary.getFeeGrowthInside, mod 2^256). */
export function feeGrowthInside(tick, lo, hi, global, lower, upper) {
  const m = (x) => x & U256;
  if (tick < lo) return [m(lower[0] - upper[0]), m(lower[1] - upper[1])];
  if (tick >= hi) return [m(upper[0] - lower[0]), m(upper[1] - lower[1])];
  return [m(global[0] - lower[0] - upper[0]), m(global[1] - lower[1] - upper[1])];
}
/** Fees a position of liquidity L earned since a fee-growth snapshot. */
export const feesSince = (L, now, then) => [(BigInt(L) * ((now[0] - then[0]) & U256)) >> 128n, (BigInt(L) * ((now[1] - then[1]) & U256)) >> 128n];

/** Whole-number weights that add up to exactly `total` (largest remainder). Zero weights are dropped by the caller. */
export function toBps(ws, total = 10000) {
  const sum = ws.reduce((t, w) => t + w, 0);
  if (!(sum > 0)) return ws.map(() => 0);
  const raw = ws.map((w) => (w / sum) * total), out = raw.map(Math.floor);
  let left = total - out.reduce((t, w) => t + w, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) out[order[k][1]]++;
  return out;
}

/** Ticks per Meteora bin of binPct percent (the genome's widths are in 1% bins). */
export const ticksPerBin = (binPct = 1) => Math.log(1 + binPct / 100) / Math.log(1.0001);

/** The hook's "near" distance: d = max(1, minFee / 100) ticks. Near the reference a range may hold the price. */
export const nearDistance = (minFee) => Math.max(1, Math.floor(Number(minFee) / 100));

const floorTo = (t, m) => Math.floor(t / m) * m, ceilTo = (t, m) => Math.ceil(t / m) * m;
/** The hook's gap-free edges: bids end at or below bidEdge, asks start at or above askEdge (keeperBounds). */
export const edgesOf = (tick, ref, ts) => ({ bidEdge: floorTo(Math.min(tick, ref), ts), askEdge: ceilTo(Math.max(tick + 1, ref), ts) });

/**
 * The Swarm genome as Morph Hook ranges (≤ 8), aligned to tickSpacing (m), weights adding to 10000, planned against
 * the hook's slow reference so they pass its keeper rules (checkKeeperRanges below, same as the contract):
 *   bids (currency1 only) end at or below min(tick, ref); asks (currency0 only) start at or above max(tick + 1, ref);
 *   only when `near` (|tick − ref| ≤ d) may a range hold the price, and then it must hold ref too.
 * Near: one narrow straddle [floor(min(tick, ref)), floor(max(tick, ref)) + m) holds price and ref and carries half of
 * the Scalper's weight, raised to ≥ minCore of each currency (the hook wants ≥ 20% in straddles ≤ 8 spacings); the
 * rest of the Scalper, then Flank and Backstop, sit right next to it on each side (no gap).
 * Away (not near): no range on the price. Bids end exactly at bidEdge and asks start exactly at askEdge (the gap is
 * only the stretch between price and reference); the bands on those edges are dense (≤ 8 spacings: a wider Scalper
 * gets a 6-spacing edge piece) and keep ≥ minEdge of their currency (the hook wants ≥ 10% in ≤ 8 spacings).
 * One-sided vaults (have0 / have1 false) put the Swarm on the side they can fill and keep only the Scalper band on
 * the other side (the hook wants both edges / the straddle; a band with nothing to hold just stays empty).
 * Every side band carries its agent's full weight (the hook splits each currency by weight among the ranges that
 * take it). Ranges stay within maxDistance of tick and ref, less one price band plus one spacing.
 * opts: { tick, ref = tick, near = (|tick − ref| ≤ 5), tickSpacing, binPct = 1, widen = 1, have0 = true, have1 = true,
 * maxDistance = 20000, bandPct = 0.5, maxRanges = 8, minCore = 0.22, minEdge = 0.12 }
 * Returns { ranges: [{ tickLower, tickUpper, weightBps, agent }], half, near } (half: farthest edge from ref).
 */
export function hookRanges(g, o) {
  const ts = Number(o.tickSpacing), tick = Number(o.tick), ref = Number(o.ref ?? o.tick), have0 = o.have0 !== false, have1 = o.have1 !== false;
  const near = o.near ?? Math.abs(tick - ref) <= 5;
  if (!have0 && !have1) return { ranges: [], half: 0, near };
  const per = ticksPerBin(o.binPct || 1) * (Number(o.widen) || 1);
  const widths = g.liveWidths || g.widths;
  const iv = (id) => Math.max(1, Math.round((widths[id] * per) / ts)); // intervals
  const c = iv("scalper"), m = iv("flank"), b = iv("backstop");
  const minCore = o.minCore ?? 0.22, minEdge = o.minEdge ?? 0.12;
  const W = g.weights;
  let bidTop, askBot, straddle = null;
  if (near) {
    bidTop = floorTo(Math.min(tick, ref), ts); askBot = floorTo(Math.max(tick, ref), ts) + ts;
    straddle = { agent: "scalper", lo: bidTop, hi: askBot, w: W.scalper * 0.5, both: true, key: "straddle" };
  } else ({ bidEdge: bidTop, askEdge: askBot } = edgesOf(tick, ref, ts));
  const sw = near ? 0.5 : 1;
  const bids = have1 || !near ? [] : null, asks = have0 || !near ? [] : null; // near one-sided: the straddle is enough
  const side = (dir, full) => { // dir −1: bids down from bidTop; +1: asks up from askBot
    const e = dir < 0 ? bidTop : askBot, out = [];
    const band = (agent, from, to, w, key) => out.push(dir < 0 ? { agent, lo: e - to * ts, hi: e - from * ts, w, key } : { agent, lo: e + from * ts, hi: e + to * ts, w, key });
    const edgeKey = dir < 0 ? "bidEdge" : "askEdge";
    // away: the band on the edge must be dense (≤ 8 spacings) to count; a wider Scalper gets a 6-spacing edge piece
    if (!near && c > (o.edgeMaxWidth ?? 8)) { band("scalper", 0, 6, W.scalper * 0.5, edgeKey); band("scalper", 6, c, W.scalper * 0.5); }
    else band("scalper", 0, c, W.scalper * sw, near ? undefined : edgeKey);
    if (full) { band("flank", c, c + m, W.flank); band("backstop", c + m, c + m + b, W.backstop); }
    return dir < 0 ? out.reverse() : out;
  };
  let bands = [...(have1 ? side(-1, true) : bids ? side(-1, false) : []), ...(straddle ? [straddle] : []), ...(have0 ? side(1, true) : asks ? side(1, false) : [])];
  // within reach of the hook's limits (from tick and from ref) and the pool's usable ticks, aligned inward
  const lo = Math.min(tick, ref), hi = Math.max(tick, ref);
  const dist = Math.max(ts, Number(o.maxDistance ?? 20000) - bandTicks(o.bandPct ?? 0.5) - ts);
  const lowest = Math.max(ceilTo(hi - dist, ts), ceilTo(MIN_TICK, ts)), highest = Math.min(floorTo(lo + dist, ts), floorTo(MAX_TICK, ts));
  bands = bands.map((x) => ({ ...x, lo: Math.max(x.lo, lowest), hi: Math.min(x.hi, highest) })).filter((x) => x.lo < x.hi && x.w > 0).slice(0, o.maxRanges ?? 8);
  // raise the straddle (near) or each edge band (away) to its minimum share of the currency it takes
  const takes0 = (x) => x.both || x.lo > tick, takes1 = (x) => x.both || x.hi <= tick;
  const raise = (keyName, takes, min) => {
    const all = bands.filter(takes), Wt = all.reduce((t, x) => t + x.w, 0), K = all.filter((x) => x.key === keyName).reduce((t, x) => t + x.w, 0);
    return Wt > 0 && K > 0 && K / Wt < min ? (min * (Wt - K)) / (K * (1 - min)) : 1;
  };
  if (near) { const f = Math.max(raise("straddle", takes0, minCore), raise("straddle", takes1, minCore)); bands = bands.map((x) => (x.key === "straddle" ? { ...x, w: x.w * f } : x)); }
  else for (const [k, takes] of [["bidEdge", takes1], ["askEdge", takes0]]) { const f = raise(k, takes, minEdge); bands = bands.map((x) => (x.key === k ? { ...x, w: x.w * f } : x)); }
  const bps = toBps(bands.map((x) => x.w));
  const ranges = bands.map((x, i) => ({ tickLower: x.lo, tickUpper: x.hi, weightBps: bps[i], agent: x.agent })).filter((r) => r.weightBps > 0);
  const half = ranges.length ? Math.max(...ranges.map((r) => Math.max(Math.abs(r.tickLower - ref), Math.abs(r.tickUpper - ref)))) : 0;
  return { ranges, half, near };
}

/**
 * The hook's keeper rules, checked here before anything is sent (MorphHook.reshape's keeper checks plus the generic
 * range checks). Returns null when the shape passes, else { error, why } with the hook's error name.
 * lim: { d = 5 (near distance), anchor: { tick, maxDrift } (optional), maxDistance = 20000, coreMaxWidth = 8,
 * minCoreBps = 2000, minEdgeBps = 1000, maxRanges = 8 }
 */
export function checkKeeperRanges(ranges, tick, ref, ts, lim = {}) {
  const D = lim.maxDistance ?? 20000, cw = (lim.coreMaxWidth ?? 8) * ts, minCore = lim.minCoreBps ?? 2000, minEdge = lim.minEdgeBps ?? 1000;
  if (!ranges.length || ranges.length > (lim.maxRanges ?? 8)) return { error: "BadRanges", why: `${ranges.length} ranges` };
  let sum = 0;
  for (const r of ranges) {
    if (!(r.weightBps > 0) || r.tickLower >= r.tickUpper || r.tickLower % ts || r.tickUpper % ts || r.tickLower < tick - D || r.tickUpper > tick + D || r.tickLower < MIN_TICK || r.tickUpper > MAX_TICK)
      return { error: "BadRanges", why: `range ${r.tickLower} to ${r.tickUpper} is not allowed` };
    sum += r.weightBps;
  }
  if (sum !== 10000) return { error: "BadRanges", why: `weights add up to ${sum}` };
  if (lim.anchor && Math.abs(tick - lim.anchor.tick) > lim.anchor.maxDrift) return { error: "AnchorDrift", why: `price (tick ${tick}) is outside the anchor band ${lim.anchor.tick} ± ${lim.anchor.maxDrift}` };
  const near = Math.abs(tick - ref) <= (lim.d ?? 5);
  const lo = Math.min(tick, ref), hi = Math.max(tick + 1, ref), { bidEdge, askEdge } = edgesOf(tick, ref, ts);
  let w0 = 0, w1 = 0, e0 = 0, e1 = 0, core = 0;
  for (const r of ranges) {
    if (r.tickLower < ref - D || r.tickUpper > ref + D) return { error: "BadRanges", why: `range ${r.tickLower} to ${r.tickUpper} is too far from the reference` };
    const w = r.weightBps;
    if (r.tickUpper <= tick) { if (r.tickUpper > lo) return { error: "SideRule", why: `a bid ends at ${r.tickUpper}, above ${lo}` }; w1 += w; if (r.tickUpper === bidEdge && r.tickUpper - r.tickLower <= cw) e1 += w; }
    else if (r.tickLower > tick) { if (r.tickLower < hi) return { error: "SideRule", why: `an ask starts at ${r.tickLower}, below ${hi}` }; w0 += w; if (r.tickLower === askEdge && r.tickUpper - r.tickLower <= cw) e0 += w; }
    else {
      if (!near) return { error: "SideRule", why: "a range holds the price while the price is away from the reference" };
      if (ref < r.tickLower || ref >= r.tickUpper) return { error: "SideRule", why: "the range holding the price doesn't hold the reference" };
      w0 += w; w1 += w; if (r.tickUpper - r.tickLower <= cw) core += w;
    }
  }
  if (near) { if (core === 0 || core * 10000 < minCore * w0 || core * 10000 < minCore * w1) return { error: "CoreTooThin", why: `less than ${minCore / 100}% of the weight sits in a narrow range on the price` }; }
  else if (e0 === 0 || e1 === 0 || e0 * 10000 < minEdge * w0 || e1 * 10000 < minEdge * w1) return { error: "EdgeGap", why: `the bid and ask next to the price need at least ${minEdge / 100}% of their currency each, in ranges at most ${cw / ts} spacings wide` };
  return null;
}

/** Which side(s) the vault can fill: a side worth under `dust` of the total is treated as empty. */
export function sidesOf(v0, v1, dust = 0.01) {
  const t = v0 + v1;
  if (!(t > 0)) return { have0: false, have1: false };
  return { have0: v0 / t >= dust, have1: v1 / t >= dust };
}

/** Value of (amount0, amount1) in human units, counted in the native currency (0 or 1). */
export function valueIn(native, a0, a1, price) {
  return native === 0 ? a0 + (price > 0 ? a1 / price : 0) : a1 + a0 * price;
}

/** The Truth Card: what the vault holds now vs simply holding what was deposited, both at today's price.
 * amounts: the hook's positionAmounts (its liquidity at today's price plus the fees waiting in it); unclaimed: those
 * waiting fees on their own (already inside amounts, shown separately and added to the fees earned). */
export function truthCard({ native, price, dec0, dec1, vault, amounts, unclaimed = [0n, 0n], claims = [0n, 0n] }) {
  const h0 = (x) => Number(formatUnits(x, dec0)), h1 = (x) => Number(formatUnits(x, dec1));
  // value = positions (incl. waiting fees) + idle + PoolManager claims held for the vault (after exit)
  const now0 = h0(vault.idle0 + amounts[0] + claims[0]), now1 = h1(vault.idle1 + amounts[1] + claims[1]);
  const valueNow = valueIn(native, now0, now1, price);
  const hold = valueIn(native, h0(vault.deposited0), h1(vault.deposited1), price);
  const fees = valueIn(native, h0(vault.feesEarned0 + unclaimed[0]), h1(vault.feesEarned1 + unclaimed[1]), price);
  const r = (x) => Math.round(x * 1e8) / 1e8;
  return { valueNow: r(valueNow), holdValue: r(hold), vsHold: r(valueNow - hold), vsHoldPct: hold > 0 ? Math.round(((valueNow / hold) - 1) * 10000) / 100 : 0,
    feesEarned: r(fees), holding: { amount0: r(now0), amount1: r(now1) }, deposited: { amount0: r(h0(vault.deposited0)), amount1: r(h1(vault.deposited1)) },
    unclaimed: { amount0: r(h0(unclaimed[0])), amount1: r(h1(unclaimed[1])) } };
}

/** Build the two calls the keeper may make (to = the hook, value 0). */
export function buildReshape(hook, key, ranges, band, chainId) {
  return { to: hook, value: 0n, chainId, data: hookI.encodeFunctionData("reshape", [key, ranges.map((r) => ({ tickLower: r.tickLower, tickUpper: r.tickUpper, weightBps: r.weightBps })), band.min, band.max]) };
}
export function buildSetFee(hook, key, fee, chainId) {
  return { to: hook, value: 0n, chainId, data: hookI.encodeFunctionData("setFee", [key, fee]) };
}

/**
 * Why (and whether) to reshape now, before the cost gate. Returns { reason, why } or null.
 * reasons: first-deploy / redeploy (always allowed), out-of-range, drift, optional (Swarm evolved, new deposit).
 */
export function reshapeReason({ liquidity, idleValue, lastReshape, tick, anchor, half, trigger = 0.6, ranges, swarmPending, newDeposit }) {
  const live = (ranges || []).filter((_, i) => (liquidity[i] ?? 0n) > 0n);
  if (!live.length) {
    if (!(idleValue > 0)) return null;
    return Number(lastReshape) > 0 ? { reason: "redeploy", why: "the vault has funds but no liquidity in the pool" } : { reason: "first-deploy", why: "first deploy of the vault's funds" };
  }
  const lo = Math.min(...live.map((r) => Number(r.tickLower))), hi = Math.max(...live.map((r) => Number(r.tickUpper)));
  if (tick < lo || tick >= hi) return { reason: "out-of-range", why: `price (tick ${tick}) is outside the shape (${lo} to ${hi})`, out: true };
  if (anchor != null && half > 0 && Math.abs(tick - anchor) >= trigger * half) return { reason: "drift", why: `price drifted ${Math.abs(tick - anchor)} ticks from the shape's centre (edge at ${half})` };
  if (swarmPending) return { reason: "optional", why: "the Swarm's genome changed" };
  if (newDeposit) return { reason: "optional", why: "new funds were deposited" };
  return null;
}

// ---------- chain reads ----------

export function hookClient(provider, { hook, key, poolManager, stateView }) {
  const H = new Contract(hook, HOOK_ABI, provider), id = poolIdOf(key), S = poolSlots(id);
  let pm = poolManager ? new Contract(poolManager, PM_ABI, provider) : null;
  const sv = stateView ? new Contract(stateView, SV_ABI, provider) : null;
  const decimals = async (c) => (c === ZeroAddress ? 18 : Number(await new Contract(c, ERC20_ABI, provider).decimals()));
  const symbol = async (c, nat) => (c === ZeroAddress ? nat : await new Contract(c, ERC20_ABI, provider).symbol().catch(() => "token"));
  return {
    id, hook: H,
    async manager() { if (!pm) pm = new Contract(await H.poolManager(), PM_ABI, provider); return pm; },
    async meta(nat) { return { dec0: await decimals(key.currency0), dec1: await decimals(key.currency1), sym0: await symbol(key.currency0, nat), sym1: await symbol(key.currency1, nat) }; },
    async slot0() {
      if (sv) { const r = await sv.getSlot0(id); return { sqrtPriceX96: r[0], tick: Number(r[1]), protocolFee: Number(r[2]), lpFee: Number(r[3]) }; }
      const [w] = await (await this.manager()).extsload([S.state]); return decodeSlot0(w);
    },
    async vault() {
      const v = await H.vaultOf(key);
      return { owner: v[0], keeper: v[1], fee: Number(v[2]), minFee: Number(v[3]), maxFee: Number(v[4]), lockUntil: Number(v[5]), paused: v[6], idle0: v[7], idle1: v[8],
        deposited0: v[9], deposited1: v[10], feesEarned0: v[11], feesEarned1: v[12], lastReshape: Number(v[13]), lastFeeChange: Number(v[14]) };
    },
    async ranges() { const r = await H.rangesOf(key); return { ranges: r[0].map((x) => ({ tickLower: Number(x.tickLower), tickUpper: Number(x.tickUpper), weightBps: Number(x.weightBps) })), liquidity: r[1].map((l) => BigInt(l)) }; },
    async amounts() { const r = await H.positionAmounts(key); return [BigInt(r[0]), BigInt(r[1])]; },
    /** Fee growth inside each range right now, and each hook position's own state (liquidity, growth at its last
     *  update), read from the PoolManager in one call. */
    async growth(ranges, tick) {
      if (!ranges.length) return { inside: [], pos: [] };
      const slots = [S.feeGrowth0, S.feeGrowth1];
      ranges.forEach((r, i) => {
        for (const t of [r.tickLower, r.tickUpper]) { const ts = tickSlot(id, t); slots.push(add(ts, 1), add(ts, 2)); }
        const ps = positionSlot(id, hook, r, i); slots.push(ps, add(ps, 1), add(ps, 2));
      });
      const w = (await (await this.manager()).extsload(slots)).map((x) => BigInt(x));
      const global = [w[0], w[1]], out = { inside: [], pos: [] };
      ranges.forEach((r, i) => {
        const b = 2 + i * 7;
        out.inside.push(feeGrowthInside(tick, r.tickLower, r.tickUpper, global, [w[b], w[b + 1]], [w[b + 2], w[b + 3]]));
        out.pos.push({ liquidity: w[b + 4] & ((1n << 128n) - 1n), last: [w[b + 5], w[b + 6]] });
      });
      return out;
    },
    async anchor() {
      try { const r = await H.anchorOf(key); return { tick: Number(r[0]), maxDrift: Number(r[1]), refUsed: r.length > 2 ? Number(r[2]) : 0, refBudget: r.length > 3 ? Number(r[3]) : 0 }; } catch { return null; }
    },
    async bounds() {
      try { const r = await H.keeperBounds(key); return { ref: Number(r[0]), tick: Number(r[1]), d: Number(r[2]), near: r[3], bidEdge: Number(r[4]), askEdge: Number(r[5]), spotCovered: r[6] }; } catch { return null; }
    },
    /** Vault funds held as PoolManager claims (after exit); [0, 0] on a hook without claims. */
    async claims() { try { const r = await H.claimsOf(key); return [BigInt(r[0]), BigInt(r[1])]; } catch { return [0n, 0n]; } },
    async reference() {
      try { const r = await H.referenceOf(key); return { tick: Number(r[0]), blockNumber: Number(r[1]), timestamp: Number(r[2]) }; }
      catch { return undefined; } // a hook without a reference
    },
  };
}

// ---------- the keeper ----------

const HARD_REASONS = new Set(["first-deploy", "redeploy"]);

export const ANCHOR_ALERT = "Reshape waits: price moved past your anchor band — ack the new level with ackReference from your owner wallet, or run the keeper as owner.";
export const BUDGET_ALERT = "reference budget used up — compare the reference with the outside market, then ackReference from your owner wallet";
// The hook's rules (evm-hook/INTERFACE.md; the constants are internal to the contract since round 4)
export const HOOK_RULES = { maxDistance: 20000, minReshapeSec: 60, keeperReshapeSec: 600, minCoreBps: 2000, coreMaxWidth: 8, minEdgeBps: 1000, maxRanges: 8 };

const rkey = (r) => `${r.tickLower}:${r.tickUpper}`;
const big = (k, v) => (typeof v === "bigint" ? v.toString() : v);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };

/**
 * Set up a hook keeper. env: { cfg, provider, wallet, chain: { id, name, native, explorer }, say, loadState, saveState, writeReport }.
 * Returns { cycle() } : one full check (read, fee, Swarm, reshape) that the loop (or a test) calls.
 */
export async function hookKeeper(env) {
  const { cfg, provider, wallet, chain, say } = env;
  const key = poolKeyOf(cfg), hook = key.hooks, me = wallet.address;
  const C = hookClient(provider, { hook, key, poolManager: cfg.poolManager && getAddress(cfg.poolManager), stateView: cfg.stateView && getAddress(cfg.stateView) });
  const meta = await C.meta(chain.native);
  const native = key.currency0 === ZeroAddress ? 0 : key.currency1 === ZeroAddress ? 1 : cfg.native && getAddress(cfg.native) === key.currency1 ? 1 : 0;
  const nat = native === 0 ? meta.sym0 : meta.sym1;
  const fOpt = feeOpts(cfg), rOpt = remorphOpts(cfg), jOpt = jarvisOpts(cfg);
  const swarmOn = cfg.swarm?.enabled !== false, swarmMinutes = Math.max(Number(cfg.minGenerationMinutes) || 15, Number(cfg.swarm?.generationMinutes) || 60);
  const trigger = Number(cfg.trigger) || 0.6, binPct = Number(cfg.binPct) || 1, bandPct = bandPctOf(cfg.priceBandPct);
  const maxDistance = HOOK_RULES.maxDistance, minReshapeSec = HOOK_RULES.minReshapeSec;
  const rules = { maxDistance, minCoreBps: HOOK_RULES.minCoreBps, coreMaxWidth: HOOK_RULES.coreMaxWidth, minEdgeBps: HOOK_RULES.minEdgeBps };
  const keeperReshapeSec = HOOK_RULES.keeperReshapeSec; // keeper reshapes ≥ 10 min apart
  const guardCtx = { mode: "hook", hook, key, chainId: chain.id };
  let state = env.loadState() || {};
  if (swarmOn && !state.swarm) { state.swarm = initialGenome(); say("Swarm started: Scalper 40%, Flank 35%, Backstop 25%."); }
  state.remorph = initRemorph(state.remorph);
  const save = () => env.saveState(state);
  say(`Morph Hook keeper for pool ${C.id.slice(0, 10)}… (${meta.sym0}/${meta.sym1}) through hook ${hook} on ${chain.name}. Keeper wallet ${me}.`);
  say(describeRemorph(rOpt));

  async function send(tx, label) {
    const v = checkHookTx(tx, guardCtx);
    if (!v.ok) throw new Error(`refusing to sign (${label}): ${v.why}`);
    const req = { to: tx.to, data: tx.data, value: 0n, chainId: chain.id };
    const est = await provider.estimateGas({ ...req, from: me });
    const sent = await wallet.sendTransaction({ ...req, gasLimit: (est * 13n) / 10n + 30_000n });
    const rc = await sent.wait(1);
    if (rc.status !== 1) throw new Error(`${label} failed on-chain: ${sent.hash}`);
    let cost = rc.gasUsed * (rc.gasPrice ?? rc.effectiveGasPrice ?? 0n);
    try { const raw = await provider.send("eth_getTransactionReceipt", [sent.hash]); if (raw?.l1Fee) cost += BigInt(raw.l1Fee); } catch {} // OP-stack L1 data fee (Base)
    say(`  ${label} done  ${chain.explorer}${sent.hash}`);
    return { rc, hash: sent.hash, costNative: Number(formatUnits(cost, 18)), gas: Number(rc.gasUsed) };
  }

  async function estimateCost(tx) {
    const gas = await provider.estimateGas({ to: tx.to, data: tx.data, value: 0n, from: me }); // throws if the hook would refuse it
    const fd = await provider.getFeeData();
    const est = Number(formatUnits(gas * (fd.gasPrice ?? fd.maxFeePerGas ?? 0n), 18));
    const measured = (state.costs || []).slice(-5);
    return Math.max(est, measured.length ? median(measured) : 0); // measured receipts (incl. any L1 fee) win when higher
  }

  async function cycle() {
    const blk = await provider.getBlock("latest");
    const now = Number(blk.timestamp) * 1000;
    const [s0, vault, rg, amounts, ref, kb, claims, anchor] = await Promise.all([C.slot0(), C.vault(), C.ranges(), C.amounts(), C.reference(), C.bounds(), C.claims(), C.anchor()]);
    if (s0.sqrtPriceX96 === 0n) { say("The pool isn't initialized yet. Waiting."); return { status: "no-pool" }; }
    if (vault.owner === ZeroAddress) { say("The hook has no vault for this pool (was it created with this hook?). Waiting."); return { status: "no-vault" }; }
    if (getAddress(vault.keeper) !== me && getAddress(vault.owner) !== me) { say(`This wallet (${me}) is not the vault's keeper yet. The owner sets it with configure on the hook. Waiting.`); return { status: "not-keeper" }; }
    const price = priceOf(s0.sqrtPriceX96, meta.dec0, meta.dec1).human; // currency1 per currency0
    state.prices = addSample(state.prices, now, price);

    // fees waiting in each range since the last reshape: fee growth inside the range now vs the growth the hook's
    // position last saw (exact). If the position can't be found where the hook keeps it, vs a snapshot taken
    // when this keeper first saw the range.
    const G = await C.growth(rg.ranges, s0.tick);
    const exact = rg.ranges.length > 0 && rg.ranges.every((_, i) => G.pos[i].liquidity === (rg.liquidity[i] || 0n));
    const snapOk = state.snap && state.snap.lastReshape === vault.lastReshape && state.snap.keys?.join() === rg.ranges.map(rkey).join();
    if (!snapOk) { state.snap = { lastReshape: vault.lastReshape, keys: rg.ranges.map(rkey), growth: G.inside.map((g) => g.map(String)) }; state.seenFees = {}; }
    const since = (i) => (exact ? G.pos[i].last : state.snap.growth[i].map(BigInt));
    // ranges already in the pool that this keeper didn't place (a restart, or the owner reshaped): centre on them
    const liveR = rg.ranges.filter((_, i) => (rg.liquidity[i] || 0n) > 0n);
    if (liveR.length && state.anchorFor !== vault.lastReshape) {
      const lo = Math.min(...liveR.map((r) => r.tickLower)), hi = Math.max(...liveR.map((r) => r.tickUpper));
      state.anchorTick = Math.round((lo + hi) / 2); state.half = Math.max(1, Math.round((hi - lo) / 2)); state.anchorFor = vault.lastReshape;
    }
    let unclaimed = [0n, 0n]; const perRange = [];
    rg.ranges.forEach((r, i) => {
      const f = feesSince(rg.liquidity[i] || 0n, G.inside[i], since(i));
      unclaimed = [unclaimed[0] + f[0], unclaimed[1] + f[1]];
      perRange.push(valueIn(native, Number(formatUnits(f[0], meta.dec0)), Number(formatUnits(f[1], meta.dec1)), price));
    });
    const feesSinceNative = perRange.reduce((t, x) => t + x, 0);
    const card = truthCard({ native, price, dec0: meta.dec0, dec1: meta.dec1, vault, amounts, unclaimed, claims });
    const out = { status: "ok", fee: null, reshape: null };
    // the hook's own view of what a keeper reshape is checked against now (falls back to referenceOf + minFee)
    const refTick = kb ? kb.ref : ref ? ref.tick : s0.tick; // a hook without a reference: plan around the price
    const tickNow = kb ? kb.tick : s0.tick;
    const d = kb ? kb.d : nearDistance(vault.minFee), near = kb ? kb.near : Math.abs(tickNow - refTick) <= d;
    const asOwner = getAddress(vault.owner) === me; // the owner skips the keeper rules and waits only the 60 s

    if (vault.paused) { say("The vault is paused by its owner: no reshapes or fee changes until it's unpaused."); publish(); save(); return { ...out, status: "paused" }; }

    // 1. the swap fee
    const fd = decideFee(state.prices, vault, now, fOpt);
    state.feeWhy = fd.why;
    if (fd.fee != null && fd.fee !== vault.fee) {
      say(fd.why);
      try {
        const r = await send(buildSetFee(hook, key, fd.fee, chain.id), "set fee");
        state.feeHistory = [...(state.feeHistory || []), { at: now, from: vault.fee, to: fd.fee, why: fd.why, tx: r.hash }].slice(-48);
        out.fee = fd.fee;
      } catch (e) { say(`  fee change didn't go through: ${e.shortMessage || e.message}`); }
    }

    // 2. the Swarm: credit each agent with its ranges' fees, evolve on schedule
    const agents = state.rangeAgents || {};
    if (state.swarm) {
      const seen = state.seenFees || {}, g = state.swarm;
      rg.ranges.forEach((r, i) => {
        const k = rkey(r), a = agents[k]; if (!a) return;
        const prev = seen[k] || 0, v = perRange[i];
        if (v > prev) { g.fees[a] += v - prev; g.total[a] += v - prev; }
        seen[k] = Math.max(prev, v);
      });
      state.seenFees = seen;
      if (swarmOn) {
        const ev = evolve(g, swarmMinutes);
        if (ev) {
          const a = ev.entry.weightsAfter;
          say(`Swarm evolved to generation ${g.generation}. New split: Scalper ${Math.round(a.scalper * 100)}%, Flank ${Math.round(a.flank * 100)}%, Backstop ${Math.round(a.backstop * 100)}%.`);
          let due = ev.moved > 0.08 || ev.entry.widthsBefore.scalper !== ev.entry.widthsAfter.scalper || ev.entry.widthsBefore.flank !== ev.entry.widthsAfter.flank || ev.entry.widthsBefore.backstop !== ev.entry.widthsAfter.backstop;
          if (jOpt.enabled !== false) {
            const jr = jarvisReview(g, state.jarvis, jOpt); state.jarvis = jr.j;
            for (const act of jr.acts) say(describeJarvis(act).replace(/ SOL\//g, ` ${nat}/`));
            if (jr.acts.length) due = true;
          }
          if (due) state.swarmPending = true;
        }
      }
    }

    // 3. reshape?
    const idleValue = valueIn(native, Number(formatUnits(vault.idle0, meta.dec0)), Number(formatUnits(vault.idle1, meta.dec1)), price);
    const dep = `${vault.deposited0}:${vault.deposited1}`, newDeposit = state.depositSeen != null && state.depositSeen !== dep;
    if (state.depositSeen == null) state.depositSeen = dep;
    // the reference budget: once used up the reference freezes until the owner acks (no revert)
    const budget = anchor && anchor.refBudget > 0 ? anchor.refUsed / anchor.refBudget : 0;
    if (budget >= 1) {
      const logged = state.budgetAlert?.loggedAt || 0;
      if (now - logged >= 3_600_000) say(`Owner alert: ${BUDGET_ALERT}. (Reference tick ${refTick}, price tick ${tickNow}; the keeper keeps reshaping around the frozen reference.)`);
      state.budgetAlert = { loggedAt: now - logged >= 3_600_000 ? now : logged, used: anchor.refUsed, budget: anchor.refBudget };
    }
    else { if (budget >= 0.8 && !state.budgetWarned) { say(`Owner heads-up: the hook's reference has used ${Math.round(budget * 100)}% of its movement budget since the last ack; at 100% it freezes until you compare it with the outside market and ackReference from your owner wallet.`); state.budgetWarned = true; } if (budget < 0.8) state.budgetWarned = false; state.budgetAlert = null; }
    let want = reshapeReason({ liquidity: rg.liquidity, idleValue, lastReshape: vault.lastReshape, tick: s0.tick, anchor: state.anchorTick ?? null, half: state.half || 0, trigger, ranges: rg.ranges, swarmPending: state.swarmPending, newDeposit });
    // security policy (INTERFACE.md, round 4): while the price is away from the reference the keeper reshapes in every
    // allowed 10-minute window, whatever the cost gate says: stale ranges are what a pushed-and-held price drains
    const live = rg.ranges.some((_, i) => (rg.liquidity[i] || 0n) > 0n);
    const away = !asOwner && !!ref && !near && live;
    if (away && (!want || !HARD_REASONS.has(want.reason))) want = { reason: "away", why: `price (tick ${tickNow}) is away from the hook's reference (${refTick}); reshaping every 10-minute window`, out: want?.out };
    const to = tickOut(state.remorph, !!want?.out, now); state.remorph = to.st;
    if (want) {
      const sinceLast = now / 1000 - vault.lastReshape;
      const gap = asOwner ? minReshapeSec : Math.max(minReshapeSec, keeperReshapeSec);
      const outside = !asOwner && anchor && Math.abs(tickNow - anchor.tick) > anchor.maxDrift; // keeper reshapes revert AnchorDrift
      if (!outside) state.anchorAlert = null;
      if (vault.lastReshape > 0 && sinceLast < gap) { say(`Wants to reshape (${want.why}); the hook allows a keeper reshape every ${Math.round(gap / 60)} min, next in ${Math.ceil((gap - sinceLast) / 60)} min.`); out.reshape = { waiting: "KeeperTooSoon", reason: want.reason }; }
      else if (outside) { say(`${ANCHOR_ALERT} (price tick ${tickNow}, anchor ${anchor.tick} ± ${anchor.maxDrift})`); state.anchorAlert = { at: now, tick: tickNow, anchor: anchor.tick, maxDrift: anchor.maxDrift }; out.reshape = { waiting: "AnchorDrift", reason: want.reason }; }
      else {
        const v0 = valueIn(native, Number(formatUnits(vault.idle0 + amounts[0], meta.dec0)), 0, price); // amounts include waiting fees
        const v1 = valueIn(native, 0, Number(formatUnits(vault.idle1 + amounts[1], meta.dec1)), price);
        const sides = sidesOf(v0, v1);
        const widen = remorphWiden(state.remorph, now, rOpt, { next: true });
        const g = state.swarm || initialGenome();
        // plan around the reference with a little slack; without the slack when that is what the core rule needs
        const shape = hookRanges(g, { tick: tickNow, ref: refTick, near, tickSpacing: key.tickSpacing, binPct, widen, ...sides, maxDistance, bandPct, minCore: rules.minCoreBps / 10000 + 0.02, minEdge: rules.minEdgeBps / 10000 + 0.02 });
        // the edges must be exactly where the hook puts them (keeperBounds), or it refuses with EdgeGap / SideRule
        const e = edgesOf(tickNow, refTick, key.tickSpacing);
        const edgeMismatch = kb && Number.isFinite(kb.bidEdge) && (kb.bidEdge !== e.bidEdge || kb.askEdge !== e.askEdge);
        const bad = edgeMismatch ? { error: "EdgeGap", why: `edges ${e.bidEdge}/${e.askEdge} vs the hook's ${kb.bidEdge}/${kb.askEdge}` }
          : shape.ranges.length && ref && !asOwner ? checkKeeperRanges(shape.ranges, tickNow, refTick, key.tickSpacing, { ...rules, d, anchor }) : null;
        const same = shape.ranges.length === rg.ranges.length && shape.ranges.every((r, i) => r.tickLower === rg.ranges[i].tickLower && r.tickUpper === rg.ranges[i].tickUpper && r.weightBps === rg.ranges[i].weightBps);
        if (!shape.ranges.length) say("Nothing to reshape into (the vault is empty).");
        else if (same && live && !newDeposit) { say("The shape the rules ask for is already in place; nothing to reshape."); state.swarmPending = false; out.reshape = { same: true, reason: want.reason }; }
        else if (bad) { say(`Reshape waits: the shape around the hook's reference price doesn't pass its ${bad.error} rule yet (${bad.why}). Trying again next check.`); out.reshape = { waiting: bad.error, reason: want.reason }; }
        else {
          const band = sqrtBand(s0.sqrtPriceX96, bandPct);
          const tx = buildReshape(hook, key, shape.ranges, band, chain.id);
          let cost = null;
          try { cost = await estimateCost(tx); }
          catch (e) {
            const name = hookErrorName(e);
            if (WAIT_ERRORS.has(name)) { say(waitLine(name)); out.reshape = { waiting: name, reason: want.reason }; }
            else { state.remorph = recordFailed(state.remorph, now); say(`Reshape would be refused by the hook (${name || e.shortMessage || e.reason || e.message})${name === "BadRanges" ? " — a shape bug in the keeper; please report it" : ""}. Backing off.`); out.reshape = { failed: name || "estimate" }; }
          }
          if (cost != null) {
            const gate = want.reason === "away" ? { ok: true, kind: "safety" } : remorphGate(state.remorph, { reason: want.reason, outOfRange: !!want.out, minutesOut: to.minutesOut, feesSinceLastSol: feesSinceNative, estCostSol: cost, now }, rOpt);
            if (!gate.ok) {
              const why = gate.why.replace(/SOL/g, nat);
              state.remorph = recordBlocked(state.remorph, why, now);
              say(`Wants to reshape (${want.why}), holding: ${why}`);
              out.reshape = { blocked: why, reason: want.reason };
            } else {
              const where = sides.have0 && sides.have1 ? (shape.ranges.some((r) => r.tickLower <= tickNow && tickNow < r.tickUpper) ? "both sides of price, one range on it" : "both sides of price, clear of it (price is away from the hook's reference)") : sides.have1 ? `${meta.sym1} below price only` : `${meta.sym0} above price only`;
              say(`Reshaping (${want.why}): ${shape.ranges.length} ranges, ${where}, price band ±${bandPct}%.`);
              const before = vault;
              try {
                const r = await send(tx, "reshape");
                const after = await C.vault();
                const got = valueIn(native, Number(formatUnits(after.feesEarned0 - before.feesEarned0, meta.dec0)), Number(formatUnits(after.feesEarned1 - before.feesEarned1, meta.dec1)), price);
                state.remorph = recordRemorph(state.remorph, { now, costSol: r.costNative, feesSol: got, reason: want.reason, widen }, rOpt);
                state.costs = [...(state.costs || []), r.costNative].slice(-20);
                state.anchorTick = refTick; state.half = shape.half; state.anchorFor = after.lastReshape; state.swarmPending = false;
                state.depositSeen = `${after.deposited0}:${after.deposited1}`;
                state.rangeAgents = Object.fromEntries(shape.ranges.map((x) => [rkey(x), x.agent]));
                state.seenFees = {}; state.snap = null;
                state.reshapes = [...(state.reshapes || []), { at: now, reason: want.reason, ranges: shape.ranges.length, cost: r.costNative, feesCompounded: Math.round(got * 1e9) / 1e9, tx: r.hash }].slice(-48);
                say(`  compounded ${got.toFixed(6)} ${nat} of fees; gas ${r.costNative.toFixed(6)} ${nat}.`);
                out.reshape = { done: true, reason: want.reason, cost: r.costNative, fees: got, ranges: shape.ranges };
              } catch (e) {
                const name = hookErrorName(e);
                if (WAIT_ERRORS.has(name)) { say(waitLine(name)); out.reshape = { waiting: name, reason: want.reason }; }
                else {
                  state.remorph = recordFailed(state.remorph, now);
                  say(`  reshape didn't go through: ${name || e.shortMessage || e.message}`);
                  out.reshape = { failed: name || e.shortMessage || e.message };
                }
              }
            }
          }
        }
      }
    }
    out.card = card; out.feesSince = feesSinceNative;
    await publish();
    save();
    return out;

    async function publish() {
      try {
        const live = await Promise.all([C.vault(), C.ranges(), C.amounts()]);
        const [v, r] = live;
        const ag = state.rangeAgents || {};
        const rep = {
          mode: "hook", chain: cfg.chain, chainId: chain.id, native: nat, hook, poolId: C.id, key, keeper: me, owner: v.owner, at: Date.now(),
          symbols: [meta.sym0, meta.sym1], price, tick: s0.tick,
          fee: v.fee, feePct: feePct(v.fee), feeBounds: [v.minFee, v.maxFee], feeWhy: state.feeWhy || null, feeHistory: (state.feeHistory || []).slice(-24),
          truthCard: card, anchor: anchor ? { ...anchor, alert: state.anchorAlert ? ANCHOR_ALERT : null, budgetAlert: state.budgetAlert ? BUDGET_ALERT : null } : null,
          reference: { tick: refTick, near, spotCovered: kb?.spotCovered ?? null }, lockUntil: v.lockUntil, paused: v.paused, lastReshape: v.lastReshape, lastFeeChange: v.lastFeeChange,
          ranges: r.ranges.map((x, i) => ({ ...x, liquidity: String(r.liquidity[i] || 0n), agent: ag[rkey(x)] || null, priceLower: tickPrice(x.tickLower, meta.dec0, meta.dec1), priceUpper: tickPrice(x.tickUpper, meta.dec0, meta.dec1) })),
          reshapes: (state.reshapes || []).slice(-24), remorph: remorphReport(state.remorph, now, rOpt, { unclaimedSol: feesSinceNative }),
          swarm: state.swarm ? report(state.swarm, { pool: C.id, owner: v.owner, minutes: swarmMinutes, jarvis: jOpt.enabled !== false ? jarvisReport(state.jarvis) : null }) : null,
        };
        env.writeReport?.(JSON.parse(JSON.stringify(rep, big)));
      } catch (e) { say(`  report not written: ${e.message}`); }
    }
  }
  return { cycle, key, poolId: C.id, client: C, state: () => state };
}

function waitLine(name) {
  if (name === "AnchorDrift") return ANCHOR_ALERT;
  if (name === "PriceOutOfBand") return "Reshape waits: the price moved between the read and the send (sandwich guard). Trying again next check.";
  if (name === "TooSoon") return "Reshape waits: the hook allows one reshape a minute. Trying again next check.";
  if (name === "IsPaused") return "Reshape waits: the vault is paused by its owner.";
  if (name === "SafeCastOverflow" || name === "TickLiquidityOverflow") return `Reshape waits: a range would hold more liquidity than the pool allows (${name}). Trying again next check.`;
  return `Reshape waits: the hook's ${name} rule refused this shape (the reference price hasn't caught up yet). Trying again next check.`;
}

/** The loop entry.mjs runs in hook mode. */
export async function runHook({ cfg, provider, wallet, chain, say, loadState, saveState, writeReport }) {
  const every = Math.max(Number(cfg.minCheckSeconds) || 30, Number(cfg.checkEverySeconds) || 60);
  const k = await hookKeeper({ cfg, provider, wallet, chain, say, loadState, saveState, writeReport });
  say(`Checks every ${every}s. Leave this window open.`);
  for (;;) {
    try { await k.cycle(); } catch (e) { say(`Check failed: ${e.shortMessage || e.message}. Trying again next round.`); }
    await new Promise((r) => setTimeout(r, every * 1000));
  }
}

