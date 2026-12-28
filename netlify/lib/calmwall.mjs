// Calm setting (Phase 20, big coins): the SOL-only wall, three daily swings deep, moved at most once a day.
//
// Big coins trade in pools with small price steps, so the usual shape is a sliver there: it follows every wiggle and locks in
// the loss (research/everything/results.txt). This is only a set of settings the keeper already understands; no new code
// path signs or moves anything. The one number is the wall's depth in bins, clamped here whoever sends it. It always comes
// with the SOL-only wall (solwall.mjs): turn the wall off and the calm setting is off too. The bands are read when a keeper
// starts from nothing, so it is only for a new keeper, or one withdrawn first (functions/hosted.mjs refuses the rest).
import { versionAtLeast } from "./hosted.mjs";
import { SOL_WALL_POLICY } from "./solwall.mjs";

export const CALM_BINS = Object.freeze([30, 120]); // the narrowest three equal bands the Swarm takes (genome.mjs) and its widest shape
/** A wall depth from anywhere → a whole number of bins in range, or null (anything else: off). */
export const calmBins = (v) => (Number.isInteger(v) && v >= CALM_BINS[0] && v <= CALM_BINS[1] ? v : null);

/** settings.json with the calm setting on. s: the settings as they'd be without it. Not a valid depth: s, untouched. */
export function withCalm(s, bins) {
  const n = calmBins(bins); if (!n) return s;
  const band = Math.floor(n / 3);
  return {
    ...s,
    // most of the SOL at the bottom of the wall; the bands stay as they are (nothing below evolves or re-tunes them)
    genome: { kind: "morph-genome", v: 1, name: "Calm wall", widths: { scalper: band, flank: band, backstop: n - 2 * band }, weights: { scalper: 0.1, flank: 0.15, backstop: 0.75 } },
    minWidthBins: 2 * n + 1, calmWall: true, sweepMinSol: 0.5,
    maxReMorphsPerDay: 1, optionalRemorphHours: 24, remorph: { minMinutes: 720, maxPerDay: 1 },
    swarm: { enabled: true, generationMinutes: 10 * 365 * 1440, netFitness: true },
    jarvis: { enabled: false }, inherit: { enabled: false }, regime: { enabled: false }, quiet: { enabled: false }, economics: { enabled: false },
    armor: { ...(s.armor || {}), rangeRescue: false, autoCompound: false }, launchArmor: { enabled: false }, feeLadder: { enabled: false }, backstopPool: { enabled: false },
    router: { enabled: false }, marketMaker: { enabled: false }, lastStand: { enabled: false },
    auto: { ...(s.auto || {}), enabled: false },
    policy: { mode: "coin", allowExit: false, ...(s.policy || {}), genes: { pumpWidth: 1 }, trendWidth: false, ...SOL_WALL_POLICY },
  };
}

/** The first Morph Guardian version that signs-checks the "Calm setting" line (as SOL_WALL_GUARDIAN in solwall.mjs). */
export const CALM_GUARDIAN = "1.7.0";
export const guardianHasCalm = (version) => versionAtLeast(version, CALM_GUARDIAN);
export const CALM_NOT_YET = "The calm setting isn't on Morph's servers yet: Morph Guardian is being updated for it. Nothing was changed. Try again later, or run the keeper on your own computer.";
export const CALM_NEEDS_WALL = "The calm setting comes with the SOL-only wall: it needs that on and a deposit in SOL.";
export const CALM_ALONE = "The calm setting runs on its own: no genome, volatility shape, Router, Sniper or DLMM Pro with it.";
export const CALM_NEW_ONLY = "You already have a keeper on this pool without the calm setting. Nothing was changed. Withdraw it first, then press Start again with this link open.";
export const SOL_FIRST = "This pool lists SOL first, which Morph's keepers can't run. Pick another pool of this coin.";
export const CALM_LABEL = "Calm setting";
export const CALM_WHAT = "One deep wall of SOL under the price, moved at most once a day. Coin it buys on dips is only offered back at or above what it paid.";
/** How deep a wall of `bins` is in a pool with this bin step, in % under the price (one decimal). */
export const calmDeepPct = (bins, binStep) => Math.round((1 - (1 + binStep / 1e4) ** -bins) * 1000) / 10;
