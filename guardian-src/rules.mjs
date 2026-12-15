// Morph Guardian rules: when to pull a position's liquidity back to its owner's wallet.
// Pure functions, unit-tested in test/guardian.test.mjs.

const SOL = "So11111111111111111111111111111111111111112";
const STABLES = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);

/** Which side of a pool is the coin (the thing that can dump) and which is SOL / a stablecoin. */
export function sides(mintX, mintY) {
  const quoteY = mintY === SOL || STABLES.has(mintY);
  const quoteX = mintX === SOL || STABLES.has(mintX);
  if (quoteX && !quoteY) return { coinIsX: false, quoteMint: mintX };
  return { coinIsX: true, quoteMint: mintY }; // the usual case: coin / SOL
}

/** Keep the last `keepMin` minutes of [time, activeBinId] samples. */
export function addSample(list, t, id, keepMin = 70) {
  const out = (list || []).filter((s) => t - s[0] <= keepMin * 60_000);
  out.push([t, id]);
  return out;
}

/**
 * How far the coin's price has fallen from its highest point within the last `windowMin` minutes, in percent.
 * The pool's price is (1 + binStep/10000)^activeId of Y per X, so for coin/SOL a dump moves the active bin down;
 * for SOL/coin it moves it up. Samples before `since` are ignored: after a pull (or when the guardian first sees a
 * position) its history starts fresh, so an old fall never fires on liquidity that was added later.
 */
export function dropPct(samples, now, windowMin, binStep, coinIsX, since = 0) {
  const w = (samples || []).filter((s) => now - s[0] <= windowMin * 60_000 && s[0] >= since);
  if (w.length < 2) return { drop: 0, minutes: 0 };
  const cur = w[w.length - 1][1];
  let peak = w[0], best = -Infinity;
  for (const s of w) { const v = coinIsX ? s[1] : -s[1]; if (v > best) { best = v; peak = s; } }
  const bins = coinIsX ? peak[1] - cur : cur - peak[1];
  if (bins <= 0) return { drop: 0, minutes: 0 };
  const drop = (1 - Math.pow(1 + binStep / 10000, -bins)) * 100;
  return { drop: Math.round(drop * 100) / 100, minutes: Math.max(0, Math.round((w[w.length - 1][0] - peak[0]) / 60_000)) };
}

/**
 * Decide for one position. A pull needs the drop to pass the owner's threshold on two checks in a row (so one wick
 * or a single bad read never triggers it) and the position must still hold a meaningful amount of SOL / stablecoin:
 * once it has all been turned into the coin, pulling it out changes nothing.
 */
export function decide({ drop, rule, quoteAmount, minQuote, streak }) {
  if (!(drop >= rule.drop)) return { pull: false, streak: 0 };
  const s = (streak || 0) + 1;
  if (s < 2) return { pull: false, streak: s };
  if (!(quoteAmount >= minQuote)) return { pull: false, streak: s, reason: "nothing left to protect" };
  return { pull: true, streak: 0 };
}

