// "Will this LP deposit likely earn more in fees than it costs to run?" A pure function, no dependencies, never throws.
// Used by /api/discover (the 1 SOL estimate on each card) and imported by /app and /run. Unit-tested in test/profit.test.mjs.
//
// The model, kept deliberately simple:
//   your share of the pool's fees ≈ deposit / (pool liquidity + deposit)
//   fees/day                      ≈ pool fees in the last 24h × your share
//   cost/day                      = re-morphs per day × transaction cost per re-morph (network + priority fees)
//   one-time cost                 = opening + closing transactions (2 × the cost of one re-morph)
// Position rent (~0.06 SOL) is paid when positions open and comes back when they close, so it is not a cost here.
// Impermanent loss is NOT in the numbers: this only says whether fees beat running costs, never that the deposit makes money.
//
// All amounts are SOL. fees24hSol is what LPs earned in the pool over 24h; if it's missing, volume × base fee is used
// as a lower bound (the variable fee is left out). binStep / baseFeePct only add context to the reasons.

const num = (x) => { const n = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN; return Number.isFinite(n) ? n : null; };
const r9 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e9) / 1e9);
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
/** A plain number for a sentence: never scientific notation, a sensible number of digits. */
export function plainSol(v) {
  if (v == null || !Number.isFinite(v)) return "?";
  if (v === 0) return "0";
  const a = Math.abs(v);
  if (a >= 100) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (a >= 1) return v.toLocaleString("en-US", { maximumFractionDigits: 3 });
  // keep 3 significant digits after the leading zeros: 0.000123, never 1.23e-4
  const d = Math.min(12, 2 - Math.floor(Math.log10(a)));
  return v.toFixed(d).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

// What a keeper re-morph really costs in network + priority fees (keeper-src/remorph.mjs COSTS.defaultRemorphSol).
// Discover, /app and /run all pass this, so the same pool gets the same verdict on every page.
export const KEEPER_REMORPH_SOL = 0.003;

export const IL_LINE = "Fees aren't profit on their own: if the price moves, LP can lose money to the price change (impermanent loss), and that loss can be bigger than the fees.";
export const SHARE_LINE = "This is an estimate. It assumes your liquidity sits in range like the rest of the pool and earns the same share; a concentrated Morph shape can earn more or less than this.";

/**
 * @returns {{ feesPerDaySol:number|null, costPerDaySol:number|null, netPerDaySol:number|null, feeAprPct:number|null,
 *   breakEvenDays:number|null, verdict:"good"|"thin"|"poor"|"unknown", reasons:string[], sharePct?:number|null,
 *   oneTimeCostSol?:number|null, netOverDaysSol?:number|null, days?:number }}
 */
export function estimateProfit({
  fees24hSol, volume24hSol, tvlSol, depositSol, binStep, baseFeePct,
  remorphsPerDay = 4, remorphCostSol = 0.0005, rentSol = 0.06, days = 7,
} = {}) {
  const dep = num(depositSol), tvl = num(tvlSol), vol = num(volume24hSol), base = num(baseFeePct), step = num(binStep);
  const perDay = Math.max(0, num(remorphsPerDay) ?? 4), txCost = Math.max(0, num(remorphCostSol) ?? 0.0005);
  const rent = Math.max(0, num(rentSol) ?? 0.06), D = Math.max(1, Math.round(num(days) ?? 7));
  let fees = num(fees24hSol);
  const reasons = [];
  const unknown = (why) => ({
    feesPerDaySol: null, costPerDaySol: r9(perDay * txCost), netPerDaySol: null, feeAprPct: null, breakEvenDays: null,
    verdict: "unknown", reasons: [why, IL_LINE], sharePct: null, oneTimeCostSol: r9(2 * txCost), netOverDaysSol: null, days: D,
  });
  if (!(dep > 0)) return unknown("Type an amount above 0 to see an estimate.");
  if (!(tvl > 0)) return unknown("We couldn't read how much liquidity this pool has, so there's no estimate.");
  let feesFromVolume = false;
  if (fees == null || fees < 0) {
    if (vol != null && vol >= 0 && base != null && base >= 0) { fees = vol * (base / 100); feesFromVolume = true; }
    else return unknown("We couldn't read this pool's fees for the last 24 hours, so there's no estimate.");
  }

  const share = dep / (tvl + dep);
  const feesPerDay = fees * share;
  const costPerDay = perDay * txCost;
  const oneTime = 2 * txCost; // open + close
  const net = feesPerDay - costPerDay;
  const apr = (feesPerDay / dep) * 365 * 100;
  const breakEven = net > 0 ? oneTime / net : null;
  const netOverDays = net * D - oneTime;

  let verdict;
  if (fees === 0 || net <= 0) verdict = "poor";
  else if (netOverDays <= 0 || (costPerDay > 0 && feesPerDay < 3 * costPerDay) || breakEven > 2) verdict = "thin";
  else verdict = "good";

  // the plain-English reasons, most useful first
  if (verdict === "poor") {
    reasons.push(fees === 0
      ? "This pool earned no fees in the last 24 hours."
      : `Fees (~${plainSol(feesPerDay)} SOL/day) wouldn't cover the running cost (~${plainSol(costPerDay)} SOL/day for ${perDay} re-morphs).`);
  } else if (verdict === "thin") {
    reasons.push(`Fees (~${plainSol(feesPerDay)} SOL/day) only just beat the running cost (~${plainSol(costPerDay)} SOL/day). Fewer re-morphs or a busier pool would help.`);
  } else {
    reasons.push(`Fees (~${plainSol(feesPerDay)} SOL/day) are well above the running cost (~${plainSol(costPerDay)} SOL/day for ${perDay} re-morphs).`);
  }
  if (net > 0) reasons.push(`Over ${D} days that's about ${plainSol(netOverDays)} SOL after transaction costs, if the pool stays this busy. Fees usually drop when trading cools down.`);
  reasons.push(`Your ${plainSol(dep)} SOL would be about ${r2(share * 100) < 0.01 ? "less than 0.01" : r2(share * 100)}% of this pool's ${plainSol(tvl)} SOL of liquidity.`);
  if (share > 0.2) reasons.push("Your deposit would be a big part of this pool, so it shares the same fees with more liquidity: the estimate already counts that.");
  if (feesFromVolume) reasons.push("Meteora's 24h fee number wasn't available, so this uses volume × the base fee, which leaves out the extra fee charged when the price is jumpy.");
  if (base != null || step != null) reasons.push(`The pool charges ${base != null ? `${r2(base)}%` : "a fee"} per trade${step != null ? ` (bin step ${step})` : ""}.`);
  reasons.push(`About ${plainSol(rent)} SOL goes to rent when positions open. It comes back when they close, so it isn't counted as a cost.`);
  reasons.push(SHARE_LINE);
  reasons.push(IL_LINE);

  return {
    feesPerDaySol: r9(feesPerDay), costPerDaySol: r9(costPerDay), netPerDaySol: r9(net), feeAprPct: r2(apr),
    breakEvenDays: breakEven == null ? null : r2(breakEven), verdict, reasons,
    sharePct: r2(share * 100), oneTimeCostSol: r9(oneTime), netOverDaysSol: r9(netOverDays), days: D,
  };
}
