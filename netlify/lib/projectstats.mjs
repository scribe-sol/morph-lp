// Project stats: the whole of Morph added up from what is stored, honestly. Pure: no network, no Blobs. The function
// (netlify/functions/project-stats.mjs) reads the stores and passes them in; tests pass fixtures.
//
// Inputs (all optional except reports):
//   reports    the latest signed keeper report per "<pool>:<keeper wallet>" (the "swarm" store)
//   dailyKeys  the "swarm-daily" keys, "day:YYYY-MM-DD:<pool>:<keeper wallet>" (one per keeper per day it reported)
//   coins      the "coins" registry: { pool, owner, mint, first, last } per deploy / re-morph build
//   hosted     the "hosted" records: { owner, pool, keeper, mintX, mintY, status }
//   referrals  the "referrals" records: { kind: "coin" | "lp", ref, mint, owner, at }
//   guardianEvents  arrays of Morph Guardian events, one array per wallet (the "guardian" store, ev:<wallet>, last 50 each)
//   backtests  { lp, coin }: results/evolution2/*.json
//   symbols    { <mint>: "TICKER" } (best effort)
//   deposits   the deposit backfill's ledgers, { "<pool>:<keeper wallet>": entry } (the "deposits" store, summary:v1;
//              netlify/lib/backfill.mjs): SOL and coin deposited and returned, read from the chain
//   poolVolume { <pool>: entry } from netlify/lib/poolvolume.mjs (Meteora's data API: rolling 24h volume, LP fees and TVL
//              in USD, the SOL price, 4-hour volume candles), or null (not read: the volume stats are notComputable)
//
// Rules:
//   - Only verified keepers count: a registered Morph coin (the "coins" registry key <pool>:<owner>) or a hosted keeper.
//     Anyone can sign a report with their own wallet; it isn't counted unless Morph built or hosts that position.
//   - A users' keeper must also pass the on-chain check (onchain: verdicts from netlify/lib/verifypositions.mjs): its
//     wallet holds DLMM positions in the report's pools, worth at least about what it reports. The registry is written
//     when a deploy is *built*, which proves nothing landed. No verdict = not counted. The project's own wallets are trusted.
//   - Concentration: a users' sum where one keeper is more than half (by size) is flagged (flags[], byScope.users.concentration).
//   - One row per "<pool>:<keeper wallet>" (the store key; the newest report wins if a key repeats).
//   - A hosted keeper's report is signed by its Turnkey keeper wallet; it is counted for the wallet that owns it.
//   - "project" = keepers owned by the project's own wallets (the dev wallet); "users" = everyone else. Totals show both.
//   - Each stat says what it is (definition), what time it covers (window) and how many keepers it rests on (n).
//   - Anything the stored data can't support honestly is in notComputable, with what would have to be tracked.
//   - Hold floor (users' keepers, when the deposit backfill is passed in): the "just hold it" basis of a Truth Card
//     (armor.truth.holdSol) is self-reported, and a lower one makes every vs-holding number look better. So a users'
//     keeper's hold is max(reported holdSol, what the chain says it deposited, at today's price): SOL deposited plus coin
//     deposited × the pool's price at the on-chain check's latest look (verdict.priceSol; no price = the SOL part only).
//     Only a finished backfill counts (deposits[key].complete, no error); until then the reported hold stands and the row
//     says so (row.holdCheck.complete false). Every users' total that uses holdSol (putInSol, vsHoldSol, the % stats, the
//     positions) uses the floored hold. The project's own keepers are trusted and never floored. Neither are hosted
//     keepers: their reports are signed by Morph Guardian, which runs them (the owner can't change a number), and the
//     owner's transfers into the keeper wallet also pay for what never enters holdSol (the gas the keeper keeps in the
//     wallet, at least 0.13 SOL, and Meteora's refundable position rent, about 0.0575 SOL per position), so a floor
//     from those transfers would push an honest hosted keeper's hold too high (row.holdCheck stays null for them).
//   - Fees and outflow check (self-run users' keepers, when the deposit backfill is passed in; flowReview): the Truth
//     Card's feesSol and outSol are self-reported too. The backfill reads from the chain what really came out of the
//     positions: LP fees claimed (feesClaimedSol, per day) and what left for outside wallets (outflowSol). The fees the
//     chain backs = fees claimed since the card started (all time when the days aren't known: an upper bound) plus the
//     unclaimed fees inside the positions at the on-chain check's look (verdict.chainFeesSol; the whole position value
//     when the look didn't measure them). Reported feesSol above that × 1.25 + 0.02 SOL ("feesAboveChain"), or reported
//     outSol above the chain's outflow × 1.25 + 0.02 SOL ("outAboveChain"), and the keeper is left out of every total
//     here (counted in sample.unverifiedReasons and sample.flowCheck); the Arena shows it "under review". Money taken
//     out and put back in later counts once on the chain side (backfill limits), so the part of the reported hold above
//     the chain's deposits is allowed on top of the outflow: raising the hold and outSol together doesn't change vs
//     holding. A finished backfill entry without these fields (written before them) = not checked yet (row.flows.complete
//     false: the Arena's "checking history"; counted here as before). Hosted and the project's keepers aren't checked:
//     Morph Guardian signs hosted reports, and the project's own are trusted.
//   - Pool volume (volume24hUsd, volume7dUsd) is everyone's trading in the pools verified keepers run, never "volume
//     through Morph". Only pools of verified rows count (an entry for any other pool is ignored), any pool but the MORPH
//     main and 2% pools (the project's other pools included) only if
//     the verified Morph liquidity in it is at least MIN_POOL_SHARE of its TVL (a dust position in a busy pool can't
//     borrow that pool's volume; that liquidity is the smaller of the on-chain value and the Truth Card's), a users' 2%
//     pool only if Meteora shows it is the same pair as the main pool (report.backstopPool is self-reported), 24h counts
//     only the 4-hour candles Morph was there for when it started or stopped within the day, and 7d counts only days a
//     verified keeper reported there. Pools Meteora couldn't
//     answer for are left out and the stat says how many (a floor); none at all = notComputable.
import { createHash } from "node:crypto";

export const PROJECT = {
  mint: "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe",
  mainPool: "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG",
  backstopPool: "DJD7PcRvHXgftTFwgWV2mihbAMLsPrgKPNSVnPxKJ8vR",
  wallets: ["DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX", "5SA3yJ8eip584DdijcQmNFzXT99dSZ2uFXpRhc9TRYSi"],
};
// % stats (median keeper, top by %) only use positions holding at least this much, so a dust-sized position can't post a huge %.
export const MIN_PCT_HOLD_SOL = 0.1;
const SOL_MINT = "So11111111111111111111111111111111111111112";
const HOUR = 3_600_000, DAY = 24 * HOUR;
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const num = (x) => (x == null || x === "" ? null : Number.isFinite(Number(x)) ? Number(x) : null);
const r6 = (x) => (x == null ? null : Math.round(x * 1e6) / 1e6);
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const sum = (xs) => xs.reduce((t, x) => t + x, 0);
export function median(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
const mean = (xs) => (xs.length ? sum(xs) / xs.length : null);
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/** One row per verified keeper position, with everything the stats need (no wallet addresses leave this module). */
// onchain: a Map "<pool>:<keeper wallet>" -> { ok, reason }, or a function (key) -> verdict, or null (nothing checked:
// no users' keeper counts). Project keepers don't need one.
const verdictFn = (onchain) => (typeof onchain === "function" ? onchain : onchain instanceof Map ? (k) => onchain.get(k) : () => null);

export const FLOW_TOL = { mult: 1.25, sol: 0.02 }; // reported fees / outSol may be this far above what the chain backs

/**
 * What the deposit backfill read as coming out of a self-run keeper's positions (see "Fees and outflow check").
 * Returns { complete: false } until the backfill has finished the key with these fields (an older summary entry has
 * none), else { complete, feesClaimedSol, outflowSol, removedSol, days, undatedSol, priceMissing }.
 */
export function chainFlows(entry) {
  if (!entry || typeof entry !== "object" || entry.complete !== true || entry.error) return { complete: false, missing: false };
  const fc = num(entry.feesClaimedSol), out = num(entry.outflowSol);
  if (fc == null || out == null) return { complete: false, missing: true };
  const days = entry.feesClaimedDays && typeof entry.feesClaimedDays === "object" && !Array.isArray(entry.feesClaimedDays) ? entry.feesClaimedDays : null;
  return { complete: true, feesClaimedSol: Math.max(0, fc), outflowSol: Math.max(0, out), removedSol: num(entry.removedSol), days,
    undatedSol: Math.max(0, num(entry.feesClaimedUndatedSol) || 0), priceMissing: Math.max(0, num(entry.flowPriceMissing) || 0) };
}

/** LP fees the chain saw claimed since `sinceMs` (the card's start): by UTC day, the start's whole day counted (the lenient side). */
export function claimedSince(flows, sinceMs) {
  if (!flows?.complete) return null;
  if (!flows.days || !(num(sinceMs) > 0)) return { sol: flows.feesClaimedSol, basis: "allTime" };
  const d0 = dayOf(num(sinceMs));
  let s = flows.undatedSol;
  for (const [d, v] of Object.entries(flows.days)) if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d >= d0) s += Math.max(0, num(v) || 0);
  return { sol: Math.min(s, flows.feesClaimedSol), basis: "sinceCard" };
}

/**
 * The fees and outflow check for one row (see the header). null = not a self-run users' keeper or no backfill passed
 * in; { checked: false } = the backfill hasn't finished it with these fields; else { checked: true, reasons, feesBackedSol,
 * outBackedSol, basis } (reasons: "feesAboveChain", "outAboveChain"; feesBackedSol null = a claim had no price to value it).
 */
export function flowReview(row) {
  const t = row?.truth, f = row?.flows;
  if (!t || !f || row.scope !== "users" || row.hosted) return null;
  if (!f.complete) return { checked: false, reasons: [], feesBackedSol: null, outBackedSol: null, basis: null };
  const c = row.chain || {}, unclaimed = num(c.feesSol) ?? num(c.sol) ?? 0;
  const cl = claimedSince(f, t.since);
  const feesBacked = f.priceMissing > 0 ? null : cl.sol + Math.max(0, unclaimed);
  const room = Math.max(0, (num(t.holdReported) ?? t.hold) - (num(row.holdCheck?.floorSol) ?? 0));
  const reasons = [];
  if (feesBacked != null && t.fees > feesBacked * FLOW_TOL.mult + FLOW_TOL.sol) reasons.push("feesAboveChain");
  if (t.out > f.outflowSol * FLOW_TOL.mult + FLOW_TOL.sol + room) reasons.push("outAboveChain");
  return { checked: true, reasons, feesBackedSol: feesBacked, outBackedSol: f.outflowSol + room, basis: cl.basis };
}

/**
 * The chain's floor under a users' keeper's hold (see "Hold floor" in the header).
 *   entry     the deposit backfill's summary entry for the key (netlify/lib/backfill.mjs), or nothing
 *   priceSol  SOL per coin now (the on-chain check's latest look), or nothing
 * Returns { complete, floorSol, firstAt }: complete false = the backfill hasn't finished this keeper (no floor yet);
 * firstAt = the first deposit's time in ms (backfill block times are in seconds).
 */
export function holdFloor(entry, priceSol) {
  const d = entry && typeof entry === "object" ? entry.deposited : null;
  if (!entry || entry.complete !== true || entry.error || !d || typeof d !== "object") return { complete: false, floorSol: null, firstAt: null };
  const sol = Math.max(0, num(d.sol) || 0), coin = Math.max(0, num(d.coin) || 0), p = num(priceSol);
  const fa = num(entry.firstAt);
  return { complete: true, floorSol: sol + (p > 0 ? coin * p : 0), firstAt: fa > 0 ? (fa < 1e12 ? fa * 1000 : fa) : null };
}

// deposits: the backfill's summary entries ({ "<pool>:<keeper wallet>": entry }) to floor users' holds with, or null (no floor)
export function rowsFrom({ reports = [], coins = [], hosted = [], projectWallets = PROJECT.wallets, now = Date.now(), onchain = null, deposits = null }) {
  const verdictOf = verdictFn(onchain), reasons = {};
  const proj = new Set(projectWallets);
  const hostedBy = new Map(); // "<pool>:<keeper wallet>" -> hosted record
  for (const h of hosted || []) if (h && B58.test(h.pool || "") && B58.test(h.keeper || "")) hostedBy.set(`${h.pool}:${h.keeper}`, h);
  const registered = new Map(); // "<pool>:<owner>" -> registry entry
  for (const c of coins || []) if (c && B58.test(c.pool || "") && B58.test(c.owner || "")) registered.set(`${c.pool}:${c.owner}`, c);
  const mintOfPool = new Map([[PROJECT.mainPool, PROJECT.mint], [PROJECT.backstopPool, PROJECT.mint]]);
  for (const c of coins || []) if (c?.pool && B58.test(c.mint || "") && !mintOfPool.has(c.pool)) mintOfPool.set(c.pool, c.mint);
  for (const h of hosted || []) if (h?.pool && !mintOfPool.has(h.pool)) { const m = h.mintX === SOL_MINT ? h.mintY : h.mintX; if (B58.test(m || "")) mintOfPool.set(h.pool, m); }

  const latest = new Map(); let unverified = 0, bad = 0;
  for (const r of reports || []) {
    if (!r || r.none || !B58.test(r.pool || "") || !B58.test(r.owner || "") || !(num(r.at) > 0)) { bad++; continue; }
    const key = `${r.pool}:${r.owner}`;
    const prev = latest.get(key);
    if (!prev || Number(r.at) > Number(prev.at)) latest.set(key, r);
  }
  // a keeper that runs the main pool and the 2% pool sends one report (pool = main, backstopPool = the 2% pool) whose
  // Truth Card already covers both; a second report by the same wallet for that 2% pool would count it twice
  const coveredBy = new Set();
  for (const [key, r] of latest) if ((hostedBy.has(key) || registered.has(key)) && B58.test(r.backstopPool || "") && r.backstopPool !== r.pool) coveredBy.add(`${r.backstopPool}:${r.owner}`);
  // two reports that each name the other's pool as their 2% pool: keep the newer one, never drop both
  for (const k of [...coveredBy]) {
    const a = latest.get(k), bk = a && `${a.backstopPool}:${a.owner}`;
    if (bk && coveredBy.has(bk) && Number(a.at) >= Number(latest.get(bk)?.at)) coveredBy.delete(k);
  }
  const rows = []; let covered = 0;
  for (const [key, r] of latest) {
    const h = hostedBy.get(key), reg = registered.get(key);
    if (!h && !reg) { unverified++; reasons.notRegistered = (reasons.notRegistered || 0) + 1; continue; }
    if (coveredBy.has(key)) { covered++; continue; }
    const owner = h && B58.test(h.owner || "") ? h.owner : r.owner;
    const scope = proj.has(owner) || proj.has(r.owner) ? "project" : "users";
    let v = null;
    if (scope === "users") {
      try { v = verdictOf(key); } catch { v = null; }
      if (!v?.ok) { unverified++; const why = (v && typeof v.reason === "string" && v.reason) || "notCheckedOnchain"; reasons[why] = (reasons[why] || 0) + 1; continue; }
    }
    try {
      const t = r.armor?.truth && typeof r.armor.truth === "object" ? r.armor.truth : null;
      const value = num(t?.valueSol), hold = num(t?.holdSol);
      const truth = t && value != null && value >= 0 && hold != null && hold > 0 ? {
        value, hold, out: Math.max(0, num(t.outSol) || 0), networkFees: Math.max(0, num(t.networkFeesSol) || 0), fees: Math.max(0, num(t.feesSol) || 0),
        vsHoldReported: num(t.vsHoldSol), putIn: num(t.putInSol) || 0, creatorFees: num(t.creatorFeesSol) || 0, days: num(t.days), since: num(t.since),
        compounds: num(t.compounds) || 0, compounded: num(t.compoundedSol) || 0,
        hold5050: num(t.hold5050Sol), priceChangePct: num(t.priceChangePct),
        // the starting point at its own price and what was put in later at its own price (newer keepers only; null = not reported)
        startValue: num(t.startValueSol), putInAtTime: num(t.putInAtTimeSol), deposited: num(t.depositedSol), baseSol: num(t.baseSol),
        dust: Math.max(0, num(t.dustSol) || 0), holdReported: hold, holdBasis: "card",
      } : null;
      // the hold floor (users only, when the backfill is passed in; see the header)
      const holdCheck = scope === "users" && !h && deposits && typeof deposits === "object" ? holdFloor(deposits[key], v?.priceSol) : null;
      // what the chain saw come out of the positions (self-run users only; see "Fees and outflow check")
      const flows = scope === "users" && !h && deposits && typeof deposits === "object" ? chainFlows(deposits[key]) : null;
      if (truth && holdCheck?.complete && holdCheck.floorSol > truth.hold) { truth.hold = holdCheck.floorSol; truth.holdBasis = "chain"; }
      if (truth) {
        // the value-weighted ledger: what the position is worth now plus what it sent out, minus the network fees it paid,
        // against holding everything that went in (valued at today's price). This is exactly the keeper's own vsHoldSol.
        truth.total = truth.value + truth.out - truth.networkFees;
        truth.vsHold = truth.total - truth.hold;
        truth.vsHoldPct = (truth.vsHold / truth.hold) * 100;
        // what price moves did to the position (impermanent loss, plus anything else that isn't an LP fee or a network fee)
        truth.priceMove = truth.vsHold - truth.fees + truth.networkFees;
        truth.vs5050 = truth.hold5050 != null && truth.hold5050 > 0 ? truth.total - truth.hold5050 : null;
      }
      const range = r.armor?.range || {};
      const rm = r.remorph && typeof r.remorph === "object" ? r.remorph : null;
      const fs = r.feeSplit && typeof r.feeSplit === "object" ? r.feeSplit : null;
      const regimes = [r.regime?.name, ...((Array.isArray(r.regime?.changes) ? r.regime.changes : []).flatMap((c) => [c?.from, c?.to]))].filter((x) => typeof x === "string");
      const mint = (reg && B58.test(reg.mint || "") ? reg.mint : null) || mintOfPool.get(r.pool) || null;
      // lifetime counters (newer keepers only: an older report simply doesn't have them, and its row says null)
      const life = rm && num(rm.total) != null ? { total: Math.max(0, num(rm.total)), main: num(rm.main), failed: Math.max(0, num(rm.failedTotal) || 0),
        blocked: num(rm.blockedTotal), blockedChecks: num(rm.blockedChecks), cost: Math.max(0, num(rm.costSolTotal) || 0), fees: Math.max(0, num(rm.feesSolTotal) || 0), since: num(rm.countingSince) } : null;
      const created = (Array.isArray(r.poolsCreated) ? r.poolsCreated : []).filter((c) => c && B58.test(c.pool || "") && (c.role === "main" || c.role === "backstop"))
        .map((c) => ({ pool: c.pool, role: c.role, hadNone: c.role === "main" && c.hadNone === true, at: num(c.at) }));
      rows.push({
        // project if the owning wallet or the keeper wallet itself is one of ours (the owner's hosted keeper wallet is listed)
        key, pool: r.pool, mint, owner, hosted: !!h, scope,
        at: Number(r.at), age: now - Number(r.at), truth, holdCheck, flows,
        // what the on-chain check measured (users only; see netlify/lib/verifypositions.mjs)
        chain: scope === "users" ? { sol: num(v?.chainSol), at: num(v?.chainAt), priceSol: num(v?.priceSol), feesSol: num(v?.chainFeesSol), afterSol: num(v?.afterSol), afterAt: num(v?.afterAt),
          inRangeSeen: typeof v?.inRangeSeen === "boolean" ? v.inRangeSeen : null, inRangeAt: num(v?.inRangeAt) } : null,
        range: { pct24h: num(range.pct24h), pct7d: num(range.pct7d), pct30d: num(range.pct30d), trackedHours: num(range.trackedHours) || 0, rescues: num(range.rescues) || 0 },
        remorph: rm ? { last24h: num(rm.last24h) || 0, cost24h: num(rm.costSol24h) || 0, fees24h: num(rm.feesSol24h) || 0, blocked: !!rm.blocked } : null,
        instinct: r.instinct ? { fees: num(r.instinct.feesTotal), loss: num(r.instinct.lossTotal), since: num(r.instinct.since) } : null,
        split: fs ? { toTreasury: num(fs.toTreasury) || 0, toReferrer: num(fs.toReferrer) || 0, toOwner: num(fs.toOwner) || 0, toPool: num(fs.toPool) || 0, referrer: B58.test(fs.referrer || "") } : null,
        lastStand: r.lastStand ? { sol: num(r.lastStand.totalSol) || 0, burns: Array.isArray(r.lastStand.burns) ? r.lastStand.burns.length : 0 } : null,
        launchOn: !!r.launch?.on, launchActivations: num(r.launch?.activations),
        ladder: !!r.ladder, ladderMoves: Array.isArray(r.ladder?.moves) ? r.ladder.moves.map((m) => num(m?.at)).filter((x) => x > 0) : [],
        ladderSwitches: r.ladder && num(r.ladder.switches) != null ? { n: Math.max(0, num(r.ladder.switches)), lowerBound: !!r.ladder.switchesLowerBound } : null,
        remorphLife: life, poolsCreated: created,
        // the 2% pool this report also covers (the pool volume stats count it as a pool Morph manages)
        backstopPool: B58.test(r.backstopPool || "") && r.backstopPool !== r.pool ? r.backstopPool : null,
        pump: regimes.includes("pump"), dump: regimes.includes("dump"),
        history: Array.isArray(r.history) ? r.history : [],
      });
    } catch { bad++; } // one malformed report never takes the endpoint down
  }
  return { rows, unverified, unverifiedReasons: reasons, bad, covered, stored: latest.size };
}

/**
 * The users' keepers that would count if the chain agrees: what the function checks on-chain before computing the stats.
 * [{ key, owner: <keeper wallet>, pools: [pool, 2% pool it covers?], at, fp, valueSol, dustSol, flowSol }]. Project keepers
 * aren't in it. fp: a hash of the whole stored report (a sticky pass is only for this exact report). flowSol: the largest
 * flow the Truth Card claims (hold, out, fees, put in, creator fees, compounded, network fees), bounded by chain value.
 * A wallet's 2% pool backs one report only: a second report by the same keeper wallet naming the same 2% pool (or
 * naming another of its reports' main pool) is checked against its own main pool alone, so one deposit can't back many.
 */
export function verificationCandidates({ reports = [], coins = [], hosted = [], projectWallets = PROJECT.wallets, now = Date.now() } = {}) {
  const byKey = new Map();
  for (const r of reports || []) if (r && B58.test(r.pool || "") && B58.test(r.owner || "")) {
    const k = `${r.pool}:${r.owner}`, p = byKey.get(k);
    if (!p || Number(r.at) > Number(p.at)) byKey.set(k, r);
  }
  const { rows } = rowsFrom({ reports, coins, hosted, projectWallets, now, onchain: () => ({ ok: true }) });
  const users = rows.filter((x) => x.scope === "users").sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : 1));
  const keeperOf = (k) => k.slice(k.indexOf(":") + 1);
  const mains = new Set(users.map((x) => x.key)), claimed = new Set();
  return users.map((x) => {
    const r = byKey.get(x.key), keeper = keeperOf(x.key), bp = r?.backstopPool, bk = `${bp}:${keeper}`;
    const useBp = B58.test(bp || "") && bp !== x.pool && !mains.has(bk) && !claimed.has(bk);
    if (useBp) claimed.add(bk);
    const t = x.truth, raw = r?.armor?.truth;
    const flows = t ? [t.hold, t.out, t.fees, t.putIn, t.creatorFees, t.compounded, t.networkFees].map((v) => Math.abs(Number(v) || 0)) : [];
    return { key: x.key, owner: keeper, pools: [x.pool, ...(useBp ? [bp] : [])], at: x.at, fp: createHash("sha256").update(JSON.stringify(r ?? null)).digest("base64url").slice(0, 22),
      valueSol: t ? t.value : null, dustSol: Math.max(0, num(raw?.dustSol) || 0), flowSol: flows.length ? Math.max(...flows) : null };
  });
}

/** One users' keeper making up more than `limit` of a users' sum (by size, so gains and losses both count). */
export function concentration(values, limit = 0.5) {
  const xs = values.filter((v) => Number.isFinite(v.x));
  const tot = sum(xs.map((v) => Math.abs(v.x)));
  if (!xs.length || !(tot > 0)) return null;
  const top = xs.reduce((a, b) => (Math.abs(b.x) > Math.abs(a.x) ? b : a));
  const share = Math.abs(top.x) / tot;
  return share > limit ? { share: Math.round(share * 1000) / 1000, pool: top.pool, n: xs.length } : null;
}

// ---------- the stats ----------

const DEFAULTS = { windowDays: 7, freshHours: 2, runningMinutes: 30 };

/** The UTC days each verified keeper reported, from the daily snapshot keys "day:<YYYY-MM-DD>:<pool>:<keeper wallet>". */
export function daysByKey(dailyKeys, okKeys) {
  const days = new Map(); // key -> Set(day)
  for (const k of dailyKeys || []) {
    const m = /^day:(\d{4}-\d{2}-\d{2}):([^:]+:[^:]+)$/.exec(typeof k === "string" ? k : k?.key || "");
    if (!m || !okKeys.has(m[2])) continue;
    if (!days.has(m[2])) days.set(m[2], new Set());
    days.get(m[2]).add(m[1]);
  }
  return days;
}

// ---------- pool volume (Meteora's numbers for the pools Morph's keepers run; netlify/lib/poolvolume.mjs reads them) ----------
// A users' pool counts only when the verified Morph liquidity in it is at least this share of the pool's TVL (Meteora's
// tvl, in SOL at the pool's own SOL price): a keeper with a dust position in a big pool doesn't make that pool's volume
// "traded in pools Morph manages". The MORPH main and 2% pools always count; every other pool, the project's included, needs the share.
export const MIN_POOL_SHARE = 0.05;

/**
 * The pools whose volume the stats may use: the main pool and the 2% pool of every Morph-vouched keeper (a registered
 * coin or a hosted keeper) that reported in the last `windowDays` days, the project's own first, then by newest report.
 * Wider than what's counted (no on-chain check here, so it can run next to it): computeProjectStats decides what counts.
 */
export function volumeCandidates({ reports = [], coins = [], hosted = [], projectWallets = PROJECT.wallets, now = Date.now(), windowDays = DEFAULTS.windowDays } = {}) {
  const { rows } = rowsFrom({ reports, coins, hosted, projectWallets, now, onchain: () => ({ ok: true }) });
  const list = rows.filter((r) => r.age <= windowDays * DAY && r.age >= -10 * 60_000)
    .sort((a, b) => (a.scope === b.scope ? b.at - a.at : a.scope === "project" ? -1 : 1));
  return [...new Set(list.flatMap((r) => [r.pool, r.backstopPool].filter(Boolean)))];
}

export function computeProjectStats({ reports = [], dailyKeys = [], coins = [], hosted = [], referrals = [], guardianEvents = [], backtests = {}, symbols = {},
  projectWallets = PROJECT.wallets, now = Date.now(), opts = {}, onchain = null, deposits = null, poolVolume = null } = {}) {
  const o = { ...DEFAULTS, ...opts };
  const W = o.windowDays * DAY;
  const all = rowsFrom({ reports, coins, hosted, projectWallets, now, onchain, deposits });
  const { bad, covered, stored, unverifiedReasons } = all;
  // self-run users' keepers whose reported LP fees or outSol the chain can't back are left out (see the header)
  const flowCheck = deposits && typeof deposits === "object" ? { checked: 0, notChecked: 0, excluded: 0, reasons: {} } : null;
  const rows = all.rows.filter((r) => {
    const fr = flowReview(r);
    if (!fr || !flowCheck) return true;
    if (!fr.checked) { flowCheck.notChecked++; return true; }
    flowCheck.checked++;
    if (!fr.reasons.length) return true;
    flowCheck.excluded++;
    for (const why of fr.reasons) flowCheck.reasons[why] = (flowCheck.reasons[why] || 0) + 1;
    unverifiedReasons[fr.reasons[0]] = (unverifiedReasons[fr.reasons[0]] || 0) + 1;
    return false;
  });
  const unverified = all.unverified + (flowCheck?.excluded || 0);
  const proj = new Set(projectWallets);
  const inWin = rows.filter((r) => r.age <= W && r.age >= -10 * 60_000);
  const fresh = rows.filter((r) => r.age <= o.freshHours * HOUR && r.age >= -10 * 60_000);
  const winLabel = `latest report of each keeper that reported in the last ${o.windowDays} days`;
  const freshLabel = `the 24 hours before each keeper's latest report (keepers that reported in the last ${o.freshHours} hours)`;
  const stats = {};
  const add = (id, group, label, unit, scope, val, def, window, extra = {}) => {
    const { value, n = null, byScope, ...more } = typeof val === "object" && val && "value" in val ? val : { value: val };
    stats[id] = { id, group, label, unit, scope, value, n, ...more, definition: def, window, ...(byScope ? { byScope } : {}), ...extra };
  };
  // a stat over keeper rows, for all keepers (headline) and split users / project
  const scoped = (list, fn) => {
    const one = (xs) => fn(xs);
    const all = one(list), users = one(list.filter((r) => r.scope === "users")), project = one(list.filter((r) => r.scope === "project"));
    return { ...all, byScope: { users, project } };
  };
  const T = (list) => list.filter((r) => r.truth);
  let rowDeposit = () => null; // set with the deposit stats below: a row's deposit at the time, for the concentration flags
  // what newer keepers report only: a note on every such stat says how many of the keepers in its sample report it
  const older = (have, of) => (of > have ? `not tracked yet for older keepers: ${have} of ${of} keepers report it, so this is a floor` : null);

  // ---- the honest tripod: put in, fees captured, vs holding (net of price moves and network fees) ----
  add("putInSol", "tripod", "Put in (valued at today's price)", "SOL", "all",
    scoped(inWin, (xs) => { const t = T(xs); return { value: t.length ? r6(sum(t.map((r) => r.truth.hold))) : null, n: t.length }; }),
    "Everything that went into the positions (the starting liquidity, SOL and coin added later, creator fees put in), valued at today's price: the 'just hold it' benchmark. Σ armor.truth.holdSol. A self-run users' keeper's holdSol is never below what the chain says it deposited (SOL plus coin at today's price, from the deposit backfill once it has finished that keeper; hosted keepers' reports are signed by Morph Guardian and used as reported).", winLabel);
  add("feesSol", "tripod", "LP fees captured", "SOL", "all",
    scoped(inWin, (xs) => { const t = T(xs); return { value: t.length ? r6(sum(t.map((r) => r.truth.fees))) : null, n: t.length }; }),
    "LP fees the positions earned since each keeper started its Truth Card. Σ armor.truth.feesSol.", winLabel);
  const vsAgg = (xs) => {
    const t = T(xs); if (!t.length) return { value: null, n: 0 };
    const total = sum(t.map((r) => r.truth.total)), hold = sum(t.map((r) => r.truth.hold));
    return { value: r6(total - hold), pct: r2(((total - hold) / hold) * 100), n: t.length, totalSol: r6(total), holdSol: r6(hold) };
  };
  add("vsHoldSol", "tripod", "Vs simply holding (net)", "SOL", "all", scoped(inWin, vsAgg),
    "Value-weighted: Σ(valueSol + outSol − networkFeesSol) − Σ holdSol. Value now (unclaimed fees included) plus everything sent out, after network fees, against holding everything that went in. Fees, price moves (impermanent loss) and costs are all inside it. pct = that ÷ Σ holdSol. A self-run users' keeper's holdSol is never below what the chain says it deposited (SOL plus coin at today's price, from the deposit backfill once it has finished that keeper; hosted keepers' reports are signed by Morph Guardian and used as reported).", winLabel);

  // ---- performance ----
  add("vsHoldMedianPct", "performance", "Vs holding, median keeper", "%", "all",
    scoped(inWin, (xs) => { const t = T(xs).filter((r) => r.truth.hold >= MIN_PCT_HOLD_SOL); return { value: t.length ? r2(median(t.map((r) => r.truth.vsHoldPct))) : null, n: t.length, beating: t.filter((r) => r.truth.vsHold > 0).length }; }),
    "The middle keeper's vs-holding %, each keeper weighted the same (a small position counts as much as a big one). Only positions with at least 0.1 SOL held count, so tiny positions can't swing the % stats. beating = keepers ahead of holding.", winLabel);
  add("priceMoveSol", "performance", "Price moves (impermanent loss)", "SOL", "all",
    scoped(inWin, (xs) => { const t = T(xs); return { value: t.length ? r6(sum(t.map((r) => r.truth.priceMove))) : null, n: t.length }; }),
    "Derived per keeper: vsHoldSol − feesSol + networkFeesSol, i.e. what's left of the result vs holding once LP fees and network fees are taken out. Mostly impermanent loss; it also holds anything else that isn't a fee (bin-array rent, rounding, and any SOL or coin withdrawn from a position, since withdrawals aren't recorded on the card). Negative = lost to price moves.", winLabel);
  add("networkFeesSol", "performance", "Network fees paid", "SOL", "all",
    scoped(inWin, (xs) => { const t = T(xs); return { value: t.length ? r6(sum(t.map((r) => r.truth.networkFees))) : null, n: t.length }; }),
    "Solana transaction fees the keepers paid from their wallets since each Truth Card started. Σ armor.truth.networkFeesSol.", winLabel);
  add("feesMinusIlSol", "performance", "Fees vs impermanent loss, net", "SOL", "all",
    scoped(inWin, (xs) => { const t = T(xs); return { value: t.length ? r6(sum(t.map((r) => r.truth.fees + r.truth.priceMove))) : null, n: t.length }; }),
    "LP fees plus the (usually negative) price-move figure, before network fees. Adding −network fees gives the vs-holding net. Per position: see positions[].feesSol and priceMoveSol.", winLabel);
  add("vs5050Sol", "performance", "Vs holding 50/50", "SOL", "all",
    scoped(inWin, (xs) => {
      const t = T(xs).filter((r) => r.truth.vs5050 != null); if (!t.length) return { value: null, n: 0 };
      const v = sum(t.map((r) => r.truth.vs5050)), h = sum(t.map((r) => r.truth.hold5050));
      return { value: r6(v), pct: r2((v / h) * 100), n: t.length };
    }), "Same ledger against a 50/50 SOL/coin hold of every deposit (armor.truth.hold5050Sol); keepers without that benchmark yet are left out.", winLabel);
  add("swarmMeasuredSol", "performance", "Swarm-measured fees and price-move loss", "SOL", "all",
    scoped(inWin, (xs) => {
      const t = xs.filter((r) => r.instinct && r.instinct.fees != null); if (!t.length) return { value: null, n: 0 };
      const f = sum(t.map((r) => r.instinct.fees || 0)), l = sum(t.map((r) => r.instinct.loss || 0));
      return { value: r6(f - l), feesSol: r6(f), lossSol: r6(l), n: t.length };
    }), "A second, independent reading: the Swarm's own all-time LP fee counter minus what it measured price moves taking (instinct.feesTotal − instinct.lossTotal), counted from when each Swarm started measuring loss. It is not the Truth Card window, so it won't match the tripod.", winLabel);
  add("compoundedSol", "performance", "LP fees put back in (auto-compound)", "SOL", "all",
    scoped(inWin, (xs) => { const t = T(xs); return { value: t.length ? r6(sum(t.map((r) => r.truth.compounded))) : null, n: t.length, compounds: sum(t.map((r) => r.truth.compounds)) }; }),
    "LP fees claimed and put back into the shape. Σ armor.truth.compoundedSol (compounds = how many times).", winLabel);
  for (const [k, h, list, w] of [["24h", 24, fresh, freshLabel], ["7d", 168, inWin, winLabel], ["30d", 720, inWin, winLabel]]) {
    add(`inRange${k}`, "performance", `Time in range, ${k}`, "%", "all",
      scoped(list, (xs) => { const v = xs.map((r) => r.range[`pct${k}`]).filter((x) => x != null); return { value: r2(median(v)), mean: r2(mean(v)), n: v.length }; }),
      `Share of checked minutes price sat inside the keeper's shape over the ${h} hours before its report (armor.range.pct${k}); value = median keeper, mean also given. Keepers with under 5 checked minutes report nothing and are left out.`, w);
  }
  add("remorphs24h", "performance", "Re-morphs, last 24h", "count", "all",
    scoped(fresh, (xs) => { const t = xs.filter((r) => r.remorph); return { value: t.length ? sum(t.map((r) => r.remorph.last24h)) : null, n: t.length }; }),
    "Re-morphs that went through (something was sent) in the 24 hours before each keeper's report. Σ remorph.last24h.", freshLabel);
  add("remorphCost24h", "performance", "Re-morph network cost, last 24h", "SOL", "all",
    scoped(fresh, (xs) => {
      const t = xs.filter((r) => r.remorph); const c = sum(t.map((r) => r.remorph.cost24h)), k = sum(t.map((r) => r.remorph.last24h));
      return { value: t.length ? r6(c) : null, avgSol: k > 0 ? r6(c / k) : null, count: k, feesClaimedSol: t.length ? r6(sum(t.map((r) => r.remorph.fees24h))) : null, n: t.length };
    }), "Σ remorph.costSol24h (network fees and bin-array rent of re-morphs); avgSol = cost ÷ re-morphs; feesClaimedSol = Σ remorph.feesSol24h (LP fees claimed in those 24h plus unclaimed now).", freshLabel);
  add("costGateHeldNow", "performance", "Keepers held back by the cost gate right now", "count", "all",
    scoped(fresh, (xs) => { const t = xs.filter((r) => r.remorph); return { value: t.length ? t.filter((r) => r.remorph.blocked).length : null, n: t.length }; }),
    "Keepers whose latest report says a due re-morph was held back in the last 30 minutes (remorph.blocked set): it hadn't earned enough fees to pay for itself yet. A snapshot, not a running total.", freshLabel);
  {
    const lifeLabel = "all stored reports, any age (counted since each keeper's remorph.countingSince)";
    const L = (xs) => xs.filter((r) => r.remorphLife);
    add("remorphsTotal", "performance", "Re-morphs executed (all time)", "count", "all",
      scoped(rows, (xs) => {
        const t = L(xs); if (!t.length) return { value: null, n: 0, note: older(0, xs.length) };
        const tot = sum(t.map((r) => r.remorphLife.total)), cost = sum(t.map((r) => r.remorphLife.cost));
        return { value: tot, n: t.length, mainPool: sum(t.map((r) => r.remorphLife.main || 0)), failed: sum(t.map((r) => r.remorphLife.failed)), costSol: r6(cost),
          avgCostSol: tot > 0 ? r6(cost / tot) : null, feesClaimedSol: r6(sum(t.map((r) => r.remorphLife.fees))), since: (() => { const v = t.map((r) => r.remorphLife.since).filter((x) => x > 0); return v.length ? Math.min(...v) : null; })(), note: older(t.length, xs.length) };
      }),
      "Re-morph batches that went through (remorph.total: the main pool's and the 2% pool's; mainPool = main pool only), since each keeper started counting. failed = attempts that stopped after sending something. costSol = network fees and bin-array rent of all of them (failed included), avgCostSol = costSol ÷ re-morphs, feesClaimedSol = LP fees they claimed.", lifeLabel);
    add("remorphsBlockedTotal", "performance", "Re-morphs held back by the cost gate (all time)", "count", "all",
      scoped(rows, (xs) => {
        const t = L(xs).filter((r) => r.remorphLife.blocked != null); if (!t.length) return { value: null, n: 0, note: older(0, xs.length) };
        return { value: sum(t.map((r) => r.remorphLife.blocked)), n: t.length, checks: sum(t.map((r) => r.remorphLife.blockedChecks || 0)), note: older(t.length, xs.length) };
      }),
      "Due re-morphs the cost gate held back (remorph.blockedTotal): counted once per hold, until the next re-morph goes through, so a re-morph waited out over many checks counts once. checks = every check at which one was held (remorph.blockedChecks, which older keepers counted before this total existed). The proof that 'only re-morph when it pays' is working: compare with remorphsTotal.", lifeLabel);
  }
  add("rangeRescues", "performance", "Range Rescues", "count", "all",
    scoped(inWin, (xs) => ({ value: xs.length ? sum(xs.map((r) => r.range.rescues)) : null, n: xs.length })),
    "Re-morphs Range Rescue made past the daily cap to get price back inside the shape, since each keeper started counting. Σ armor.range.rescues.", winLabel);

  // ---- capital ----
  const day1 = rows.filter((r) => r.age <= DAY && r.age >= -10 * 60_000);
  add("tvlSol", "capital", "Value in Morph positions (TVL)", "SOL", "all",
    scoped(day1, (xs) => { const t = T(xs); return { value: t.length ? r6(sum(t.map((r) => r.truth.value))) : null, n: t.length }; }),
    "What the positions are worth (SOL plus coin at the pool price, unclaimed fees included) as of each keeper's latest report, keepers that reported in the last 24 hours only (a keeper that stopped isn't counted as still holding). Σ armor.truth.valueSol.", "latest report of each keeper that reported in the last 24 hours");
  add("positionSize", "capital", "Position size, median vs average", "SOL", "all",
    scoped(inWin, (xs) => { const v = T(xs).map((r) => r.truth.value); return { value: r6(median(v)), average: r6(mean(v)), n: v.length }; }),
    "value = median position (armor.truth.valueSol), average = mean. A big gap means a few large positions carry the total.", winLabel);
  add("addedSol", "capital", "SOL added after tracking began", "SOL", "all",
    scoped(inWin, (xs) => { const t = T(xs); return { value: t.length ? r6(sum(t.map((r) => r.truth.putIn))) : null, n: t.length }; }),
    "SOL the keepers added from their wallets after each Truth Card started (armor.truth.putInSol). The starting deposit isn't in it (see solDeposited).", winLabel);
  add("creatorFeesSol", "capital", "Creator fees put into pools", "SOL", "all",
    scoped(inWin, (xs) => { const t = T(xs); return { value: t.length ? r6(sum(t.map((r) => r.truth.creatorFees))) : null, n: t.length }; }),
    "Creator fees the keepers claimed and put into the pool as liquidity (armor.truth.creatorFeesSol). They count as 'put in' on the holding side too, so they don't flatter vs holding.", winLabel);
  // ---- deposits at the time: the chain backfill first (netlify/lib/backfill.mjs), else the keeper's own Truth Card ----
  {
    const inWinKeys = new Set(T(inWin).map((r) => r.key));
    const entryOf = (r) => { const e = deposits && typeof deposits === "object" ? deposits[r.key] : null; return e && typeof e === "object" ? e : null; };
    const chainOf = (r) => {
      const e = entryOf(r); if (!e || e.complete !== true || e.error || !e.deposited) return null;
      const d = num(e.deposited.valueSol), ds = num(e.deposited.sol), rt = num(e.returned?.valueSol), rs = num(e.returned?.sol);
      return d == null || d < 0 ? null : { value: d, sol: Math.max(0, ds || 0), returned: Math.max(0, rt || 0), returnedSol: Math.max(0, rs || 0), method: e.method === "hosted" ? "hosted" : "selfRun", priceMissing: num(e.priceMissing) || 0, skipped: Math.max(0, num(e.skipped) || 0) };
    };
    // a Truth Card's deposit at its own price, without creator fees (they're not the user's money): the pool when the card
    // started plus what was added after. Not the first deposit if the card started later.
    const cardOf = (r) => (r.truth?.deposited != null && r.truth.deposited >= 0 ? { value: Math.max(0, r.truth.deposited - (r.truth.creatorFees || 0)), sol: r.truth.baseSol != null ? Math.max(0, r.truth.baseSol + (r.truth.putIn || 0)) : null } : null);
    const depOf = (r) => { const c = chainOf(r); if (c) return { src: "chain", ...c }; const k = cardOf(r); return k ? { src: "card", ...k } : null; };
    const depAgg = (xs) => {
      const d = xs.map((r) => ({ r, d: depOf(r) })).filter((x) => x.d);
      const chain = d.filter((x) => x.d.src === "chain"), card = d.length - chain.length;
      const pending = xs.filter((r) => { const e = entryOf(r); return e && e.complete !== true; }).length;
      const notes = [xs.length > d.length ? `not known yet for ${xs.length - d.length} of ${xs.length} keepers${pending ? ` (${pending} still being read from the chain)` : ""}, so this is a floor` : null,
        card ? `${card} from the keeper's Truth Card (the pool when the card started plus what was added after; earlier deposits not in it)` : null,
        chain.some((x) => x.d.priceMissing > 0) ? "some coin deposits had no price to value them at and count as 0 SOL" : null,
        chain.some((x) => x.d.skipped > 0) ? `${sum(chain.map((x) => x.d.skipped))} transaction(s) the RPC never returned were skipped` : null].filter(Boolean);
      const w = d.filter((x) => inWinKeys.has(x.r.key)), wOf = xs.filter((r) => inWinKeys.has(r.key)).length, wc = w.filter((x) => x.d.src === "chain");
      const sols = d.map((x) => x.d.sol);
      return { value: d.length ? r6(sum(d.map((x) => x.d.value))) : null, n: d.length, of: xs.length,
        solOnly: d.length && sols.every((x) => x != null) ? r6(sum(sols)) : null, fromChain: chain.length, fromCard: card,
        // the same keepers as the tripod (Truth Card, reported in the window): complete when n === of
        // fromChain / solOnly: the post only says "deposited" when every one of them was read from the chain (a Truth Card
        // misses deposits made before it started)
        inWindow: { value: w.length ? r6(sum(w.map((x) => x.d.value))) : null, n: w.length, of: wOf, fromChain: wc.length, solOnly: wc.length ? r6(sum(wc.map((x) => x.d.sol))) : null,
          clean: wc.length > 0 && wc.every((x) => !(x.d.priceMissing > 0) && !(x.d.skipped > 0)) },
        note: notes.length ? notes.join("; ") : null };
    };
    const allTime = "all time: every verified keeper's latest report, any age";
    add("solDeposited", "capital", "Deposited, in SOL at the price it went in", "SOL", "all", scoped(rows, depAgg),
      "What users put into their positions, valued in SOL when it went in (SOL as SOL, coin at the pool's price at that moment), not at today's price. Read from the chain by the deposit backfill: a hosted keeper's deposits are the owner's transfers into its keeper wallet; a self-run keeper's are the liquidity it added beyond what it had taken out of the same pools (re-morphs, compounding, Fee Ladder moves and creator fees don't count; coin the keeper adds from the wallet's own holdings, such as a market-maker top-up of the dev's coin, does count, as money put in). Money taken out and put back in later counts once, so gross deposits and returns are floors; netDeposited is the steadier figure. A keeper not backfilled yet uses its Truth Card (armor.truth.depositedSol minus creator fees). solOnly = the SOL part alone. fromChain / fromCard = keepers each way. inWindow = the tripod's keepers only. putInSol is the same money valued at today's price.", allTime);
    const retAgg = (xs) => {
      const c = xs.map((r) => ({ r, c: chainOf(r) })).filter((x) => x.c);
      return { value: c.length ? r6(sum(c.map((x) => x.c.returned))) : null, n: c.length, of: xs.length, solOnly: c.length ? r6(sum(c.map((x) => x.c.returnedSol))) : null,
        hosted: c.filter((x) => x.c.method === "hosted").length, selfRun: c.filter((x) => x.c.method === "selfRun").length,
        note: xs.length > c.length ? `read from the chain for ${c.length} of ${xs.length} keepers so far, so this is a floor` : null };
    };
    add("solReturned", "capital", "Returned to users (withdrawals and claims)", "SOL", "all", scoped(rows, retAgg),
      "What went back to users, valued in SOL when it left: for a hosted keeper, everything its keeper wallet sent to the owner's wallet (withdrawals and the fee split's owner share); for a self-run keeper, what it took out of its positions (liquidity and LP fees) and didn't put back, with its coin valued at the latest pool price the backfill saw (not when it came out). Chain backfill only. solOnly = the SOL part alone.", allTime);
    add("netDeposited", "capital", "Net deposited (deposited − returned)", "SOL", "all",
      scoped(rows, (xs) => { const c = xs.map(chainOf).filter(Boolean); return { value: c.length ? r6(sum(c.map((x) => x.value - x.returned))) : null, n: c.length, of: xs.length }; }),
      "solDeposited − solReturned for the keepers read from the chain (same keepers on both sides). Money taken out and put back in nets out here even where the gross figures can't tell it apart.", allTime);
    rowDeposit = depOf;
  }

  // ---- traction ----
  const keyDays = daysByKey(dailyKeys, new Set(rows.map((r) => r.key)));
  const walletSets = (xs) => ({ users: new Set(xs.filter((r) => r.scope === "users").map((r) => r.owner)), project: new Set(xs.filter((r) => r.scope === "project").map((r) => r.owner)) });
  const walletStat = (xs) => { const s = walletSets(xs); return { value: s.users.size, n: xs.filter((r) => r.scope === "users").length, byScope: { users: { value: s.users.size }, project: { value: s.project.size } } }; };
  add("walletsEver", "traction", "Wallets that ran a Morph keeper", "wallets", "users", walletStat(rows),
    "Unique wallets with a verified keeper that signed at least one report (a hosted keeper counts for the wallet that owns it). n = keeper positions. Project wallets are left out of value.", "all stored reports, any age");
  for (const [id, label, ms, w] of [["keepersRunningNow", "Keepers running now", o.runningMinutes * 60_000, `reported in the last ${o.runningMinutes} minutes`],
    ["keepers24h", "Keepers that reported, last 24h", DAY, "reported in the last 24 hours"], ["keepers7d", "Keepers that reported, last 7 days", 7 * DAY, "reported in the last 7 days"]]) {
    const xs = rows.filter((r) => r.age <= ms && r.age >= -10 * 60_000), s = walletSets(xs);
    add(id, "traction", label, "keepers", "all", { value: xs.length, n: xs.length, wallets: new Set(xs.map((r) => r.owner)).size, byScope: { users: { value: xs.filter((r) => r.scope === "users").length, wallets: s.users.size }, project: { value: xs.filter((r) => r.scope === "project").length, wallets: s.project.size } } },
      "Keeper positions whose signed report arrived in the window (actually running, not just downloaded). wallets = unique wallets that own them (a hosted keeper counts for its owner); byScope.wallets = the same, users / ours.", w);
  }
  {
    const s = (xs) => new Set(xs.map((r) => r.mint || r.pool));
    const all = s(inWin), users = s(inWin.filter((r) => r.scope === "users")), project = s(inWin.filter((r) => r.scope === "project"));
    add("coinsWithLiquidity", "traction", "Coins carrying Morph liquidity", "coins", "all", { value: all.size, n: inWin.length, byScope: { users: { value: users.size }, project: { value: project.size } } },
      "Distinct coins (by mint, or pool when the mint isn't known) with a verified keeper that reported in the window.", winLabel);
    const built = new Set((coins || []).filter((c) => B58.test(c?.mint || "")).map((c) => c.mint));
    add("coinsBuilt", "traction", "Coins Morph has built liquidity for", "coins", "all", { value: built.size, n: (coins || []).length },
      "Distinct coins in the deploy registry (a Morph deploy or re-morph was built for them). A build isn't proof it landed on-chain; coinsWithLiquidity is the stricter number.", "all time");
    // pools Morph created, from the keepers' reports (poolsCreated): any age, one count per pool
    const cr = rows.flatMap((r) => r.poolsCreated.map((c) => ({ ...c, scope: r.scope })));
    const uniq = (xs) => new Set(xs.map((c) => c.pool)).size;
    const reporting = rows.filter((r) => r.remorphLife || r.poolsCreated.length).length; // keepers on a version that can report it
    add("poolsCreated", "traction", "Pools created by Morph for coins that had none", "pools", "all",
      { value: cr.some((c) => c.hadNone) ? uniq(cr.filter((c) => c.hadNone)) : null, n: cr.filter((c) => c.hadNone).length,
        mainCreated: uniq(cr.filter((c) => c.role === "main")), twoPctCreated: uniq(cr.filter((c) => c.role === "backstop")),
        byScope: { users: { value: uniq(cr.filter((c) => c.hadNone && c.scope === "users")) }, project: { value: uniq(cr.filter((c) => c.hadNone && c.scope === "project")) } },
        note: older(reporting, rows.length) },
      "Main pools a verified keeper reports Morph's site created for a coin that had no pool (poolsCreated[] role main, hadNone; written into the keeper's settings at setup). twoPctCreated = 2% pools keepers created themselves (role backstop: the coin already had its main pool). Pools made before keepers reported this aren't counted.", "all stored reports, any age");
  }
  // first seen / retention from the daily snapshot keys (day:<YYYY-MM-DD>:<pool>:<keeper wallet>)
  {
    const rowBy = new Map(rows.map((r) => [r.key, r]));
    const days = keyDays;
    const allDays = [...days.values()].flatMap((s) => [...s]).sort();
    const start = allDays[0] || null;
    // a wallet's first day = its earliest keeper's first day; wallets already running on the first tracked day aren't "new"
    const firstOfWallet = new Map();
    for (const [k, s] of days) {
      const r = rowBy.get(k); if (r.scope !== "users") continue;
      const f = [...s].sort()[0];
      if (!firstOfWallet.has(r.owner) || f < firstOfWallet.get(r.owner)) firstOfWallet.set(r.owner, f);
    }
    const today = dayOf(now), perDay = [];
    for (let i = 13; i >= 0; i--) {
      const d = dayOf(now - i * DAY);
      perDay.push({ day: d, wallets: start && d > start ? [...firstOfWallet.values()].filter((f) => f === d).length : null });
    }
    const last7 = perDay.slice(-7), prev7 = perDay.slice(-14, -7);
    const tot = (xs) => (xs.every((x) => x.wallets == null) ? null : sum(xs.map((x) => x.wallets || 0)));
    add("newWallets7d", "traction", "New wallets, last 7 days", "wallets", "users",
      { value: tot(last7), n: firstOfWallet.size, previous7d: tot(prev7), perDay },
      `User wallets whose first keeper report (daily snapshots) fell in the last 7 days. Wallets already reporting on the first tracked day (${start || "none yet"}) are never counted as new. perDay: null = before tracking.`,
      `daily snapshots since ${start || "—"}`, { trackedSince: start });
    // new keeper positions (one per pool and keeper wallet): the UTC day of its first daily snapshot, the same rule as
    // new wallets (keepers already reporting on the first tracked day are never new). /api/swarm only takes a report
    // within 10 minutes of its own clock, so that day is the server's, not the keeper's.
    const firstOfKey = new Map([...days].map(([k, s]) => [k, [...s].sort()[0]]));
    const newKeys = (from, to, scope) => [...firstOfKey].filter(([k, f]) => start && f > start && f >= from && f <= to && (!scope || rowBy.get(k).scope === scope));
    const posPerDay = perDay.map(({ day: d }) => ({ day: d, positions: start && d > start ? newKeys(d, d).length : null }));
    const posTot = (xs) => (xs.every((x) => x.positions == null) ? null : sum(xs.map((x) => x.positions || 0)));
    const from7 = perDay[perDay.length - 7].day, from14 = perDay[0].day, to14 = perDay[perDay.length - 8].day;
    const sinceLabel = (from) => (start && start >= from ? `since ${start} (daily tracking began then)` : "last 7 days");
    add("newPositions7d", "traction", "New Morph LP positions, last 7 days", "positions", "all",
      { value: posTot(posPerDay.slice(-7)), n: firstOfKey.size, previous7d: posTot(posPerDay.slice(-14, -7)), perDay: posPerDay,
        byScope: { users: { value: start ? newKeys(from7, today, "users").length : null }, project: { value: start ? newKeys(from7, today, "project").length : null } },
        previousByScope: { users: start ? newKeys(from14, to14, "users").length : null } },
      `Verified keeper positions (one per pool and keeper wallet: a keeper that runs a coin's liquidity) whose first report (daily snapshots) fell in the last 7 UTC days, today included. Keepers already reporting on the first tracked day (${start || "none yet"}) are never counted as new. A keeper's own Meteora positions, re-made at every re-morph, aren't counted: this is new keepers, not transactions. perDay: null = before tracking.`,
      `daily snapshots, ${sinceLabel(from7)}`, { trackedSince: start });
    {
      // the last 24 hours: first seen today (UTC) is inside it; first seen yesterday is inside it only if the keeper's own
      // Truth Card started within the last 24 hours (armor.truth.since); one that doesn't say isn't counted (a floor)
      const yday = dayOf(now - DAY), since = (k) => { const v = num(rowBy.get(k)?.truth?.since); return v > 0 ? v : null; };
      const pick = (scope) => {
        const ks = newKeys(yday, today, scope);
        // the card's start must fall on that first day (a card started later was reset: when it was first seen isn't known)
        const onDay = (k) => since(k) != null && dayOf(since(k)) === yday;
        const inside = ks.filter(([k, f]) => f === today || (onDay(k) && since(k) >= now - DAY));
        return { value: start ? inside.length : null, unsure: ks.filter(([k, f]) => f === yday && !onDay(k) && !(since(k) != null && since(k) < now - DAY)).length };
      };
      const a = pick(), u = pick("users"), pr = pick("project");
      add("newPositions24h", "traction", "New Morph LP positions, last 24h", "positions", "all",
        { value: a.value, n: firstOfKey.size, byScope: { users: { value: u.value }, project: { value: pr.value } },
          note: a.unsure ? `${a.unsure} keeper${a.unsure === 1 ? "" : "s"} first seen yesterday (UTC) ${a.unsure === 1 ? "doesn't" : "don't"} say when ${a.unsure === 1 ? "it" : "they"} started, so ${a.unsure === 1 ? "it isn't" : "they aren't"} counted: this is a floor` : null },
        "Verified keeper positions first seen in the last 24 hours: first daily snapshot today (UTC), or yesterday with the keeper's Truth Card started within the last 24 hours (armor.truth.since). Same rules as newPositions7d.",
        `daily snapshots${start ? "" : " (none yet)"}`, { trackedSince: start });
    }
    // retention: keepers first seen 7+ days ago that still reported 7 or more days after that
    const cohort = [];
    for (const [k, s] of days) {
      const f = [...s].sort()[0];
      if (Date.parse(`${f}T00:00:00Z`) + 7 * DAY > Date.parse(`${today}T00:00:00Z`)) continue;
      const r = rowBy.get(k), late = [...s].some((d) => Date.parse(`${d}T00:00:00Z`) >= Date.parse(`${f}T00:00:00Z`) + 7 * DAY) || r.at >= Date.parse(`${f}T00:00:00Z`) + 7 * DAY;
      cohort.push({ scope: r.scope, late, now: r.age <= DAY });
    }
    const ret = (xs) => ({ value: xs.length ? r2((xs.filter((x) => x.late).length / xs.length) * 100) : null, n: xs.length, retained: xs.filter((x) => x.late).length, stillRunning24h: xs.filter((x) => x.now).length });
    add("retention7d", "traction", "Keepers still reporting 7 days after they started", "%", "users",
      { ...ret(cohort.filter((x) => x.scope === "users")), byScope: { all: ret(cohort), project: ret(cohort.filter((x) => x.scope === "project")) } },
      "Of keepers first seen in the daily snapshots at least 7 days ago (n), the share that still reported 7 or more days after their first day. stillRunning24h = of those, reported in the last 24 hours.",
      `daily snapshots since ${start || "—"}`);
  }
  // ---- volume traded in the pools Morph manages (everyone's trading, from Meteora; see MIN_POOL_SHARE) ----
  const volumeFlags = [];
  {
    const pv = poolVolume && typeof poolVolume === "object" ? poolVolume : null;
    // the two token mints of a pool, from Meteora's answer (sorted), or null
    const pairOf = (p) => { const e = pv?.[p]; return e && typeof e === "object" && e.ok === true && Array.isArray(e.mints) && e.mints.length === 2 && e.mints.every((x) => typeof x === "string") ? [...e.mints].sort().join(":") : null; };
    // a users' row's 2% pool is self-reported (report.backstopPool) and the on-chain check may not have looked in it, so it
    // counts only when Meteora says it is the same pair as the row's main pool; the project's own are trusted
    const bpWhy = (r) => {
      if (r.scope === "project") return null;
      const a = pairOf(r.pool), b = pairOf(r.backstopPool);
      return a && b ? (a === b ? null : "pairMismatch") : "pairUnknown";
    };
    // pool -> { scope, sol (verified Morph liquidity in it, SOL), rows, why }: a users' row's value is the smaller of its
    // on-chain value (all the wallet's positions there, maybe from an older look) and its Truth Card's (what Morph's keeper
    // runs); a row's value covers its main pool and its 2% pool together (the lenient side). why: set when no row backs the
    // pool (only rows naming it as an unconfirmed 2% pool)
    const managed = (list) => {
      const m = new Map();
      for (const r of list) for (const [p, isBp] of [[r.pool, false], [r.backstopPool, true]]) {
        if (!p) continue;
        const e = m.get(p) || { pool: p, scope: "users", sol: 0, rows: [], why: null, backed: false };
        const bad = isBp ? bpWhy(r) : null;
        m.set(p, e);
        if (bad) { if (!e.backed) e.why = e.why || bad; continue; }
        e.backed = true; e.why = null;
        if (r.scope === "project") e.scope = "project";
        const c = num(r.chain?.sol), t = num(r.truth?.value);
        const v = r.scope === "users" ? (c != null && t != null ? Math.min(c, t) : c ?? t) : t;
        if (v != null && v > 0) e.sol += v;
        e.rows.push(r);
      }
      return [...m.values()];
    };
    const solUsdOf = (e) => (num(e?.solUsd) > 0 ? num(e.solUsd) : null);
    // Meteora's entry for a managed pool, or why it's left out
    const judgePool = (mp) => {
      if (!mp.backed) return { why: mp.why || "pairUnknown" };
      const e = pv ? pv[mp.pool] : null;
      if (!e || typeof e !== "object") return { why: pv ? "notFetched" : "apiNotRead" };
      if (e.ok !== true) return { why: typeof e.error === "string" && /^[a-zA-Z]{1,24}$/.test(e.error) ? e.error : "apiError" };
      if (num(e.vol24Usd) == null) return { why: "missingFields" };
      // the share rule applies to every pool but the MORPH pools themselves (main and 2%): a project keeper with 1 SOL in
      // another coin's busy pool (e.g. a showcase) must not add that pool's whole volume
      if (mp.scope === "users" || !(mp.pool === PROJECT.mainPool || mp.pool === PROJECT.backstopPool)) {
        const su = solUsdOf(e), tvl = num(e.tvlUsd);
        if (!su || !(tvl > 0)) return { why: "shareUnknown" };
        if (mp.sol / (tvl / su) < MIN_POOL_SHARE) return { why: "morphShareBelowMin" };
      }
      return { e };
    };
    const leftOut = (why) => Object.entries(why).map(([k, v]) => `${v} ${k}`).join(", ");
    const floorNote = (of, n, why) => (of > n ? `${of - n} of ${of} pools left out (${leftOut(why)}), so this is a floor` : null);
    const oldest = (xs) => (xs.length ? Math.min(...xs.map((x) => num(x.e.at) || now)) : null);

    // when Morph ran in a pool: from the start of its first keeper's first day (daily snapshots; else the day of its latest
    // report), later if its Truth Card started later that day (armor.truth.since, which can't move it outside that day),
    // to its newest report
    const CANDLE = 4 * HOUR;
    const presence = (mp) => {
      let start = Infinity, end = 0;
      for (const r of mp.rows) {
        const first = [...(keyDays.get(r.key) || [])].sort()[0] || dayOf(r.at), d0 = Date.parse(`${first}T00:00:00Z`);
        const since = num(r.truth?.since);
        start = Math.min(start, since > 0 ? Math.min(Math.max(since, d0), d0 + DAY) : d0);
        end = Math.max(end, r.at);
      }
      return { start, end };
    };
    // 24h: Meteora's rolling 24h volume of each pool with a verified keeper that reported in the last 24 hours. A pool
    // Morph started in, or stopped reporting in (no report for freshHours), within those 24 hours counts only the 4-hour
    // candles that overlap the time Morph was there (whole candles: up to 4 hours more, never the whole day); without
    // candles such a pool is left out ("partialNoCandles")
    const agg24 = (pools) => {
      const why = {}, got = [];
      for (const mp of pools) {
        const j = judgePool(mp);
        if (!j.e) { why[j.why] = (why[j.why] || 0) + 1; continue; }
        const { start, end } = presence(mp), from = Math.max(now - DAY, start), to = end >= now - o.freshHours * HOUR ? now : Math.min(now, end);
        if (from <= now - DAY && to === now) { got.push({ mp, e: j.e, vol: num(j.e.vol24Usd), part: false }); continue; }
        if (!Array.isArray(j.e.candles)) { why.partialNoCandles = (why.partialNoCandles || 0) + 1; continue; }
        let vol = 0;
        for (const c of j.e.candles) {
          const t = num(Array.isArray(c) ? c[0] : null) * 1000, v = num(Array.isArray(c) ? c[1] : null);
          if (!(t + CANDLE > from) || !(t <= to) || v == null || v < 0) continue;
          vol += v;
        }
        got.push({ mp, e: j.e, vol: Math.min(vol, num(j.e.vol24Usd)), part: true }); // never more than the pool's whole 24h
      }
      const usd = got.map((x) => x.vol), fees = got.map((x) => (x.part ? null : num(x.e.fees24Usd)));
      return { value: got.length ? r2(sum(usd)) : null, n: got.length, of: pools.length, partial: got.filter((x) => x.part).length,
        valueSol: got.length && got.every((x) => solUsdOf(x.e)) ? r6(sum(got.map((x) => x.vol / solUsdOf(x.e)))) : null,
        feesUsd: got.length && fees.every((f) => f != null) ? r2(sum(fees)) : null,
        tvlUsd: got.length && got.every((x) => num(x.e.tvlUsd) != null) ? r2(sum(got.map((x) => num(x.e.tvlUsd)))) : null,
        leftOut: why, asOf: oldest(got), stale: got.filter((x) => x.e.stale).length, note: floorNote(pools.length, got.length, why), _got: got };
    };
    // 7d: Meteora's 4-hour candles of the last 7 days, counted only on UTC days a verified keeper reported in that pool
    // (daily snapshots, plus the day of each keeper's latest report), so trading from before Morph ran there isn't counted
    const tracked = [...keyDays.values()].flatMap((x) => [...x]).sort()[0] || null;
    const from = now - 7 * DAY;
    const agg7 = (pools) => {
      const why = {}, got = [];
      for (const mp of pools) {
        const j = judgePool(mp);
        if (!j.e) { why[j.why] = (why[j.why] || 0) + 1; continue; }
        if (!Array.isArray(j.e.candles)) { why.noCandles = (why.noCandles || 0) + 1; continue; }
        const on = new Set(mp.rows.flatMap((r) => [...(keyDays.get(r.key) || []), dayOf(r.at)]));
        let usd = 0, skipped = 0;
        for (const c of j.e.candles) {
          const t = num(Array.isArray(c) ? c[0] : null) * 1000, v = num(Array.isArray(c) ? c[1] : null);
          if (!(t >= from) || t > now || v == null || v < 0) continue;
          if (on.has(dayOf(t))) usd += v; else skipped += v;
        }
        got.push({ mp, e: j.e, usd, skipped });
      }
      return { value: got.length ? r2(sum(got.map((x) => x.usd))) : null, n: got.length, of: pools.length,
        valueSol: got.length && got.every((x) => solUsdOf(x.e)) ? r6(sum(got.map((x) => x.usd / solUsdOf(x.e)))) : null,
        notCountedUsd: got.length ? r2(sum(got.map((x) => x.skipped))) : null,
        leftOut: why, asOf: oldest(got), stale: got.filter((x) => x.e.stale).length, note: floorNote(pools.length, got.length, why), _got: got };
    };
    const scopedPools = (pools, agg) => {
      const all = agg(pools), users = agg(pools.filter((p) => p.scope === "users")), project = agg(pools.filter((p) => p.scope === "project"));
      const c = concentration(users._got.map((x) => ({ x: x.usd ?? x.vol, pool: x.mp.pool })));
      if (c) users.concentration = c;
      for (const x of [all, users, project]) delete x._got;
      return { ...all, byScope: { users, project } };
    };
    const def = "Everyone's trading (all traders, not only Morph's, and not volume Morph caused) in the Meteora DLMM pools that verified Morph keepers run: each keeper's main pool and its 2% pool (a users' 2% pool only when Meteora shows it is the same pair as the main pool). Meteora's own figures, in USD (https://dlmm.datapi.meteora.ag/pools/<pool>); valueSol = the same at each pool's SOL price. A users' pool counts only if the verified Morph liquidity in it (the smaller of the on-chain value and the keeper's Truth Card) is at least " + MIN_POOL_SHARE * 100 + "% of the pool's TVL (this applies to the project's own keepers too, except in the MORPH pools themselves, which always count). n = pools counted, of = pools Morph's keepers run; leftOut says why the rest aren't in it.";
    const v24 = scopedPools(managed(day1), agg24);
    add("volume24hUsd", "traction", "Traded in pools Morph manages (all traders), last 24h", "USD", "all", v24,
      def + " Last 24h: Meteora's rolling 24-hour volume of each pool with a verified keeper that reported in the last 24 hours; a pool Morph started in, or stopped reporting in, within those 24 hours counts only the 4-hour candles that overlap the time Morph ran there (partial = how many; whole candles, so up to 4 hours more). feesUsd = LP fees traders paid in those pools (to every LP, not only Morph; unknown when any pool is partial), tvlUsd = their total value locked.",
      "Meteora's rolling 24 hours, pools with a keeper that reported in the last 24 hours");
    const v7 = scopedPools(managed(inWin), agg7);
    const since7 = tracked && tracked > dayOf(from) ? tracked : null;
    add("volume7dUsd", "traction", since7 ? `Traded in pools Morph manages (all traders), since ${since7}` : "Traded in pools Morph manages (all traders), last 7 days", "USD", "all", v7,
      def + ` Last 7 days: the sum of Meteora's 4-hour candles (/pools/<pool>/ohlcv, timeframe 4h) that started in the last 7 days, counted only on UTC days a verified keeper reported in that pool (daily snapshots, and the day of its latest report), so trading from before Morph ran there isn't in it${since7 ? `; daily tracking began ${since7}, so earlier days aren't known and the window starts then` : ""}. notCountedUsd = the pools' volume on days no keeper reported there.`,
      since7 ? `4-hour candles since ${since7}, days a keeper reported` : "4-hour candles, last 7 days, days a keeper reported", { since: since7 || dayOf(from), trackedSince: since7, candleHours: 4 });
    for (const [id, st] of [["volume24hUsd", stats.volume24hUsd], ["volume7dUsd", stats.volume7dUsd]]) {
      const c = st.byScope?.users?.concentration;
      if (c) volumeFlags.push({ stat: id, scope: "users", ...c, note: `one users' pool (${c.pool}) is ${Math.round(c.share * 100)}% of this users' total (by size, n = ${c.n})` });
    }
  }
  {
    const st = {}; for (const h of hosted || []) if (h?.status) st[h.status] = (st[h.status] || 0) + 1;
    const users = (hosted || []).filter((h) => h && !proj.has(h.owner) && !proj.has(h.keeper));
    add("hostedKeepers", "traction", "Hosted keepers (Morph Guardian) running", "keepers", "users",
      { value: users.filter((h) => h.status === "running").length, n: users.length, byStatus: st },
      "Hosted keeper records with status running (users only; byStatus counts every record, project included).", "now");
  }

  // ---- leaderboards (positions; never wallet addresses) ----
  const posOf = (r) => ({
    pool: r.pool, mint: r.mint, symbol: r.mint && symbols?.[r.mint] ? String(symbols[r.mint]).slice(0, 12) : null, scope: r.scope, hosted: r.hosted,
    valueSol: r.truth ? r6(r.truth.value) : null, holdSol: r.truth ? r6(r.truth.hold) : null, feesSol: r.truth ? r6(r.truth.fees) : null,
    priceMoveSol: r.truth ? r6(r.truth.priceMove) : null, networkFeesSol: r.truth ? r6(r.truth.networkFees) : null,
    vsHoldSol: r.truth ? r6(r.truth.vsHold) : null, vsHoldPct: r.truth ? r2(r.truth.vsHoldPct) : null, days: r.truth?.days ?? null,
    inRange7d: r.range.pct7d, pumpAndDump: r.pump && r.dump,
  });
  const pos = T(inWin).map(posOf);
  const top = (xs, k, n = 5) => xs.slice().sort((a, b) => b[k] - a[k]).slice(0, n);
  const lbWeek = inWin.filter((r) => r.range.pct7d != null && r.range.trackedHours >= 168);
  const leaderboards = {
    topByFees: top(pos, "feesSol"),
    topByVsHoldPct: top(pos.filter((p) => (p.days ?? 0) >= 1 && (p.holdSol ?? 0) >= MIN_PCT_HOLD_SOL), "vsHoldPct"),
    biggestWin: { users: top(pos.filter((p) => p.scope === "users"), "vsHoldSol", 1)[0] || null, all: top(pos, "vsHoldSol", 1)[0] || null },
    biggestLoss: { users: pos.filter((p) => p.scope === "users").sort((a, b) => a.vsHoldSol - b.vsHoldSol)[0] || null, all: pos.slice().sort((a, b) => a.vsHoldSol - b.vsHoldSol)[0] || null },
    inRange90Week: lbWeek.filter((r) => r.range.pct7d > 90).map(posOf),
    pumpAndDump: inWin.filter((r) => r.pump && r.dump).map(posOf),
  };
  add("inRange90Week", "leaderboard", "Coins kept over 90% in range for a week", "keepers", "all",
    { value: leaderboards.inRange90Week.length, n: lbWeek.length },
    "Keepers whose 7-day time in range (armor.range.pct7d) is above 90%, out of keepers with at least 168 hourly range buckets (n) so the week is really covered.", winLabel);
  add("pumpAndDump", "leaderboard", "Coins that went through a pump and a dump with the keeper on", "keepers", "all",
    { value: leaderboards.pumpAndDump.length, n: inWin.length },
    "Keepers whose own regime reader confirmed both a 'pump' and a 'dump' (15%+ moves) while running: the current regime plus its last 6 changes (regime.name, regime.changes). Older changes drop off, so this can undercount.", winLabel);

  // ---- engine ----
  const bt = (b) => b?.evolved?.test ? {
    medianOfCoinsPct: num(b.evolved.test.medianOfCoinsPct), medianAllWindowsPct: num(b.evolved.test.medianAllWindowsPct), breakEvenPct: num(b.evolved.test.breakEvenPct),
    windows: num(b.evolved.test.windows), coins: Array.isArray(b.testCoins) ? b.testCoins.length : (b.evolved.test.perCoin || []).length,
    oldMorphMedianOfCoinsPct: num(b.oldMorph?.test?.medianOfCoinsPct), generatedAt: b.generatedAt || null,
  } : null;
  const lp = bt(backtests.lp), coinMode = bt(backtests.coin);
  add("evolution2MedianPct", "engine", "Evolution 2 policy, median vs holding 50/50 (backtest)", "%", "all",
    { value: lp?.medianOfCoinsPct ?? null, n: lp?.coins ?? 0, lp, coin: coinMode },
    "Published backtest on coins the policy never trained on (results/evolution2/lp.json, evolved.test.medianOfCoinsPct): the median coin's median weekly result against holding 50/50. breakEvenPct = weeks at or above holding. coin = the stay-in-the-pool variant.",
    lp?.generatedAt ? `backtest generated ${lp.generatedAt.slice(0, 10)}` : "backtest");
  {
    const ids = ["scalper", "flank", "backstop"];
    const wins = { scalper: 0, flank: 0, backstop: 0 }, gaps = []; let judged = 0;
    for (const r of inWin) {
      const seen = new Set();
      for (const g of r.history) {
        if (!g || seen.has(g.generation)) continue; seen.add(g.generation);
        const w = g.weightsBefore || {}, net = g.net || {};
        const adj = ids.map((id) => ({ id, net: num(net[id]), w: num(w[id]) })).filter((x) => x.net != null && x.w > 0).map((x) => ({ ...x, per: x.net / x.w }));
        if (adj.length < 2 || adj.every((x) => x.net === 0)) continue; // asleep / nothing happened: no winner
        judged++;
        const best = adj.reduce((a, b) => (b.per > a.per ? b : a));
        wins[best.id]++;
        gaps.push(Math.max(...adj.map((x) => x.net)) - Math.min(...adj.map((x) => x.net)));
      }
    }
    add("swarmWinRates", "engine", "Swarm agent win rates", "%", "all",
      { value: judged ? Object.fromEntries(ids.map((id) => [id, r2((wins[id] / judged) * 100)])) : null, n: judged, wins },
      "Share of judged generations each agent won: highest net (LP fees minus price-move loss) per unit of the liquidity share it held (history[].net ÷ history[].weightsBefore). Each report keeps its last 12 generations; generations where nothing happened are skipped. n = generations.", winLabel);
    add("fittestSpreadSol", "engine", "Fittest-agent spread", "SOL", "all",
      { value: r6(median(gaps)), n: gaps.length, max: gaps.length ? r6(Math.max(...gaps)) : null },
      "Median, over judged generations, of the best agent's net minus the worst agent's net, in SOL (history[].net). Raw SOL: agents hold different shares, so part of a gap is size, not skill.", winLabel);
  }

  // ---- other ----
  add("launchArmorOnNow", "other", "Keepers in Launch Armor right now", "keepers", "all",
    scoped(rows.filter((r) => r.age <= DAY), (xs) => ({ value: xs.filter((r) => r.launchOn).length, n: xs.length })),
    "Keepers whose latest report says the launch phase is on (launch.on). A snapshot; launchArmorActivations is the running total.", "reported in the last 24 hours");
  {
    add("launchArmorActivations", "other", "Launch Armor activations (all time)", "count", "all",
      scoped(rows, (xs) => { const y = xs.filter((r) => r.launchActivations != null); return { value: y.length ? sum(y.map((r) => r.launchActivations)) : null, n: y.length, keepersActivated: y.filter((r) => r.launchActivations > 0).length, note: older(y.length, xs.length) }; }),
      "Times a keeper switched Launch Armor on for a pool's first hours (launch.activations), since each keeper started counting. keepersActivated = keepers with at least one.", "all stored reports, any age");
  }
  {
    const y = rows.filter((r) => r.ladderSwitches), lad = rows.filter((r) => r.ladder);
    const perCoin = new Map();
    for (const r of y) { const k = r.mint || r.pool; perCoin.set(k, (perCoin.get(k) || 0) + r.ladderSwitches.n); }
    add("feeLadderSwitchesTotal", "other", "Fee Ladder switches, 1% ↔ 2% pool (all time)", "moves", "all",
      { value: y.length ? sum(y.map((r) => r.ladderSwitches.n)) : null, n: y.length, lowerBound: y.some((r) => r.ladderSwitches.lowerBound),
        perCoin: [...perCoin].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => ({ mint: B58.test(k) ? k : null, symbol: symbols?.[k] ? String(symbols[k]).slice(0, 12) : null, switches: v })),
        note: older(y.length, lad.length) },
      "Moves between the main pool and the 2% pool (ladder.switches), lifetime. A keeper that ran the ladder before the counter existed starts from the moves it remembered (its last 20): lowerBound = at least one keeper had 20, so there may have been more. perCoin = the top 10 coins.", "all stored reports, any age");
  }
  {
    const evs = (guardianEvents || []).flatMap((x) => (Array.isArray(x) ? x : [])).filter((e) => e && e.kind === "pull");
    const capped = (guardianEvents || []).some((x) => Array.isArray(x) && x.length >= 50);
    add("guardianPulls", "other", "Morph Guardian pulls (dump protection)", "pulls", "all",
      { value: evs.length, n: (guardianEvents || []).length, ok: evs.filter((e) => e.ok).length, last7d: evs.filter((e) => now - num(e.at) <= 7 * DAY).length, capped },
      "Times Morph Guardian pulled a position on a fast drop (guardian events of kind 'pull'; ok = the pull's transactions went through). n = wallets with events. The store keeps the last 50 events per wallet; capped = some wallet hit that, so the total can undercount.", "stored Guardian events");
  }
  {
    const recent = inWin.flatMap((r) => r.ladderMoves.filter((t) => now - t <= 7 * DAY));
    const maybeMore = inWin.some((r) => r.ladderMoves.length >= 6 && r.ladderMoves.every((t) => now - t <= 7 * DAY));
    add("ladderMoves7d", "other", "Fee Ladder moves (1% ↔ 2% pool), last 7 days", "moves", "all",
      { value: recent.length, n: inWin.filter((r) => r.ladder).length, lowerBound: maybeMore },
      "Fee Ladder moves between the main pool and the 2% pool in the last 7 days (ladder.moves[].at). Reports keep the last 6 moves; lowerBound = a keeper's last 6 all fall inside the week, so there may be more.", winLabel);
  }
  {
    const all = rows; // fee-split counters are lifetime totals: every verified keeper's latest report, any age
    const fsRows = all.filter((r) => r.split);
    const refs = (referrals || []).filter(Boolean);
    add("treasuryPaidSol", "other", "Treasury share paid (LP fee split)", "SOL", "all",
      { value: fsRows.length ? r6(sum(fsRows.map((r) => r.split.toTreasury))) : null, n: fsRows.length, referrerPaidSol: fsRows.length ? r6(sum(fsRows.map((r) => r.split.toReferrer))) : null },
      "SOL the keepers have sent to the Morph treasury (feeSplit.toTreasury) and to referrers (feeSplit.toReferrer). Coin paid in the coin itself isn't added in (different coins can't be summed).", "all stored reports, any age");
    add("referrals", "other", "Referred keepers", "keepers", "all",
      { value: refs.filter((x) => x.kind === "lp").length, n: refs.length, coinsReferred: refs.filter((x) => x.kind === "coin").length, keepersPayingReferrer: fsRows.filter((r) => r.split.referrer).length },
      "LP keepers saved with a referrer (referrals store, kind lp); coinsReferred = coins whose dev deployed through a link; keepersPayingReferrer = reports naming a referrer.", "all time");
    add("ownerShareSol", "other", "LP fees kept by keeper owners (fee split)", "SOL", "all",
      scoped(fsRows, (xs) => ({ value: xs.length ? r6(sum(xs.map((r) => r.split.toOwner))) : null, n: xs.length })),
      "The owner's share of LP fees under a fee split, left in the owner's wallet instead of going back into the pool (feeSplit.toOwner, valued at the time). Only keepers with a fee split report it.", "all stored reports, any age");
    const ls = all.filter((r) => r.lastStand);
    add("lastStandBurnSol", "other", "Last Stand burns", "SOL", "all",
      scoped(ls, (xs) => ({ value: xs.length ? r6(sum(xs.map((r) => r.lastStand.sol))) : null, n: xs.length })),
      "Coin burned by Last Stand during slow bleeds, valued in SOL at the time of each burn (lastStand.totalSol).", "all stored reports, any age");
  }

  // ---- concentration: one users' keeper carrying more than half of a users' sum gets flagged ----
  const flags = [];
  for (const [id, list, x] of [
    ["putInSol", inWin, (r) => r.truth?.hold], ["feesSol", inWin, (r) => r.truth?.fees], ["vsHoldSol", inWin, (r) => r.truth?.vsHold],
    ["priceMoveSol", inWin, (r) => r.truth?.priceMove], ["networkFeesSol", inWin, (r) => r.truth?.networkFees],
    ["feesMinusIlSol", inWin, (r) => (r.truth ? r.truth.fees + r.truth.priceMove : null)], ["vs5050Sol", inWin, (r) => r.truth?.vs5050],
    ["compoundedSol", inWin, (r) => r.truth?.compounded], ["tvlSol", day1, (r) => r.truth?.value], ["addedSol", inWin, (r) => r.truth?.putIn],
    ["creatorFeesSol", inWin, (r) => r.truth?.creatorFees], ["solDeposited", rows, (r) => rowDeposit(r)?.value],
  ]) {
    const st = stats[id]; if (!st) continue;
    const c = concentration(list.filter((r) => r.scope === "users").map((r) => ({ x: num(x(r)), pool: r.pool })));
    if (!c) continue;
    if (st.byScope?.users) st.byScope.users.concentration = c;
    flags.push({ stat: id, scope: "users", ...c, note: `one users' keeper (pool ${c.pool}) is ${Math.round(c.share * 100)}% of this users' total (by size, n = ${c.n})` });
  }

  flags.push(...volumeFlags);
  const positions = pos.sort((a, b) => b.valueSol - a.valueSol);
  return {
    v: 1, at: now,
    window: { days: o.windowDays, freshHours: o.freshHours, runningMinutes: o.runningMinutes },
    scope: { project: "keepers owned by the project's own wallets (the dev wallet, which runs the main pool and the 2% pool, and the owner's hosted keeper wallet)", users: "every other verified keeper", projectPools: [PROJECT.mainPool, PROJECT.backstopPool] },
    sample: { stored, verified: rows.length, unverified, unverifiedReasons, malformed: bad, coveredByMainReport: covered, inWindow: { all: inWin.length, users: inWin.filter((r) => r.scope === "users").length, project: inWin.filter((r) => r.scope === "project").length }, withTruthCard: T(inWin).length,
      // users' self-run keepers whose reported hold was below what the chain says they deposited (raised to it), and
      // those the deposit backfill hasn't finished (their reported hold stands for now). null = no backfill passed in.
      holdFloor: deposits && typeof deposits === "object" ? { raised: rows.filter((r) => r.truth?.holdBasis === "chain").length, notFinished: rows.filter((r) => r.scope === "users" && !r.hosted && r.truth && !r.holdCheck?.complete).length } : null,
      // self-run users' keepers checked against the LP fees and outflow the chain shows (left out: reported fees or
      // outSol above it; reasons counts every failed check, unverifiedReasons the first per keeper); notChecked = the
      // backfill hasn't finished them with these numbers yet (counted as before). null = no backfill passed in.
      flowCheck },
    tripod: ["putInSol", "feesSol", "vsHoldSol"],
    stats, leaderboards, positions, flags,
    // a stat that has data from at least one keeper leaves this list (its own note says when older keepers don't report it)
    notComputable: NOT_COMPUTABLE.filter((x) => !(stats[x.id] && stats[x.id].n > 0)),
  };
}

export const NOT_COMPUTABLE = [
  // these six are computed once a keeper on the newer version reports them (they drop off this list when they have data)
  { id: "solDeposited", label: "Total SOL deposited by users (at the time)", reason: "The deposit backfill (read from the chain) hasn't finished any keeper in the sample yet, and no keeper's Truth Card carries the deposit at its own price (armor.truth.depositedSol).", needs: "The scheduled backfill-deposits function to finish its first pass (or keepers on the current keeper version)." },
  { id: "poolsCreated", label: "Pools created by Morph for coins that had none", reason: "The keeper can't tell who created its main pool; it reports it only when its settings say Morph's site created it (poolCreated), and no keeper in the sample does yet. /api/create-pool itself records nothing.", needs: "The setup writing poolCreated: { at, hadNone: true } into settings.json when the site created the pool (or a landed-pool record in a store)." },
  { id: "remorphsTotal", label: "Total re-morphs executed (all time)", reason: "Only newer keepers publish lifetime counters (remorph.total); none in the sample does yet.", needs: "Keepers running the current keeper version (download it again)." },
  { id: "remorphsBlockedTotal", label: "Re-morphs blocked by the cost gate (total)", reason: "Only newer keepers publish it (remorph.blockedTotal); none in the sample does yet.", needs: "Keepers running the current keeper version (download it again)." },
  { id: "launchArmorActivations", label: "Launch Armor activations (total)", reason: "Only newer keepers publish it (launch.activations); none in the sample does yet.", needs: "Keepers running the current keeper version (download it again)." },
  { id: "feeLadderSwitchesTotal", label: "Fee Ladder switches per coin (total)", reason: "Only newer keepers publish a lifetime count (ladder.switches); none in the sample does yet.", needs: "Keepers running the current keeper version (download it again)." },
  { id: "fees2pctVs1pct", label: "2% pool vs 1% pool fee revenue", reason: "LP fees are reported per agent and in total, not per pool.", needs: "Split feesTotal by pool (main vs backstopPool) in the report." },
  { id: "holderCount", label: "Holder count of managed coins", reason: "No store holds holder counts; it needs an on-chain or indexer lookup per coin.", needs: "A cached per-mint holder count (e.g. daily, from the coin reader /api/coin)." },
  { id: "volumeThroughMorph", label: "Volume that filled against Morph's positions", reason: "volume24hUsd / volume7dUsd are everyone's trading in the pools Morph manages; how much of it filled against Morph's own positions isn't measured.", needs: "Per-position swap fill accounting (fees earned ÷ fee rate gives an estimate, which these stats won't publish as volume)." },
  { id: "volume24hUsd", label: "Traded in pools Morph manages (all traders), last 24h", reason: "Meteora's pool data (dlmm.datapi.meteora.ag) couldn't be read for any pool Morph's verified keepers run this run (API down or slow, or an answer without volume), or no verified keeper reported in the last 24 hours.", needs: "Meteora's data API answering; it is retried every few minutes." },
  { id: "volume7dUsd", label: "Traded in pools Morph manages (all traders), last 7 days", reason: "Meteora's 4-hour candles (dlmm.datapi.meteora.ag/pools/<pool>/ohlcv) couldn't be read for any pool Morph's verified keepers run this run, or no verified keeper reported in the last 7 days.", needs: "Meteora's data API answering; it is retried every few minutes." },
  { id: "morphFeeShare", label: "Morph's share of the LP fees paid in those pools", reason: "Keepers report LP fees since each Truth Card started (feesSol) and a 24h figure that adds fees still unclaimed from before (remorph.feesSol24h); neither lines up with Meteora's rolling 24h pool fees (volume24hUsd.feesUsd), so a share would be a guess.", needs: "Keepers reporting LP fees earned per rolling 24h and 7d, per pool." },
  { id: "newPositions7d", label: "New Morph LP positions, last 7 days", reason: "No daily snapshot of a verified keeper is stored yet, so no keeper's first day is known.", needs: "Keepers reporting (each report writes the day's snapshot)." },
  { id: "newPositions24h", label: "New Morph LP positions, last 24h", reason: "No daily snapshot of a verified keeper is stored yet, so no keeper's first day is known.", needs: "Keepers reporting (each report writes the day's snapshot)." },
  { id: "creatorFeesToDev", label: "Creator fees to the community vs the dev", reason: "Keepers put every creator fee they claim into the pool (creatorFeesSol is that side). Creator fees a dev claims outside the keeper aren't seen.", needs: "Read each coin's creator-fee claims on-chain and compare with what keepers put in." },
  { id: "solReturned", label: "SOL returned to users (claims + refunds)", reason: "Withdrawals aren't in the keeper reports; they're read from the chain by the deposit backfill, which hasn't finished any keeper in the sample yet. Until then only the fee-split owner share is reported (see ownerShareSol).", needs: "The scheduled backfill-deposits function to finish its first pass." },
  { id: "evolvedVsPreset", label: "Evolved shape vs best Meteora preset (Spot / Curve / Bid-Ask) across N coins", reason: "`morph evolve` compares against the presets per run, but no batch over many coins has been published.", needs: "Run it over the coin set and publish the results JSON (like results/evolution2), then read it here." },
];
