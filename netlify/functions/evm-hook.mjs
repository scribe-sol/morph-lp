// /api/evm-hook: Morph Hook pools on Uniswap v4 (Base, BNB Chain, Robinhood Chain). Capped beta.
//
// GET  /api/evm-hook                                  → the chains, their Uniswap v4 contracts and the Morph Hook address (null = not deployed yet)
// GET  /api/evm-hook?chain=&coin=0x…[&quote=native|wrapped][&tickSpacing=60][&hook=0x…][&history=0]
//      → the Morph Hook pool for that coin: its PoolKey and PoolId, whether it exists, live price, the vault (owner, keeper, fee and
//        bounds, lock, idle, deposited, fees earned), its ranges with what each holds, the Truth Card and the fee/reshape history.
//        When the pool doesn't exist yet: the starting price Morph would use (from the coin's existing v4/v3/v2 market).
// POST /api/evm-hook  { action, chain, from, coin, quote?, tickSpacing?, … } → unsigned transactions for the owner's wallet:
//      create     { price? }                       PoolManager.initialize(key, sqrtPriceX96). `from` becomes the pool's owner in Morph Hook.
//      approve    { amountCoin?, amountQuote? }     ERC-20 approve(hook, exact amount) where the allowance is short
//      deposit    { amountCoin?, amountQuote? }     (approvals first if needed) then MorphHook.deposit; native ETH/BNB goes as the tx value
//      configure  { keeper?, minFee?|minFeePct?, maxFee?|maxFeePct? }   fees in pips (2500 = 0.25%) or percent strings ("0.25")
//      extendLock { until? (unix seconds) | days? }
//      withdraw   { to? }                          everything back to `to` (default: from), once the lock has passed
//      exit       {}                               after the lock: all liquidity out of its ranges into PoolManager claims held for the vault (no tokens move), keeper paused
//      claim      { currency: coin|quote|0x…, to? } after exit: send that currency's claims + idle to `to` (a token that reverts only blocks itself)
//      transferOwnership { newOwner }               step 1 of 2: name a new owner (owner only). Nothing changes until it accepts.
//      acceptOwnership   {}                         step 2 of 2: built for the PENDING owner (`from` must be it). Clears the keeper.
// GET also takes &wallet=0x… to say whether that wallet may open pools while the beta is closed (beta.allowed).
// Every tx is { to, data, value, chainId, description }. The server never signs and never sends anything.
//
// The PoolKey: currency0/currency1 = native (address 0) or the wrapped native token vs the coin, sorted; fee = 0x800000 (the
// dynamic-fee flag: Morph Hook sets the fee on every swap); tickSpacing 60 by default (10 and 200 allowed, see evm-v4.mjs);
// hooks = the chain's Morph Hook.
import { handle, handleCached, HttpError } from "../lib/dlmm.mjs";
import { rpc, call, enc, words, token, findPool, poolState, v2Price } from "../lib/evm.mjs";
import { V4_CHAINS, MARKET_KEYS, HOOK_TICK_SPACINGS, DEFAULT_TICK_SPACING, NATIVE } from "../lib/evm-v4.mjs";
import * as H from "../lib/evm-hook.mjs";

const s = (v) => (typeof v === "bigint" ? v.toString() : v);
const hexn = (n) => "0x" + Number(n).toString(16);

export function chainOf4(key) {
  const c = V4_CHAINS[key];
  if (!c) throw new HttpError(400, `unknown chain (use ${Object.keys(V4_CHAINS).join(", ")})`);
  return c;
}

/** Everything that names one Morph Hook pool: chain, coin, quote side, tick spacing, hook, PoolKey and PoolId. */
async function context(p, { forTx }) {
  const chain = chainOf4(p.chain);
  const coin = H.address(p.coin, "coin");
  if (coin === NATIVE) throw new HttpError(400, "coin must be a token address, not the native coin");
  const quoteKind = p.quote === "wrapped" ? "wrapped" : p.quote && p.quote !== "native" ? null : "native";
  if (!quoteKind) throw new HttpError(400, "quote must be native or wrapped");
  const quoteAddr = quoteKind === "native" ? NATIVE : chain.wrappedNative;
  const ts = p.tickSpacing === undefined || p.tickSpacing === null || p.tickSpacing === "" ? DEFAULT_TICK_SPACING : Number(p.tickSpacing);
  if (!HOOK_TICK_SPACINGS.includes(ts)) throw new HttpError(400, `tickSpacing must be one of ${HOOK_TICK_SPACINGS.join(", ")}`);
  let hook = chain.hook ? H.address(chain.hook, "configured hook") : null, official = !!hook;
  if (p.hook) {
    const h = H.address(p.hook, "hook");
    if (!hook || h !== hook) {
      // reading any hook is fine (marked unofficial); building transactions only for the chain's own Morph Hook
      if (forTx && !chain.allowAnyHook) throw new HttpError(400, hook ? `that is not Morph Hook on ${chain.name} (${hook})` : `Morph Hook isn't deployed on ${chain.name} yet`);
      hook = h; official = !!chain.allowAnyHook;
    }
  }
  const code = await rpc(chain, "eth_getCode", [coin, "latest"]);
  if (!code || code === "0x") throw new HttpError(400, `${coin} is not a token contract on ${chain.name}`);
  const [coinT, quoteT] = await Promise.all([
    token(chain, coin).catch((e) => { if (e instanceof HttpError && e.status === 502) throw e; throw new HttpError(400, `${coin} is not an ERC-20 token on ${chain.name}`); }),
    quoteKind === "native" ? { address: NATIVE, symbol: chain.native, decimals: 18 } : token(chain, quoteAddr).then((t) => ({ ...t, symbol: `W${chain.native}` })),
  ]);
  if (hook && !H.hasHookFlags(hook)) {
    if (forTx) throw new HttpError(400, "that address can't be Morph Hook: its last bits don't carry the afterInitialize + beforeSwap permissions");
    official = false;
  }
  const key = hook ? H.hookKey({ coin, quote: quoteAddr, tickSpacing: ts, hook }) : null;
  const human = (a0, a1) => {
    const c0 = key ? key.coinIs0 : true;
    return { coin: H.fromUnits(c0 ? a0 : a1, coinT.decimals), quote: H.fromUnits(c0 ? a1 : a0, quoteT.decimals) };
  };
  return { chain, coin, coinT, quoteT, quoteKind, quoteAddr, ts, hook, official, key, id: key ? H.poolId(key) : null, human };
}

async function slot0(chain, id) {
  if (chain.stateView) {
    try { return H.decodeSlot0Return(await call(chain, chain.stateView, enc(H.SIG.getSlot0, id))); } catch (e) { if (e instanceof HttpError) throw e; }
  }
  return H.decodeSlot0Word(words(await call(chain, chain.poolManager, enc(H.SIG.extsload, H.poolStateSlot(id))))[0] ?? 0n);
}
async function liquidity(chain, id) {
  if (!chain.stateView) return null;
  try { return words(await call(chain, chain.stateView, enc(H.SIG.getLiquidity, id)))[0] ?? 0n; } catch { return null; }
}
const hookView = async (c, sig, decode) => decode(await call(c.chain, c.hook, enc(sig, H.keyTuple(c.key))));

/** The coin's price (quote per coin) from its existing market: a hookless v4 pool (e.g. pools.trade), else v3, else v2. */
async function marketPrice(c) {
  const { chain, coin, coinT } = c;
  let best = null;
  await Promise.all(MARKET_KEYS.map(async ([fee, tickSpacing]) => {
    try {
      const [c0, c1] = H.sortCurrencies(coin, NATIVE);
      const k = { currency0: c0, currency1: c1, fee, tickSpacing, hooks: NATIVE }, id = H.poolId(k);
      const st = await slot0(chain, id);
      if (st.sqrtPriceX96 === 0n) return;
      const L = (await liquidity(chain, id)) ?? 0n;
      if (!best || L > best.liquidity) best = { source: `Uniswap v4 pool (fee ${fee / 10000}%, no hook)`, poolId: id, liquidity: L, price: H.coinPrice(st.sqrtPriceX96, k.currency0 === coin, coinT.decimals, 18) };
    } catch { /* not there */ }
  }));
  if (best && best.liquidity > 0n) return { source: best.source, poolId: best.poolId, price: best.price };
  for (const dex of Object.values(chain.dexes || {})) {
    try {
      const { pools, weth } = await findPool(chain, dex, coin);
      if (pools.length && pools[0].liquidity > 0n) {
        const st = await poolState(chain, pools[0].pool);
        return { source: `${dex.name} pool (fee ${pools[0].fee / 10000}%)`, pool: pools[0].pool, price: H.coinPrice(st.sqrtPriceX96, st.token0.toLowerCase() === coin.toLowerCase(), coinT.decimals, 18) };
      }
      const v2 = await v2Price(chain, dex, coin, weth);
      if (v2) return { source: "v2 pair", pool: v2.pair, price: v2.price };
    } catch { /* next */ }
  }
  return best ? { source: best.source, poolId: best.poolId, price: best.price } : null;
}

/** The pool's MorphHook events (fees, reshapes, deposits, withdrawals, locks, config, exit, claims, pauses), over a bounded, chunked block range. */
async function history(c) {
  const { chain } = c;
  const latest = Number(await rpc(chain, "eth_blockNumber", []));
  const range = chain.logRange || 10_000, chunks = chain.logChunks || 4;
  const from = Math.max(chain.hookFromBlock || 0, latest - range * chunks + 1, 0);
  const evs = H.HISTORY_EVENTS.map((n) => H.PARSED[n]), byTopic = Object.fromEntries(evs.map((e) => [e.topic0, e]));
  const spans = []; for (let a = from; a <= latest; a += range) spans.push([a, Math.min(a + range - 1, latest)]);
  const logs = (await Promise.all(spans.map(([a, b]) => rpc(chain, "eth_getLogs", [{ address: c.hook, fromBlock: hexn(a), toBlock: hexn(b), topics: [evs.map((e) => e.topic0), c.id] }])))).flat();
  logs.sort((x, y) => Number(BigInt(x.blockNumber) - BigInt(y.blockNumber)) || Number(BigInt(x.logIndex) - BigInt(y.logIndex)));
  const out = { fromBlock: from, toBlock: latest, complete: from <= Math.max(chain.hookFromBlock || 0, 1), feeEvents: [], reshapeEvents: [], deposits: [], withdrawals: [], locks: [], configs: [], exits: [], claims: [], pauses: [], anchors: [] };
  for (const l of logs) {
    const ev = byTopic[l.topics?.[0]]; if (!ev) continue;
    let d; try { d = H.decodeLog(ev, l); } catch { continue; }
    const base = { block: Number(BigInt(l.blockNumber)), tx: l.transactionHash };
    if (ev.name === "FeeSet") out.feeEvents.push({ ...base, oldFee: Number(d.oldFee), newFee: Number(d.newFee) });
    if (ev.name === "Reshaped") out.reshapeEvents.push({ ...base, ranges: d.ranges.map(([lo, hi, w], i) => ({ tickLower: Number(lo), tickUpper: Number(hi), weightBps: Number(w), liquidity: s(d.liquidityPerRange[i] ?? 0n) })), idle0: d.idle0, idle1: d.idle1, fees0: d.fees0, fees1: d.fees1 });
    if (ev.name === "Deposited") out.deposits.push({ ...base, from: d.from, ...c.human(d.amount0, d.amount1) });
    if (ev.name === "Withdrawn") out.withdrawals.push({ ...base, to: d.to, ...c.human(d.amount0, d.amount1) });
    if (ev.name === "LockExtended") out.locks.push({ ...base, lockUntil: Number(d.lockUntil) });
    if (ev.name === "Configured") out.configs.push({ ...base, keeper: d.keeper, minFee: Number(d.minFee), maxFee: Number(d.maxFee) });
    // Exited(poolId, amount0, amount1): everything the vault holds after exit (idle + PoolManager claims)
    if (ev.name === "Exited") out.exits.push({ ...base, ...c.human(d.amount0, d.amount1) });
    if (ev.name === "Claimed") {
      const isCoin = d.currency.toLowerCase() === c.coin.toLowerCase(), t = isCoin ? c.coinT : c.quoteT;
      out.claims.push({ ...base, currency: d.currency, symbol: t.symbol, to: d.to, amount: H.fromUnits(d.amount, t.decimals) });
    }
    if (ev.name === "PausedSet") out.pauses.push({ ...base, paused: d.paused });
    if (ev.name === "AnchorSet") out.anchors.push({ ...base, anchorTick: Number(d.anchorTick), maxAnchorDrift: Number(d.maxAnchorDrift), price: H.coinPriceAtTick(Number(d.anchorTick), c.key.coinIs0, c.coinT.decimals, c.quoteT.decimals) });
  }
  for (const k of ["feeEvents", "reshapeEvents", "deposits", "withdrawals", "locks", "configs", "exits", "claims", "pauses", "anchors"]) out[k] = out[k].slice(-200);
  return out;
}

/** Hook-wide beta state: open to all yet, the admin, the per-side caps, and (for `wallet`) whether it may open pools. */
async function betaState(c, wallet) {
  const v = (sig, dec, ...args) => call(c.chain, c.hook, enc(sig, ...args)).then(dec).catch(() => null);
  const w0 = (d) => words(d)[0] ?? null;
  const [open, admin, onList, cap0, cap1] = await Promise.all([v(H.SIG.betaOpen, H.decodeBool), v(H.SIG.admin, H.decodeAddress),
    wallet ? v(H.SIG.allowedInitializer, H.decodeBool, wallet) : null, v(H.SIG.betaCap0, w0), v(H.SIG.betaCap1, w0)]);
  const caps = c.key && cap0 !== null && cap1 !== null ? c.human(cap0, cap1) : null;
  return { open, admin, caps, ...(wallet ? { wallet, onAllowList: onList, allowed: open === true || onList === true } : {}) };
}

function describeKey(k) { return k && { currency0: k.currency0, currency1: k.currency1, fee: k.fee, tickSpacing: k.tickSpacing, hooks: k.hooks }; }
function chainList() {
  return Object.fromEntries(Object.entries(V4_CHAINS).map(([k, c]) => [k, {
    id: c.id, name: c.name, native: c.native, explorer: c.explorer, poolManager: c.poolManager, positionManager: c.positionManager, stateView: c.stateView,
    quoter: c.quoter, universalRouter: c.universalRouter, permit2: c.permit2, wrappedNative: c.wrappedNative, hook: c.hook || null,
  }]));
}

async function describe(q) {
  if (!q.chain) return { chains: chainList(), dynamicFeeFlag: H.DYNAMIC_FEE_FLAG, tickSpacings: HOOK_TICK_SPACINGS, defaultTickSpacing: DEFAULT_TICK_SPACING, feeBounds: [H.FEE_FLOOR, H.FEE_CEIL], rules: H.RULES };
  const wallet = q.wallet ? H.address(q.wallet, "wallet") : null;
  const c = await context(q, { forTx: false });
  const { chain, coinT, quoteT, key } = c;
  const head = { chain: q.chain, chainId: chain.id, chainName: chain.name, poolManager: chain.poolManager, stateView: chain.stateView, hook: c.hook, official: c.official,
    coin: coinT, quote: { ...quoteT, kind: c.quoteKind }, key: describeKey(key), poolId: c.id, coinIs0: key?.coinIs0 ?? null, dynamicFee: true };
  if (!c.hook) return { ...head, exists: false, market: await marketPrice(c), note: `Morph Hook isn't deployed on ${chain.name} yet.` };
  const [st, beta] = await Promise.all([slot0(chain, c.id), betaState(c, wallet)]);
  if (st.sqrtPriceX96 === 0n) return { ...head, beta, exists: false, canCreate: wallet ? beta.allowed : beta.open !== false, market: await marketPrice(c),
    note: `No Morph Hook pool for ${coinT.symbol}/${quoteT.symbol} at tick spacing ${c.ts} yet. Create it to become its owner.${beta.open === false ? " Morph Hook is in a closed beta: only allow-listed wallets can create pools." : ""}` };
  const dC = coinT.decimals, dQ = quoteT.decimals, coinIs0 = key.coinIs0;
  const price = H.coinPrice(st.sqrtPriceX96, coinIs0, dC, dQ);
  const [L, vault, ranges, held, ref, pending, claims, kb, anc] = await Promise.all([
    liquidity(chain, c.id),
    hookView(c, H.SIG.vaultOf, H.decodeVault).catch(() => null),
    hookView(c, H.SIG.rangesOf, H.decodeRanges).catch(() => []),
    hookView(c, H.SIG.positionAmounts, H.decodePair).catch(() => null),
    hookView(c, H.SIG.referenceOf, H.decodeReference).catch(() => null),
    hookView(c, H.SIG.pendingOwnerOf, H.decodeAddress).catch(() => null),
    hookView(c, H.SIG.claimsOf, H.decodeClaims).catch(() => null),
    hookView(c, H.SIG.keeperBounds, H.decodeKeeperBounds).catch(() => null),
    hookView(c, H.SIG.anchorOf, H.decodeAnchor).catch(() => null),
  ]);
  const p = (t) => H.coinPriceAtTick(t, coinIs0, dC, dQ);
  const spotTick = kb ? kb.tick : st.tick;
  // the owner's anchor band: the reference is clamped to it, and a keeper reshape needs the pool price inside it (else AnchorDrift)
  const inBand = anc ? Math.abs(spotTick - anc.anchorTick) <= anc.maxAnchorDrift : null;
  const human = c.human;
  const registered = vault && vault.owner !== H.ZERO;
  let hist = null;
  if (q.history !== "0") { try { hist = await history(c); } catch (e) { hist = { error: `history unavailable: ${String(e?.message || e).slice(0, 160)}` }; } }
  const now = Math.floor(Date.now() / 1000);
  return {
    ...head, beta, exists: true,
    pool: { sqrtPriceX96: s(st.sqrtPriceX96), tick: st.tick, price, liquidity: L === null ? null : s(L), protocolFee: st.protocolFee },
    // the slow reference price the keeper's reshape rules use (moves at most 30 ticks per 300 s toward the latest observation)
    // referenceOf.tick is time-weighted: what a keeper reshape sent now would be checked against. reshapeOk comes from
    // keeperBounds (the same reference and tick the hook checks), not from a separate guess.
    // reshapeOk: the pool price is inside the owner's anchor band (round 3 replaced the old 200-tick deviation rule)
    reference: ref && { tick: ref.tick, price: H.coinPriceAtTick(ref.tick, coinIs0, dC, dQ), advancedTo: ref.timestamp, observationBlock: ref.blockNumber,
      deviation: Math.abs(spotTick - (kb ? kb.ref : ref.tick)),
      // moves only while the price sits in counted vault liquidity, and only until the budget is spent
      advancing: kb ? kb.spotCovered && !(anc && anc.refBudget > 0 && anc.refUsed >= anc.refBudget) : null, reshapeOk: inBand },
    anchor: anc && {
      tick: anc.anchorTick, price: p(anc.anchorTick), drift: anc.maxAnchorDrift, driftPct: H.ticksPct(anc.maxAnchorDrift),
      band: { tickLower: anc.anchorTick - anc.maxAnchorDrift, tickUpper: anc.anchorTick + anc.maxAnchorDrift,
        priceLow: Math.min(p(anc.anchorTick - anc.maxAnchorDrift), p(anc.anchorTick + anc.maxAnchorDrift)), priceHigh: Math.max(p(anc.anchorTick - anc.maxAnchorDrift), p(anc.anchorTick + anc.maxAnchorDrift)) },
      spotInBand: inBand, waitingForOwner: inBand === false || (anc.refBudget > 0 && anc.refUsed >= anc.refBudget),
      // the reference may move 2 × maxAnchorDrift in total between approvals; then it freezes (nothing reverts) until ackReference
      budget: { used: anc.refUsed, total: anc.refBudget, pct: anc.refBudget > 0 ? Math.min(100, Math.round((anc.refUsed / anc.refBudget) * 1000) / 10) : 0,
        frozen: anc.refBudget > 0 && anc.refUsed >= anc.refBudget, warn: anc.refBudget > 0 && anc.refUsed / anc.refBudget >= H.RULES.budgetWarnPct / 100 },
      limits: { min: H.RULES.minAnchorDrift, max: H.RULES.maxAnchorDrift, default: H.RULES.defaultAnchorDrift },
    },
    // away from the reference: bids must end at bidEdge and asks start at askEdge (each ≥ 10% of its side): no gap around the price
    keeperEdges: kb && { bidEdge: kb.bidEdge, askEdge: kb.askEdge, spotCovered: kb.spotCovered, bidPrice: p(kb.bidEdge), askPrice: p(kb.askEdge) }, // from keeperBounds (round 4)
    // what a keeper may place right now: near (|tick − ref| ≤ d) → one range may hold both prices; far → bids below and asks above both
    keeperBounds: kb && (() => {
      const lo = Math.min(kb.ref, kb.tick), hi = Math.max(kb.ref, kb.tick), p = (t) => H.coinPriceAtTick(t, coinIs0, dC, dQ);
      const pa = p(kb.ref - kb.d), pb = p(kb.ref + kb.d), qa = p(lo), qb = p(hi);
      const nextAt = vault && vault.lastReshape ? Number(vault.lastReshape) + H.RULES.minKeeperReshapeInterval : 0;
      return { ref: kb.ref, tick: kb.tick, d: kb.d, near: kb.near, deviation: Math.abs(kb.tick - kb.ref), reshapeOk: inBand,
        // band: the prices within d ticks of the reference (coin price, low → high); between: the stretch between the pool price and the reference
        band: { tickLower: kb.ref - kb.d, tickUpper: kb.ref + kb.d, priceLow: Math.min(pa, pb), priceHigh: Math.max(pa, pb) },
        between: { tickLower: lo, tickUpper: hi, priceLow: Math.min(qa, qb), priceHigh: Math.max(qa, qb) },
        keeperReadyAt: nextAt, keeperReady: nextAt <= now };
    })(),
    // after exit, the vault's funds sit as PoolManager claims until claimed (not in idle, not in positions)
    claims: registered && claims ? human(claims.claim0, claims.claim1) : null,
    vault: registered && {
      owner: vault.owner, keeper: vault.keeper === H.ZERO ? null : vault.keeper, pendingOwner: pending && pending !== H.ZERO ? pending : null, fee: vault.fee, feePct: H.pct(vault.fee), minFee: vault.minFee, maxFee: vault.maxFee,
      lockUntil: vault.lockUntil, locked: vault.lockUntil > now, paused: vault.paused,
      idle: human(vault.idle0, vault.idle1), deposited: human(vault.deposited0, vault.deposited1), feesEarned: human(vault.feesEarned0, vault.feesEarned1),
      lastReshape: vault.lastReshape, lastFeeChange: vault.lastFeeChange,
    },
    ranges: ranges.map((r) => {
      const a = H.amountsForLiquidity(r.liquidity, st.sqrtPriceX96, r.tickLower, r.tickUpper);
      const p1 = H.coinPriceAtTick(r.tickLower, coinIs0, dC, dQ), p2 = H.coinPriceAtTick(r.tickUpper, coinIs0, dC, dQ);
      return { tickLower: r.tickLower, tickUpper: r.tickUpper, weightBps: r.weightBps, liquidity: s(r.liquidity), priceLow: Math.min(p1, p2), priceHigh: Math.max(p1, p2),
        inRange: st.tick >= r.tickLower && st.tick < r.tickUpper, coin: (coinIs0 ? a.amount0 : a.amount1) / 10 ** dC, quote: (coinIs0 ? a.amount1 : a.amount0) / 10 ** dQ };
    }),
    truthCard: registered ? H.truthCard({ vault, held, claims, sqrtPriceX96: st.sqrtPriceX96, refTick: kb ? kb.ref : ref ? ref.tick : null, coinIs0, decCoin: dC, decQuote: dQ, coinSymbol: coinT.symbol, quoteSymbol: quoteT.symbol,
      feeEvents: hist?.feeEvents || [], reshapeEvents: hist?.reshapeEvents || [] }) : null,
    history: hist && (hist.error ? hist : { fromBlock: hist.fromBlock, toBlock: hist.toBlock, complete: hist.complete, deposits: hist.deposits, withdrawals: hist.withdrawals, locks: hist.locks, configs: hist.configs, exits: hist.exits, claims: hist.claims, pauses: hist.pauses, anchors: hist.anchors, feeChanges: hist.feeEvents.length, reshapes: hist.reshapeEvents.length }),
    note: registered ? undefined : vault ? "This pool exists but has no Morph Hook vault." : "This pool exists but the hook didn't answer vaultOf: it may not be Morph Hook.",
  };
}

// ---------- transactions ----------
function revertReason(e) {
  const d = typeof e?.data === "string" ? e.data : e?.data?.data;
  return H.explainRevert(d) ?? String(e?.message || "reverted").slice(0, 160);
}
/** Dry-run a tx as `from`. A revert becomes a 400 with the reason; an unreachable RPC is not fatal (the wallet simulates too). */
async function simulate(chain, t, from) {
  try { await rpc(chain, "eth_call", [{ from, to: t.to, data: t.data, value: t.value }, "latest"]); }
  catch (e) { if (e instanceof HttpError) return; throw new HttpError(400, `the chain would reject this: ${revertReason(e)}`); }
}
const positiveDecimal = (v, name) => {
  const t = String(v ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(t) || t.length > 60 || !(Number(t) > 0)) throw new HttpError(400, `${name} must be a positive plain decimal number`);
  return Number(t);
};

async function buildTxs(b) {
  const action = String(b?.action || "");
  const ACTIONS = ["create", "approve", "deposit", "configure", "extendLock", "withdraw", "exit", "claim", "transferOwnership", "acceptOwnership", "ackReference", "setMaxAnchorDrift"];
  if (!ACTIONS.includes(action)) throw new HttpError(400, `action must be ${ACTIONS.slice(0, -1).join(", ")} or ${ACTIONS.at(-1)}`);
  const from = H.address(b.from, "from");
  const c = await context(b, { forTx: true });
  if (!c.hook) throw new HttpError(400, `Morph Hook isn't deployed on ${c.chain.name} yet`);
  const { chain, key, coinT, quoteT, hook } = c, id = chain.id, pair = `${coinT.symbol}/${quoteT.symbol}`;
  const st = await slot0(chain, c.id);
  const out = (txs, extra = {}) => ({ chainId: id, action, key: describeKey(key), poolId: c.id, hook, txs, ...extra });

  if (action === "create") {
    if (st.sqrtPriceX96 !== 0n) throw new HttpError(400, "this Morph Hook pool already exists");
    const beta = await betaState(c, from);
    if (beta.open === false && beta.onAllowList === false) throw new HttpError(400, `${H.HOOK_ERRORS.NotAllowed} (NotAllowed)`);
    let price, source;
    if (b.price !== undefined && b.price !== null && b.price !== "") { price = positiveDecimal(b.price, "price"); source = "your price"; }
    else {
      const m = await marketPrice(c);
      if (!m || !(m.price > 0)) throw new HttpError(400, `no existing market found for ${coinT.symbol}: enter a starting price (${quoteT.symbol} per ${coinT.symbol})`);
      price = m.price; source = m.source;
    }
    const sq = H.sqrtX96ForPrice(price, key.coinIs0, coinT.decimals, quoteT.decimals);
    const t = H.build.initialize(id, chain.poolManager, key, sq,
      `Open the ${pair} Uniswap v4 pool with Morph Hook on ${chain.name} at ${H.plain(price)} ${quoteT.symbol} per ${coinT.symbol} (from ${source}). Your wallet becomes this pool's owner in Morph Hook. No funds move.`);
    await simulate(chain, t, from);
    return out([t], { price, priceSource: source, sqrtPriceX96: sq.toString() });
  }

  if (st.sqrtPriceX96 === 0n) throw new HttpError(400, "this Morph Hook pool doesn't exist yet: create it first");
  let vault;
  try { vault = H.decodeVault(await call(chain, hook, enc(H.SIG.vaultOf, H.keyTuple(key)))); }
  catch (e) { if (e instanceof HttpError && e.status === 502 && /RPC/.test(e.message)) throw e; throw new HttpError(400, "the hook has no vault for this pool"); }
  if (vault.owner === H.ZERO) throw new HttpError(400, "the hook has no vault for this pool");

  // the one action built for someone other than the owner: the wallet the owner named accepts ownership
  if (action === "acceptOwnership") {
    const pending = await call(chain, hook, enc(H.SIG.pendingOwnerOf, H.keyTuple(key))).then(H.decodeAddress).catch(() => null);
    if (!pending || pending === H.ZERO) throw new HttpError(400, "no new owner has been named for this pool");
    if (pending !== from) throw new HttpError(403, `only the wallet named as the new owner (${pending}) can accept (NotPendingOwner)`);
    const t = H.build.acceptOwnership(id, hook, key, `Take over the ${pair} Morph Hook pool from ${vault.owner}. Its keeper is cleared: set your own keeper afterwards. The lock and the funds in the vault stay as they are.`);
    await simulate(chain, t, from);
    return out([t]);
  }
  if (vault.owner !== from) throw new HttpError(403, `only this pool's owner (${vault.owner}) can do that`);
  const now = Math.floor(Date.now() / 1000);

  if (action === "ackReference") {
    const r = await call(chain, hook, enc(H.SIG.referenceOf, H.keyTuple(key))).then(H.decodeReference).catch(() => null);
    const lvl = r ? ` (${H.plain(H.coinPriceAtTick(r.tick, key.coinIs0, coinT.decimals, quoteT.decimals))} ${quoteT.symbol} per ${coinT.symbol})` : "";
    const t = H.build.ackReference(id, hook, key, `Approve the current price level${lvl} as the new anchor for your ${pair} pool. Only do this after checking the market price elsewhere: the keeper's band moves here.`);
    await simulate(chain, t, from);
    return out([t]);
  }

  if (action === "setMaxAnchorDrift") {
    const raw = String(b.drift ?? b.maxDrift ?? "").trim();
    if (!/^\d{1,5}$/.test(raw)) throw new HttpError(400, `drift must be a whole number of ticks from ${H.RULES.minAnchorDrift} to ${H.RULES.maxAnchorDrift}`);
    const drift = Number(raw);
    if (drift < H.RULES.minAnchorDrift || drift > H.RULES.maxAnchorDrift) throw new HttpError(400, `${H.HOOK_ERRORS.BadDrift} (BadDrift)`);
    const t = H.build.setMaxAnchorDrift(id, hook, key, drift, `Set your ${pair} anchor band to ±${drift} ticks (about ±${H.plain(H.ticksPct(drift))}%). Wider means fewer approvals but a larger worst case per approval.`);
    await simulate(chain, t, from);
    return out([t], { drift, driftPct: H.ticksPct(drift) });
  }

  if (action === "transferOwnership") {
    const to = H.address(b.newOwner, "newOwner");
    if (to === H.ZERO) throw new HttpError(400, "newOwner can't be the zero address");
    if (to === vault.owner) throw new HttpError(400, "that wallet already owns this pool");
    if (to === hook) throw new HttpError(400, "the hook can't own a pool");
    const t = H.build.transferOwnership(id, hook, key, to, `Name ${to} as the new owner of your ${pair} Morph Hook pool. Nothing changes until that wallet accepts; when it does, it owns the pool and the keeper is cleared.`);
    await simulate(chain, t, from);
    return out([t], { newOwner: to });
  }

  if (action === "approve" || action === "deposit") {
    const has = (v) => v !== undefined && v !== null && v !== "";
    const aCoin = has(b.amountCoin) ? H.toUnits(b.amountCoin, coinT.decimals, "amountCoin") : 0n;
    const aQuote = has(b.amountQuote) ? H.toUnits(b.amountQuote, quoteT.decimals, "amountQuote") : 0n;
    if (aCoin === 0n && aQuote === 0n) throw new HttpError(400, "enter an amount of the coin, the quote currency, or both");
    const txs = [];
    const need = [[c.coin, aCoin, coinT], ...(c.quoteKind === "wrapped" ? [[c.quoteAddr, aQuote, quoteT]] : [])];
    for (const [tok, amt, t] of need) {
      if (amt === 0n) continue;
      const [bal, allow] = await Promise.all([call(chain, tok, enc(H.SIG.balanceOf, from)), call(chain, tok, enc(H.SIG.allowance, from, hook))]);
      if ((words(bal)[0] ?? 0n) < amt) throw new HttpError(400, `your wallet holds less ${t.symbol} than that`);
      if ((words(allow)[0] ?? 0n) < amt) txs.push(H.build.approve(id, tok, hook, amt, `Allow Morph Hook to take exactly ${H.plain(H.fromUnits(amt, t.decimals))} ${t.symbol} from your wallet for this deposit.`));
    }
    if (action === "approve") return out(txs, txs.length ? {} : { note: "Already approved: nothing to sign." });
    if (c.quoteKind === "native" && aQuote > 0n) {
      const bal = BigInt(await rpc(chain, "eth_getBalance", [from, "latest"]));
      if (bal <= aQuote) throw new HttpError(400, `your wallet holds less ${quoteT.symbol} than that (keep some for gas)`);
    }
    const [a0, a1] = key.coinIs0 ? [aCoin, aQuote] : [aQuote, aCoin];
    // beta cap: total deposited per side (betaCap0 / betaCap1, raw units) since the last withdraw
    const caps = await Promise.all(["betaCap0()", "betaCap1()"].map((sig) => call(chain, hook, enc(sig)).then((d) => words(d)[0] ?? null).catch(() => null)));
    for (const [i, amt, dep, cap] of [[0, a0, vault.deposited0, caps[0]], [1, a1, vault.deposited1, caps[1]]]) {
      if (cap === null || dep + amt <= cap) continue;
      const isCoin = (i === 0) === key.coinIs0, t = isCoin ? coinT : quoteT;
      throw new HttpError(400, `beta cap: this vault can hold at most ${H.plain(H.fromUnits(cap, t.decimals))} ${t.symbol} in deposits (${H.plain(H.fromUnits(dep, t.decimals))} in already)`);
    }
    const parts = [aCoin > 0n && `${H.plain(H.fromUnits(aCoin, coinT.decimals))} ${coinT.symbol}`, aQuote > 0n && `${H.plain(H.fromUnits(aQuote, quoteT.decimals))} ${quoteT.symbol}`].filter(Boolean).join(" and ");
    const t = H.build.deposit(id, hook, key, a0, a1, `Deposit ${parts} into your Morph Hook vault for ${pair}. It sits idle in the hook until the keeper (or you) shapes it into ranges. Beta: deposits are capped.`);
    if (!txs.length) await simulate(chain, t, from);
    return out([...txs, t]);
  }

  if (action === "configure") {
    let keeper = vault.keeper;
    if (b.keeper !== undefined) keeper = b.keeper === null || b.keeper === "" || b.keeper === "none" ? H.ZERO : H.address(b.keeper, "keeper");
    if (keeper === hook) throw new HttpError(400, "the keeper can't be the hook itself");
    const given = (x, p) => (x !== undefined && x !== null && x !== "") || (p !== undefined && p !== null && p !== "");
    const minFee = given(b.minFee, b.minFeePct) ? H.feePips(b.minFee, b.minFeePct, "minFee") : vault.minFee;
    const maxFee = given(b.maxFee, b.maxFeePct) ? H.feePips(b.maxFee, b.maxFeePct, "maxFee") : vault.maxFee;
    if (minFee < H.FEE_FLOOR || maxFee > H.FEE_CEIL) throw new HttpError(400, `fees must be between 0.01% and 5%`);
    if (minFee > maxFee) throw new HttpError(400, "minFee must be at most maxFee");
    const t = H.build.configure(id, hook, key, keeper, minFee, maxFee,
      `${keeper === H.ZERO ? "Remove the keeper" : `Let ${keeper} run the Swarm (reshape and set the fee)`} for ${pair}, with the fee kept between ${H.pct(minFee)}% and ${H.pct(maxFee)}%. The keeper can never withdraw.`);
    await simulate(chain, t, from);
    return out([t]);
  }

  if (action === "extendLock") {
    let until;
    if (b.days !== undefined && b.days !== null && b.days !== "") {
      const d = positiveDecimal(b.days, "days");
      if (d > 36500) throw new HttpError(400, "days must be at most 36500");
      until = Math.max(now, vault.lockUntil) + Math.round(d * 86400);
    } else {
      const u = String(b.until ?? "").trim();
      if (!/^\d{1,12}$/.test(u)) throw new HttpError(400, "until must be a unix time in seconds (or give days)");
      until = Number(u);
      if (until > 1e11) throw new HttpError(400, "until looks like milliseconds: give seconds");
    }
    if (until <= now) throw new HttpError(400, "the lock must end in the future");
    if (until <= vault.lockUntil) throw new HttpError(400, `the lock can only be extended (it already runs to ${new Date(vault.lockUntil * 1000).toISOString()})`);
    const t = H.build.extendLock(id, hook, key, until, `Lock your ${pair} Morph Hook vault until ${new Date(until * 1000).toISOString().replace(".000Z", "Z")}. Nobody, you included, can withdraw before then, and a lock can only be extended.`);
    await simulate(chain, t, from);
    return out([t], { until });
  }

  if (action === "exit") {
    if (vault.lockUntil > now) throw new HttpError(400, `the vault is locked until ${new Date(vault.lockUntil * 1000).toISOString()}`);
    const t = H.build.exit(id, hook, key, `Take all of your ${pair} liquidity out of its ranges and into your Morph Hook vault, and pause the keeper. Nothing leaves the hook yet: claim each currency next.`);
    await simulate(chain, t, from);
    return out([t]);
  }

  if (action === "claim") {
    const which = String(b.currency ?? "").trim();
    let currency;
    if (which === "coin") currency = c.coin;
    else if (which === "quote") currency = c.quoteAddr;
    else if (/^0x[0-9a-fA-F]{40}$/.test(which)) currency = H.address(which, "currency");
    else throw new HttpError(400, "currency must be coin, quote or one of the pool's two currency addresses");
    const side = currency.toLowerCase() === key.currency0.toLowerCase() ? 0 : currency.toLowerCase() === key.currency1.toLowerCase() ? 1 : -1;
    if (side < 0) throw new HttpError(400, `${H.HOOK_ERRORS.WrongCurrency} (WrongCurrency)`);
    const to = b.to ? H.address(b.to, "to") : from;
    if (to === H.ZERO) throw new HttpError(400, "to can't be the zero address");
    if (vault.lockUntil > now) throw new HttpError(400, `the vault is locked until ${new Date(vault.lockUntil * 1000).toISOString()}`);
    const placed = await call(chain, hook, enc(H.SIG.rangesOf, H.keyTuple(key))).then(H.decodeRanges).catch(() => []);
    if (placed.length) throw new HttpError(400, `${H.HOOK_ERRORS.NotExited} (NotExited)`);
    // what claim pays: the PoolManager claims exit left (sent straight from PoolManager) plus the hook-held idle part
    const cl = await call(chain, hook, enc(H.SIG.claimsOf, H.keyTuple(key))).then(H.decodeClaims).catch(() => ({ claim0: 0n, claim1: 0n }));
    const idle = (side === 0 ? vault.idle0 : vault.idle1) + (side === 0 ? cl.claim0 : cl.claim1), t = (side === 0) === key.coinIs0 ? coinT : quoteT;
    if (idle === 0n) throw new HttpError(400, `there is no ${t.symbol} in the vault to claim`);
    const tx = H.build.claim(id, hook, key, currency, to, `Send the ${H.plain(H.fromUnits(idle, t.decimals))} ${t.symbol} in your ${pair} Morph Hook vault to ${to}. If the token blocks the hook's own transfer, the part the hook holds stays in the vault and the rest still arrives.`);
    await simulate(chain, tx, from);
    return out([tx], { amount: H.fromUnits(idle, t.decimals), symbol: t.symbol });
  }

  // withdraw
  const to = b.to ? H.address(b.to, "to") : from;
  if (to === H.ZERO) throw new HttpError(400, "to can't be the zero address");
  if (vault.lockUntil > now) throw new HttpError(400, `the vault is locked until ${new Date(vault.lockUntil * 1000).toISOString()}`);
  const t = H.build.withdraw(id, hook, key, to, `Withdraw everything in your ${pair} Morph Hook vault (all ranges, idle funds and fees) to ${to}.`);
  await simulate(chain, t, from);
  return out([t]);
}

const getH = handleCached(10, (req) => describe(Object.fromEntries(new URL(req.url).searchParams)));
const postH = handle(async (req) => {
  let b; try { b = await req.json(); } catch { throw new HttpError(400, "send a JSON body"); }
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "send a JSON object");
  return buildTxs(b);
});
export default (req) => (req.method === "POST" ? postH(req) : req.method === "GET" ? getH(req) : handle(() => { throw new HttpError(405, "GET or POST"); })(req));
export { describe, buildTxs };

export const config = { path: "/api/evm-hook" };
