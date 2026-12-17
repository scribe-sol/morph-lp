// The Arena (Roadmap 2, phase 6): the Truth Card Leaderboard and its 4-week Seasons. Pure: no network, no Blobs.
// GET /api/arena (netlify/functions/arena.mjs) reads the stores, runs the on-chain check and passes everything in;
// tests pass fixtures.
//
// Who is ranked (the same rules as /api/project-stats, by reusing its code, not a copy of it):
//   - rowsFrom() (netlify/lib/projectstats.mjs): one row per "<pool>:<keeper wallet>", only for a registered Morph coin
//     or a hosted keeper; a users' keeper also needs a passing on-chain verdict (verifyKeepers in
//     netlify/lib/verifypositions.mjs). The project's own wallets are trusted, and tagged "team" on the board.
//   - A row needs a Truth Card, at least MIN_PCT_HOLD_SOL (0.1 SOL) in its positions, and at least MIN_DAYS (7) days on
//     its card to be on the main board. Under 7 days: the rookies list. Under 0.1 SOL: counted, not shown. For a users'
//     keeper the 0.1 SOL is what the on-chain check measured (verdict.chainSol, refreshed about hourly), never the
//     self-reported holdSol; the project's own keepers are trusted (their reported hold).
//   - Ranked by signed value vs holding (%): (value now + sent out − network fees − holding everything put in) ÷
//     holding, the keeper's own Truth Card ledger (rowsFrom's truth.vsHoldPct). Ties: bigger SOL result first.
//   - Fees per SOL = LP fees ÷ SOL held (the "just hold it" value of everything put in); per day = that ÷ days.
//
// Keeper-reported vs checked (the gaming holes the Truth Card alone leaves open, closed here):
//   - Hold floor: a users' keeper's hold is max(reported holdSol, what the deposit backfill read from the chain as
//     deposited, valued at today's price) (rowsFrom with `deposits`; netlify/lib/projectstats.mjs holdFloor). Reporting a
//     smaller hold than the money that went in can't inflate the %. A keeper whose backfill hasn't finished is on the
//     board with a "checking history" tag, ranked after every fully checked row, its reported hold standing for now, and
//     can't win a badge (also a finished
//     backfill entry written before the fees / outflow numbers existed: those checks can't run yet). Hosted keepers
//     aren't floored and never "checking history": Morph Guardian runs them and signs their reports, and the owner's
//     transfers into the keeper wallet also pay its gas reserve and position rent, which never enter holdSol.
//   - Under review (shown, ranked after every row not under review, never a badge):
//       aboveFees          vs holding % > fees per SOL × 100 + REVIEW_MARGIN_PTS (50 points): beyond what LP fees can
//                          explain, with a wide margin for honest price luck
//                          (a self-run keeper's LP fees count only as far as the chain backs them, see feesAboveChain;
//                          while its claims are still being read, only the unclaimed fees the on-chain look measured)
//       valueAboveChain    the reported value (less its bounded dust, as the on-chain check does) is more than 25% above
//                          what the chain measured: a look before the report only within REVIEW_NEAR_MS (30 min) of it;
//                          a look after it (the keeper stopped reporting) always: the first look after the report if
//                          within REVIEW_AFTER_MS (2 h), else the latest look (valueLook)
//       feesAboveChain     self-run only: reported LP fees above what the chain backs × 1.25 + 0.02 SOL (fees claimed
//                          since the card started, read by the deposit backfill, plus the unclaimed fees in the positions;
//                          netlify/lib/projectstats.mjs flowReview)
//       outAboveChain      self-run only: reported outSol above what the backfill saw leave for outside wallets × 1.25 +
//                          0.02 SOL (plus any reported hold above the chain's deposits: money put back in counts once)
//       holdBelowDeposits  the reported hold is more than 25% under the chain's deposits at today's price, for a card that
//                          started before the first deposit (a card started later honestly misses earlier deposits; the
//                          floor still applies to it)
//   - Badges need all of: not team, the on-chain 0.1 SOL, a finished backfill, not under review, and a report in the
//     24 hours before the season's end (or before now, while it runs); the stored season record is re-checked against
//     the end when the season closes (finalizeSeasonRecord), so a keeper that stopped at its peak can't keep a badge.
// Never in the output: wallet addresses (keeper or owner), "<pool>:<wallet>" keys, or anything that holds one. A genome
// is shown by its name and a short reference (netlify/lib/genomeref.mjs); "Follow this genome" links to its Copy-Swarm
// card (/genomes?g=<ref>) only when that card exists (the genome is on the Copy-Swarm board right now).
//
// Seasons: 4 weeks each; Season 1 starts Monday 2026-12-21 00:00 UTC. Badges only use reports sent during the season:
//   - Best vs holding: the most added vs holding during the season, as a % of what is held. A card that started before
//     the season is measured from its last daily snapshot before the season began (value + sent out − held then),
//     so only this season's gain or loss counts (network fees paid before the season are charged to it: the careful
//     side). A card that started this season counts whole. No snapshot from before the season = not measurable.
//     Needs the main board's 7 days on the card AND 7 days since Morph first saw the keeper (its first daily snapshot,
//     "swarm-daily", whose date comes from a report /api/swarm only takes within 10 minutes of its own clock): a card's
//     own "days" is self-reported, so a fresh wallet could otherwise claim a month.
//   - Longest in-range streak: the longest unbroken stretch, inside the season, with the price inside the keeper's shape.
//     Measured by trackStreaks() from the signed reports as Morph sees them (each run of /api/arena): a report carries
//     armor.range.outSince (set while the price is outside the shape), armor.range.episodes (how many times it has left
//     the shape, ever) and armor.range.trackedHours (hours with a check, last 30 days). A streak goes on while the price
//     is inside, the episode count hasn't moved and the keeper didn't stop checking (no hours missing); otherwise it
//     restarts at the report that shows it back inside. Start times are the careful side: the report Morph saw, not the
//     earlier moment the price may really have come back. Only the part inside the season counts.
//     On-chain samples: the on-chain check (about once an hour per keeper) records whether the pool's active bin was
//     inside one of the keeper's positions (verdict.inRangeSeen / inRangeAt). Any such sample that saw it outside breaks
//     the streak too: a streak can't include a moment the chain saw out of range, whatever the reports say. Excursions
//     shorter than the time between two looks can be missed on-chain (the keeper's own signed report still counts them).
//   - Best newcomer: a Truth Card that started this season, at least 1 day old, best vs holding. "New" and "1 day" are
//     Morph's own view too: the keeper's first daily snapshot is from the season, and the day is counted from the later
//     of the card's start and that snapshot's UTC day (a self-reported start can't make a fresh wallet older).
//   Team keepers (the project's own wallets) are on the board but never win a badge. Skill only: no entry fee, nothing
//   to buy, and no prize tied to buying any coin.
import { rowsFrom, flowReview, MIN_PCT_HOLD_SOL, PROJECT } from "./projectstats.mjs";
import { VERIFY_DEFAULTS } from "./verifypositions.mjs";
import { buildBoard, firstSeen } from "./genomes.mjs";
import { normalizeGenome } from "./genome.mjs";
import { genomeRef } from "./genomeref.mjs";

const HOUR = 3_600_000, DAY = 24 * HOUR;
export const MIN_DAYS = 7;
export const NEWCOMER_MIN_DAYS = 1;
export const SEASON_DAYS = 28;
export const SEASON_ONE = Date.parse("2026-12-21T00:00:00Z");
export const RUNNING_MS = 2 * HOUR;   // reported this recently: "running"
export const STOPPED_MS = DAY;        // no report for this long: "stopped"
// CANDIDATES: runners-up kept behind each badge's winner in the season record (winner + 5), so the close can pass it on
export const BOARD_CAP = 100, ROOKIE_CAP = 10, SEASON_CAP = 20, CANDIDATES = 5;
export const STREAKS_KEY = "streaks";
export const REVIEW_MARGIN_PTS = 50;      // under review: vs holding % above fees per SOL × 100 + this
export const REVIEW_DISAGREE = 0.25;      // under review: reported value / hold more than 25% off the chain's
export const REVIEW_NEAR_MS = 30 * 60_000; // the value comparison for a look before the report: only this close to it
export const REVIEW_AFTER_MS = 2 * HOUR;   // a keeper that went quiet: the first look after its report, if this close
export const BADGE_RECENT_MS = DAY;       // a badge needs a report this recent at the season's end

const num = (x) => (x == null || x === "" ? null : Number.isFinite(Number(x)) ? Number(x) : null);
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r6 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e6) / 1e6);
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
export const shortAddr = (a) => (typeof a === "string" && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || "");

/** The season `now` falls in (or Season 1, upcoming, before it starts). */
export function seasonAt(now = Date.now(), first = SEASON_ONE) {
  const len = SEASON_DAYS * DAY;
  if (now < first) return { n: 1, startsAt: first, endsAt: first + len, live: false, upcoming: true, day: null, label: "Season 1", note: `Season 1 starts ${fmtDay(first)}` };
  const n = Math.floor((now - first) / len) + 1, startsAt = first + (n - 1) * len;
  return { n, startsAt, endsAt: startsAt + len, live: true, upcoming: false, day: Math.floor((now - startsAt) / DAY) + 1, label: `Season ${n}`, note: `Season ${n} · day ${Math.floor((now - startsAt) / DAY) + 1} of ${SEASON_DAYS}` };
}
function fmtDay(t) {
  const d = new Date(t);
  return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** Days on the Truth Card behind a row's numbers (at its report), or null if the card doesn't say. */
export function daysOf(row) {
  const d = num(row?.truth?.days);
  if (d != null && d >= 0) return d;
  const s = num(row?.truth?.since);
  return s > 0 && row.at > s ? (row.at - s) / DAY : null;
}

/**
 * For each row key, the daily snapshot key to read as its season baseline: its newest "day:<YYYY-MM-DD>:<key>" from
 * before the season's first day. The function reads only these (one blob per keeper); everything else uses keys.
 */
export function baselineKeysFor(rowKeys, dailyKeys, seasonStart) {
  const want = new Set(rowKeys), firstDay = dayOf(seasonStart), out = new Map();
  for (const k of dailyKeys || []) {
    const m = /^day:(\d{4}-\d{2}-\d{2}):([^:]+:[^:]+)$/.exec(typeof k === "string" ? k : k?.key || "");
    if (!m || !want.has(m[2]) || m[1] >= firstDay) continue;
    const prev = out.get(m[2]);
    if (!prev || m[1] > prev.day) out.set(m[2], { day: m[1], key: m[0] });
  }
  return new Map([...out].map(([k, v]) => [k, v.key]));
}

/** What a row added vs holding during the season, or null if it can't be measured (see the header). */
export function seasonResult(row, season, baseline) {
  const t = row?.truth;
  if (!t || !season?.live || !(row.at >= season.startsAt)) return null;
  const since = num(t.since);
  if (since != null && since >= season.startsAt) {
    return { vsHoldSol: t.vsHold, vsHoldPct: (t.vsHold / t.hold) * 100, days: (row.at - since) / DAY, basis: "card", newcomer: true };
  }
  const b = baseline && typeof baseline === "object" ? baseline : null;
  const v0 = num(b?.value), h0 = num(b?.hold), at0 = num(b?.at);
  // the baseline must be this same card (taken after it started) and from before the season
  if (v0 == null || h0 == null || !(h0 > 0) || at0 == null || at0 >= season.startsAt || (since != null && at0 < since)) return null;
  const vs0 = v0 + Math.max(0, num(b.out) || 0) - h0;
  const vs = t.vsHold - vs0;
  return { vsHoldSol: vs, vsHoldPct: (vs / t.hold) * 100, days: (row.at - season.startsAt) / DAY, basis: "snapshot", newcomer: false };
}

export const STREAK_MIN_MS = HOUR;      // a streak shorter than this doesn't win a badge
export const STREAK_KEEP_MS = 30 * DAY; // a keeper not seen for this long is dropped from the tracker
const HOURS_CAP = 720, HOURS_SLACK = 2;   // trackedHours counts hour buckets over 30 days; up to 2 missing hours are allowed

/**
 * The in-range streak tracker (stored by the function in the "arena" store as "streaks"; see the header).
 *   prev     the stored tracker, or nothing
 *   reports  the signed reports (newest per "<pool>:<keeper wallet>" is used)
 *   keys     the verified row keys (only these are tracked)
 *   season   seasonAt(now)
 *   onchain  the verifyKeepers verdicts (Map or function; its inRangeSeen / inRangeAt samples), or nothing
 * Returns the new tracker { v, at, season, rows: { key: { ep, th, inSince, at, oo? } }, best: { key: { ms, from, to } } }
 * (oo: the newest on-chain sample that saw the price outside the keeper's positions).
 * Keys hold wallet addresses: the tracker is stored, never returned by the API.
 */
export function trackStreaks(prev, { reports = [], keys = [], season, now = Date.now(), onchain = null } = {}) {
  const ok = prev && typeof prev === "object" && prev.v === 1 && prev.rows && typeof prev.rows === "object";
  const rows = ok ? { ...prev.rows } : {};
  const best = ok && season?.live && prev.season === season.n && prev.best && typeof prev.best === "object" ? { ...prev.best } : {};
  const want = new Set(keys), latest = new Map();
  for (const r of reports || []) {
    if (!r?.pool || !r?.owner) continue;
    const k = `${r.pool}:${r.owner}`, p = latest.get(k);
    if (want.has(k) && (!p || Number(r.at) > Number(p.at))) latest.set(k, r);
  }
  // on-chain samples that saw the price outside the positions (newest per key)
  const verdictOf = typeof onchain === "function" ? onchain : onchain instanceof Map ? (k) => onchain.get(k) : () => null;
  const outAt = new Map();
  for (const k of want) {
    let v = null; try { v = verdictOf(k); } catch { v = null; }
    if (v && v.inRangeSeen === false && num(v.inRangeAt) > 0) outAt.set(k, num(v.inRangeAt));
  }
  // a streak can't include an on-chain out-of-range sample: it restarts after it (at `at` if that report is later)
  const cut = (inSince, oo, at) => (inSince != null && oo != null && oo >= inSince ? (at > oo ? at : null) : inSince);
  const trimBest = (key, oo) => { const b = best[key]; if (b && num(b.from) <= oo && oo <= num(b.to)) best[key] = { ms: Math.max(0, oo - num(b.from)), from: num(b.from), to: oo }; };
  for (const [key, r] of latest) {
    const range = r.armor?.range, at = num(r.at), ep = num(range?.episodes), th = num(range?.trackedHours);
    if (!range || typeof range !== "object" || !(at > 0) || ep == null || ep < 0) continue;
    const p = rows[key] && typeof rows[key] === "object" ? rows[key] : null;
    if (p && num(p.at) >= at) continue; // nothing new since the last look
    const oo = Math.max(num(p?.oo) || 0, outAt.get(key) || 0) || null;
    const inside = range.outSince == null || range.outSince === 0;
    let inSince = null;
    if (inside) {
      const hours = (at - num(p?.at)) / HOUR;
      const steady = p && num(p.inSince) != null && p.ep === ep && th != null && num(p.th) != null
        && th >= Math.min(HOURS_CAP, num(p.th) + Math.floor(hours)) - HOURS_SLACK;
      inSince = cut(steady ? num(p.inSince) : at, oo, at);
    }
    rows[key] = { ep, th, inSince, at, ...(oo ? { oo } : {}) };
    if (oo) trimBest(key, oo);
    if (season?.live && inSince != null && at >= season.startsAt && at < season.endsAt) {
      const from = Math.max(inSince, season.startsAt), ms = at - from;
      if (!(num(best[key]?.ms) >= ms)) best[key] = { ms, from, to: at };
    }
  }
  // a new out-of-range sample with no new report: the running streak stops there
  for (const [key, oo] of outAt) {
    const p = rows[key];
    if (!p || typeof p !== "object" || num(p.oo) >= oo) continue;
    rows[key] = { ...p, inSince: cut(num(p.inSince), oo, num(p.at)), oo };
    trimBest(key, oo);
  }
  for (const [k, v] of Object.entries(rows)) if (!(now - num(v?.at) < STREAK_KEEP_MS)) delete rows[k];
  return { v: 1, at: now, season: season?.live ? season.n : null, rows, best };
}

/**
 * The whole Arena.
 *   reports, coins, hosted, projectWallets, onchain: as rowsFrom() (onchain = the verifyKeepers verdicts)
 *   dailyKeys   the "swarm-daily" keys (genome board first-seen dates)
 *   baselines   Map "<pool>:<keeper wallet>" → its season baseline snapshot (see baselineKeysFor), or nothing
 *   symbols     { <mint>: "TICKER" }
 *   streaks     the in-range streak tracker after this run (trackStreaks), or nothing (no streak badge)
 *   deposits    the deposit backfill's summary entries ("deposits" store, summary:v1 .entries), or nothing (then every
 *               users' keeper is "checking history": on the board, no badge)
 */
export function computeArena({ reports = [], coins = [], hosted = [], dailyKeys = [], baselines = new Map(), symbols = {},
  projectWallets = PROJECT.wallets, now = Date.now(), onchain = null, firstSeason = SEASON_ONE, streaks = null, deposits = null } = {}) {
  const { rows, unverified, unverifiedReasons, bad, covered, stored } = rowsFrom({ reports, coins, hosted, projectWallets, now, onchain, deposits: deposits && typeof deposits === "object" ? deposits : {} });
  const season = seasonAt(now, firstSeason);
  const rawByKey = new Map();
  for (const r of reports || []) if (r?.pool && r?.owner) { const k = `${r.pool}:${r.owner}`, p = rawByKey.get(k); if (!p || Number(r.at) > Number(p.at)) rawByKey.set(k, r); }

  // the first UTC day Morph saw each keeper (its first daily snapshot): badges count age from here, not from the card
  let seenFirst = new Map();
  try { seenFirst = firstSeen(dailyKeys); } catch { /* no badge can check its age this time */ }
  const observedDays = (r) => { const f = seenFirst.get(r.key); return Number.isFinite(f) ? (r.at - f) / DAY : null; };

  // genomes: the Copy-Swarm board built from the same reports, with only the rows that passed here counted as verified
  const okKeys = new Set(rows.map((r) => r.key));
  let onBoard = new Map();
  try { onBoard = new Map(buildBoard([...rawByKey.values()], dailyKeys, now, { verified: okKeys }).map((e) => [e.id, e])); } catch { /* no genome links this time */ }
  const genomeOf = (key) => {
    const r = rawByKey.get(key);
    const e = onBoard.get(key);
    let name = e?.name || null;
    if (!e) { if (!r?.genome) return null; try { name = normalizeGenome(r.genome).genome?.name || null; } catch { return null; } if (!name) return null; }
    // the short reference only for a genome on the Copy-Swarm board (whose page lists it anyway): it is a hash of the
    // id, which holds the owner's wallet, so it isn't handed out for genomes that have no public page
    return { ref: e ? genomeRef(key) : null, name: String(name).slice(0, 60), onBoard: !!e, copies: e ? Number(e.copies) || 0 : null };
  };

  const entryOf = (row) => {
    const t = row.truth, days = daysOf(row), g = genomeOf(row.key), ck = checksOf(row);
    const sym = row.mint && typeof symbols?.[row.mint] === "string" ? symbols[row.mint].replace(/[^\p{L}\p{N}_.$-]/gu, "").slice(0, 12) : null;
    const age = now - row.at;
    return {
      pool: row.pool, poolShort: shortAddr(row.pool), mint: row.mint || null, symbol: sym || null,
      hosted: row.hosted, team: row.scope === "project",
      vsHoldPct: r2(t.vsHoldPct), vsHoldSol: r6(t.vsHold), feesSol: r6(t.fees), holdSol: r6(t.hold), valueSol: r6(t.value),
      feesPerSol: t.hold > 0 ? r6(t.fees / t.hold) : null, feesPerSolDay: t.hold > 0 && days > 0 ? r6(t.fees / t.hold / days) : null,
      days: days == null ? null : r2(days), inRange24h: row.range.pct24h, inRange7d: row.range.pct7d,
      lastReportAt: row.at, status: age <= RUNNING_MS ? "running" : age > STOPPED_MS ? "stopped" : "quiet",
      genome: g, follow: g?.onBoard ? `/genomes?g=${g.ref}` : null,
      // what was checked: the positions' value on-chain and when (users' keepers), where the hold came from, and the tags
      onchainSol: ck.team ? null : r6(row.chain?.sol), onchainAt: ck.team ? null : row.chain?.at ?? null,
      holdBasis: ck.team ? "team" : t.holdBasis === "chain" ? "chain" : "card", holdReportedSol: t.holdBasis === "chain" ? r6(t.holdReported) : null,
      checkingHistory: ck.checking, underReview: ck.review.length > 0, review: ck.review.length ? ck.review : null,
    };
  };
  const byVs = (a, b) => (b.vsHoldPct ?? -Infinity) - (a.vsHoldPct ?? -Infinity) || (b.vsHoldSol ?? 0) - (a.vsHoldSol ?? 0) || (b.holdSol ?? 0) - (a.holdSol ?? 0);
  const withCard = rows.filter((r) => r.truth);
  const checks = new Map(withCard.map((r) => [r.key, integrityOf(r)]));
  const checksOf = (r) => checks.get(r.key) || integrityOf(r);
  const bigEnough = withCard.filter((r) => checksOf(r).sizeOk);
  const veterans = bigEnough.filter((r) => (daysOf(r) ?? 0) >= MIN_DAYS);
  const rookiesRows = bigEnough.filter((r) => (daysOf(r) ?? 0) < MIN_DAYS);
  // rows still checking history are ranked after every fully checked row (never above one); rows under review are
  // shown, but never ranked above a row that isn't: they follow, without a rank number
  const ordered = (es, by) => {
    const ok = es.filter((e) => !e.underReview);
    const ranked = [...ok.filter((e) => !e.checkingHistory).sort(by), ...ok.filter((e) => e.checkingHistory).sort(by)];
    return [...ranked.map((e, i) => ({ rank: i + 1, ...e })), ...es.filter((e) => e.underReview).sort(by).map((e) => ({ rank: null, ...e }))];
  };
  const rank = (list) => ordered(list.map(entryOf), byVs);
  const board = rank(veterans).slice(0, BOARD_CAP);
  const rookies = rank(rookiesRows).slice(0, ROOKIE_CAP);

  // ---- the season ----
  let seasonOut = { ...season, badges: null, standings: [], measured: 0, notMeasurable: 0 };
  if (season.live) {
    const inSeason = bigEnough.filter((r) => r.at >= season.startsAt && r.at < season.endsAt);
    const runs = streaks && streaks.season === season.n && streaks.best && typeof streaks.best === "object" ? streaks.best : {};
    const results = inSeason.map((r) => {
      const st = runs[r.key], ms = num(st?.ms);
      return { r, s: seasonResult(r, season, baselines instanceof Map ? baselines.get(r.key) : baselines?.[r.key]), g: ms != null && ms >= STREAK_MIN_MS ? { ms, live: num(st.to) === r.at && num(streaks.rows?.[r.key]?.inSince) != null } : null };
    });
    // badge-eligible: see the header (team never; the chain's 0.1 SOL, a finished backfill, not under review, and a
    // report in the 24 hours before the season's end, or before now while it runs)
    const recentFrom = Math.min(now, season.endsAt) - BADGE_RECENT_MS;
    const badgeOk = (r) => { const ck = checksOf(r); return r.scope !== "project" && ck.sizeOk && !ck.checking && !ck.review.length && r.at >= recentFrom; };
    const ranked = (xs, score) => xs.filter((x) => badgeOk(x.r)).sort((a, b) => score(b) - score(a) || b.r.truth.hold - a.r.truth.hold);
    const badge = (x, extra) => (x ? { ...entryOf(x.r), ...extra } : null);
    const vsOk = results.filter((x) => x.s && (daysOf(x.r) ?? 0) >= MIN_DAYS && (observedDays(x.r) ?? 0) >= MIN_DAYS && x.s.days > 0);
    const bestL = ranked(vsOk, (x) => x.s.vsHoldPct);
    const streakL = ranked(results.filter((x) => x.g), (x) => x.g.ms);
    // a newcomer as Morph saw it: first daily snapshot in this season, 1+ day counted from max(card start, that day)
    const newOk = (x) => { const f = seenFirst.get(x.r.key), since = num(x.r.truth.since) ?? Infinity;
      return Number.isFinite(f) && f >= season.startsAt && (x.r.at - Math.max(since, f)) / DAY >= NEWCOMER_MIN_DAYS; };
    const freshL = ranked(results.filter((x) => x.s?.newcomer && x.s.days >= NEWCOMER_MIN_DAYS && newOk(x)), (x) => x.s.vsHoldPct);
    const seasonPart = (x) => ({ seasonVsHoldPct: r2(x.s.vsHoldPct), seasonVsHoldSol: r6(x.s.vsHoldSol), seasonDays: r2(x.s.days), basis: x.s.basis });
    const streakPart = (x) => ({ streakHours: r2(x.g.ms / HOUR), streakLive: x.g.live });
    // the next few in line for each badge: kept in the season record, so the close can pass a badge on (finalizeSeasonRecord)
    const line = (xs, part) => xs.slice(0, 1 + CANDIDATES).map((x) => badge(x, part(x)));
    const candidates = { bestVsHold: line(bestL, seasonPart), streak: line(streakL, streakPart), newcomer: line(freshL, seasonPart) };
    seasonOut = {
      ...season,
      badges: { bestVsHold: candidates.bestVsHold[0] || null, streak: candidates.streak[0] || null, newcomer: candidates.newcomer[0] || null },
      candidates,
      standings: ordered(vsOk.map((x) => ({ ...entryOf(x.r), ...seasonPart(x) })), (a, b) => b.seasonVsHoldPct - a.seasonVsHoldPct || b.holdSol - a.holdSol).slice(0, SEASON_CAP),
      measured: results.filter((x) => x.s).length, notMeasurable: results.filter((x) => !x.s).length,
    };
  }

  return {
    v: 1, at: now,
    season: seasonOut,
    board, rookies,
    counts: {
      verified: rows.length, ranked: veterans.length, rookies: rookiesRows.length,
      tooSmall: withCard.length - bigEnough.length, noTruthCard: rows.length - withCard.length,
      underReview: bigEnough.filter((r) => checksOf(r).review.length).length, checkingHistory: bigEnough.filter((r) => checksOf(r).checking).length,
      unverified, unverifiedReasons, malformed: bad, coveredByMainReport: covered, stored,
    },
    rules: RULES,
  };
}

/** The season standing worth keeping once the season is over (reports are overwritten, so it can't be rebuilt later). */
export function seasonRecord(arena) {
  const s = arena?.season;
  if (!s?.live) return null;
  return { v: 1, n: s.n, at: arena.at, startsAt: s.startsAt, endsAt: s.endsAt, final: false, badges: s.badges, candidates: s.candidates || null, standings: (s.standings || []).slice(0, 10) };
}

/**
 * The season record at its close: each badge goes to the first in line (the stored winner, then the runners-up) that
 * reported in the 24 hours before the season's end. A record saved while the season ran used "before now"; a keeper
 * that stopped after that save (at its peak, say) loses the badge here. Nobody in line qualifies = no badge (the careful
 * side: Morph can't tell whether a keeper it didn't see kept going). Idempotent: a final record is returned as is.
 */
export function finalizeSeasonRecord(rec) {
  if (!rec || typeof rec !== "object" || rec.final === true) return rec || null;
  const end = num(rec.endsAt), cut = end - BADGE_RECENT_MS;
  const ok = (e) => !!e && typeof e === "object" && num(e.lastReportAt) >= cut && num(e.lastReportAt) < end && !e.underReview && !e.checkingHistory && !e.team;
  const c = rec.candidates && typeof rec.candidates === "object" ? rec.candidates : {};
  const badges = {};
  for (const id of ["bestVsHold", "streak", "newcomer"]) {
    const line = Array.isArray(c[id]) ? c[id] : rec.badges?.[id] ? [rec.badges[id]] : [];
    badges[id] = end > 0 ? line.find(ok) || null : null;
  }
  return { ...rec, badges, final: true, closedAt: end > 0 ? end : null };
}

/**
 * What the checks say about one row (see the header). Team rows are trusted: sized by their reported hold, never under
 * review or checking history (and never badge-eligible anyway).
 */
export function integrityOf(row) {
  const t = row?.truth;
  if (!t) return { team: row?.scope === "project", sizeOk: false, checking: false, review: [] };
  if (row.scope === "project") return { team: true, sizeOk: t.hold >= MIN_PCT_HOLD_SOL, checking: false, review: [] };
  const c = row.chain || {}, chainSol = num(c.sol), chainAt = num(c.at), f = row.holdCheck;
  const review = [];
  // self-run: reported LP fees and outSol against what the chain saw come out of the positions (projectstats flowReview)
  const fr = flowReview(row);
  // aboveFees: a self-run keeper's fees count only as far as the chain backs them (while its claims haven't been read:
  // only the unclaimed fees the on-chain look measured, none if it didn't); hosted keepers' as reported
  const fees = !fr ? t.fees : fr.checked ? (fr.feesBackedSol != null ? Math.min(t.fees, fr.feesBackedSol) : t.fees)
    : Math.min(t.fees, Math.max(0, num(c.feesSol) || 0));
  const feesPct = t.hold > 0 ? (fees / t.hold) * 100 : 0;
  if (Number.isFinite(t.vsHoldPct) && t.vsHoldPct > feesPct + REVIEW_MARGIN_PTS) review.push("aboveFees");
  const look = valueLook(row);
  if (look) {
    const dust = Math.min(Math.max(0, num(t.dust) || 0), look.sol * VERIFY_DEFAULTS.dustPct + VERIFY_DEFAULTS.dustSol);
    if (t.value - dust > look.sol * (1 + REVIEW_DISAGREE) + 0.02) review.push("valueAboveChain");
  }
  if (fr?.checked) review.push(...fr.reasons);
  const hr = num(t.holdReported) ?? t.hold, since = num(t.since);
  const cardCoversDeposits = !(since > 0 && f?.firstAt > 0 && since > f.firstAt + HOUR);
  if (f?.complete && f.floorSol > 0 && hr < f.floorSol * (1 - REVIEW_DISAGREE) && cardCoversDeposits) review.push("holdBelowDeposits");
  // hosted: no deposit floor to wait for (see the header); self-run: the backfill must have finished this keeper,
  // with the fees and outflow numbers (an entry written before them is still "checking history")
  return { team: false, sizeOk: (chainSol ?? 0) >= MIN_PCT_HOLD_SOL, checking: !row.hosted && (!f?.complete || !row.flows?.complete), review };
}

/**
 * The on-chain look a row's reported value is compared with, or null (see the header): a look taken before the
 * report only within REVIEW_NEAR_MS of it; a look taken after it (the keeper went quiet or stopped) always: the first
 * look after the report if within REVIEW_AFTER_MS of it, else the latest look.
 */
export function valueLook(row) {
  const c = row?.chain || {}, sol = num(c.sol), at = num(c.at);
  if (!(sol > 0 && at > 0)) return null;
  if (at > row.at) {
    const a = num(c.afterSol), aa = num(c.afterAt);
    if (a > 0 && aa >= row.at && aa - row.at <= REVIEW_AFTER_MS) return { sol: a, at: aa, basis: "afterReport" };
    return { sol, at, basis: "latest" };
  }
  return row.at - at <= REVIEW_NEAR_MS ? { sol, at, basis: "near" } : null;
}

export const RULES = {
  ranking: "Ranked by signed value vs simply holding (%): what the position is worth now plus everything it sent out, minus network fees, against holding everything that went in (valued at today's price). From each keeper's signed Truth Card, with the hold never below what the chain says was deposited.",
  eligibility: `On-chain verified Morph keepers only (a registered Morph coin or a hosted keeper, whose wallet really holds the positions it reports; Morph's own wallets are trusted and tagged "team"). At least ${MIN_PCT_HOLD_SOL} SOL in its positions as measured on-chain (not the keeper's own number) and ${MIN_DAYS} days on the Truth Card; under ${MIN_DAYS} days is a rookie.`,
  reportedVsChecked: "Keeper-reported (signed, not provable on their own): value now, everything put in, LP fees, what was sent out, network fees, days on the Truth Card, time in range. Checked on Solana: that the wallet holds the positions, what they are worth (the 0.1 SOL minimum, and the reported value can't be far above it), what a self-run keeper deposited, claimed in LP fees and took out (read from the transaction history: the hold can't be reported lower, and the fees and money sent out can't be reported far higher; hosted keepers are run by Morph Guardian, which signs their reports), and whether the price is inside the positions (about once an hour). Seen by Morph itself: when each report arrived and when it first saw the keeper.",
  checks: `Checking history: the deposit history is still being read from the chain; the row is shown with its reported hold and can't win a badge yet. Under review: a number the checks can't back (vs holding more than ${REVIEW_MARGIN_PTS} points above what its LP fees explain; a value more than ${REVIEW_DISAGREE * 100}% above the chain's, compared with the first on-chain look after a keeper's last report when it has stopped reporting; a hold more than ${REVIEW_DISAGREE * 100}% under the chain's deposits; or, for a self-run keeper, LP fees or money sent out more than 25% above what its wallet's transactions show: fees claimed since its Truth Card started plus fees still waiting in its positions, and money that left the positions for good). A self-run keeper's LP fees only count as far as the chain backs them. Shown after every other row, without a rank, and no badge.`,
  feesPerSol: "LP fees earned ÷ SOL held (the value of holding everything put in), over the whole Truth Card; per day = that ÷ days.",
  seasons: `${SEASON_DAYS}-day seasons; Season 1 starts Monday Dec 21, 2026, 00:00 UTC. Badges use reports sent during the season only: best vs holding (gain during the season; 7+ days on the Truth Card and 7+ days since Morph first saw the keeper), longest in-range streak (the longest unbroken stretch inside the season with the price inside the keeper's shape, as its signed reports show it and as the hourly on-chain look sees it; it restarts when the price leaves the shape, the keeper stops checking, or an on-chain look finds it outside) and best newcomer (a Truth Card started this season by a keeper Morph first saw this season, at least ${NEWCOMER_MIN_DAYS} day old by Morph's count). A badge needs a report in the last 24 hours of the season, a finished deposit history, the on-chain 0.1 SOL, and no review flag. Team keepers can't win a badge.`,
  fair: "Skill only. There is no entry fee, nothing to buy, and no prize tied to buying any coin.",
  privacy: "No wallet addresses are shown here: coin ticker, pool, hosted or self-run, and the genome's name. A keeper that shares its genome on the Copy-Swarm board (/genomes) is listed there with its wallet, and \"Follow this genome\" goes to that card.",
};
