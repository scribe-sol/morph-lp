// Evolution 2 in the live keeper: the risk genes of src/core/policy.ts, applied to the market regime the keeper reads.
//
// Two modes (settings "policy": { mode, genes, source, allowExit }):
//   "coin" (default; a dev's own pool): the liquidity always stays in the pool and the keeper never sells coin. The
//          market only changes the shape's width (wider in a pump), how often price re-morphs it (less often in a pump),
//          and whether coin top-ups from the wallet pause (in a dump or a dead market).
//   "lp":  the same, plus the coin share the genes want (trend tilt, coin caps, de-risking in a dump) and whether they
//          want to exit. The keeper can't swap, so the coin share is a report (it is only sent to /api/rebalance when
//          settings set coinTarget themselves). Exits are report-only: the keeper never withdraws on its own, even
//          with allowExit: true (it says in the log and the report that the genes would exit).
// Without genes every rule is the safe default: no coin (coinCap 0), never exit, no tilt, 1.5× wider and half as many
// price re-morphs in a pump, stay in a dead market.
// Trend up: with an explicit "policy" block in settings the shape also runs pumpWidth wider in a "trend up" market (a
// steady climb re-centres a narrow shape over and over, each time selling coin low). Re-morph frequency is unchanged
// there. Keepers with only a deposit mix and no policy block don't get it (they run exactly as before); turn it off
// with policy.trendWidth: false. There is no dump-width gene, so "trend down" keeps the normal width.
//
// Pure: no I/O. Unit-tested in test/keeper-policy.test.mjs.

const c01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const num = (v, d, lo, hi) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
const r3 = (x) => Math.round(x * 1000) / 1000;

export const SAFE_GENES = { coinCap: 0, exitDrawdown: 0, trendTilt: 0, pumpWidth: 1.5, pumpSlow: 0.5, pumpCoinCap: 0, deriskSpeed: 4, quietMove: "stay", exitTo: "sol" };
const RISK_ORDER = ["exitDrawdown", "reenterCooldown", "reenterCalm", "coinCap", "trendTilt", "deriskSpeed", "pumpWidth", "pumpSlow", "pumpCoinCap", "quietMove", "exitTo"];
const SHAPE_GENES = 15; // src/core/genome.ts GENE_COUNT

/** Raw risk genes in [0,1] (11 numbers, or the full 26-gene Evolution 2 genome) → values, as decodePolicy does. */
export function decodeRisk(raw) {
  const r = raw.length > RISK_ORDER.length ? raw.slice(raw.length - RISK_ORDER.length) : raw;
  if (r.length !== RISK_ORDER.length || !r.every((x) => Number.isFinite(Number(x)))) return null;
  const g = r.map((x) => c01(Number(x)));
  const ex = g[0] * 0.8;
  return { exitDrawdown: ex < 0.04 ? 0 : ex, coinCap: g[3], trendTilt: -1 + 2 * g[4], deriskSpeed: 1 + Math.round(9 * g[5]), pumpWidth: 1 + 2 * g[6],
    pumpSlow: 0.9 * g[7], pumpCoinCap: g[8], quietMove: g[9] < 1 / 3 ? "stay" : g[9] < 2 / 3 ? "sol" : "out", exitTo: g[10] < 0.5 ? "sol" : "half" };
}

/** Genes as settings give them: decoded values ({ coinCap: 0.4, pumpWidth: 2, ... }) or raw genes (array). Clamped. */
export function readGenes(genes) {
  let g = genes;
  if (Array.isArray(g)) g = (g.length === RISK_ORDER.length || g.length === SHAPE_GENES + RISK_ORDER.length) ? decodeRisk(g) : null;
  if (!g || typeof g !== "object") return { ...SAFE_GENES };
  const qm = ["stay", "sol", "out"].includes(g.quietMove) ? g.quietMove : SAFE_GENES.quietMove;
  return {
    coinCap: num(g.coinCap, SAFE_GENES.coinCap, 0, 1),
    exitDrawdown: (() => { const x = num(g.exitDrawdown, 0, 0, 0.8); return x < 0.04 ? 0 : x; })(),
    trendTilt: num(g.trendTilt, SAFE_GENES.trendTilt, -1, 1),
    pumpWidth: num(g.pumpWidth, SAFE_GENES.pumpWidth, 1, 3),
    pumpSlow: num(g.pumpSlow, SAFE_GENES.pumpSlow, 0, 0.9),
    pumpCoinCap: num(g.pumpCoinCap, g.coinCap != null ? num(g.coinCap, 0, 0, 1) : SAFE_GENES.pumpCoinCap, 0, 1),
    deriskSpeed: Math.round(num(g.deriskSpeed, SAFE_GENES.deriskSpeed, 1, 10)),
    quietMove: qm,
    exitTo: g.exitTo === "half" ? "half" : "sol",
  };
}

/**
 * Options from settings. on: the policy acts only for keepers set up with a deposit mix (settings "mix") or an explicit
 * "policy" block; older keepers without either behave exactly as before. coinCap: min(settings coinCap (default 0), gene).
 */
export function policyOpts(cfg) {
  const p = cfg?.policy && typeof cfg.policy === "object" ? cfg.policy : null;
  const mode = p?.mode === "lp" ? "lp" : "coin";
  const genes = readGenes(p?.genes);
  const mix = ["sol", "token", "both"].includes(cfg?.mix) ? cfg.mix : null;
  const userCap = num(cfg?.coinCap, 0, 0, 1);
  const coinCap = Math.min(userCap, genes.coinCap);
  return {
    on: (mix != null || p != null) && p?.enabled !== false,
    // pumpWidth in a "trend up" market too: only with an explicit policy block (mix-only keepers are unchanged)
    trendWidth: p != null && p.trendWidth !== false,
    mode, genes: { ...genes, coinCap, pumpCoinCap: Math.min(genes.pumpCoinCap, coinCap) },
    mix, allowExit: mode === "lp" && p?.allowExit === true,
    source: typeof p?.source === "string" ? p.source.slice(0, 80) : p?.genes ? "settings" : "safe defaults",
  };
}

/** The keeper's regime names (keeper-src/regime.mjs) → policy.ts names. */
export function policyRegime(name) {
  return { pump: "pump", dump: "dump", "trend up": "trendUp", "trend down": "trendDown", chop: "chop", quiet: "quiet" }[name] || null;
}

export function initPolicy(st) {
  const s = st && typeof st === "object" ? st : {};
  return { peak: Number(s.peak) > 0 ? Number(s.peak) : null, deriskLeft: Number(s.deriskLeft) || 0, inDump: !!s.inDump, last: s.last || null, exitSaidAt: s.exitSaidAt || null };
}

/**
 * One step, after the regime tick. args: { regime (keeper name or object with .name/.last), mix, coinShare (coin's share
 * of the position's value now, 0–1), price, econ ({ solOnly, sitOut } or null) }, o = policyOpts(cfg).
 * Returns { st, coinTarget (null = no target), widthMult, triggerMult, pauseTopUps, exit, exitWanted, exitWhy, why }.
 */
export function policyStep(state, args = {}, o = policyOpts({})) {
  const st = initPolicy(state);
  const g = o.genes;
  const regName = typeof args.regime === "string" ? args.regime : args.regime?.name;
  const reg = policyRegime(regName);
  const movePct = Number(typeof args.regime === "object" ? args.regime?.last?.movePct : args.movePct);
  const price = Number(args.price) || 0;
  const mix = ["sol", "token", "both"].includes(args.mix) ? args.mix : o.mix;
  const why = [];
  const out = { widthMult: 1, triggerMult: 1, pauseTopUps: false, coinTarget: null, exit: false, exitWanted: false, exitWhy: null };
  if (!o.on) return { st, ...out, why: [] };

  // width and re-morph frequency (both modes): a pump runs wider and re-morphs less
  if (reg === "pump") {
    out.widthMult = r3(g.pumpWidth);
    out.triggerMult = r3(1 / (1 - g.pumpSlow));
    if (out.widthMult !== 1) why.push(`pump: shape ${out.widthMult}× wider`);
    if (out.triggerMult !== 1) why.push(`pump: price re-morphs ${Math.round(g.pumpSlow * 100)}% less often`);
  } else if (reg === "trendUp" && o.trendWidth) {
    // a steady climb: the same width as a pump (re-morph frequency unchanged)
    out.widthMult = r3(g.pumpWidth);
    if (out.widthMult !== 1) why.push(`trend up: shape ${out.widthMult}× wider`);
  }
  // coin top-ups from the wallet pause in a dump or a dead market (both modes), and while economics says SOL only / sit out
  if (reg === "dump" || reg === "quiet") { out.pauseTopUps = true; why.push(`${regName}: coin top-ups paused`); }
  if (args.econ?.solOnly || args.econ?.sitOut) out.pauseTopUps = true;

  // de-risk bookkeeping: a dump starts a countdown of deriskSpeed re-morphs (policy.ts), cleared when it ends
  if (reg === "dump" && !st.inDump) { st.inDump = true; st.deriskLeft = g.deriskSpeed; }
  else if (reg && reg !== "dump" && st.inDump) { st.inDump = false; st.deriskLeft = 0; }
  if (price > 0) st.peak = Math.max(st.peak || 0, price);

  if (o.mode === "lp") {
    // the coin share it wants (report-only: the keeper can't swap). User mix first: SOL only = 0, Tokens = keep what's held.
    if (mix === "sol") out.coinTarget = 0;
    else if (mix === "token") out.coinTarget = null;
    else {
      const nat = Number.isFinite(Number(args.coinShare)) ? c01(Number(args.coinShare)) : 0.5;
      const mom = Number.isFinite(movePct) ? Math.max(-1, Math.min(1, Math.log(1 + movePct / 100) / 0.15)) : 0;
      let f = nat * (1 + g.trendTilt * mom);
      let cap = g.coinCap;
      if (reg === "pump") cap = Math.min(cap, g.pumpCoinCap);
      if (reg === "quiet" && g.quietMove === "sol") cap = 0;
      if (args.econ?.solOnly || args.econ?.sitOut) cap = 0;
      if (st.deriskLeft > 0) cap = Math.min(cap, nat * (1 - 1 / st.deriskLeft));
      out.coinTarget = r3(Math.max(0, Math.min(1, Math.min(f, cap))));
    }
    // exits: report-only unless allowExit, and even then the keeper doesn't withdraw by itself
    const dd = st.peak > 0 && price > 0 ? 1 - price / st.peak : 0;
    if (g.exitDrawdown > 0 && dd >= g.exitDrawdown) { out.exitWanted = true; out.exitWhy = `price is ${Math.round(dd * 100)}% below its peak (genes exit at ${Math.round(g.exitDrawdown * 100)}%)`; }
    else if (reg === "quiet" && g.quietMove === "out") { out.exitWanted = true; out.exitWhy = "dead market (genes sit out)"; }
    out.exit = out.exitWanted && o.allowExit;
  }
  st.last = { at: Date.now(), regime: regName || null, coinTarget: out.coinTarget, widthMult: out.widthMult, triggerMult: out.triggerMult, pauseTopUps: out.pauseTopUps, exitWanted: out.exitWanted, exitWhy: out.exitWhy };
  return { st, ...out, why };
}

/** A re-morph went through: one step of a dump's de-risk countdown is used. */
export function policyRemorphed(state) {
  const st = initPolicy(state);
  if (st.deriskLeft > 0) st.deriskLeft--;
  return st;
}

/** report.policy: { mode, regime, coinTarget, widthMult, triggerMult, source, exits }. */
export function policyReport(state, o) {
  if (!o?.on) return null;
  const st = initPolicy(state), l = st.last || {};
  return { mode: o.mode, regime: l.regime ?? null, coinTarget: l.coinTarget ?? null, widthMult: l.widthMult ?? 1, triggerMult: l.triggerMult ?? 1,
    pauseTopUps: !!l.pauseTopUps, source: o.source,
    exits: { wanted: !!l.exitWanted, why: l.exitWhy || null, allowed: !!o.allowExit, acted: false, note: o.mode === "coin" ? "coin mode never exits" : "report-only: the keeper never withdraws on its own" } };
}

export function describePolicy(o) {
  if (!o.on) return "Evolution 2 policy: off (this keeper has no deposit mix or policy in settings, so it runs as before).";
  const g = o.genes;
  return `Evolution 2 policy: ${o.mode} mode (${o.source}). Pump: ${r3(g.pumpWidth)}× wider, ${Math.round(g.pumpSlow * 100)}% fewer price re-morphs.${o.trendWidth ? ` Trend up: ${r3(g.pumpWidth)}× wider.` : ""} Dump or dead market: coin top-ups paused.${o.mode === "lp" ? ` Coin share target up to ${Math.round(g.coinCap * 100)}% (report-only, the keeper can't swap)${g.exitDrawdown > 0 ? `; exit at a ${Math.round(g.exitDrawdown * 100)}% drawdown is report-only` : ""}.` : " Never exits, never sells coin."}`;
}
