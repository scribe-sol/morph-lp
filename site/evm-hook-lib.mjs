// Morph Hook (beta), site side: pure helpers shared by /evm, /live and /keeper (and tested in test/evm-hook-site.test.mjs).
// Nothing here touches the DOM, a wallet or the network.

/** The v4 dynamic-fee flag: a Morph Hook pool's PoolKey.fee is always this (the hook sets the real fee per swap). */
export const DYNAMIC_FEE_FLAG = 8388608;
export const ZERO = "0x0000000000000000000000000000000000000000";
export const LOCK_DAYS = [30, 90, 365];

/** Chains Morph Hook targets. The hook address comes from /api/evm-hook; until it is deployed it is null ("not deployed yet"). */
export const HOOK_CHAINS = {
  base: { name: "Base", chainId: 8453, native: "ETH", explorer: "https://basescan.org", rpc: "https://mainnet.base.org", hook: null },
  bsc: { name: "BNB Chain", chainId: 56, native: "BNB", explorer: "https://bscscan.com", rpc: "https://bsc-dataseed.bnbchain.org", hook: null },
  robinhood: { name: "Robinhood Chain", chainId: 4663, native: "ETH", explorer: "", rpc: "https://rpc.mainnet.chain.robinhood.com", hook: null },
};

export const isAddr = (s) => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s.trim());
export const sameAddr = (a, b) => isAddr(a) && isAddr(b) && a.toLowerCase() === b.toLowerCase();
export const shortAddr = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : String(a || ""));

/** Merge the server's chain list (GET /api/evm-hook) over the defaults; a chain is "deployed" only with a real hook address. */
export function mergeChains(server) {
  const out = {};
  const src = server && typeof server === "object" ? server : {};
  for (const k of new Set([...Object.keys(HOOK_CHAINS), ...Object.keys(src)])) {
    const d = HOOK_CHAINS[k] || {}, s = src[k] || {};
    const hook = isAddr(s.hook) && !/^0x0{40}$/i.test(s.hook) ? s.hook : null;
    out[k] = {
      ...d, ...s,
      name: s.name || d.name || k,
      chainId: Number(s.chainId ?? s.id ?? d.chainId),
      native: s.native?.symbol || s.nativeSymbol || (typeof s.native === "string" ? s.native : "") || d.native || "ETH",
      explorer: s.explorer ?? d.explorer ?? "",
      hook,
      deployed: !!hook,
    };
  }
  return out;
}

/** EIP-1193 quantities are hex strings: accept hex, decimal strings, numbers and bigints. */
export function toHexQty(v) {
  if (v == null || v === "" || v === 0 || v === "0") return "0x0";
  if (typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v)) return "0x" + (BigInt(v === "0x" ? "0x0" : v)).toString(16);
  if (typeof v === "bigint") return "0x" + v.toString(16);
  if (typeof v === "number") { if (!Number.isSafeInteger(v) || v < 0) throw new Error(`bad quantity ${v}`); return "0x" + v.toString(16); }
  if (typeof v === "string" && /^\d+$/.test(v)) return "0x" + BigInt(v).toString(16);
  throw new Error(`bad quantity ${v}`);
}

/** The wallet request for one unsigned tx from /api/evm-hook ({to, data, value, chainId, description}). */
export function txRequest(tx, from) {
  if (!tx || !isAddr(tx.to)) throw new Error("the server returned a transaction without a valid 'to'");
  return { from, to: tx.to, data: tx.data || "0x", value: toHexQty(tx.value ?? 0) };
}

/** "1.5" with 18 decimals → "1500000000000000000". Rejects negatives, junk and more decimals than the token has. */
export function toUnits(s, decimals) {
  const t = String(s ?? "").trim().replace(/,/g, "");
  if (t === "") return "0";
  if (!/^\d*\.?\d*$/.test(t) || t === ".") throw new Error(`"${s}" isn't a number`);
  const [w, f = ""] = t.split(".");
  if (f.length > decimals) throw new Error(`at most ${decimals} decimals`);
  return (BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0")).toString();
}
/** A user's amount as the plain decimal string the server takes ("1,000" → "1000", ".5" → "0.5"); "" → "0". */
export function plainDecimal(s) {
  let t = String(s ?? "").trim().replace(/[,_\s]/g, "");
  if (t === "") return "0";
  if (!/^\d*\.?\d*$/.test(t) || t === ".") throw new Error(`"${s}" isn't a plain number`);
  if (t.startsWith(".")) t = "0" + t;
  if (t.endsWith(".")) t = t.slice(0, -1);
  t = t.replace(/^0+(?=\d)/, "");
  if (t.includes(".")) t = t.replace(/0+$/, "").replace(/\.$/, "");
  return t || "0";
}
/** Raw integer units → a plain number (for display only). */
export function fromUnits(raw, decimals) {
  if (raw == null || raw === "") return 0;
  if (typeof raw === "number") return raw;
  const b = BigInt(raw), d = 10n ** BigInt(decimals), w = b / d, f = b % d;
  return Number(w) + Number(f) / Number(d);
}

/** Fee in hundredths of a bip (v4 units: 2500 = 0.25%) → percent. */
export const feePct = (fee) => Number(fee) / 10000;
export const feeLabel = (fee) => (fee == null || !isFinite(Number(fee)) ? "—" : `${Number((Number(fee) / 10000).toFixed(4))}%`);

/** Price of currency0 in currency1 at a tick (human units). */
export const tickToPrice = (tick, dec0 = 18, dec1 = 18) => Math.pow(1.0001, Number(tick)) * Math.pow(10, dec0 - dec1);
/** Price of the coin in the native token at a tick, whichever side of the pair the coin is on. */
export function coinPriceAtTick(tick, coinIs, decCoin = 18, decNative = 18) {
  return coinIs === 1 ? 1 / tickToPrice(tick, decNative, decCoin) : tickToPrice(tick, decCoin, decNative);
}

/** v4 sorts currencies by address; native (address 0) is always currency0. */
export function poolKeyFor(coin, hook, tickSpacing, native = ZERO) {
  const [c0, c1] = BigInt(native) < BigInt(coin) ? [native, coin] : [coin, native];
  return { currency0: c0, currency1: c1, fee: DYNAMIC_FEE_FLAG, tickSpacing: Number(tickSpacing), hooks: hook };
}

/** The new lockUntil for "lock for N days": counted from now, never shorter than the current lock (extendLock only increases). */
export function lockUntilFor(days, nowSec, currentLock = 0) {
  const until = Math.floor(nowSec) + Math.round(days * 86400);
  return { until, extends: until > Number(currentLock || 0) };
}
/** Lock status in words. */
export function lockStatus(lockUntil, nowSec) {
  const u = Number(lockUntil || 0);
  if (!u) return { locked: false, text: "Not locked" };
  if (u <= nowSec) return { locked: false, text: `Lock ended ${new Date(u * 1000).toISOString().slice(0, 10)}` };
  const days = Math.ceil((u - nowSec) / 86400);
  return { locked: true, text: `Locked until ${new Date(u * 1000).toISOString().slice(0, 10)} (${days} day${days === 1 ? "" : "s"} left)` };
}

/** /keeper link with the hook settings prefilled. */
export function keeperUrl({ chain, hook, coin, owner, keeper, tickSpacing }) {
  const p = new URLSearchParams({ mode: "hook", chain, hook, coin });
  if (owner) p.set("owner", owner);
  if (keeper) p.set("keeper", keeper);
  if (tickSpacing != null) p.set("ts", String(tickSpacing));
  return `/keeper?${p.toString()}`;
}
/** /live link for a hook pool. */
export function liveUrl({ chain, hook, coin, tickSpacing }) {
  const p = new URLSearchParams({ chain, hook, coin });
  if (tickSpacing != null && Number(tickSpacing) !== 60) p.set("ts", String(tickSpacing));
  return `/live?${p.toString()}`;
}

/** settings.json for the EVM keeper in hook mode. Throws on anything malformed (it would make the keeper sign for the wrong pool). */
export function hookSettings({ chain, hook, coin, keeper, owner, tickSpacing, native = ZERO, extra = {} }) {
  if (!HOOK_CHAINS[chain] && !extra.allowChain) throw new Error(`unknown chain ${chain}`);
  if (!isAddr(hook)) throw new Error("hook address missing");
  if (!isAddr(coin)) throw new Error("coin address missing");
  const ts = Number(tickSpacing);
  if (!Number.isInteger(ts) || ts < 1 || ts > 32767) throw new Error("tick spacing missing");
  const { allowChain, ...rest } = extra;
  // lowercase: the keeper's checksum check (ethers getAddress) accepts it, and a mis-cased paste can't stop it from starting
  const lc = (a) => a.trim().toLowerCase();
  return {
    site: "https://morphliquidity.fun", ...rest, chain, mode: "hook", hook: lc(hook), coin: lc(coin),
    ...(isAddr(keeper) ? { wallet: lc(keeper) } : {}), ...(isAddr(owner) ? { owner: lc(owner) } : {}),
    pool: poolKeyFor(lc(coin), lc(hook), ts, native),
  };
}

/**
 * GET /api/evm-hook?chain=&coin=&hook= → one shape the pages use. Amounts become plain numbers in human units.
 * The server's shape: { exists, coin, quote, key, poolId, coinIs0, pool: { tick, price }, vault: { owner, keeper, fee, minFee, maxFee,
 * lockUntil, paused, idle|deposited|feesEarned: { coin, quote } }, ranges: [{ tickLower, tickUpper, weightBps, liquidity, coin, quote }],
 * truthCard: { now, hold, vsHold, vsHoldPct, fees, feeHistory, reshapes }, history: { deposits } }.
 * Raw on-chain field names (idle0/idle1… in token units) are read too.
 */
export function normalizeHookState(r) {
  if (!r || typeof r !== "object") return null;
  const v = r.vault || {}, tc = r.truthCard || r.truth || null, pool = r.pool && typeof r.pool === "object" ? r.pool : {};
  const nat = r.quote || r.native || {};
  const coinDec = Number(r.coin?.decimals ?? 18), natDec = Number(nat.decimals ?? 18);
  const key = r.key || r.poolKey || null;
  let coinIs = r.coinIs0 != null ? (r.coinIs0 ? 0 : 1) : key?.coinIs0 != null ? (key.coinIs0 ? 0 : 1) : r.coinIs != null ? Number(r.coinIs)
    : key && r.coin?.address ? (sameAddr(key.currency0, r.coin.address) ? 0 : 1) : 1;
  coinIs = coinIs === 0 ? 0 : 1;
  const dec = (i) => (i === coinIs ? coinDec : natDec);
  const amt = (x, i) => (x == null ? 0 : typeof x === "string" && /^\d+$/.test(x) ? fromUnits(x, dec(i)) : Number(x) || 0);
  // { coin, quote } (human) or a raw (a0, a1) pair
  const side = (obj, a0, a1) => (obj && typeof obj === "object" ? { coin: Number(obj.coin) || 0, native: Number(obj.quote ?? obj.native) || 0 }
    : { coin: amt(coinIs === 0 ? a0 : a1, coinIs), native: amt(coinIs === 0 ? a1 : a0, 1 - coinIs) });
  const tick = pool.tick ?? r.tick, priceRaw = pool.price ?? r.price;
  const price = priceRaw != null && isFinite(Number(priceRaw)) ? Number(priceRaw) : tick != null ? coinPriceAtTick(tick, coinIs, coinDec, natDec) : null;
  const ranges = (r.ranges || []).map((g) => ({ tickLower: Number(g.tickLower), tickUpper: Number(g.tickUpper), weightBps: Number(g.weightBps ?? 0), liquidity: Number(g.liquidity ?? 0),
    coin: g.coin != null ? Number(g.coin) : null, native: g.quote != null ? Number(g.quote) : null }));
  const pos = r.position || r.positionAmounts || null;
  const inPositions = pos ? side(null, pos.amount0, pos.amount1)
    : ranges.some((g) => g.coin != null) ? { coin: ranges.reduce((t, g) => t + (g.coin || 0), 0), native: ranges.reduce((t, g) => t + (g.native || 0), 0) } : { coin: 0, native: 0 };
  const num = (x) => (x == null || x === "" ? null : Number(x));
  const t = (e) => Number(e.at ?? e.time ?? e.timestamp ?? 0);
  const feeHistory = (r.feeHistory || tc?.feeHistory || []).map((f) => ({ fee: Number(f.fee ?? f.to ?? f.newFee), from: num(f.from ?? f.oldFee), at: t(f), block: num(f.block ?? f.blockNumber), tx: f.tx || f.txHash || f.hash || "" }));
  const h = r.history && !r.history.error ? r.history : {};
  // history amounts are human { coin, quote }; raw amount0/amount1 (token units) are read too
  const amounts = (e) => (e.coin != null || e.quote != null ? { coin: Number(e.coin) || 0, native: Number(e.quote) || 0 } : side(null, e.amount0, e.amount1));
  const ev = (kind, e, data) => ({ kind, at: t(e), block: num(e.block), tx: e.tx || "", data });
  let tape = (r.tape || r.events || []).map((e) => ({ kind: String(e.kind || e.type || e.event || "event"), at: t(e), block: num(e.block ?? e.blockNumber), tx: e.tx || e.txHash || e.hash || "", data: e }));
  if (!tape.length) {
    tape = [
      ...(tc?.reshapes || r.reshapes || []).map((e) => ({ kind: "Reshaped", at: t(e), block: num(e.block), tx: e.tx || "", data: e })),
      ...feeHistory.map((f) => ({ kind: "FeeSet", at: f.at, block: f.block, tx: f.tx, data: { fee: f.fee, from: f.from } })),
      ...(h.deposits || []).map((e) => ev("Deposited", e, { amounts: amounts(e) })),
      ...(h.withdrawals || []).map((e) => ev("Withdrawn", e, { amounts: amounts(e) })),
      ...(h.exits || []).map((e) => ev("Exited", e, { amounts: amounts(e.idle || e) })), // Exited amounts = idle + claims
      ...(h.claims || []).map((e) => ev("Claimed", e, { amount: Number(e.amount) || 0, symbol: String(e.symbol || ""), to: e.to || "" })),
      ...(h.locks || []).map((e) => ev("LockExtended", e, { until: Number(e.lockUntil) || 0 })),
      ...(h.configs || []).map((e) => ev("Configured", e, { keeper: e.keeper && !/^0x0{40}$/i.test(e.keeper) ? e.keeper : null, minFee: num(e.minFee), maxFee: num(e.maxFee) })),
      ...(h.pauses || []).map((e) => ev("PausedSet", e, { paused: !!e.paused })),
      ...(h.anchors || []).map((e) => ev("AnchorSet", e, { anchorTick: num(e.anchorTick), drift: num(e.maxAnchorDrift), price: num(e.price) })),
    ];
  }
  const owner = v.owner && !/^0x0{40}$/i.test(v.owner) ? v.owner : null;
  return {
    exists: !!(r.exists ?? owner),
    key, poolId: r.poolId || null, coinIs, official: r.official !== false,
    coin: { address: r.coin?.address || "", symbol: r.coin?.symbol || "coin", decimals: coinDec },
    native: { symbol: nat.symbol || "ETH", decimals: natDec },
    tick: tick != null ? Number(tick) : null, price,
    tickSpacing: Number(key?.tickSpacing ?? r.tickSpacing ?? 0) || null,
    owner, keeper: v.keeper && !/^0x0{40}$/i.test(v.keeper) ? v.keeper : null,
    fee: num(v.fee ?? r.fee), minFee: num(v.minFee), maxFee: num(v.maxFee),
    lockUntil: Number(v.lockUntil || 0), paused: !!v.paused,
    idle: side(v.idle, v.idle0, v.idle1), deposited: side(v.deposited, v.deposited0, v.deposited1), feesEarned: side(v.feesEarned, v.feesEarned0, v.feesEarned1),
    inPositions,
    lastReshape: Number(v.lastReshape || 0), lastFeeChange: Number(v.lastFeeChange || 0),
    ranges,
    betaCap: r.beta?.caps && typeof r.beta.caps === "object" ? { coin: Number(r.beta.caps.coin), native: Number(r.beta.caps.quote) } : null,
    truth: tc,
    feeHistory, tape,
    historyComplete: r.history ? !!r.history.complete && !r.history.error : null,
    pendingOwner: isAddr(v.pendingOwner || "") && !/^0x0{40}$/i.test(v.pendingOwner) ? v.pendingOwner : null,
    reference: readReference(r.reference, r.observation, tick, coinIs, coinDec, natDec),
    keeperBounds: readKeeperBounds(r.keeperBounds),
    anchor: readAnchor(r.anchor),
    keeperEdges: r.keeperEdges && r.keeperEdges.bidEdge != null ? { bidEdge: Number(r.keeperEdges.bidEdge), askEdge: Number(r.keeperEdges.askEdge), spotCovered: !!r.keeperEdges.spotCovered,
      bidPrice: Number(r.keeperEdges.bidPrice), askPrice: Number(r.keeperEdges.askPrice) } : null,
    // after Exit the vault's funds sit as PoolManager claims until claimed (not idle, not in positions)
    claims: r.claims && typeof r.claims === "object" ? { coin: Number(r.claims.coin) || 0, native: Number(r.claims.quote) || 0 } : { coin: 0, native: 0 },
    beta: readBeta(r.beta),
    canCreate: r.canCreate == null ? null : !!r.canCreate,
    // claim needs no placed ranges: after Exit (or before the first reshape) the vault holds everything idle
    claimReady: !ranges.length,
    market: r.market || null, note: r.note || "",
  };
}

// ---------- the slow reference price (keeper rules) ----------
/** The hook's keeper rules (evm-hook/INTERFACE.md): the reference moves at most 30 ticks per 300 s toward the market. */
export const REF = { maxMove: 30, period: 300, minCoreBps: 2000, keeperIntervalSec: 600, coreMaxWidthSpacings: 8, minEdgeBps: 1000,
  defaultAnchorDrift: 300, minAnchorDrift: 60, maxAnchorDrift: 2000, refBudgetFactor: 2 };
/** The honest worst case of a band: between approvals a stolen keeper key could walk the vault's prices by up to about 2× the band
 *  (the reference budget), so the vault could lose up to about that share of its value: ±3% → about 6%, ±0.6% → about 1.2%. */
export const bandWorstCasePct = (driftTicks) => Math.round(ticksToPct(REF.refBudgetFactor * Number(driftTicks)) * 10) / 10;
/** Percent price move → ticks (the anchor band is set in ticks): 3% → 296. */
export const pctToTicks = (p) => Math.round(Math.log(1 + Number(p) / 100) / Math.log(1.0001));
/** The anchor band choices /evm offers (± percent → ticks, inside the hook's 60..2000). */
// ±3% is the hook's own default, 300 ticks (about ±3.05%), so a pool left at the default shows it selected
export const DRIFT_CHOICES = [1, 2, 3, 5, 10, 20].map((pct) => ({ pct, ticks: pct === 3 ? REF.defaultAnchorDrift : Math.min(REF.maxAnchorDrift, Math.max(REF.minAnchorDrift, pctToTicks(pct))) }));
/** Ticks → percent price change (1.0001^ticks − 1). 30 ticks ≈ 0.3%, 200 ≈ 2%. */
export const ticksToPct = (t) => (Math.pow(1.0001, Math.abs(Number(t))) - 1) * 100;
/** The fastest market the reference keeps up with, in % per hour (30 ticks per 5 min ≈ 3.6%/hour). */
export const refSpeedPctPerHour = () => ticksToPct((REF.maxMove * 3600) / REF.period);

/**
 * GET's `reference: { tick, price, advancedTo, observationBlock, deviation, reshapeOk }` and `observation: { tick, price, blockNumber }`.
 * deviation / reshapeOk are the server's; recomputed from the ticks only if missing.
 */
function readReference(x, obs, tick, coinIs, coinDec, natDec) {
  if (!x || x.tick == null || !isFinite(Number(x.tick))) return null;
  const rt = Number(x.tick);
  const deviation = x.deviation != null ? Number(x.deviation) : tick != null ? Math.abs(Number(tick) - rt) : null;
  return {
    tick: rt, price: x.price != null ? Number(x.price) : coinPriceAtTick(rt, coinIs, coinDec, natDec),
    advancedTo: Number(x.advancedTo) || null, observationBlock: x.observationBlock != null ? Number(x.observationBlock) : null,
    deviation, reshapeOk: x.reshapeOk != null ? !!x.reshapeOk : null, advancing: x.advancing == null ? null : !!x.advancing,
    observation: obs && obs.tick != null ? { tick: Number(obs.tick), price: obs.price != null ? Number(obs.price) : coinPriceAtTick(Number(obs.tick), coinIs, coinDec, natDec), block: obs.blockNumber != null ? Number(obs.blockNumber) : null } : null,
  };
}
/**
 * GET's `keeperBounds: { ref, tick, d, near, deviation, reshapeOk, band, between, keeperReadyAt, keeperReady }` (the hook's own
 * keeperBounds view). near = the price is within d ticks of the time-weighted reference: one keeper range may then hold both;
 * far = the keeper may only place bids below and asks above both prices.
 */
function readKeeperBounds(k) {
  if (!k || k.ref == null || k.tick == null) return null;
  const pr = (b) => (b && b.priceLow != null ? { tickLower: Number(b.tickLower), tickUpper: Number(b.tickUpper), priceLow: Number(b.priceLow), priceHigh: Number(b.priceHigh) } : null);
  const deviation = k.deviation != null ? Number(k.deviation) : Math.abs(Number(k.tick) - Number(k.ref));
  return { ref: Number(k.ref), tick: Number(k.tick), d: Number(k.d), near: !!k.near, deviation, reshapeOk: k.reshapeOk != null ? !!k.reshapeOk : null,
    band: pr(k.band), between: pr(k.between), keeperReadyAt: Number(k.keeperReadyAt) || 0, keeperReady: k.keeperReady == null ? null : !!k.keeperReady };
}
/** GET's `beta: { open, admin, caps, wallet?, onAllowList?, allowed? }` (wallet fields only when &wallet= was sent). */
function readBeta(b) {
  if (!b || typeof b !== "object") return { open: null, admin: null, wallet: null, onAllowList: null, allowed: null };
  const tri = (x) => (x == null ? null : !!x);
  return { open: tri(b.open), admin: isAddr(b.admin || "") ? b.admin : null, wallet: isAddr(b.wallet || "") ? b.wallet : null, onAllowList: tri(b.onAllowList), allowed: tri(b.allowed) };
}
/** How far the pool price is from the slow reference: ticks and percent (round 3 has no 200-tick rule; the anchor band governs). */
export function referenceGap(tick, refTick) {
  if (tick == null || refTick == null || !isFinite(tick) || !isFinite(refTick)) return null;
  const ticks = Math.abs(Number(tick) - Number(refTick));
  return { ticks, pct: ticksToPct(ticks) };
}
/**
 * GET's `anchor: { tick, price, drift, driftPct, band: { tickLower, tickUpper, priceLow, priceHigh }, spotInBand, waitingForOwner, limits }`.
 * The reference is clamped to the band, and the keeper can only reshape while the pool price is inside it (else it waits for the owner).
 */
function readAnchor(a) {
  if (!a || a.tick == null || a.drift == null) return null;
  const b = a.band || {};
  return { tick: Number(a.tick), price: Number(a.price), drift: Number(a.drift), driftPct: a.driftPct != null ? Number(a.driftPct) : ticksToPct(a.drift),
    band: { tickLower: Number(b.tickLower ?? Number(a.tick) - Number(a.drift)), tickUpper: Number(b.tickUpper ?? Number(a.tick) + Number(a.drift)), priceLow: Number(b.priceLow), priceHigh: Number(b.priceHigh) },
    spotInBand: a.spotInBand == null ? null : !!a.spotInBand, waitingForOwner: !!a.waitingForOwner,
    // the reference may move 2 × the band in total between approvals; when spent it freezes until the owner approves again
    budget: a.budget && a.budget.total != null ? { used: Number(a.budget.used) || 0, total: Number(a.budget.total) || 0, pct: Number(a.budget.pct) || 0, frozen: !!a.budget.frozen, warn: !!a.budget.warn } : null,
    limits: a.limits ? { min: Number(a.limits.min), max: Number(a.limits.max), default: Number(a.limits.default) } : { min: REF.minAnchorDrift, max: REF.maxAnchorDrift, default: REF.defaultAnchorDrift } };
}
/**
 * The two Claim buttons, token0 first: which currency address each one claims, its symbol and what's waiting in the vault.
 * Needs the pool key (currency0/currency1); native is address 0.
 */
export function claimTargets(s) {
  if (!s?.key || !isAddr(s.key.currency0) || !isAddr(s.key.currency1)) return [];
  return [0, 1].map((i) => {
    const isCoin = i === s.coinIs;
    // `which` is what POST claim takes as `currency` ("coin" or "quote")
    return { index: i, which: isCoin ? "coin" : "quote", currency: i === 0 ? s.key.currency0 : s.key.currency1, symbol: isCoin ? s.coin.symbol : s.native.symbol, idle: isCoin ? s.idle.coin + (s.claims?.coin || 0) : s.idle.native + (s.claims?.native || 0), native: /^0x0{40}$/i.test(i === 0 ? s.key.currency0 : s.key.currency1) };
  });
}
/** Beta status label for a chain or a pool: "Beta: open", "Beta: allow-list", or "" when the server doesn't say. */
export const betaLabel = (open) => (open === true ? "Beta: open" : open === false ? "Beta: allow-list" : "");

// ---------- the hook's errors in plain words ----------
/** MorphHook custom errors: 4-byte selector → name (selectors checked against ethers in test/evm-hook-site.test.mjs). */
export const HOOK_ERROR_SELECTORS = {
  "0xae18210a": "NotPoolManager", "0x30cd7471": "NotOwner", "0xbd2648ed": "NotKeeperOrOwner", "0x1853971c": "NotPendingOwner", "0xf7139e33": "UnknownPool",
  "0xcf587f14": "NotDynamicFee", "0xab143c06": "Reentrancy", "0x1309a563": "IsPaused", "0x917f1a53": "BadFee", "0x6fed7d85": "TooSoon", "0x421bad4d": "BadRanges",
  "0xa5f44447": "PriceOutOfBand", "0x0f2e5b6c": "Locked", "0xac8f0e11": "LockNotIncreased", "0x749b5939": "BadAmount",
  "0xa4875a49": "CapExceeded", "0x90b8ec18": "TransferFailed", "0xd92e233d": "ZeroAddress", "0x15ad8881": "SideRule", "0xcee33d23": "CoreTooThin",
  "0x7bfa4b9f": "NotAdmin", "0x3d693ada": "NotAllowed", "0x5eeb2925": "BetaIsOpen", "0x8de499ef": "NotExited", "0x164fb6c2": "WrongCurrency", "0x3822b6fd": "KeeperTooSoon",
  "0xef435edc": "AnchorDrift", "0x370751d8": "EdgeGap", "0x13d48aad": "BadDrift",
};
export const HOOK_ERROR_TEXT = {
  NotOwner: "Only this pool's owner wallet can do that.",
  NotKeeperOrOwner: "Only this pool's keeper or owner can do that.",
  NotPendingOwner: "Only the wallet named as the new owner can accept ownership.",
  UnknownPool: "Morph Hook has no vault for this pool.",
  NotDynamicFee: "The pool must be created with the dynamic-fee flag.",
  IsPaused: "The pool is paused: reshapes and fee changes are frozen.",
  BadFee: "That fee is outside the owner's bounds, or more than double or half the current fee.",
  TooSoon: "Too soon since the last change. Try again in a few minutes.",
  BadRanges: "The ranges are invalid (count, spacing, weights or distance from the price).",
  PriceOutOfBand: "The price moved between reading it and sending. Try again.",
  AnchorDrift: "The price is outside the anchor band. The keeper is paused until the owner checks the market and approves the new price level.",
  EdgeGap: "Away from the reference, the keeper's bids and asks must start right at the edges, with no gap around the price. It rebuilds the shape and retries.",
  BadDrift: "The anchor band must be between 60 and 2000 ticks (about ±0.6% to ±22%).",
  SideRule: "Refused by the keeper rules: away from the reference price the keeper can only buy below and sell above both prices, and only near it may a range hold the price. It rebuilds the shape and retries.",
  CoreTooThin: "Refused: at least 20% of the liquidity has to stay near the slow reference price. The keeper rebuilds the shape and retries.",
  Locked: "The lock hasn't ended yet. Nothing can be taken out before it does.",
  LockNotIncreased: "A lock can only be made longer, never shorter.",
  BadAmount: "The amounts don't add up (zero, or the ETH sent doesn't match).",
  CapExceeded: "The beta deposit cap for this pool is reached.",
  TransferFailed: "A token transfer failed. If one token blocks transfers, claim the other token on its own.",
  ZeroAddress: "The address can't be zero.",
  NotAdmin: "Only the beta admin can do that.",
  NotAllowed: "This wallet isn't on the Morph Hook beta allow-list, so it can't create a pool yet.",
  BetaIsOpen: "The beta is already open to everyone; the allow-list no longer applies.",
  NotExited: "Exit first: a claim works only after all ranges are pulled back into the vault.",
  WrongCurrency: "That token isn't one of this pool's two currencies.",
  KeeperTooSoon: "The keeper can reshape at most once every 10 minutes. It waits and retries.",
  Reentrancy: "Refused: a call tried to re-enter the hook.",
  NotPoolManager: "Only Uniswap's PoolManager can call that.",
};
/**
 * A plain message for an error from the wallet or the server: finds a MorphHook error by name or by selector anywhere in the text
 * (also inside PoolManager's WrappedError), and otherwise returns the text as it was.
 */
export function explainHookError(err) {
  const msg = String(err?.message ?? err ?? "");
  const blobs = [msg, typeof err?.data === "string" ? err.data : err?.data?.data || "", err?.error?.data?.data || err?.error?.data || ""].map(String).join(" ");
  for (const name of Object.keys(HOOK_ERROR_TEXT)) if (new RegExp(`\\b${name}\\b`).test(blobs)) return HOOK_ERROR_TEXT[name];
  const sels = blobs.toLowerCase().match(/0x[0-9a-f]{8}/g) || [];
  for (const sel of sels) { const n = HOOK_ERROR_SELECTORS[sel]; if (n && HOOK_ERROR_TEXT[n]) return HOOK_ERROR_TEXT[n]; }
  // selectors also show up unprefixed inside longer revert data (e.g. WrappedError's reason)
  const hex = (blobs.toLowerCase().match(/0x[0-9a-f]{16,}/g) || []).join("");
  for (const [sel, n] of Object.entries(HOOK_ERROR_SELECTORS)) if (hex.includes(sel.slice(2)) && HOOK_ERROR_TEXT[n] && new RegExp(`${sel.slice(2)}(0{56}|$)`).test(hex)) return HOOK_ERROR_TEXT[n];
  return msg;
}

/**
 * Truth Card: value now (in ranges + idle in the vault, at today's price) vs simply holding what was deposited.
 * Fees are compounded into the vault, so they are already inside "value now"; they're also shown on their own.
 * Prefers the server's own card when it has one.
 */
export function truthCard(s) {
  if (!s) return null;
  const t = s.truth;
  if (t && t.now?.value != null && t.hold?.value != null) {
    const value = Number(t.now.value), hold = Number(t.hold.value), vs = t.vsHold != null ? Number(t.vsHold) : value - hold;
    return { value, hold, vs, vsPct: t.vsHoldPct != null ? Number(t.vsHoldPct) : hold > 0 ? (vs / hold) * 100 : null, fees: Number(t.fees?.value ?? 0), source: "server" };
  }
  const p = Number(s.price);
  if (s.price == null || !isFinite(p) || p <= 0) return null;
  const cl = s.claims || { coin: 0, native: 0 };
  const value = s.inPositions.native + s.idle.native + cl.native + (s.inPositions.coin + s.idle.coin + cl.coin) * p; // positions + idle + claims
  const hold = s.deposited.native + s.deposited.coin * p;
  const fees = s.feesEarned.native + s.feesEarned.coin * p;
  const vs = value - hold;
  return { value, hold, vs, vsPct: hold > 0 ? (vs / hold) * 100 : null, fees, source: "computed" };
}

/**
 * Ranges as non-overlapping bars over ticks: each bar's height is the total liquidity there (overlapping ranges stack).
 * Returns the bars plus a tick window to draw that includes the current tick.
 */
export function rangeBars(ranges, currentTick = null) {
  const rs = (ranges || []).filter((r) => Number(r.tickUpper) > Number(r.tickLower));
  const cuts = [...new Set(rs.flatMap((r) => [Number(r.tickLower), Number(r.tickUpper)]))].sort((a, b) => a - b);
  const bars = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const lo = cuts[i], hi = cuts[i + 1];
    let liq = 0, w = 0;
    for (const r of rs) if (r.tickLower <= lo && r.tickUpper >= hi) { liq += Number(r.liquidity) || 0; w += Number(r.weightBps) || 0; }
    if (liq > 0 || w > 0) bars.push({ tickLower: lo, tickUpper: hi, liquidity: liq, weightBps: w });
  }
  let min = cuts.length ? cuts[0] : 0, max = cuts.length ? cuts[cuts.length - 1] : 0;
  if (currentTick != null && isFinite(currentTick)) { min = Math.min(min, currentTick); max = Math.max(max, currentTick); }
  const pad = Math.max(10, Math.round((max - min) * 0.06));
  return { bars, min: min - pad, max: max + pad };
}

/** What a tape event means, in words. */
const KIND = {
  reshaped: "Reshaped: liquidity moved to new ranges",
  feeset: "Fee changed",
  deposited: "Deposit",
  withdrawn: "Withdrawn by the owner",
  lockextended: "Lock extended",
  configured: "Keeper or fee bounds set",
  initialized: "Pool created with Morph Hook",
  paused: "Paused by the owner",
  unpaused: "Unpaused by the owner",
  ownershiptransferred: "Owner changed (keeper cleared)",
  ownershiptransferstarted: "Ownership transfer started",
  exited: "Exited: all ranges pulled into the vault",
  claimed: "Claimed from the vault",
  pausedset: "Pause changed",
  poolregistered: "Pool created with Morph Hook",
  betaopened: "Beta opened to everyone",
  initializerallowed: "Beta allow-list changed",
  anchorset: "Owner set the anchor (approved a price level or changed the band)",
};
export const tapeLabel = (kind) => KIND[String(kind).toLowerCase().replace(/[^a-z]/g, "")] || String(kind);

/** Explorer links (blank when the chain has no explorer configured). */
export const txLink = (explorer, hash) => (explorer && /^0x[0-9a-fA-F]{64}$/.test(hash || "") ? `${explorer.replace(/\/$/, "")}/tx/${hash}` : "");
export const addrLink = (explorer, a) => (explorer && isAddr(a) ? `${explorer.replace(/\/$/, "")}/address/${a}` : "");

/** Plain-number formatting: no scientific notation. */
export function fmtNum(v) {
  v = Number(v);
  if (!isFinite(v)) return "—"; if (v === 0) return "0";
  const a = Math.abs(v);
  if (a >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (a >= 1000) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (a >= 0.001) return v.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return v.toFixed(Math.min(20, 2 - Math.floor(Math.log10(a)))).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}
