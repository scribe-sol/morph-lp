// Wallet dust: what a re-morph (or a Backstop / redeploy open) withdrew but didn't put back. Every open asks for a hair
// under 100% (netlify/lib/rebalance.mjs `keep`, the 0.995 in entry.mjs's /api/build calls) so it never asks for more
// than the withdraw really freed; that margin stays in the owner's wallet. It is the owner's pool money, not new money:
//  - the Truth Card counts it in value (like state.restore),
//  - the next re-morph puts it back as a restore (never as "put in", never against the wallet budget),
//  - Last Stand never burns it, the idle-SOL sweep and market-maker top-ups never treat it as the wallet's own,
//  - it is never assumed: before it goes back it is capped by what the wallet really holds.
// One amount per wallet (both pools are the same pair, and the Truth Card adds both pools together).
// Pure functions: entry.mjs does the balance reads and the logging.

const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
const r9 = (x) => Math.round(x * 1e9) / 1e9;

/** state.dust, normalised: { sol, coin } (whole units, never negative). */
export function dustOf(st) {
  const d = st?.dust || {};
  return { sol: num(d.sol), coin: num(d.coin) };
}

/** The server's leftover ({ x, y raw base units, decX, decY, xIsSol }) as { sol, coin }. Missing or broken → zeros. */
export function leftoverSide(lo) {
  if (!lo || typeof lo !== "object") return { sol: 0, coin: 0 };
  const dx = Number(lo.decX), dy = Number(lo.decY);
  // SPL decimals are 0..18 (SOL 9): anything else is a broken answer (a negative one would multiply the amount up)
  const okDec = (d) => Number.isInteger(d) && d >= 0 && d <= 18;
  if (!okDec(dx) || !okDec(dy)) return { sol: 0, coin: 0 };
  let x = 0, y = 0;
  try { x = Number(BigInt(lo.x ?? 0)) / 10 ** dx; y = Number(BigInt(lo.y ?? 0)) / 10 ** dy; } catch { return { sol: 0, coin: 0 }; }
  x = Math.max(0, x); y = Math.max(0, y);
  return lo.xIsSol ? { sol: x, coin: y } : { sol: y, coin: x };
}

/**
 * The server's leftover is an untrusted number from an HTTP answer: never count more than could really have been left.
 * cap { sol, coin } per side: what this keeper itself knows went through the batch (the positions' amounts and fees it
 * read, plus what it sent), and, when it could read the wallet before and after, what the wallet really gained plus what
 * the batch took from it. A missing cap side means 0 (nothing counted). Returns { sol, coin, clamped }.
 */
export function clampLeftover(lo, cap) {
  const a = { sol: num(lo?.sol), coin: num(lo?.coin) };
  const sol = Math.min(a.sol, num(cap?.sol)), coin = Math.min(a.coin, num(cap?.coin));
  return { sol: r9(sol), coin: r9(coin), clamped: a.sol - sol > 1e-9 || a.coin - coin > 1e-9 };
}

/**
 * Caps for clampLeftover. pool { amountX, amountY, feeX, feeY }: the positions this batch withdraws, as this keeper read
 * them (coin = X, SOL = Y); sent { sol, coin }: what it asked to add from the wallet (dust and creator fees included);
 * before / after: /api/balance around the batch (either missing: that bound is skipped); costSol: the batch's network
 * fees and rent (they come out of the wallet too); claimedSol: creator fees the batch claims and puts in (they arrive in the
 * wallet inside the batch, so only the first bound adds them). 2% + a hair of slack on the first bound (fees accrue between reads).
 */
export function leftoverCap(pool, sent, before = null, after = null, costSol = 0, claimedSol = 0) {
  const p = pool || {};
  let sol = (num(p.amountY) + num(p.feeY) + num(sent?.sol) + num(claimedSol)) * 1.02 + 0.001;
  let coin = (num(p.amountX) + num(p.feeX) + num(sent?.coin)) * 1.02 + 1;
  if (before && after && Number.isFinite(Number(before.sol)) && Number.isFinite(Number(after.sol))) {
    sol = Math.min(sol, Math.max(0, Number(after.sol) - Number(before.sol) + num(sent?.sol) + num(costSol) + 0.001));
    coin = Math.min(coin, Math.max(0, (Number(after.token) || 0) - (Number(before.token) || 0) + num(sent?.coin) + 1));
  }
  return { sol, coin };
}

/** Leftover of an /api/build open done here: what was meant to go in, less what the legs asked for (coin = X, SOL = Y). */
export function buildLeftover(sol, coin, legs) {
  const inX = (legs || []).reduce((t, l) => t + num(l.amountX), 0), inY = (legs || []).reduce((t, l) => t + num(l.amountY), 0);
  return { sol: Math.max(0, num(sol) - inY), coin: Math.max(0, num(coin) - inX) };
}

export function addDust(d, add, now = Date.now()) {
  const a = dustOf({ dust: d }), b = dustOf({ dust: add });
  return { sol: r9(a.sol + b.sol), coin: r9(a.coin + b.coin), at: now };
}
export function subDust(d, used, now = Date.now()) {
  const a = dustOf({ dust: d }), b = dustOf({ dust: used });
  return { sol: r9(Math.max(0, a.sol - b.sol)), coin: r9(Math.max(0, a.coin - b.coin)), at: now };
}

/**
 * Never assume the dust is still there: the owner may have spent it, a fee may have come out of it, a burn may have
 * taken the coin. Shrinks it to what the wallet really holds, after what state.restore already claims of the same
 * wallet (so the two are never counted twice). bal: /api/balance { sol, token }. Returns { dust, shrunk } where
 * shrunk is null or { sol, coin } (how much was taken off, for the log).
 */
export function reconcileDust(d, bal, restore = null, now = Date.now()) {
  const cur = dustOf({ dust: d });
  if (!bal || !Number.isFinite(Number(bal.sol))) return { dust: d || null, shrunk: null }; // couldn't read: leave it
  const haveSol = Math.max(0, Number(bal.sol) - num(restore?.sol));
  const haveCoin = Math.max(0, (Number(bal.token) || 0) - num(restore?.coin));
  const sol = Math.min(cur.sol, haveSol), coin = Math.min(cur.coin, haveCoin);
  const shrunk = cur.sol - sol > 1e-9 || cur.coin - coin > 1e-9 ? { sol: r9(cur.sol - sol), coin: r9(cur.coin - coin) } : null;
  if (!shrunk) return { dust: d || null, shrunk: null };
  return { dust: { sol: r9(sol), coin: r9(coin), at: now }, shrunk };
}

/** SOL the wallet keeps for gas and fees: walletSolReserve if set (at least 0.08, as redeploy keeps), plus 0.05 headroom. */
export const gasFloor = (cfg) => Math.max(Number(cfg?.walletSolReserve) || 0, 0.08) + 0.05;

/**
 * The hosted keeper's first-deposit line (entry.mjs hostedFirstDeploy): what the keeper wallet holds, what goes into the
 * pool and what is kept back, and why. walletSol: the keeper wallet's SOL; sol / coin: what goes in (sol: walletSol less
 * positions × 0.0575 + 2 × 0.0715 + 0.05); positions: how many pool positions it opens.
 */
export function firstDepositLine({ walletSol, sol, coin = 0, positions }) {
  const kept = Math.max(0, walletSol - sol);
  return `First deposit: the keeper wallet has ${walletSol.toFixed(4)} SOL. Into the pool: ${sol.toFixed(4)} SOL${coin > 0 ? ` + ${coin.toLocaleString()} coin` : ""}. `
    + `Kept back: ${kept.toFixed(4)} SOL, for Meteora's refundable position deposits (${positions} × 0.0575 SOL), up to 2 new bin arrays (2 × 0.0715 SOL, not refundable) and network fees (0.05 SOL)`
    + "; what isn't spent stays in the keeper wallet.";
}

/**
 * How much dust goes back into the pool with this re-morph. Capped by what the wallet holds right now (bal), after the
 * SOL and coin this re-morph already takes from the wallet (addingSol / addingCoin), the gas floor and the rent new
 * positions may need (rentSol). Below the minimums it waits for the next re-morph (it stays counted meanwhile).
 */
export function dustRedeposit(d, bal, { floorSol = 0.13, rentSol = 0, addingSol = 0, addingCoin = 0, minSol = 0.001, minCoin = 1 } = {}) {
  const cur = dustOf({ dust: d });
  if (!bal || !Number.isFinite(Number(bal.sol))) return { sol: 0, coin: 0 };
  const roomSol = Number(bal.sol) - num(addingSol) - num(floorSol) - num(rentSol);
  const roomCoin = (Number(bal.token) || 0) - num(addingCoin);
  let sol = Math.floor(Math.max(0, Math.min(cur.sol, roomSol)) * 1e6) / 1e6;
  let coin = Math.floor(Math.max(0, Math.min(cur.coin, roomCoin)) * 1e6) / 1e6;
  if (sol < minSol) sol = 0;
  if (coin < minCoin) coin = 0;
  return { sol, coin };
}

/** Wallet SOL above the reserve that is really idle (not dust waiting to go back, not creator fees kept: keptSol), for the idle-SOL sweep. */
export const sweepableSol = (balSol, reserve, d, kept = 0) => Math.floor((Number(balSol) - Number(reserve) - dustOf({ dust: d }).sol - num(kept)) * 1e4) / 1e4;

/**
 * Creator fees the owner chose to keep in the wallet (settings creatorFeesPct, counted in state.cfKept): theirs, never
 * idle SOL for the sweep. Never more than the wallet holds above the reserve and the dust (the owner may have moved it).
 */
export function keptSol(balSol, reserve, st) {
  const room = Number(balSol) - (Number(reserve) || 0) - dustOf(st).sol;
  return Number.isFinite(room) ? r9(Math.max(0, Math.min(num(st?.cfKept), room))) : num(st?.cfKept);
}

/**
 * settings / API creatorFeesPct: the % of claimed creator fees that go into the pool (the rest stays in the wallet).
 * Missing or not a number: 100 (all of it, as before); otherwise clamped to 1–100 (0% is creatorFeesToPool: false).
 * Shared with /api/rebalance (netlify/functions/rebalance.mjs).
 */
export function creatorFeesPct(v) {
  const x = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(x) ? Math.min(100, Math.max(1, x)) : 100;
}

/**
 * Creator fees claimed (SOL) → { into: what goes into the pool, kept: what stays in the wallet by choice }. margin: the
 * share of the claim put to use at all (re-morphs keep 2% back). At 100%: exactly as before (into = claimed × margin,
 * kept 0). Under 100%: kept is everything claimed that doesn't go in (the margin included).
 */
export function splitCreatorFees(claimed, pct, margin = 1) {
  const p = creatorFeesPct(pct), avail = num(claimed) * margin;
  if (p >= 100) return { into: avail, kept: 0 };
  const into = avail * p / 100;
  return { into, kept: Math.max(0, num(claimed) - into) };
}

/** LaunchLab creator fees that landed in the wallet (got, SOL, already floored to 1e-6) → { into, kept }. At 100%: into = got exactly. */
export function launchLabSplit(got, pct) {
  const into = creatorFeesPct(pct) < 100 ? Math.floor(splitCreatorFees(got, pct).into * 1e6) / 1e6 : got;
  return { into, kept: Math.max(0, got - into) };
}

/** Wallet coin that is the owner's own (not dust, not a stopped re-morph's coin waiting to go back). */
export const ownCoin = (walletCoin, st) => Math.max(0, (Number(walletCoin) || 0) - dustOf(st).coin - num(st?.restore?.coin));

/** The pool's money waiting in the wallet, counted in Truth Card value: a stopped re-morph's (state.restore) + dust. */
export function inWallet(st) {
  const d = dustOf(st);
  return { sol: num(st?.restore?.sol) + d.sol, coin: num(st?.restore?.coin) + d.coin };
}

/**
 * What one re-morph takes from the wallet, and how much of it is new money. addSol / addCoin: the keeper's own adds
 * (idle-SOL sweep or a restore, LaunchLab creator fees already claimed, market-maker or restore coin); dustIn: the dust
 * going back (dustRedeposit). sendSol / sendCoin go to /api/rebalance. putInSol (the Truth Card's "put in" and the wallet
 * budget) is only the sweep; putInCoin only a market-maker top-up. Dust is never either.
 */
export function remorphFunds({ addSol = 0, addCoin = 0, llClaimed = 0, sweep = false, restoring = false, dustIn = null } = {}) {
  const d = dustOf({ dust: dustIn });
  const isMM = addCoin > 0 && !restoring;
  return { sendSol: num(addSol) + d.sol, sendCoin: num(addCoin) + d.coin, putInSol: sweep ? Math.max(0, num(addSol) - num(llClaimed)) : 0, putInCoin: isMM ? num(addCoin) : 0, isMM };
}
