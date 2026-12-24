// "Copy this setup": what one keeper's setup is made of, so /run can start another one the same way. Pure, shared by
// the API (functions/genomes.mjs), /run, /live and /genomes. Unit-tested in test/copysetup.test.mjs.
// A copy takes the coin, the pool, the Swarm's shape (its genome), the deposit choice and the two on/off switches. It never
// takes amounts, and leaves out what is tied to one keeper wallet or dev wallet: Sniper, DLMM Pro, Router, creator fees.
import { SOL_WALL_LABEL } from "./solwall.mjs";
import { VOL_SHAPE_LABEL } from "./volswitch.mjs";

const MIX = ["sol", "token", "both"];

/**
 * The setup behind a keeper: its signed report, and its hosted record's settings when Morph's servers run it (those say
 * both switches; a downloaded keeper reports the SOL-only wall while it's on, and not the volatility shape).
 * @returns {{ mix: "sol" | "token" | "both" | null, solBelow: boolean, volShape: boolean }}
 */
export function setupFrom(report, settings = null) {
  const s = settings && typeof settings === "object" ? settings : {};
  const mix = [s.mix, report?.mix].find((m) => MIX.includes(m)) || null;
  const wall = typeof s.solBelow === "boolean" ? s.solBelow : !!report?.solBelow && typeof report.solBelow === "object";
  return { mix, solBelow: wall && mix !== "token", volShape: s.volShape === true };
}

/** The link that copies a keeper's setup. id = "<pool>:<wallet>"; coin is only a fallback for a report that doesn't name it. */
export const copyLink = (id, coin) => `/run?copy=${encodeURIComponent(id)}${coin ? `&coin=${encodeURIComponent(coin)}` : ""}`;

/** The switches that are on, by name. */
export const switchNames = (s) => [s?.solBelow && SOL_WALL_LABEL, s?.volShape && VOL_SHAPE_LABEL].filter(Boolean);
