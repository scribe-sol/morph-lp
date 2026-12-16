// Pool economics: "will this pool pay an LP of size X, what position type fits, and how wide?"
// Pure function, no dependencies, shared by the site (site/app.ts) and the keeper (keeper-src). Never throws.
// Unit-tested in test/economics.test.mjs.
//
// The model, in short:
//   pool fees/day   = vol24 * fee%
//   your share      = your effective liquidity / (depth trades cross + your effective liquidity) * time in range
//                     depth = activeDepthUsd if known, else poolLiqUsd. "Effective" = your liquidity scaled by how much
//                     more concentrated your shape is than the depth it is compared against (capped).
//   IL/day (rough)  = full-range IL (sigma_day^2 / 8) * concentration leverage
//   net/day         = your fees %/day - IL %/day
// Note: your fees as % of your position = pool fees / (depth + you), so it can never beat the pool's fee density
// (pool fees / depth). A bigger position never raises the %; it only shares the same fees with itself.

export const FLOOR_DAY_PCT = 0.5;   // below this projected net fee yield per day (% of position) → warn "won't pay"
export const NOFEE_DAY_PCT = 0.05;  // below this → "this isn't a fee opportunity" (hard gate)

const POOL_SPREAD_BINS = 69;   // assumed spread of the pool's liquidity when only poolLiqUsd is known (a standard DLMM shape)
const ACTIVE_DEPTH_BINS = 10;  // "a few bins of price": what activeDepthUsd is assumed to cover
const MAX_CONC = 4;            // most extra share a narrow shape is credited with, when time in range can be estimated
const MAX_CONC_BLIND = 2;      // ... and when it can't (no volatility or bin step)
const MIN_CONC = 0.1;          // a shape much wider than the active depth still has a little liquidity at price
const MAX_SHARE = 0.95;
const MAX_LEVERAGE = 50;       // cap on the IL multiplier for concentration
const REF_FEE_DENSITY = 0.01;  // 1% of pool liquidity paid in fees per day: neutral for widthFactor

const num = (x) => { const n = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN; return Number.isFinite(n) ? n : null; };
const pos = (x) => { const n = num(x); return n != null && n > 0 ? n : null; }; // sizes: missing, 0 or negative → unknown
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 10000) / 10000;
// plain numbers only (toFixed never uses scientific notation below 1e21)
const fix2 = (x) => { const s = (Math.round(x * 100) / 100).toFixed(2); return s === "-0.00" ? "0.00" : s; };
const usd = (x) => { const [i, d] = fix2(Math.abs(x)).split("."); return `${x < 0 && fix2(Math.abs(x)) !== "0.00" ? "-" : ""}$${i.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${d}`; };
const pct = (x) => `${fix2(x)}%`;
const sol = (x) => x.toFixed(4).replace(/\.?0+$/, "");
const xs = (x) => `${fix2(x)}x`;

export function poolEconomics(input) {
  try { return compute(input && typeof input === "object" ? input : {}); }
  catch (e) {
    return { poolFeesDayUsd: null, yourLiqUsd: null, yourShare: null, yourFeesDayUsd: null, yourFeesDayPct: null, ilDayPct: null, netDayPct: null,
      regime: "unknown", verdict: "thin", positionType: "default", widthFactor: 1, turnover: null, concentration: null, inRangeFrac: null,
      reasons: ["Couldn't read the pool data, so there's no estimate yet."] };
  }
}

function compute(i) {
  const vol24 = pos(i.vol24Usd), liq = pos(i.poolLiqUsd), fee = pos(i.feePct);
  const solIn = pos(i.solIn), solUsd = pos(i.solUsd);
  const hv = pos(i.hourlyVolPct);
  const ch24 = num(i.change24Pct), ch6 = num(i.change6Pct); // a 0% move is real data
  const active = pos(i.activeDepthUsd), width = pos(i.widthBins), binStep = pos(i.binStepBps);
  const reasons = [];

  const missing = [];
  if (vol24 == null) missing.push("24h volume");
  if (liq == null) missing.push("pool liquidity");
  if (fee == null) missing.push("pool fee");
  if (solIn == null || solUsd == null) missing.push(solIn == null ? "your SOL amount" : "the SOL price");
  if (missing.length) reasons.push(`Missing ${missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing[missing.length - 1]}` : missing[0]}, so part of the estimate is unknown.`);

  const turnover = vol24 != null && liq != null ? vol24 / liq : null;
  const poolFeesDayUsd = vol24 != null && fee != null ? vol24 * fee / 100 : null;
  const yourLiqUsd = solIn != null && solUsd != null ? solIn * solUsd : null;
  const sigmaDayPct = hv != null ? hv * Math.sqrt(24) : null;

  if (poolFeesDayUsd != null) reasons.push(`The pool makes about ${usd(poolFeesDayUsd)}/day in fees (${pct(fee)} fee on ${usd(vol24)} of volume).`);

  // --- your share of the fees
  const depth = active ?? liq;
  const depthLabel = active != null ? "the liquidity near price" : "the pool's liquidity";
  let concentration = null, inRangeFrac = null, yourShare = null;
  if (depth != null && yourLiqUsd != null) {
    concentration = 1;
    if (width != null) {
      const refBins = active != null ? ACTIVE_DEPTH_BINS : POOL_SPREAD_BINS;
      const halfWidthPct = binStep != null ? width / 2 * binStep / 100 : null;
      if (halfWidthPct != null && sigmaDayPct != null) inRangeFrac = clamp(halfWidthPct / sigmaDayPct, 0, 1);
      const cap = inRangeFrac != null ? MAX_CONC : MAX_CONC_BLIND;
      const raw = refBins / width;
      concentration = clamp(raw, MIN_CONC, cap);
      if (raw > 1) {
        reasons.push(`Your ${Math.round(width)}-bin shape is narrower than ${depthLabel} (about ${refBins} bins), so it takes a bigger cut of each trade inside it: counted as ${xs(concentration)}${raw > cap ? ` (capped at ${xs(cap)}${inRangeFrac == null ? " because time in range can't be estimated without volatility and bin step" : ""})` : ""}.`);
      } else if (raw < 1 && active != null) {
        reasons.push(`Your ${Math.round(width)}-bin shape is wider than the ${ACTIVE_DEPTH_BINS} bins around price, so only about ${pct(concentration * 100)} of it is where trades happen.`);
      }
      if (inRangeFrac != null && inRangeFrac < 1) reasons.push(`Price moves about ${pct(sigmaDayPct)} a day against a range of +/-${pct(halfWidthPct)}, so it's in range roughly ${pct(inRangeFrac * 100)} of the time; fees only come in while it is.`);
    }
    const eff = yourLiqUsd * concentration;
    yourShare = clamp(eff / (depth + eff) * (inRangeFrac ?? 1), 0, MAX_SHARE);
  }

  const yourFeesDayUsd = poolFeesDayUsd != null && yourShare != null ? poolFeesDayUsd * yourShare : null;
  const yourFeesDayPct = yourFeesDayUsd != null ? yourFeesDayUsd / yourLiqUsd * 100 : null;
  if (yourFeesDayUsd != null) {
    reasons.push(`Your ${sol(solIn)} SOL (${usd(yourLiqUsd)}) would earn about ${pct(yourShare * 100)} of the fees against ${depthLabel} (${usd(depth)}): about ${usd(yourFeesDayUsd)}/day, ${pct(yourFeesDayPct)} of your position.`);
  }

  // --- impermanent loss (rough)
  let ilDayPct = null;
  if (sigmaDayPct != null) {
    const s = sigmaDayPct / 100;
    let lev = Math.max(1, concentration ?? 1), how = "";
    if (width != null && binStep != null) {
      const r = Math.pow(1 + binStep / 10000, width / 2); // range is [p/r, p*r]
      lev = r > 1 ? r / (r - 1) : MAX_LEVERAGE;           // concentrated-liquidity leverage vs full range
      how = ` for a ${Math.round(width)}-bin shape`;
    }
    lev = clamp(lev, 1, MAX_LEVERAGE);
    // inside the range IL grows like lev * move^2 / 8; once price leaves it the position is all one side and loses
    // about half the move vs holding, so a day's expected loss is bounded by E|move| / 2 = sigma * sqrt(2/pi) / 2.
    ilDayPct = Math.min(s * s / 8 * lev, s * Math.sqrt(2 / Math.PI) / 2) * 100;
    reasons.push(`Price moves about ${pct(hv)} an hour, so expect roughly ${pct(ilDayPct)}/day of impermanent loss${how}${width == null || binStep == null ? " (a full-range figure; a tighter shape loses more)" : ""}.`);
  } else {
    reasons.push("No volatility data, so impermanent loss isn't counted.");
  }
  const netDayPct = yourFeesDayPct != null ? yourFeesDayPct - (ilDayPct ?? 0) : null;

  // --- regime
  let regime = "unknown";
  if (vol24 != null && liq != null && (turnover < 0.05 || vol24 < 500)) regime = "dead";
  else if ((ch6 != null && ch6 <= -25) || (ch24 != null && ch24 <= -50)) regime = "dump";
  else if (ch24 != null && ch24 >= 25 && ch6 != null && ch6 > 0) regime = "trend-up";
  else if (ch24 != null && ch24 <= -15) regime = "trend-down";
  else if (ch24 != null && turnover != null && turnover >= 0.5) regime = "chop";
  // little trading, but this position would be a big share of it: the estimate says it still pays, so not "dead"
  if (regime === "dead" && netDayPct != null && netDayPct >= FLOOR_DAY_PCT) regime = "quiet";
  const tv = turnover != null ? `a day's volume is ${xs(turnover)} its liquidity` : "";
  reasons.push({
    dead: `Dead pool (${vol24 != null && vol24 < 500 ? `only ${usd(vol24 ?? 0)} traded in 24h` : tv}): not worth providing liquidity.`,
    quiet: `Quiet pool (${vol24 != null && vol24 < 500 ? `only ${usd(vol24 ?? 0)} traded in 24h` : tv}), but a position this size takes a big share of what trading there is.`,
    dump: `Dumping (${ch6 != null && ch6 <= -25 ? `${pct(ch6)} in 6h` : `${pct(ch24)} in 24h`}): liquidity here mostly buys the falling token.`,
    "trend-up": `Trending up (${pct(ch24)} in 24h, ${pct(ch6)} in 6h).`,
    "trend-down": `Trending down (${pct(ch24)} in 24h).`,
    chop: `Choppy and busy (${pct(ch24)} in 24h, ${tv}): good conditions for fees.`,
    unknown: ch24 == null ? "No recent price change data, so the market regime is unknown." : `No clear regime (${pct(ch24)} in 24h${turnover != null ? `, ${tv}` : ""}).`,
  }[regime]);

  // --- verdict
  let verdict;
  if (regime === "dead") verdict = "no-fees";
  else if (netDayPct == null) verdict = "thin";
  else verdict = netDayPct < NOFEE_DAY_PCT ? "no-fees" : netDayPct < FLOOR_DAY_PCT ? "thin" : "pays";
  if (netDayPct != null) {
    const net = `Net of IL that's about ${pct(netDayPct)}/day`;
    if (verdict === "pays") reasons.push(`${net}, above the ${pct(FLOOR_DAY_PCT)}/day floor.`);
    else if (verdict === "thin") reasons.push(`${net}, below the ${pct(FLOOR_DAY_PCT)}/day floor: this pool won't pay a position this size well.`);
    else if (regime !== "dead") reasons.push(`${net}, under ${pct(NOFEE_DAY_PCT)}/day: this isn't a fee opportunity.`);
    if (verdict !== "pays" && poolFeesDayUsd != null && depth != null) {
      const best = poolFeesDayUsd / depth * (concentration ?? 1) * (inRangeFrac ?? 1) * 100;
      reasons.push(`Even a tiny position earns at most about ${pct(best)}/day here${width != null ? " with this shape" : ""} (pool fees / ${active != null ? "depth near price" : "liquidity"}); adding more SOL lowers the %, it doesn't raise it.`);
    }
  }

  // --- position type
  let positionType = "default";
  if (regime === "dump" || regime === "dead") positionType = "sit-out";
  else if (regime === "trend-up" && turnover != null && turnover < 1 && hv != null && hv > 5) positionType = "sol-bid-ask";
  else if (regime === "chop" && turnover != null && turnover >= 1) positionType = "two-sided-narrow";
  reasons.push({
    "sit-out": "Suggested: sit out for now.",
    "sol-bid-ask": "Suggested: SOL-only bid-ask below price, so you buy dips instead of the top; thin volume and wild swings make a two-sided shape sell into the pump.",
    "two-sided-narrow": "Suggested: a narrow two-sided shape around price, to catch the back-and-forth.",
    default: "Suggested: the default shape.",
  }[positionType]);

  // --- width
  let widthFactor = 1;
  if (liq != null && turnover != null) {
    if (liq < 20_000 && turnover < 1) { widthFactor *= 0.7; reasons.push(`Thin, quiet pool (${usd(liq)}): concentrate SOL near price for a bigger share of each trade.`); }
    else if (liq > 200_000 && turnover >= 1) { widthFactor *= 1.4; reasons.push(`Deep, busy pool (${usd(liq)}): widen so you aren't the whole side of the book.`); }
  }
  if (poolFeesDayUsd != null && liq != null) {
    const density = poolFeesDayUsd / liq;
    widthFactor *= clamp(Math.pow(density / REF_FEE_DENSITY, 0.25), 0.8, 1.25);
  }
  widthFactor = r2(clamp(widthFactor, 0.5, 2));
  if (widthFactor !== 1) reasons.push(`Width: ${xs(widthFactor)} the usual shape.`);

  return {
    poolFeesDayUsd: rnd(poolFeesDayUsd), yourLiqUsd: rnd(yourLiqUsd), yourShare: yourShare == null ? null : Math.round(yourShare * 1e6) / 1e6,
    yourFeesDayUsd: rnd(yourFeesDayUsd), yourFeesDayPct: rnd(yourFeesDayPct), ilDayPct: rnd(ilDayPct), netDayPct: rnd(netDayPct),
    regime, verdict, positionType, widthFactor,
    // extras, for display/debugging
    turnover: rnd(turnover), concentration: concentration == null ? null : r4(concentration), inRangeFrac: inRangeFrac == null ? null : r4(inRangeFrac),
    reasons,
  };
}
const rnd = (x) => (x == null ? null : Math.round(x * 1e6) / 1e6);
