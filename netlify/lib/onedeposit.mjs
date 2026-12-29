// One Deposit (roadmap phase 21): SOL goes in once, Morph spreads it over up to three big coins (lib/bigcoins.mjs) and looks
// again every week. Pure: the rule, the signed messages and the checks, shared by the site's API (functions/onedeposit.mjs), the
// page (site/one.ts) and Morph Guardian (guardian-src/onedeposit.mjs). The study behind the rule: research/onedeposit.
//
// The rule. Each coin gets one calm wall (calmwall.mjs bands): SOL only, under the price. A wall that holds coin is never touched,
// so the coin sells only by the price climbing back through the bins that bought it: never below what it cost, and there is no
// ledger to get wrong. A wall that is all SOL again (price over its top) follows the price up once that is 10 bins and 5% above, at
// most once a day. Once a week (and when new SOL came in) coins are picked: an all-SOL wall whose coin isn't wanted any more is
// taken back, and free SOL goes to the best coins not held yet. Between picks nothing new is opened, as in the study. Wanted: the calm wall made something there over the last 14 days. Nothing wanted: the SOL just waits.
import { BIG } from "./bigcoins.mjs";
import { CALM_BINS, calmBins } from "./calmwall.mjs";
import { SIGN_WINDOW_MS } from "./hosted.mjs";

export { SIGN_WINDOW_MS };
export const ONE_GUARDIAN = "1.8.0"; // the first Morph Guardian that knows One Deposit
export const SLOTS = 3, MAX_POOLS = 10, WEEK_MS = 7 * 86400e3, DAY_MS = 86400e3, UP_BINS = 10, UP_PCT = 5;
export const MIN_SOL = 2, MAX_SOL = 10, MIN_SLOT = 0.3; // SOL: a deposit's limits while in beta, the least worth a wall
export const RANK_FRESH_MS = 6 * 3600e3; // an older ranking opens nothing
export const KEEP_SOL = 0.1; // stays in the keeper wallet for network fees; position rent comes on top (guardian-src/onedeposit.mjs)
export const ONE_ACTIONS = Object.freeze(["start", "withdraw"]);
export const ONE_STATUSES = Object.freeze(["creating", "ready", "running", "withdrawing", "withdrawn", "failed"]);

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, MINTS = new Set(BIG.map((c) => c.mint));
const fin = (x) => typeof x === "number" && Number.isFinite(x);

/** The pools a new keeper wallet may use: [{ pool, mint }] → the same, cleaned and in a fixed order, or null when anything is off.
 * any: also coins that aren't on the list (any more), only to find a wallet made with them again. */
export function cleanPools(list, { any = false } = {}) {
  if (!Array.isArray(list) || !list.length || list.length > MAX_POOLS) return null;
  const out = list.map((x) => ({ pool: String(x?.pool ?? ""), mint: String(x?.mint ?? "") }));
  if (out.some((x) => !B58.test(x.pool) || !(any ? B58 : { test: (m) => MINTS.has(m) }).test(x.mint)) || new Set(out.map((x) => x.pool)).size !== out.length) return null;
  return out.sort((a, b) => (a.pool < b.pool ? -1 : 1));
}
const nameOf = (mint) => BIG.find((c) => c.mint === mint)?.symbol ?? "?";

/** What the owner's wallet signs (free, moves nothing). pools: cleanPools(), only with start. */
export function oneMessage(action, { owner, at, pools }) {
  if (action === "start") return "Morph One Deposit: start\nCreate my One Deposit keeper wallet. Morph Guardian may use it for Meteora moves in the pools below only, and may send money out only to my wallet.\n"
    + `wallet: ${owner}\npools:\n${pools.map((p) => `${nameOf(p.mint)} ${p.pool}`).join("\n")}\ntime: ${at}`;
  if (action === "withdraw") return `Morph One Deposit: withdraw\nStop my One Deposit and send everything in its keeper wallet back to my wallet.\nwallet: ${owner}\ntime: ${at}`;
  throw new Error("unknown action");
}
/** What Morph Guardian signs when it reports back. view: what the page shows (JSON, see guardian-src/onedeposit.mjs). */
export function oneUpdateMessage({ owner, status, keeper = "", subOrgId = "", note = "", view = null, at }) {
  return `Morph Guardian One Deposit update\nwallet: ${owner}\nstatus: ${status}\nkeeper: ${keeper}\nturnkey: ${subOrgId}\nnote: ${String(note).slice(0, 200)}\nview: ${JSON.stringify(view ?? null)}\ntime: ${at}`;
}

/** /api/bigcoins coins → the ones wanted now, best first: [{ pool, mint, bins, score }]. pools: the wallet's own list; others are left out. */
export function wanted(coins, pools, now = Date.now()) {
  const ok = new Map(pools.map((p) => [p.pool, p.mint])), seen = new Set();
  return (Array.isArray(coins) ? coins : [])
    .filter((c) => c && ok.get(c.pool) === c.mint && calmBins(c.bins) && fin(c.score) && c.score > 0 && fin(c.at) && now - c.at < RANK_FRESH_MS && c.at <= now + 60e3)
    .sort((a, b) => b.score - a.score).filter((c) => !seen.has(c.mint) && seen.add(c.mint)).map(({ pool, mint, bins, score }) => ({ pool, mint, bins, score }));
}

/**
 * What to do now. free: SOL in the keeper wallet that may be used (fees and rent already taken off). walls: [{ pool, mint, sol,
 * coin (true: it holds any of the coin), aboveBins, abovePct (price over the wall's top), movedAt (ms) }]. best: wanted().
 * rankOk: a fresh ranking was read. pickedAt: when coins were last picked (0: never, or pick now: new SOL, a pick not finished yet).
 * Walls are only opened and taken back in a pick. At most one step: { do: "close", pool } |
 * { do: "move", pool, sol, bins } | { do: "open", pool, mint, sol, bins } | null, with pick: true when the pick is done.
 */
export function nextStep({ now, free, walls, best, rankOk, pickedAt = 0, depthOf = () => null }) {
  const due = rankOk && now - pickedAt >= WEEK_MS, idle = (w) => w.coin === false && w.aboveBins >= 1;
  if (due) { const out = walls.find((w) => idle(w) && !best.slice(0, SLOTS).some((b) => b.mint === w.mint)); if (out) return { do: "close", pool: out.pool }; }
  const total = free + walls.reduce((t, w) => t + w.sol, 0), share = total / SLOTS; // (a wall that holds coin counts with the SOL it cost)
  if (due && walls.length < SLOTS && free >= MIN_SLOT) {
    const b = best.slice(0, SLOTS).find((x) => !walls.some((w) => w.mint === x.mint)), sol = Math.min(free, share);
    if (b && sol >= MIN_SLOT) return { do: "open", pool: b.pool, mint: b.mint, sol, bins: b.bins };
  }
  const up = walls.find((w) => idle(w) && w.aboveBins >= UP_BINS && w.abovePct >= UP_PCT && now - w.movedAt >= DAY_MS);
  // (free SOL joins a wall that moves anyway, up to an equal share)
  if (up) { const bins = calmBins(best.find((b) => b.pool === up.pool)?.bins ?? depthOf(up.pool)); if (bins) return { do: "move", pool: up.pool, sol: Math.max(up.sol, Math.min(share, up.sol + free)), bins }; }
  return due ? { pick: true, do: null } : null;
}

/** The calm wall's three SOL-only legs, offsets from the active bin (all below it): most of the SOL at the bottom. */
export function wallLegs(bins, sol) {
  const n = calmBins(bins); if (!n || !(sol > 0)) return null;
  const band = Math.floor(n / 3);
  return [[-band, -1, 0.1], [-2 * band, -band - 1, 0.15], [-n, -2 * band - 1, 0.75]].map(([fromOffset, toOffset, w]) => ({ fromOffset, toOffset, amountX: 0, amountY: Math.floor(sol * w * 1e9) / 1e9 }));
}
export const WIDEST = CALM_BINS[1];
