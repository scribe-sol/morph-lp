// SOL-only wall (beta): the site's side of the keeper's opt-in policy.solBelow mode (keeper-src/solbelow.mjs).
// One place for the settings it writes and the words the site uses, shared by /keeper (self-run download), /run
// (hosted keepers, via netlify/lib/hosted.mjs and guardian-src/hosted.mjs) and the docs.
//
// The user only ever chooses on or off. The numbers are chosen here, never by the user or the browser: reoffer on,
// chaseBins 10, chasePct 5 (what the owner's own keeper runs). Off writes nothing at all, so a keeper set up without it
// gets exactly the settings it always did.

/** What turning it on adds to settings.policy. */
export const SOL_WALL_POLICY = Object.freeze({ solBelow: true, reoffer: true, chaseBins: 10, chasePct: 5 });

/** settings.policy keys for the choice: the fixed defaults when on (exactly true), nothing otherwise. */
export const solWallPolicy = (on) => (on === true ? { ...SOL_WALL_POLICY } : {});

/** Whether a keeper's settings.json has the wall on (the keeper's own reading: keeper-src/solbelow.mjs solBelowOpts). */
export const solWallOn = (settings) => {
  const p = settings?.policy;
  return !!p && typeof p === "object" && !Array.isArray(p) && p.enabled !== false && p.solBelow === true;
};

/**
 * Hosted keepers: the first Morph Guardian version that knows the switch (guardian-src/guardian.mjs VERSION). An older
 * guardian signs-checks requests without the "SOL-only wall" line, so a request carrying it would never count there
 * (a new keeper would fail to be made, a running one would silently keep its old setting). The site takes the switch
 * only once the guardian's last report (its heartbeat) says it runs this version or later, and /run shows the box
 * only then.
 */
export const SOL_WALL_GUARDIAN = "1.3.0";
/** Whether a guardian version string (e.g. "1.2.2") is SOL_WALL_GUARDIAN or later. Anything unreadable: no. */
export function guardianHasSolWall(version) {
  const a = String(version ?? "").trim().split(".").map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
  const b = SOL_WALL_GUARDIAN.split(".").map(Number);
  if (a.length !== 3 || a.some((x) => !Number.isFinite(x))) return false;
  for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] > b[i]; }
  return true;
}
export const SOL_WALL_NOT_YET = "The SOL-only wall isn't available for hosted keepers yet: Morph Guardian is being updated for it. Nothing was changed. Try again later.";

export const SOL_WALL_LABEL = "SOL-only wall (beta)";
export const SOL_WALL_WHAT = "Keeps your SOL as a wall under the price to buy dips. Puts none of the coin you already hold above the price, so that coin is never sold into pumps. Coin the wall buys on dips is only offered back at or above what it paid.";
export const SOL_WALL_TRADEOFF = "The trade-off: fewer fees (nothing sits above the price to earn on buys), a bigger bet on the coin (the wall turns SOL into coin as the price falls), and once the wall's SOL is spent, a long dump runs straight through it.";
export const SOL_WALL_NEEDS_SOL = "The SOL-only wall is built from SOL, so it needs a deposit with SOL in it. Pick SOL or SOL + Tokens.";
