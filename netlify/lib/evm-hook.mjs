// Morph Hook (Uniswap v4) helpers: pure functions, no network. PoolKey/PoolId, slot0 decoding, tick and price math,
// vault/range decoding, event decoding, the Truth Card, and unsigned transaction builders for the owner's wallet.
// The function in netlify/functions/evm-hook.mjs does the chain reads and calls these.
import { keccak_256 } from "@noble/hashes/sha3";
import { HttpError } from "./dlmm.mjs";
import { enc, selector, words } from "./evm.mjs";
// The built contract's ABI (package A's output). Every MorphHook selector, event topic and error below comes from it.
import ART from "../../evm-hook/artifacts/MorphHook.json" with { type: "json" };

// ---------- constants (from @uniswap/v4-core: LPFeeLibrary, TickMath, StateLibrary) ----------
export const DYNAMIC_FEE_FLAG = 0x800000;
export const MIN_TICK = -887272, MAX_TICK = 887272;
export const MIN_SQRT_PRICE = 4295128739n;
export const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;
export const POOLS_SLOT = 6n;
export const FEE_FLOOR = 100, FEE_CEIL = 50000;  // MorphHook.configure bounds: 0.01% .. 5% (fees are in pips, 1e6 = 100%)
export const ZERO = "0x0000000000000000000000000000000000000000";

// ---------- MorphHook interface: derived from evm-hook/artifacts/MorphHook.json (see evm-hook/INTERFACE.md) ----------
export const HOOK_ABI = ART.abi;
const abiType = (p) => (p.type.startsWith("tuple") ? `(${p.components.map(abiType).join(",")})${p.type.slice(5)}` : p.type);
/** Canonical "name(type,…)" of an ABI fragment, tuples expanded (what the 4-byte selector / topic hash is taken of). */
export const abiSignature = (f) => `${f.name}(${(f.inputs || []).map(abiType).join(",")})`;
const byName = (type) => {
  const out = {};
  for (const f of HOOK_ABI) if (f.type === type) { if (out[f.name]) throw new Error(`MorphHook ABI: overloaded ${type} ${f.name}`); out[f.name] = f; }
  return out;
};
const HOOK_FNS = byName("function"), HOOK_EVS = byName("event"), HOOK_ERRS = byName("error");
const hookSig = (name) => { const f = HOOK_FNS[name]; if (!f) throw new Error(`MorphHook ABI has no function ${name}`); return abiSignature(f); };
const KEY = "(address,address,uint24,int24,address)";
const HOOK_CALLS = ["deposit", "configure", "setFee", "reshape", "withdraw", "exit", "claim", "extendLock", "transferOwnership", "acceptOwnership", "pause", "unpause",
  "vaultOf", "rangesOf", "positionAmounts", "referenceOf", "pendingOwnerOf", "claimsOf", "keeperBounds", "anchorOf", "ackReference", "setMaxAnchorDrift", "betaOpen", "betaCap0", "betaCap1", "admin", "allowedInitializer",
  "setAllowedInitializer", "openBeta"];
export const SIG = {
  initialize: `initialize(${KEY},uint160)`,               // Uniswap PoolManager (not MorphHook)
  extsload: "extsload(bytes32)",                           // Uniswap PoolManager
  getSlot0: "getSlot0(bytes32)",                           // Uniswap StateView
  getLiquidity: "getLiquidity(bytes32)",                   // Uniswap StateView
  approve: "approve(address,uint256)",                     // ERC-20
  allowance: "allowance(address,address)",
  balanceOf: "balanceOf(address)",
  ...Object.fromEntries(HOOK_CALLS.map((n) => [n, hookSig(n)])),
};
// Keeper reshape rules (INTERFACE.md): public constants of the contract, mirrored here for display.
// Round 4 made the contract's constants internal (no getters): these are INTERFACE.md's values, hard-coded here and never read on-chain.
export const RULES = { maxRefMove: 30, minEdgeBps: 1000, defaultAnchorDrift: 300, minAnchorDrift: 60, maxAnchorDrift: 2000, refBudgetFactor: 2, budgetWarnPct: 80, refPeriod: 300, minCoreBps: 2000, coreSpacings: 4, coreMaxWidthSpacings: 8, maxRanges: 8, maxTickDistance: 20000,
  minReshapeInterval: 60, minKeeperReshapeInterval: 600, minFeeInterval: 300 };
const evText = (f) => `${f.name}(${f.inputs.map((i) => `${abiType(i)}${i.indexed ? " indexed" : ""}${i.name ? " " + i.name : ""}`).join(", ")})`;
// MorphHook's events, the hook's public proof tape (human-readable, with indexed flags and names, for decodeLog).
export const EVENTS = Object.fromEntries(Object.values(HOOK_EVS).map((f) => [f.name, evText(f)]));
// The per-pool events the API reads for history (poolId is their first, indexed topic).
export const HISTORY_EVENTS = ["FeeSet", "Reshaped", "Deposited", "Withdrawn", "LockExtended", "Configured", "Exited", "Claimed", "PausedSet", "AnchorSet"];
/** The permission bits a Morph Hook address must carry (afterInitialize 1<<12 | beforeSwap 1<<7), out of v4's 14 hook bits. */
export const HOOK_FLAGS = 0x1080, HOOK_MASK = 0x3fff;
export const hasHookFlags = (a) => Number(BigInt(a) & BigInt(HOOK_MASK)) === HOOK_FLAGS;

// ---------- bytes ----------
const strip = (h) => String(h || "").replace(/^0x/, "");
const bytesOf = (h) => Uint8Array.from(Buffer.from(strip(h), "hex"));
export const keccakHex = (h) => "0x" + Buffer.from(keccak_256(bytesOf(h))).toString("hex");
const w32 = (v) => { let n = BigInt(v); if (n < 0n) n = (1n << 256n) + n; return n.toString(16).padStart(64, "0"); };
const signedN = (w, bits) => { const m = 1n << BigInt(bits); const v = w & (m - 1n); return v >= m >> 1n ? v - m : v; };
const asAddr = (w) => checksum("0x" + (w & ((1n << 160n) - 1n)).toString(16).padStart(40, "0"));

// ---------- addresses (EIP-55) ----------
export function checksum(a) {
  const h = strip(a).toLowerCase(), k = Buffer.from(keccak_256(new TextEncoder().encode(h))).toString("hex");
  return "0x" + [...h].map((c, i) => (parseInt(k[i], 16) >= 8 ? c.toUpperCase() : c)).join("");
}
/** A 0x address: all-lowercase or all-uppercase is accepted, mixed case must carry a valid checksum. Returns it checksummed. */
export function address(v, name = "address") {
  const s = String(v ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(s)) throw new HttpError(400, `${name} must be a 0x address`);
  const body = s.slice(2), out = checksum(s);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && out !== s) throw new HttpError(400, `${name} has a bad checksum (check for a typo)`);
  return out;
}

// ---------- PoolKey / PoolId ----------
/** currency0 < currency1 numerically; native ETH/BNB (address 0) is always currency0. */
export function sortCurrencies(a, b) {
  const x = BigInt(a), y = BigInt(b);
  if (x === y) throw new HttpError(400, "the coin and the quote currency are the same");
  return x < y ? [checksum(a), checksum(b)] : [checksum(b), checksum(a)];
}
/** The Morph Hook PoolKey for coin vs quote (native = address 0, or the wrapped native token). */
export function hookKey({ coin, quote = ZERO, tickSpacing, hook }) {
  if (!Number.isInteger(tickSpacing) || tickSpacing < 1 || tickSpacing > 32767) throw new HttpError(400, "bad tick spacing");
  const [currency0, currency1] = sortCurrencies(coin, quote);
  return { currency0, currency1, fee: DYNAMIC_FEE_FLAG, tickSpacing, hooks: checksum(hook), coinIs0: currency0.toLowerCase() === String(coin).toLowerCase() };
}
export const keyTuple = (k) => [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks];
export const encodeKey = (k) => "0x" + keyTuple(k).map(w32).join("");
/** PoolId = keccak256(abi.encode(PoolKey)), as in v4-core's PoolIdLibrary. */
export const poolId = (k) => keccakHex(encodeKey(k));
/** PoolManager storage slot of pools[poolId] (its first word is slot0), for extsload. */
export const poolStateSlot = (id) => keccakHex(strip(id).padStart(64, "0") + w32(POOLS_SLOT));

// ---------- slot0 ----------
/** Decode the packed slot0 word: | lpFee 24 | protocolFee 24 | tick 24 | sqrtPriceX96 160 | (low bits on the right). */
export function decodeSlot0Word(word) {
  const w = BigInt(word);
  return {
    sqrtPriceX96: w & ((1n << 160n) - 1n),
    tick: Number(signedN(w >> 160n, 24)),
    protocolFee: Number((w >> 184n) & 0xffffffn),
    lpFee: Number((w >> 208n) & 0xffffffn),
  };
}
/** Decode StateView.getSlot0's return data: (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee). */
export function decodeSlot0Return(hex) {
  const r = words(hex);
  if (r.length < 4) throw new HttpError(502, "unexpected getSlot0 answer");
  return { sqrtPriceX96: r[0], tick: Number(signedN(r[1], 24)), protocolFee: Number(r[2]), lpFee: Number(r[3]) };
}

// ---------- tick / price math (floats: for display and planning only) ----------
const Q96 = 2 ** 96;
export const sqrtAtTick = (t) => Math.pow(1.0001, t / 2);
/** Raw price (token1 per token0, base units) from sqrtPriceX96. */
export const rawPrice = (sqrtPriceX96) => (Number(sqrtPriceX96) / Q96) ** 2;
/** Price of 1 coin in the quote currency (human units). */
export function coinPrice(sqrtPriceX96, coinIs0, decCoin, decQuote) {
  const raw = rawPrice(sqrtPriceX96);
  return coinIs0 ? raw * 10 ** (decCoin - decQuote) : raw === 0 ? 0 : (1 / raw) * 10 ** (decCoin - decQuote);
}
export function coinPriceAtTick(tick, coinIs0, decCoin, decQuote) {
  const raw = Math.pow(1.0001, tick);
  return coinIs0 ? raw * 10 ** (decCoin - decQuote) : (1 / raw) * 10 ** (decCoin - decQuote);
}
/** The tick at which 1 coin costs `price` quote. */
export function tickAtCoinPrice(price, coinIs0, decCoin, decQuote) {
  const raw = coinIs0 ? price * 10 ** (decQuote - decCoin) : (1 / price) * 10 ** (decCoin - decQuote);
  return Math.floor(Math.log(raw) / Math.log(1.0001));
}
/** sqrtPriceX96 for 1 coin = `price` quote; throws outside v4's price limits. */
export function sqrtX96ForPrice(price, coinIs0, decCoin, decQuote) {
  if (!(typeof price === "number" && isFinite(price) && price > 0)) throw new HttpError(400, "price must be a positive number");
  const raw = coinIs0 ? price * 10 ** (decQuote - decCoin) : (1 / price) * 10 ** (decCoin - decQuote);
  const s = Math.sqrt(raw) * Q96;
  if (!isFinite(s) || s <= 0) throw new HttpError(400, "price out of range");
  const v = BigInt(Math.floor(s));
  if (v < MIN_SQRT_PRICE || v >= MAX_SQRT_PRICE) throw new HttpError(400, "price is outside what a Uniswap v4 pool can hold");
  return v;
}
/** Token amounts (base units, floats) held by `liquidity` in [tickLower, tickUpper) at the current sqrt price. */
export function amountsForLiquidity(liquidity, sqrtPriceX96, tickLower, tickUpper) {
  const L = Number(liquidity), sa = sqrtAtTick(tickLower), sb = sqrtAtTick(tickUpper);
  const sp = Math.min(Math.max(Number(sqrtPriceX96) / Q96, sa), sb);
  return { amount0: (L * (sb - sp)) / (sp * sb), amount1: L * (sp - sa) };
}

// ---------- amounts and fees ----------
/** "1.5" → base units. Rejects junk, negatives, exponents and more decimals than the token has. */
export function toUnits(s, decimals, name = "amount") {
  const t = String(s ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(t) || t.length > 80) throw new HttpError(400, `${name} must be a plain decimal number like 1.5`);
  const [i, f = ""] = t.split(".");
  if (f.length > decimals) throw new HttpError(400, `${name} has more than ${decimals} decimals`);
  return BigInt(i) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}
export const fromUnits = (v, decimals) => Number(BigInt(v)) / 10 ** decimals;
/** A fee in pips (2500 = 0.25%), given as an integer `fee` or a percent string `pct` ("0.25"). Must be within [100, 50000]. */
export function feePips(v, pct, name = "fee") {
  let n;
  if (pct !== undefined && pct !== null && pct !== "") {
    if (!/^\d+(\.\d{1,4})?$/.test(String(pct).trim())) throw new HttpError(400, `${name} percent must look like 0.25`);
    n = Math.round(Number(pct) * 10000);
  } else {
    n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v;
    if (!Number.isInteger(n)) throw new HttpError(400, `${name} must be a whole number of pips (2500 = 0.25%)`);
  }
  if (n < FEE_FLOOR || n > FEE_CEIL) throw new HttpError(400, `${name} must be between 0.01% and 5% (${FEE_FLOOR}–${FEE_CEIL} pips)`);
  return n;
}
export const pct = (pips) => pips / 10000;
/** Ticks → the percent price move they stand for (1.0001^ticks − 1), rounded to 2 decimals: 300 ticks ≈ 3.05%. */
export const ticksPct = (t) => Math.round((Math.pow(1.0001, Math.abs(Number(t))) - 1) * 10000) / 100;

// ---------- decoding the hook's views ----------
const VAULT_FIELDS = ["owner", "keeper", "fee", "minFee", "maxFee", "lockUntil", "paused", "idle0", "idle1", "deposited0", "deposited1", "feesEarned0", "feesEarned1", "lastReshape", "lastFeeChange"];
/** vaultOf(key) → (owner, keeper, fee, minFee, maxFee, lockUntil, paused, idle0, idle1, deposited0, deposited1, feesEarned0, feesEarned1, lastReshape, lastFeeChange) */
export function decodeVault(hex) {
  const r = words(hex);
  if (r.length < VAULT_FIELDS.length) throw new HttpError(502, "unexpected vaultOf answer");
  const v = Object.fromEntries(VAULT_FIELDS.map((k, i) => [k, r[i]]));
  return {
    owner: asAddr(v.owner), keeper: asAddr(v.keeper), fee: Number(v.fee), minFee: Number(v.minFee), maxFee: Number(v.maxFee),
    lockUntil: Number(v.lockUntil), paused: v.paused !== 0n, idle0: v.idle0, idle1: v.idle1, deposited0: v.deposited0, deposited1: v.deposited1,
    feesEarned0: v.feesEarned0, feesEarned1: v.feesEarned1, lastReshape: Number(v.lastReshape), lastFeeChange: Number(v.lastFeeChange),
  };
}
const at = (r, byteOff) => { if (byteOff % 32n !== 0n) throw new HttpError(502, "bad ABI offset"); return Number(byteOff / 32n); };
function readArray(r, idx, width, map) {
  const n = Number(r[idx] ?? 0n); if (n > 4096 || idx + 1 + n * width > r.length) throw new HttpError(502, "bad ABI array");
  return Array.from({ length: n }, (_, i) => map(r.slice(idx + 1 + i * width, idx + 1 + (i + 1) * width)));
}
const range = (x) => ({ tickLower: Number(signedN(x[0], 24)), tickUpper: Number(signedN(x[1], 24)), weightBps: Number(x[2]) });
/** rangesOf(key) → (Range[] ranges, uint128[] liquidity), Range = (int24 tickLower, int24 tickUpper, uint16 weightBps). */
export function decodeRanges(hex) {
  const r = words(hex);
  if (r.length < 2) return [];
  const ranges = readArray(r, at(r, r[0]), 3, range), liq = readArray(r, at(r, r[1]), 1, (x) => x[0]);
  return ranges.map((g, i) => ({ ...g, liquidity: liq[i] ?? 0n }));
}
/** positionAmounts(key) → (amount0, amount1), the hook's liquidity valued at the current price. */
export function decodePair(hex) {
  const r = words(hex); if (r.length < 2) throw new HttpError(502, "unexpected positionAmounts answer");
  return { amount0: r[0], amount1: r[1] };
}

/** referenceOf(key) → (int24 tick, uint64 blockNumber, uint64 timestamp): the slow reference the keeper rules use. */
export function decodeReference(hex) {
  const r = words(hex); if (r.length < 3) throw new HttpError(502, "unexpected referenceOf answer");
  return { tick: Number(signedN(r[0], 24)), blockNumber: Number(r[1]), timestamp: Number(r[2]) };
}
/** claimsOf(key) → (claim0, claim1): vault funds held as PoolManager ERC6909 claims after exit (not in idle, not in positions). */
export function decodeClaims(hex) {
  const r = words(hex); if (r.length < 2) throw new HttpError(502, "unexpected claimsOf answer");
  return { claim0: r[0], claim1: r[1] };
}
/** keeperBounds(key) → (int24 ref, int24 tick, int24 d, bool near, int24 bidEdge, int24 askEdge, bool spotCovered) (round 4: keeperEdges merged in).
 *  ref = the time-weighted reference, d = fee-bounded distance (ticks) within which a keeper range may hold the price, near = |tick − ref| ≤ d,
 *  bidEdge / askEdge = where a keeper's bids must end and asks start when away, spotCovered = the vault has counted liquidity at the price
 *  (only then does the reference move). */
export function decodeKeeperBounds(hex) {
  const r = words(hex); if (r.length < 7) throw new HttpError(502, "unexpected keeperBounds answer");
  const i24 = (w) => Number(signedN(w, 24));
  return { ref: i24(r[0]), tick: i24(r[1]), d: i24(r[2]), near: r[3] !== 0n, bidEdge: i24(r[4]), askEdge: i24(r[5]), spotCovered: r[6] !== 0n };
}
/** anchorOf(key) → (int24 anchorTick, uint16 maxAnchorDrift, uint24 refUsed, uint24 refBudget): the owner-approved price level, the band
 *  half-width (ticks), and how much the reference has moved since the last approval out of its budget (2 × maxAnchorDrift). At
 *  refUsed == refBudget the reference is frozen (nothing reverts) until the owner approves again (ackReference). */
export function decodeAnchor(hex) {
  const r = words(hex); if (r.length < 4) throw new HttpError(502, "unexpected anchorOf answer");
  return { anchorTick: Number(signedN(r[0], 24)), maxAnchorDrift: Number(r[1] & 0xffffn), refUsed: Number(r[2] & 0xffffffn), refBudget: Number(r[3] & 0xffffffn) };
}
export const decodeBool = (hex) => (words(hex)[0] ?? 0n) !== 0n;
export const decodeAddress = (hex) => asAddr(words(hex)[0] ?? 0n);

// ---------- events ----------
function splitTop(s) {
  const out = []; let d = 0, cur = "";
  for (const c of s) { if (c === "(") d++; if (c === ")") d--; if (c === "," && d === 0) { out.push(cur.trim()); cur = ""; } else cur += c; }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
/** Parse "Name(type [indexed] name, …)" into { name, signature, topic0, inputs:[{type, indexed, name}] }. */
export function parseEvent(text) {
  const m = /^(\w+)\((.*)\)$/.exec(text.trim()); if (!m) throw new Error("bad event: " + text);
  const inputs = splitTop(m[2]).map((p) => {
    const mm = /^(.*?)(\s+indexed)?(\s+\w+)?$/.exec(p.trim());
    return { type: mm[1].replace(/\s+/g, ""), indexed: !!mm[2], name: (mm[3] || "").trim() };
  });
  const signature = `${m[1]}(${inputs.map((i) => i.type).join(",")})`;
  return { name: m[1], signature, topic0: keccakHex(Buffer.from(signature).toString("hex")), inputs };
}
function decodeStatic(type, w) {
  if (type === "address") return asAddr(w);
  if (type === "bool") return w !== 0n;
  if (type === "bytes32") return "0x" + w32(w);
  const m = /^(u?)int(\d+)$/.exec(type); if (!m) throw new Error("unsupported type " + type);
  return m[1] === "u" ? w : signedN(w, Number(m[2]));
}
/** Decode a log against a parsed event. Supports static types, T[] and (static tuple)[] in the data. */
export function decodeLog(ev, log) {
  const out = {}, r = words(log.data); let topic = 1, head = 0;
  for (const inp of ev.inputs) {
    if (inp.indexed) { out[inp.name] = decodeStatic(inp.type, BigInt(log.topics[topic++])); continue; }
    if (inp.type.endsWith("[]")) {
      const el = inp.type.slice(0, -2), idx = at(r, r[head]);
      if (el.startsWith("(")) {
        const parts = splitTop(el.slice(1, -1));
        out[inp.name] = readArray(r, idx, parts.length, (x) => parts.map((t, i) => decodeStatic(t, x[i])));
      } else out[inp.name] = readArray(r, idx, 1, (x) => decodeStatic(el, x[0]));
    } else out[inp.name] = decodeStatic(inp.type, r[head]);
    head++;
  }
  return out;
}
export const PARSED = Object.fromEntries(Object.entries(EVENTS).map(([k, v]) => [k, parseEvent(v)]));
for (const [n, f] of Object.entries(HOOK_EVS)) if (PARSED[n].signature !== abiSignature(f)) throw new Error(`event ${n}: parsed signature differs from the ABI`);
for (const n of HISTORY_EVENTS) if (!PARSED[n] || PARSED[n].inputs[0]?.type !== "bytes32" || !PARSED[n].inputs[0].indexed) throw new Error(`event ${n} is not a per-pool event in the ABI`);

// ---------- Truth Card ----------
/**
 * Value now (in the quote currency) vs simply holding what went in, both at the reference price (spot if unknown).
 *  vault: decodeVault(); held: decodePair() of positionAmounts (the positions at today's price plus their uncollected
 *  fees; idle balances are added here). Collected fees are already inside idle/liquidity (they compound), so `now` has
 *  every fee in it; `fees` is the hook's tally of collected fees (it grows at each reshape).
 */
export function truthCard({ vault, held, claims = null, sqrtPriceX96, refTick = null, coinIs0, decCoin, decQuote, coinSymbol = "coin", quoteSymbol = "ETH", feeEvents = [], reshapeEvents = [] }) {
  // INTERFACE.md: value now and "holding what went in" both at the hook's reference price (a pushed spot price can't flatter
  // or sink the card); the spot price is used only when the reference isn't available
  const spot = coinPrice(sqrtPriceX96, coinIs0, decCoin, decQuote);
  const price = refTick != null && Number.isFinite(Number(refTick)) ? coinPriceAtTick(Number(refTick), coinIs0, decCoin, decQuote) : spot;
  const priceBasis = refTick != null && Number.isFinite(Number(refTick)) ? "reference" : "spot";
  const side = (a0, a1) => {
    const coin = fromUnits(coinIs0 ? a0 : a1, decCoin), quote = fromUnits(coinIs0 ? a1 : a0, decQuote);
    return { coin, quote, value: quote + coin * price };
  };
  // value now = positions (principal + uncollected fees) + idle + PoolManager claims left by exit (INTERFACE.md)
  const now = side((held?.amount0 ?? 0n) + vault.idle0 + (claims?.claim0 ?? 0n), (held?.amount1 ?? 0n) + vault.idle1 + (claims?.claim1 ?? 0n));
  const hold = side(vault.deposited0, vault.deposited1);
  const fees = side(vault.feesEarned0, vault.feesEarned1);
  const vsHold = now.value - hold.value;
  return {
    quote: quoteSymbol, coin: coinSymbol, price, priceBasis, spotPrice: spot,
    now, hold, vsHold, vsHoldPct: hold.value > 0 ? (vsHold / hold.value) * 100 : null,
    fees, feeNow: vault.fee, feeNowPct: pct(vault.fee),
    feeHistory: feeEvents.map((e) => ({ block: e.block, tx: e.tx, from: e.oldFee, to: e.newFee, fromPct: pct(e.oldFee), toPct: pct(e.newFee) })),
    reshapes: reshapeEvents.map((e) => ({ block: e.block, tx: e.tx, ranges: e.ranges, fees: side(e.fees0, e.fees1), idle: side(e.idle0, e.idle1) })),
    note: hold.value > 0
      ? `Now ${fmt(now.value)} ${quoteSymbol} vs ${fmt(hold.value)} ${quoteSymbol} for just holding what went in, both at ${priceBasis === "reference" ? "the hook's reference price" : "today's price"}. Fees are inside \"now\".`
      : "Nothing deposited yet.",
  };
}
/** A plain decimal string (never scientific notation): 4 decimals above 1, 4 significant digits below. */
export function plain(x) {
  if (!isFinite(x)) return "0";
  if (x === 0) return "0";
  const a = Math.abs(x), d = a >= 1 ? 4 : Math.min(30, 3 - Math.floor(Math.log10(a)));
  const s = x.toFixed(Math.min(d, 100));
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}
const fmt = plain;

// ---------- unsigned transactions (the owner's wallet signs and sends them) ----------
const hexv = (n) => "0x" + BigInt(n).toString(16);
const tx = (to, data, value, chainId, description) => ({ to: checksum(to), data, value: hexv(value), chainId, description });
export const MAX_UINT64 = (1n << 64n) - 1n;
export const build = {
  initialize: (chainId, poolManager, key, sqrtPriceX96, description) => tx(poolManager, enc(SIG.initialize, keyTuple(key), sqrtPriceX96), 0n, chainId, description),
  approve: (chainId, token, spender, amount, description) => tx(token, enc(SIG.approve, spender, amount), 0n, chainId, description),
  deposit: (chainId, hook, key, amount0, amount1, description) =>
    tx(hook, enc(SIG.deposit, keyTuple(key), amount0, amount1), BigInt(key.currency0) === 0n ? amount0 : 0n, chainId, description),
  configure: (chainId, hook, key, keeper, minFee, maxFee, description) => tx(hook, enc(SIG.configure, keyTuple(key), keeper, minFee, maxFee), 0n, chainId, description),
  extendLock: (chainId, hook, key, until, description) => tx(hook, enc(SIG.extendLock, keyTuple(key), until), 0n, chainId, description),
  withdraw: (chainId, hook, key, to, description) => tx(hook, enc(SIG.withdraw, keyTuple(key), to), 0n, chainId, description),
  exit: (chainId, hook, key, description) => tx(hook, enc(SIG.exit, keyTuple(key)), 0n, chainId, description),
  claim: (chainId, hook, key, currency, to, description) => tx(hook, enc(SIG.claim, keyTuple(key), currency, to), 0n, chainId, description),
  ackReference: (chainId, hook, key, description) => tx(hook, enc(SIG.ackReference, keyTuple(key)), 0n, chainId, description),
  setMaxAnchorDrift: (chainId, hook, key, drift, description) => tx(hook, enc(SIG.setMaxAnchorDrift, keyTuple(key), drift), 0n, chainId, description),
  transferOwnership: (chainId, hook, key, newOwner, description) => tx(hook, enc(SIG.transferOwnership, keyTuple(key), newOwner), 0n, chainId, description),
  acceptOwnership: (chainId, hook, key, description) => tx(hook, enc(SIG.acceptOwnership, keyTuple(key)), 0n, chainId, description),
};
// Plain-English hints for MorphHook's custom errors (names from the ABI; INTERFACE.md for meaning), plus a few PoolManager ones.
export const HOOK_ERRORS = {
  NotPoolManager: "only Uniswap's PoolManager can call that",
  NotOwner: "only the pool's owner wallet can do this",
  NotKeeperOrOwner: "only the pool's keeper or owner can do this",
  NotPendingOwner: "only the wallet named as the new owner can accept",
  UnknownPool: "Morph Hook has no vault for this pool",
  NotDynamicFee: "the pool must use the dynamic-fee flag",
  Reentrancy: "a call tried to re-enter the hook",
  IsPaused: "the pool is paused (fee and reshapes are frozen)",
  BadFee: "the fee is outside the allowed bounds (or more than double/half the current fee)",
  TooSoon: "too soon since the last change: wait a few minutes",
  BadRanges: "the ranges are invalid (count, spacing, distance from price or weights)",
  PriceOutOfBand: "the price moved outside the allowed band",
  AnchorDrift: "the price is outside the owner's anchor band: the keeper waits until the owner checks the market and approves the new price level",
  EdgeGap: "away from the reference the keeper's bids and asks must start right at the edges (no gap around the price): it rebuilds and retries",
  BadDrift: "the anchor band must be between 60 and 2000 ticks (about 0.6% to 22%)",
  SideRule: "the shape doesn't fit the keeper rules: away from the reference the keeper may only buy below and sell above both prices; it rebuilds and retries",
  CoreTooThin: "too little weight near the reference price (at least 20% of each side must sit there)",
  Locked: "your lock hasn't ended yet",
  LockNotIncreased: "a lock can only be extended, never shortened",
  BadAmount: "the amounts don't add up (zero, or the ETH sent doesn't match)",
  CapExceeded: "beta deposit cap reached",
  TransferFailed: "a token transfer failed",
  ZeroAddress: "the address can't be zero",
  NotAdmin: "only Morph Hook's beta admin can do this",
  NotAllowed: "Morph Hook is in a closed beta and this wallet isn't on the allow-list yet",
  BetaIsOpen: "the beta is already open to everyone",
  NotExited: "take the liquidity out first (exit), then claim",
  WrongCurrency: "that currency isn't one of this pool's two",
  KeeperTooSoon: "the keeper can reshape at most once every 10 minutes: it waits and retries",
  // Uniswap PoolManager (not MorphHook)
  PoolAlreadyInitialized: "this pool already exists",
  SafeCastOverflow: "a range would hold more liquidity than v4 allows: use wider ranges",
  TickLiquidityOverflow: "a tick has reached v4's liquidity limit: use wider or other ranges",
};
const PM_ERRORS = { PoolAlreadyInitialized: "PoolAlreadyInitialized()", SafeCastOverflow: "SafeCastOverflow()", TickLiquidityOverflow: "TickLiquidityOverflow(int24)" };
const ERR_BY_SEL = Object.fromEntries([
  ...Object.values(HOOK_ERRS).map((f) => [abiSignature(f), f.name]),
  ...Object.entries(PM_ERRORS).map(([n, sig]) => [sig, n]),
].map(([sig, n]) => ["0x" + selector(sig), { name: n, hint: HOOK_ERRORS[n] || "the hook refused it" }]));
const WRAPPED = "0x" + selector("WrappedError(address,bytes4,bytes,bytes)"); // PoolManager wraps a hook's revert in this
/** Turn revert data into words: Error(string), a known custom error (also inside PoolManager's WrappedError), or the raw selector. */
export function explainRevert(data) {
  const d = String(data || "").toLowerCase();
  if (!/^0x[0-9a-f]{8}/.test(d)) return null;
  const sel = d.slice(0, 10);
  if (sel === "0x08c379a0" && d.length >= 138) {
    try { const len = Number(BigInt("0x" + d.slice(74, 138))); return Buffer.from(d.slice(138, 138 + len * 2), "hex").toString("utf8").replace(/[^\x20-\x7e]/g, "").slice(0, 160); } catch { /* fall through */ }
  }
  if (ERR_BY_SEL[sel]) return `${ERR_BY_SEL[sel].hint} (${ERR_BY_SEL[sel].name})`;
  if (sel === WRAPPED) {
    try {
      const r = words("0x" + d.slice(10)), off = Number(r[2] / 32n), inner = "0x" + d.slice(10).slice((off + 1) * 64, (off + 1) * 64 + 8);
      if (ERR_BY_SEL[inner]) return `${ERR_BY_SEL[inner].hint} (${ERR_BY_SEL[inner].name})`;
      return `the hook refused it (error ${inner})`;
    } catch { /* fall through */ }
  }
  return `error ${sel}`;
}
export const SELECTORS = Object.fromEntries(Object.entries(SIG).map(([k, s]) => [k, "0x" + selector(s)]));
