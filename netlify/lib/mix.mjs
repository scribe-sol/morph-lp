// What a re-morph does with what the wallet actually holds.
//
// Shared by /api/rebalance (netlify/lib/rebalance.mjs) and the keeper. Pure: no chain access, no I/O.
//
// Sides, in pool order (X/Y), not coin/SOL:
//   Meteora DLMM keeps token X only in bins ABOVE the active bin and token Y only in bins BELOW it
//   (the active bin itself holds both). A leg's xValueShare is the X it takes, yValueShare the Y it takes,
//   and offsets are bins from the shape's centre (normally the active bin; offset 0 = price).
//   Which of X/Y is SOL depends on the pool: rebalance.mjs and functions/rebalance.mjs use
//   coinIsX = (mintX !== wrapped SOL So111…112). Most Morph pools are coin/SOL, so coin = X (sits above
//   price) and SOL = Y (sits below). A pool with SOL as X has it the other way round: SOL above, coin below.
//   This helper only speaks X/Y, so it is right for both; map coin/SOL to X/Y with coinIsX before calling it.
//
// The bug this fixes: a one-sided shape (e.g. a SOL bid wall below price, all xValueShare 0) that got
// bought through on the way down leaves the wallet holding coin. Rebuilding the same one-sided shape only
// fills the SOL legs, so the coin was left stranded in the wallet. legsForHeld mirrors the shape onto the
// empty side so everything held goes back into the pool (coin as a sell wall above price).

export const MAX_LEGS = 8;       // positions per shape (what /api/rebalance accepts)
export const MAX_LEG_BINS = 69;  // bins per position (Meteora allows 70; Morph keeps one spare, like scaleLegs)
export const MAX_OFFSET = 200;   // bins from price, either way

const sum = (legs, k) => legs.reduce((s, l) => s + (Number(l[k]) || 0), 0);
const width = (l) => l.toOffset - l.fromOffset + 1;
const vs = (l) => l.valueShare ?? (l.xValueShare || 0) + (l.yValueShare || 0);

/** Mirror the legs that take `fromSide` ("y" or "x") onto the other side of price, for the other token. */
function mirror(legs, fromSide) {
  const out = [];
  for (const l of legs) {
    const share = fromSide === "y" ? l.yValueShare : l.xValueShare;
    if (!(share > 0)) continue;
    // below price → above (Y legs become X legs), and vice versa; never on price itself, never past ±MAX_OFFSET
    const from = fromSide === "y" ? Math.max(1, -l.toOffset) : Math.max(-MAX_OFFSET, -l.toOffset);
    const to = fromSide === "y" ? Math.min(MAX_OFFSET, -l.fromOffset) : Math.min(-1, -l.fromOffset);
    if (to < from) continue;
    out.push({
      ...l, fromOffset: from, toOffset: to,
      xValueShare: fromSide === "y" ? share : 0,
      yValueShare: fromSide === "y" ? 0 : share,
      valueShare: share,
      mirrored: true,
    });
  }
  return out.sort((a, b) => a.fromOffset - b.fromOffset);
}

/** Re-cut one group of legs into ceil(span / MAX_LEG_BINS) equal chunks; each leg's shares spread evenly over its bins. */
function rechunk(group) {
  if (!group.length) return group;
  const lo = Math.min(...group.map((l) => l.fromOffset)), hi = Math.max(...group.map((l) => l.toOffset));
  const span = hi - lo + 1, parts = Math.ceil(span / MAX_LEG_BINS), step = Math.ceil(span / parts);
  const out = [];
  for (let k = 0, at = lo; k < parts && at <= hi; k++) {
    const end = Math.min(hi, at + step - 1);
    const c = { ...group[0], fromOffset: at, toOffset: end, xValueShare: 0, yValueShare: 0, valueShare: 0 };
    for (const l of group) {
      const ov = Math.min(end, l.toOffset) - Math.max(at, l.fromOffset) + 1;
      if (ov <= 0) continue;
      const f = ov / width(l);
      c.xValueShare += (l.xValueShare || 0) * f;
      c.yValueShare += (l.yValueShare || 0) * f;
      c.valueShare += vs(l) * f;
    }
    out.push(c);
    at = end + 1;
  }
  return out;
}

/** Merge neighbours inside each group (never across groups) until there are at most MAX_LEGS legs in all. */
function fit(groups) {
  const count = () => groups.reduce((s, g) => s + g.length, 0);
  // a leg wider than one position (the API allows 70 bins) is re-cut first
  groups = groups.map((g) => (g.some((l) => width(l) > MAX_LEG_BINS) ? rechunk(g) : g));
  while (count() > MAX_LEGS) {
    let best = null;
    groups.forEach((g, gi) => {
      for (let i = 0; i + 1 < g.length; i++) {
        const span = g[i + 1].toOffset - g[i].fromOffset + 1;
        if (span <= MAX_LEG_BINS && (!best || span < best.span)) best = { gi, i, span };
      }
    });
    if (best) {
      const g = groups[best.gi], a = g[best.i], b = g[best.i + 1];
      g.splice(best.i, 2, {
        ...a, fromOffset: a.fromOffset, toOffset: b.toOffset,
        xValueShare: (a.xValueShare || 0) + (b.xValueShare || 0),
        yValueShare: (a.yValueShare || 0) + (b.yValueShare || 0),
        valueShare: vs(a) + vs(b),
      });
      continue;
    }
    // no neighbours fit in one position: re-cut the busiest group that a re-cut actually shortens
    const gi = groups.map((g, i) => ({ i, saves: g.length - rechunk(g).length })).filter((x) => x.saves > 0).sort((a, b) => b.saves - a.saves)[0]?.i;
    if (gi == null) return null;
    groups[gi] = rechunk(groups[gi]);
  }
  return groups.flat().sort((a, b) => a.fromOffset - b.fromOffset);
}

/**
 * legsForHeld(legs, hasX, hasY) → legs that give everything held somewhere to go.
 *
 * legs: the shape's segments as /api/rebalance and the keeper use them
 *       [{ fromOffset, toOffset, xValueShare, yValueShare, valueShare?, ... }] (offsets in bins from price).
 * hasX / hasY: the wallet (after the withdraw) holds enough token X / token Y to be worth placing.
 *
 * If X is held but no leg takes X (all xValueShare 0), the legs that take Y (below price) are mirrored to
 * above price for X; and vice versa for Y. Mirrored legs carry `mirrored: true`. The result has at most
 * 8 legs, each at most 69 bins wide, every mirrored offset within ±200 (neighbours are merged, or a side
 * re-cut into equal chunks, to fit). The original legs are passed through as given unless merging needs them.
 * Returns the input array itself (unchanged) when both held sides are already covered, when nothing is held,
 * when there is nothing to mirror, or (never expected for valid input) when the result could not be fitted.
 */
export function legsForHeld(legs, hasX, hasY) {
  if (!Array.isArray(legs) || !legs.length) return legs;
  const needX = !!hasX && !(sum(legs, "xValueShare") > 0);
  const needY = !!hasY && !(sum(legs, "yValueShare") > 0);
  if (!needX && !needY) return legs;
  // only one side can be missing while the other has legs to mirror; if both are missing there's nothing to copy
  const added = needX ? mirror(legs, "y") : mirror(legs, "x");
  if (!added.length) return legs;
  const original = legs.map((l) => ({ ...l })).sort((a, b) => a.fromOffset - b.fromOffset);
  return fit([original, added]) ?? legs;
}
