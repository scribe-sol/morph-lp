// A Morph shape on a tick-based pool (Raydium CLMM, Orca Whirlpool): the first piece of "Raydium CLMM, then Orca"
// (roadmap Phase 8 "Atlas"). Pure maths, no transactions: it turns a shape's legs (bin offsets from the active bin of a
// Meteora pool with a given bin step) into tick ranges on a pool with a given tick spacing, so the same shape covers the
// same prices. Nothing builds, signs or sends here; Morph doesn't deploy on these venues yet (see the report / docs).
// Unit-tested in test/venues.test.mjs.

export const MIN_TICK = -443636, MAX_TICK = 443636; // both Raydium CLMM and Orca Whirlpools
export const MAX_POSITIONS = 8;                      // as /api/build's leg limit
const LN_TICK = Math.log(1.0001);

/** Ticks per Meteora bin for a bin step (in basis points): one bin moves the price by (1 + binStep / 10,000). */
export const ticksPerBin = (binStep) => Math.log(1 + binStep / 10_000) / LN_TICK;
/** The tick at or below `tick` on a spacing grid (floor, also for negative ticks). */
export const floorTo = (tick, spacing) => Math.floor(tick / spacing) * spacing || 0; // never -0

/**
 * legs: [{ fromOffset, toOffset, ... }] in bins (inclusive, like /api/build's legs), binStep: the shape's Meteora bin
 * step, tickSpacing and tickCurrent: the CLMM / Whirlpool pool's. Returns [{ tickLower, tickUpper, ...leg }] with each
 * range snapped outward to the spacing grid (a range is never narrower than the leg's prices), or throws on bad input.
 * Ranges stay in the venue's tick limits; at most MAX_POSITIONS legs.
 */
export function shapeToTicks(legs, { binStep, tickSpacing, tickCurrent }) {
  if (!Array.isArray(legs) || !legs.length || legs.length > MAX_POSITIONS) throw new Error(`1 to ${MAX_POSITIONS} legs`);
  if (!(Number.isInteger(binStep) && binStep >= 1 && binStep <= 1000)) throw new Error("bad bin step");
  if (!(Number.isInteger(tickSpacing) && tickSpacing >= 1 && tickSpacing <= 32768)) throw new Error("bad tick spacing");
  if (!(Number.isInteger(tickCurrent) && tickCurrent > MIN_TICK && tickCurrent < MAX_TICK)) throw new Error("bad current tick");
  const k = ticksPerBin(binStep);
  const lo = Math.ceil(MIN_TICK / tickSpacing) * tickSpacing, hi = floorTo(MAX_TICK, tickSpacing);
  return legs.map((l) => {
    if (!Number.isInteger(l?.fromOffset) || !Number.isInteger(l?.toOffset) || l.toOffset < l.fromOffset || Math.abs(l.fromOffset) > 2000 || Math.abs(l.toOffset) > 2000) throw new Error("bad leg");
    // a leg's bins cover prices from its first bin's lower edge to its last bin's upper edge
    const a = tickCurrent + (l.fromOffset - 0.5) * k, b = tickCurrent + (l.toOffset + 0.5) * k;
    let tickLower = Math.max(lo, floorTo(Math.floor(a), tickSpacing));
    let tickUpper = Math.min(hi, Math.ceil(Math.ceil(b) / tickSpacing) * tickSpacing || 0);
    if (tickUpper <= tickLower) tickUpper = Math.min(hi, tickLower + tickSpacing);
    if (tickUpper <= tickLower) tickLower = tickUpper - tickSpacing;
    return { ...l, tickLower, tickUpper };
  });
}

/** How far a tick range reaches from the current tick, as price moves in % (for the page: "-12% to +30%"). */
export function rangePct({ tickLower, tickUpper }, tickCurrent) {
  const pct = (t) => Math.round((1.0001 ** (t - tickCurrent) - 1) * 10_000) / 100;
  return { lowPct: pct(tickLower), highPct: pct(tickUpper) };
}
