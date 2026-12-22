// Volatility shape (beta): the site's side of the keeper's opt-in swarm.volShape mode (keeper-src/volshape.mjs).
// One place for the setting it writes and the words the site uses, shared by /keeper (self-run download), /run (hosted
// keepers, via netlify/lib/hosted.mjs and guardian-src/hosted.mjs) and the docs. The user only chooses on or off; off
// writes nothing, so a keeper without it gets exactly the settings it always did.
import { versionAtLeast } from "./hosted.mjs";

/** settings.swarm keys for the choice: volShape when on (exactly true), nothing otherwise. */
export const volShapeSwarm = (on) => (on === true ? { volShape: true } : {});

/** The first Morph Guardian version that signs-checks the "Volatility shape" line (as SOL_WALL_GUARDIAN in solwall.mjs). */
export const VOL_SHAPE_GUARDIAN = "1.5.0";
export const guardianHasVolShape = (version) => versionAtLeast(version, VOL_SHAPE_GUARDIAN);
export const VOL_SHAPE_NOT_YET = "The volatility shape isn't available for hosted keepers yet: Morph Guardian is being updated for it. Nothing was changed. Try again later.";

export const VOL_SHAPE_LABEL = "Volatility shape (beta)";
export const VOL_SHAPE_WHAT = "Narrower liquidity when the price is calm, wider when it's wild, read from the last 12 hours, with most of it kept on the outer bands. The Swarm keeps evolving as usual.";
export const VOL_SHAPE_TRADEOFF = "In tests on past prices it lost about half as much against holding as the usual shape, but on average it still didn't beat holding. New: it hasn't run with real money for long.";
