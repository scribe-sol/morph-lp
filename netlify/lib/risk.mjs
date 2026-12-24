// Pool Risk Score (Roadmap 2, phase 6): one 0-100 number per pool, higher = riskier, always shown with its parts.
// GET /api/risk?pool=<Meteora DLMM pool>[&mint=<coin>] (netlify/functions/risk.mjs). Nothing here is ever called "safe":
// a low score means fewer warning signs were found, not that a pool can't lose money.
//
// The formula (points add up; each part has a cap; the caps sum to 100):
//   1. Coin checks, up to 40: Discover's checks (netlify/lib/discover.mjs checksFor: mint and freeze authority, hidden
//      token rules, Jupiter's suspicious flag, organic score, real buying, holders, liquidity, market cap vs liquidity,
//      market cap, pool size, age, top 10 wallets, crashing today; 14 when Jupiter knows the coin, 8 when it doesn't).
//      points = 40 × (failed + ½ × couldn't read) ÷ checks.
//   2. Who holds the liquidity (Rug Radar, /api/radar), up to 25: one wallet holds 80%+ → 12, 50%+ → 6; that wallet
//      launched the coin and holds 50%+ → +3; none of it locked → 4, under half locked → 2; a top wallet cut its
//      liquidity by 30%+ in the last week → 6. Under 1 SOL of liquidity in the whole pool → the full 25.
//   3. Real trading (Jupiter's organic score, 0-100), up to 15: points = 15 × (100 − score) ÷ 100.
//   4. Toxic flow (Instinct, from Morph keepers' signed reports on this pool), up to 20: what price moves and arbitrage
//      took from the keepers' positions for each 1 SOL of LP fees they earned (instinct.lossTotal ÷ feesTotal);
//      points = 20 × min(1, that ÷ 1.5). Only verified keepers' reports are read (a registered Morph coin or a hosted
//      keeper whose wallet has passed the on-chain position check, or the project's own), and only once they've earned at least 0.001 SOL of fees.
//   A part that can't be read counts half its cap (so missing data never makes a pool look better), and says so.
//   Bands: under 25 "Fewer warning signs", 25-49 "Some risk", 50-74 "High risk", 75+ "Very high risk".
import { checksFor, DEFAULTS, JUP_API, readJupToken, poolLookupUrls, pickCandidates, readDex, makeRpc, readChain } from "./discover.mjs";

export const RISK_CAPS = Object.freeze({ checks: 40, liquidity: 25, organic: 15, toxic: 20 });
export const TOXIC_FULL = 1.5;       // loss ÷ fees at which the toxic-flow part is full
export const TOXIC_MIN_FEES = 0.001; // SOL of fees before a toxic-flow reading means anything
export const TINY_POOL_SOL = 1;
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const num = (x) => (x == null || x === "" ? null : Number.isFinite(Number(x)) ? Number(x) : null);
const r1 = (x) => Math.round(x * 10) / 10;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Plain decimals for SOL amounts in labels (never 1e-7). */
export const plainSol = (v) => {
  const n = Number(v); if (!Number.isFinite(n)) return "?"; if (n === 0) return "0";
  const a = Math.abs(n); if (a >= 1) return String(Math.round(n * 100) / 100);
  return n.toFixed(Math.min(9, 2 - Math.floor(Math.log10(a)))).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
};

export function bandOf(score) {
  if (score >= 75) return { id: "veryhigh", label: "Very high risk" };
  if (score >= 50) return { id: "high", label: "High risk" };
  if (score >= 25) return { id: "some", label: "Some risk" };
  return { id: "fewer", label: "Fewer warning signs" };
}

/** Part 1: Discover's checks → points. */
export function checksPart(checks) {
  const cap = RISK_CAPS.checks, list = Array.isArray(checks) ? checks.filter((k) => k && typeof k.status === "string") : [];
  if (!list.length) return { id: "checks", label: "Coin checks", max: cap, points: cap / 2, known: false, detail: "Couldn't run the coin checks just now (counted as half)." };
  const failed = list.filter((k) => k.status === "fail").length, unknown = list.filter((k) => k.status !== "fail" && k.status !== "pass").length;
  const points = (cap * (failed + unknown / 2)) / list.length;
  const bits = [failed ? `${failed} of ${list.length} coin checks failed` : unknown ? `None of the ${list.length} coin checks failed` : `All ${list.length} coin checks passed`];
  if (unknown) bits.push(`${unknown} couldn't be read (counted as half)`);
  const worst = list.filter((k) => k.status === "fail").slice(0, 3).map((k) => k.label);
  return { id: "checks", label: "Coin checks", max: cap, points, known: true, detail: bits.join(", ") + (worst.length ? `. Failed: ${worst.join(", ")}.` : "."), failed, unknown, total: list.length };
}

/** A Rug Radar answer (/api/radar) → only the numbers the score uses. Owner addresses are dropped here. */
export function radarSummary(r) {
  if (!r || typeof r !== "object" || r.error) return null;
  const top = Array.isArray(r.top) ? r.top.find((o) => !(o?.lockedSol >= o?.valueSol * 0.999)) : null; // the biggest holder that could pull it: locked liquidity can't be
  return {
    totalSol: num(r.totalSol), wallets: num(r.wallets), positions: num(r.positions),
    topSharePct: num(top?.sharePct), topIsDev: !!top?.dev, lockedPct: num(r.lockedPct),
    drains: Array.isArray(r.drains) ? r.drains.length : 0, watchingSince: typeof r.watchingSince === "string" ? r.watchingSince.slice(0, 10) : null,
    mintAuthority: r.mintAuthority === true, freezeAuthority: r.freezeAuthority === true,
    flags: (Array.isArray(r.flags) ? r.flags : []).filter((x) => typeof x === "string").map((x) => x.slice(0, 200)).slice(0, 8),
    notes: (Array.isArray(r.notes) ? r.notes : []).filter((x) => typeof x === "string").map((x) => x.slice(0, 200)).slice(0, 8),
  };
}

/** Part 2: Rug Radar → points. */
export function liquidityPart(radar) {
  const cap = RISK_CAPS.liquidity;
  if (!radar || radar.totalSol == null) return { id: "liquidity", label: "Who holds the liquidity", max: cap, points: cap / 2, known: false, detail: "Rug Radar couldn't read this pool just now (counted as half)." };
  if (!(radar.totalSol >= TINY_POOL_SOL)) return { id: "liquidity", label: "Who holds the liquidity", max: cap, points: cap, known: true, detail: `The whole pool holds about ${plainSol(radar.totalSol)} SOL of liquidity: almost nothing to trade against.` };
  let points = 0; const bits = [];
  const share = radar.topSharePct;
  if (share != null) {
    const who = radar.topIsDev ? "the wallet that launched the coin" : "one wallet";
    if (share >= 80) { points += 12; bits.push(`${who} holds ${Math.round(share)}% of it`); }
    else if (share >= 50) { points += 6; bits.push(`${who} holds ${Math.round(share)}% of it`); }
    else bits.push(`the biggest wallet holds ${Math.round(share)}% of it`);
    if (radar.topIsDev && share >= 50) points += 3;
  }
  const lp = radar.lockedPct;
  if (lp == null || lp === 0) { points += 4; bits.push("none of it is locked"); }
  else if (lp < 50) { points += 2; bits.push(`${Math.round(lp)}% of it is locked`); }
  else bits.push(`${Math.round(lp)}% of it is locked`);
  if (radar.drains > 0) { points += 6; bits.push(`${plural(radar.drains, "top wallet")} cut ${radar.drains === 1 ? "its" : "their"} liquidity by 30% or more this week`); }
  const d = `About ${plainSol(radar.totalSol)} SOL of liquidity from ${plural(radar.wallets ?? 0, "wallet")}: ${bits.join(", ")}.`;
  return { id: "liquidity", label: "Who holds the liquidity", max: cap, points: Math.min(cap, points), known: true, detail: d };
}

/** Part 3: Jupiter's organic score → points. */
export function organicPart(score) {
  const cap = RISK_CAPS.organic, s = num(score);
  if (s == null) return { id: "organic", label: "Real trading", max: cap, points: cap / 2, known: false, detail: "Jupiter has no organic score for this coin (counted as half)." };
  const c = Math.min(100, Math.max(0, s));
  return { id: "organic", label: "Real trading", max: cap, points: (cap * (100 - c)) / 100, known: true, detail: `Jupiter's organic score is ${Math.round(c)} out of 100 (higher means more of the trading looks like real people, not bots).` };
}

/** Instinct readings from verified keepers' reports on one pool → { fees, loss, keepers } (sums), or null. */
export function instinctFrom(reports) {
  let fees = 0, loss = 0, keepers = 0;
  for (const r of reports || []) {
    const f = num(r?.instinct?.feesTotal), l = num(r?.instinct?.lossTotal);
    if (f == null || f < 0) continue;
    fees += f; loss += l ?? 0; keepers++;
  }
  return keepers ? { fees, loss, keepers } : null;
}

/** Part 4: toxic flow → points. */
export function toxicPart(inst) {
  const cap = RISK_CAPS.toxic;
  if (!inst || !(inst.fees >= TOXIC_MIN_FEES)) return { id: "toxic", label: "Toxic flow (Instinct)", max: cap, points: cap / 2, known: false,
    detail: inst ? "Morph keepers here haven't earned enough fees yet to read toxic flow (counted as half)." : "No Morph keeper measures this pool yet, so toxic flow is unknown (counted as half)." };
  const ratio = Math.max(0, inst.loss) / inst.fees;
  return { id: "toxic", label: "Toxic flow (Instinct)", max: cap, points: cap * Math.min(1, ratio / TOXIC_FULL), known: true, ratio: Math.round(ratio * 100) / 100,
    detail: `Price moves and arbitrage took about ${plainSol(ratio)} SOL for every 1 SOL of fees Morph keepers earned here (${plural(inst.keepers, "keeper")}).` };
}

/** The score from its parts. Inputs: checks (Discover's), radar (radarSummary), organicScore, instinct (instinctFrom). */
export function riskScore({ checks = null, radar = null, organicScore = null, instinct = null } = {}) {
  const parts = [checksPart(checks), liquidityPart(radar), organicPart(organicScore), toxicPart(instinct)];
  const score = Math.max(0, Math.min(100, Math.round(parts.reduce((t, p) => t + p.points, 0))));
  return { score, band: bandOf(score), parts: parts.map((p) => ({ ...p, points: r1(p.points) })), unknownParts: parts.filter((p) => !p.known).length };
}

export const FORMULA = [
  "Higher = riskier, 0 to 100. Four parts add up; each has a cap and the caps add to 100.",
  "Coin checks (up to 40): Discover's checks; 40 × (failed + half of couldn't-read) ÷ checks.",
  "Who holds the liquidity (up to 25, Rug Radar): one wallet 80%+ → 12, 50%+ → 6, and +3 if it launched the coin; nothing locked → 4, under half locked → 2; a top wallet cut its liquidity 30%+ this week → 6; under 1 SOL in the pool → 25.",
  "Real trading (up to 15): 15 × (100 − Jupiter's organic score) ÷ 100.",
  "Toxic flow (up to 20, Instinct): 20 × the smaller of 1 and (SOL price moves took ÷ SOL of fees, from Morph keepers' signed reports) ÷ 1.5.",
  "A part that can't be read counts half its cap. A low score is never a promise: it only means fewer warning signs were found.",
];
export const DISCLAIMER = "This score is never a promise that a pool is safe. Memecoins can go to zero and LP can lose money.";

/** A promise that fails instead of waiting past `ms`. */
function within(p, ms) {
  let timer;
  return Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timed out")), ms); })]).finally(() => clearTimeout(timer));
}
const timeoutSignal = (ms) => (typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);
async function getJson(fetchFn, url, ms = 6000) {
  // the abort signal stops the request; the race also covers a fetch that ignores it
  return within((async () => {
    const r = await fetchFn(url, { headers: { accept: "application/json" }, signal: timeoutSignal(ms) });
    if (!r || r.ok === false) throw new Error(`HTTP ${r?.status ?? "?"}`);
    return r.json();
  })(), ms);
}
export const jupSearchUrl = (mint) => `${JUP_API}/search?query=${mint}`;

/**
 * Discover's checks for one coin and pool (the same sources as /api/discover, for a single coin): Jupiter's token
 * search, Meteora's pool list, DexScreener and the Solana RPC. Never throws; what can't be read is a note.
 * Returns { checks, jup (readJupToken or null), notes }.
 */
export async function coinChecks({ mint, pool, fetchFn = fetch, rpcUrls = [], now = Date.now(), budgetMs = 6000 }) {
  const notes = [], deadline = Date.now() + budgetMs;
  const httpMs = Math.max(500, Math.min(6000, budgetMs - 1500)); // the outside APIs, then the RPC with what's left
  const [jupRaw, poolRows, dex] = await Promise.all([
    getJson(fetchFn, jupSearchUrl(mint), httpMs).catch(() => null),
    Promise.all(poolLookupUrls([mint]).map((u) => getJson(fetchFn, u, httpMs).catch(() => null))),
    within(readDex(fetchFn, [mint]), httpMs).catch(() => null),
  ]);
  let jup = null;
  const list = Array.isArray(jupRaw) ? jupRaw : Array.isArray(jupRaw?.data) ? jupRaw.data : [];
  const t = list.find((x) => x && x.id === mint);
  if (t) { try { jup = readJupToken(t); } catch { jup = null; } }
  if (!jup) notes.push(jupRaw ? "Jupiter doesn't list this coin, so its Jupiter checks are left out." : "Couldn't read Jupiter just now, so its checks are left out.");
  const rows = poolRows.filter((r) => Array.isArray(r?.data)).flatMap((r) => r.data);
  const mine = rows.filter((p) => p && p.address === pool);
  const cand = pickCandidates({ data: mine }, Infinity).candidates[0] || { mint, pool, tvlUsd: null, reserves: [], marketCapMeteora: null, poolCreatedMs: null };
  if (!mine.length) notes.push("Meteora's pool list didn't have this pool, so its size shows as unknown.");
  let chain = null;
  if (rpcUrls.length && Date.now() < deadline) {
    const rpc = makeRpc(rpcUrls, fetchFn, { deadline });
    chain = await within(readChain(rpc, [cand], { deadline }), Math.max(300, deadline - Date.now() + 300)).catch(() => null);
    if (chain) notes.push(...chain.notes); else notes.push("Couldn't reach Solana just now.");
  }
  const d = dex?.byMint?.get(mint);
  const firstMs = d?.firstMs ?? jup?.createdMs ?? cand.poolCreatedMs;
  const c = {
    ...cand, chain: chain?.byMint?.get(mint), jup,
    marketCapUsd: d?.mc ?? jup?.mcap ?? cand.marketCapMeteora ?? null,
    priceChange24hPct: d?.ch24h ?? jup?.priceChange24h ?? null,
    ageHours: firstMs ? Math.max(0, (now - firstMs) / 3_600_000) : null,
  };
  let checks = checksFor(c, DEFAULTS);
  // no pool size read: that check is unknown, not failed
  if (cand.tvlUsd == null) checks = checks.map((k) => (k.id === "liquidity" ? { ...k, status: "unknown", reason: "Couldn't read the pool's size just now." } : k));
  return { checks, jup, notes, poolListed: mine.length > 0, markets: d?.markets ?? null };
}

/**
 * Where the coin trades, for the risk answer (context only: it adds no points). Says when this pool isn't the coin's
 * main market (its price then follows that market through arbitrage) and when the coin graduated recently.
 */
export function marketsContext(m, pool) {
  if (!m || typeof m !== "object") return null;
  const main = m.main && typeof m.main === "object" ? m.main : null;
  const lines = [];
  if (main && main.pool && main.pool !== pool && main.label) lines.push(`Most of this coin's liquidity is in its ${main.label} pool${main.sharePct != null ? ` (about ${Math.round(main.sharePct)}%)` : ""}; this pool's price follows it through arbitrage.`);
  const g = m.graduated;
  if (g && g.from && Number.isFinite(g.hoursAgo) && g.hoursAgo < 72) lines.push(`It graduated from the ${g.from} curve${g.to ? ` to ${g.to}` : ""} about ${g.hoursAgo < 1 ? "under an hour" : `${Math.round(g.hoursAgo)} hours`} ago: prices often swing hard in the first days.`);
  return { main: main ? { pool: main.pool || null, label: main.label || null, sharePct: main.sharePct ?? null } : null, venues: Array.isArray(m.venues) ? m.venues.slice(0, 5) : [], graduated: g || null, lines };
}

/**
 * The whole score for one pool. Readers are passed in (the function wires them to the stores, the RPC and /api/radar;
 * tests pass mocks): readRadar(pool) → Rug Radar JSON, readInstinct(pool) → verified reports on that pool.
 * budgetMs bounds the whole thing: Rug Radar and the reports get radarMs at most, the coin checks what is left (at
 * least 1.5 s). With the coin given, its checks run alongside Rug Radar.
 */
export async function readRisk({ pool, mint = null, fetchFn = fetch, rpcUrls = [], readRadar, readInstinct, now = Date.now(), budgetMs = 8000, radarMs = 5000 }) {
  if (!B58.test(pool || "")) throw new Error("invalid pool");
  const notes = [], deadline = Date.now() + budgetMs;
  const run = (m, ms) => coinChecks({ mint: m, pool, fetchFn, rpcUrls, now, budgetMs: ms })
    .catch(() => ({ checks: null, jup: null, notes: ["Couldn't run the coin checks just now."], poolListed: false }));
  const early = B58.test(mint || "") ? run(mint, Math.min(radarMs + 1500, budgetMs)) : null;
  const [radarRaw, reports] = await Promise.all([
    within(Promise.resolve().then(() => readRadar?.(pool)), radarMs).catch(() => null),
    within(Promise.resolve().then(() => readInstinct?.(pool)), radarMs).catch(() => null),
  ]);
  const radar = radarSummary(radarRaw);
  if (!radar) notes.push("Rug Radar couldn't read this pool just now.");
  // Rug Radar read the pool on-chain: its coin wins over a mint in the query that doesn't match it
  const chainCoin = B58.test(radarRaw?.coin || "") ? radarRaw.coin : null;
  const coin = chainCoin || (early ? mint : null);
  let checks = null, jup = null, markets = null;
  if (coin) {
    const x = await (early && coin === mint ? early : run(coin, Math.max(1500, deadline - Date.now())));
    // a coin only from the query (Rug Radar didn't answer) counts only if Meteora lists this pool for it: a wrong coin
    // in a link must never make a pool look better
    if (!chainCoin && !x.poolListed) notes.push("Couldn't confirm which coin this pool trades, so the coin checks are unknown.");
    else { checks = x.checks; jup = x.jup; markets = marketsContext(x.markets, pool); notes.push(...(x.notes || [])); }
  } else notes.push("Couldn't tell which coin this pool trades, so the coin checks are unknown.");
  const instinct = instinctFrom(reports);
  const s = riskScore({ checks, radar, organicScore: jup?.organicScore ?? null, instinct });
  return {
    pool, mint: checks ? coin : chainCoin, at: now, score: s.score, band: s.band, parts: s.parts, unknownParts: s.unknownParts,
    checks: (checks || []).map((k) => ({ id: k.id, label: k.label, status: k.status, reason: k.reason })),
    radar, organicScore: jup?.organicScore != null ? Math.round(jup.organicScore) : null,
    instinct: instinct ? { keepers: instinct.keepers, feesSol: Math.round(instinct.fees * 1e6) / 1e6, lossSol: Math.round(instinct.loss * 1e6) / 1e6 } : null,
    // where else the coin trades (DexScreener): context only, never part of the score
    markets, notes: notes.slice(0, 6), formula: FORMULA, disclaimer: DISCLAIMER, higherIsRiskier: true,
  };
}
