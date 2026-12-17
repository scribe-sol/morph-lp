// node --test test/arena-gaming.test.mjs — the Arena's gaming holes, closed before Season 1 goes public:
//   H1 a keeper reporting a small hold (or a dust position) to post a huge % and take #1 / badges:
//      the on-chain 0.1 SOL minimum (chainSol), the deposit backfill's hold floor, the "under review" sanity cap,
//      and the same floor on /api/project-stats' users' totals
//   M  a self-reported in-range streak: on-chain samples (the active bin vs the keeper's positions) break it
//   L  a keeper that stops at its peak: a badge needs a report in the season's last 24 hours (re-checked at the close)
import { test } from "node:test";
import assert from "node:assert/strict";
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import { computeArena, trackStreaks, seasonAt, seasonRecord, finalizeSeasonRecord, integrityOf, SEASON_ONE, REVIEW_MARGIN_PTS } from "../netlify/lib/arena.mjs";
import { computeProjectStats, rowsFrom, holdFloor, PROJECT } from "../netlify/lib/projectstats.mjs";
import { verifyKeepers, positionValueSol } from "../netlify/lib/verifypositions.mjs";
import { arenaFrom } from "../netlify/functions/arena.mjs";
import { rowHtml } from "../site/arena-view.mjs";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const PRE = Date.parse("2026-12-16T12:00:00Z");
const IN = Date.parse("2027-01-05T12:00:00Z");           // Season 1, day 16
const S = seasonAt(IN);
const SOLM = "So11111111111111111111111111111111111111112";
const addr = (c) => new PublicKey(Buffer.alloc(32, c.charCodeAt(0))).toBase58();
const DEV = PROJECT.wallets[0], MAIN = PROJECT.mainPool;
const [P1, P2, P3, P4] = ["a", "b", "c", "d"].map(addr);
const [U1, U2, U3, U4, M1] = ["A", "B", "C", "D", "I"].map(addr);
const WALLETS = [DEV, U1, U2, U3, U4];

const report = (pool, owner, t = {}, o = {}) => ({
  pool, owner, at: o.at ?? PRE - 5 * MIN,
  armor: { truth: { valueSol: 1, holdSol: 1, outSol: 0, networkFeesSol: 0, feesSol: 0, putInSol: 0, creatorFeesSol: 0, days: 10, since: (o.at ?? PRE) - 10 * DAY, ...t },
    range: { pct24h: 90, pct7d: 90, trackedHours: 200, outSince: null, episodes: 1, ...(o.range || {}) } },
});
const coinsFor = (rs) => rs.map((r) => ({ pool: r.pool, owner: r.owner, mint: M1 }));
const pass = (chainSol, o = {}) => ({ ok: true, chainSol, chainAt: null, priceSol: 0.001, ...o });
// a finished deposit history, with the fees and outflow numbers (an entry without them is still "checking history")
const done = (sol, coin = 0, o = {}) => ({ complete: true, deposited: { sol, coin, valueSol: sol }, feesClaimedSol: 0, outflowSol: 0, ...o });

// ---------------- H1: fake low hold ----------------

test("H1: 1 SOL really in the pool, reporting a 0.1 SOL hold: floored to the chain's deposits, flagged, never above the honest keeper", () => {
  const liar = report(P1, U1, { valueSol: 1, holdSol: 0.1, feesSol: 0.01 });                 // +900% as reported
  const honest = report(P2, U2, { valueSol: 1.05, holdSol: 1, feesSol: 0.06 });              // +5%
  const reports = [liar, honest], coins = coinsFor(reports);
  const onchain = new Map([[`${P1}:${U1}`, pass(1)], [`${P2}:${U2}`, pass(1.05)]]);
  // the backfill read 1 SOL deposited by each
  const deposits = { [`${P1}:${U1}`]: done(1), [`${P2}:${U2}`]: done(1) };
  const out = computeArena({ reports, coins, onchain, deposits, now: PRE });
  const l = out.board.find((e) => e.pool === P1), h = out.board.find((e) => e.pool === P2);
  assert.equal(l.holdSol, 1);                 // the chain's deposit, not the reported 0.1
  assert.equal(l.holdReportedSol, 0.1);
  assert.equal(l.holdBasis, "chain");
  assert.equal(l.vsHoldPct, 0);               // (1 − 1) ÷ 1, not +900%
  assert.equal(l.underReview, true);          // its reported hold is far under its deposits
  assert.deepEqual(l.review, ["holdBelowDeposits"]);
  assert.equal(l.rank, null);
  assert.deepEqual(out.board.map((e) => e.pool), [P2, P1]);
  assert.equal(h.rank, 1); assert.equal(h.underReview, false); assert.equal(h.holdBasis, "card");
  // without a finished backfill: the reported hold stands, but the % is beyond what fees explain: under review, unranked
  const early = computeArena({ reports, coins, onchain, deposits: { [`${P2}:${U2}`]: done(1) }, now: PRE });
  const l2 = early.board.find((e) => e.pool === P1);
  assert.equal(l2.vsHoldPct, 900);
  assert.deepEqual([l2.underReview, l2.checkingHistory, l2.rank], [true, true, null]);
  assert.ok(l2.review.includes("aboveFees"));
  assert.equal(early.board[0].pool, P2);
  assert.equal(early.counts.underReview, 1); assert.equal(early.counts.checkingHistory, 1);
  // the page: an unranked row says so, with the reason in plain words
  const html = rowHtml(l2, 1, { now: PRE });
  assert.match(html, /Under review/); assert.match(html, /Checking history/); assert.match(html, /far above what its LP fees explain/);
  assert.ok(!html.includes("#2"));
  for (const w of WALLETS) assert.ok(!JSON.stringify(out).includes(w) && !JSON.stringify(early).includes(w));
});

test("H1: the 0.1 SOL minimum is what the chain measured, not the keeper's own hold", () => {
  const dust = report(P1, U1, { valueSol: 0.5, holdSol: 0.5 });     // claims 0.5 SOL, the chain finds 0.05
  const small = report(P2, U2, { valueSol: 0.2, holdSol: 0.05 });   // claims 0.05 held, the chain finds 0.2
  const reports = [dust, small], coins = coinsFor(reports);
  const onchain = new Map([[`${P1}:${U1}`, pass(0.05)], [`${P2}:${U2}`, pass(0.2)]]);
  const deposits = { [`${P1}:${U1}`]: done(0.05), [`${P2}:${U2}`]: done(0.2) };
  const out = computeArena({ reports, coins, onchain, deposits, now: PRE });
  assert.deepEqual(out.board.map((e) => e.pool), [P2]);
  assert.equal(out.counts.tooSmall, 1);
  assert.equal(out.board[0].onchainSol, 0.2);
  assert.equal(out.board[0].holdSol, 0.2); // and its hold is floored to its 0.2 SOL of deposits
  // a pass with no chain value (an old sticky pass not refreshed yet) isn't on the board either
  const none = computeArena({ reports: [small], coins: coinsFor([small]), onchain: new Map([[`${P2}:${U2}`, { ok: true }]]), deposits, now: PRE });
  assert.equal(none.board.length, 0);
  // the team is trusted: sized by its own hold, never flagged
  const team = report(MAIN, DEV, { valueSol: 30, holdSol: 10, days: 20 });
  const t = computeArena({ reports: [team], coins: [{ pool: MAIN, owner: DEV, mint: PROJECT.mint }], now: PRE });
  assert.deepEqual([t.board.length, t.board[0].team, t.board[0].underReview, t.board[0].checkingHistory, t.board[0].onchainSol], [1, true, false, false, null]);
});

test("H1: the on-chain check stores chainSol and when it was measured, sticky passes included (refreshed at most hourly, after real checks)", async () => {
  const k = `${P1}:${U1}`, k2 = `${P2}:${U2}`;
  let sol = 1;
  const calls = { positions: 0 };
  const pool = (bins) => ({
    tokenX: { publicKey: { toBase58: () => M1 }, mint: { decimals: 6 } }, tokenY: { publicKey: { toBase58: () => SOLM }, mint: { decimals: 9 } },
    async getPositionsByUserAndLbPair(owner) {
      calls.positions++;
      const w = owner.toBase58();
      return { activeBin: { binId: bins.active, pricePerToken: "0.001" },
        userPositions: w === U1 || w === U2 ? [{ positionData: { totalXAmount: "0", totalYAmount: String(Math.round(sol * 1e9)), feeX: new BN(0), feeY: new BN(0), lowerBinId: bins.lo, upperBinId: bins.hi } }] : [] };
    } });
  const bins = { active: 100, lo: 90, hi: 110 };
  const loadPool = async () => pool(bins);
  const c = { load: async () => c.data, save: async (v) => { c.data = JSON.parse(JSON.stringify(v)); }, data: null };
  const cand = (key, at, o = {}) => ({ key, owner: key.split(":")[1], pools: [key.split(":")[0]], at, fp: `fp-${key}-${at}`, valueSol: 1, ...o });
  let r = await verifyKeepers({ candidates: [cand(k, PRE - MIN)], cache: c, loadPool, now: PRE });
  let v = r.verdicts.get(k);
  assert.deepEqual([v.ok, v.via, v.chainSol, v.chainAt, v.priceSol, v.inRangeSeen, v.inRangeAt], [true, "checked", 1, PRE, 0.001, true, PRE]);
  assert.equal(c.data.entries[k].held.chainSol, 1);
  // sticky within the hour: no RPC, the stored numbers come with it
  r = await verifyKeepers({ candidates: [cand(k, PRE - MIN)], cache: c, loadPool, now: PRE + 30 * MIN });
  v = r.verdicts.get(k);
  assert.deepEqual([v.via, v.chainSol, v.chainAt, calls.positions], ["sticky", 1, PRE, 1]);
  // past the hour: refreshed (the position grew, the price left the shape); the pass stays
  sol = 2; bins.active = 120;
  r = await verifyKeepers({ candidates: [cand(k, PRE - MIN)], cache: c, loadPool, now: PRE + 70 * MIN });
  v = r.verdicts.get(k);
  assert.deepEqual([v.ok, v.via, v.chainSol, v.chainAt, v.inRangeSeen, v.inRangeAt], [true, "sticky", 2, PRE + 70 * MIN, false, PRE + 70 * MIN]);
  assert.equal(r.summary.refreshed, 1);
  // the budget goes to keepers that need a real check first: with room for one look, the sticky refresh waits
  const before = calls.positions;
  r = await verifyKeepers({ candidates: [cand(k, PRE - MIN), cand(k2, PRE + 3 * HOUR)], cache: c, loadPool, now: PRE + 3 * HOUR, opts: { maxChecks: 1 } });
  assert.equal(calls.positions, before + 1);
  assert.equal(r.verdicts.get(k2).via, "checked");
  assert.deepEqual([r.verdicts.get(k).via, r.verdicts.get(k).chainAt, r.summary.refreshed], ["sticky", PRE + 70 * MIN, 0]);
  // in range = the active bin inside any position's bins; no bin data = unknown (null), not "out"
  const one = (lo, hi, active) => ({ tokenX: { publicKey: { toBase58: () => M1 }, mint: { decimals: 6 } }, tokenY: { publicKey: { toBase58: () => SOLM }, mint: { decimals: 9 } },
    getPositionsByUserAndLbPair: async () => ({ activeBin: { binId: active, pricePerToken: "0.001" }, userPositions: [{ positionData: { totalXAmount: "0", totalYAmount: "1000000000", lowerBinId: lo, upperBinId: hi } }, { positionData: { totalXAmount: "0", totalYAmount: "1", lowerBinId: 0, upperBinId: 5 } }] }) });
  assert.equal((await positionValueSol(one(10, 20, 15), U1)).inRange, true);
  assert.equal((await positionValueSol(one(10, 20, 3), U1)).inRange, true);
  assert.equal((await positionValueSol(one(10, 20, 30), U1)).inRange, false);
  assert.equal((await positionValueSol(one(undefined, undefined, undefined), U1)).inRange, null);
});

test("H1: the backfill floor: SOL deposited plus coin deposited at today's pool price; unfinished = no floor, no badge", () => {
  // 0.4 SOL and 1000 coin deposited; the coin is worth 0.001 SOL today: 1.4 SOL "put in"
  assert.deepEqual(holdFloor(done(0.4, 1000, { firstAt: 1_790_000_000 }), 0.001), { complete: true, floorSol: 1.4, firstAt: 1_790_000_000_000 });
  assert.equal(holdFloor(done(0.4, 1000), null).floorSol, 0.4);                 // no price: the SOL part only
  assert.equal(holdFloor({ ...done(0.4), complete: false }, 0.001).complete, false);
  assert.equal(holdFloor({ ...done(0.4), error: "notSolPair" }, 0.001).complete, false);
  assert.equal(holdFloor(null, 0.001).complete, false);
  const r = report(P1, U1, { valueSol: 1.5, holdSol: 1.2, feesSol: 0.1, since: PRE - 10 * DAY - DAY }); // card started a day before its first deposit
  const onchain = new Map([[`${P1}:${U1}`, pass(1.5, { priceSol: 0.001 })]]);
  const deposits = { [`${P1}:${U1}`]: done(0.4, 1000, { firstAt: Math.floor((PRE - 10 * DAY) / 1000) }) };
  const { rows } = rowsFrom({ reports: [r], coins: coinsFor([r]), onchain, deposits, now: PRE });
  const t = rows[0].truth;
  assert.equal(t.hold, 1.4); assert.equal(t.holdReported, 1.2); assert.equal(t.holdBasis, "chain");
  assert.ok(Math.abs(t.vsHoldPct - (0.1 / 1.4) * 100) < 1e-9);
  assert.deepEqual(integrityOf(rows[0]).review, []); // 1.2 is within 25% of 1.4: floored, not flagged
  // a reported hold above the deposits stands
  const { rows: rows2 } = rowsFrom({ reports: [report(P1, U1, { valueSol: 2, holdSol: 2 })], coins: coinsFor([r]), onchain, deposits, now: PRE });
  assert.deepEqual([rows2[0].truth.hold, rows2[0].truth.holdBasis], [2, "card"]);
  // a card that started after the first deposit (honestly missing earlier deposits): floored, but not flagged
  const late = report(P1, U1, { valueSol: 1, holdSol: 0.5, feesSol: 0.05, since: PRE - 2 * DAY, days: 2 });
  const { rows: rows3 } = rowsFrom({ reports: [late], coins: coinsFor([late]), onchain, deposits, now: PRE });
  assert.equal(rows3[0].truth.hold, 1.4);
  assert.deepEqual(integrityOf(rows3[0]).review, []);
  // the same card started before the first deposit: flagged
  const early = report(P1, U1, { valueSol: 1, holdSol: 0.5, feesSol: 0.05, since: PRE - 20 * DAY, days: 20 });
  const { rows: rows4 } = rowsFrom({ reports: [early], coins: coinsFor([early]), onchain, deposits, now: PRE });
  assert.deepEqual(integrityOf(rows4[0]).review, ["holdBelowDeposits"]);
});

test("H1: under review: vs holding beyond fees + 50 points, or a value 25%+ above a nearby on-chain look; shown after, no badge", () => {
  const at = IN - 5 * MIN;
  const base = (pool, owner, t) => report(pool, owner, { days: 30, since: S.startsAt + DAY, ...t }, { at });
  const ok = base(P1, U1, { valueSol: 1.1, holdSol: 1, feesSol: 0.05 });                 // +10%
  const lucky = base(P2, U2, { valueSol: 1.7, holdSol: 1, feesSol: 0.25 });              // +70%: 25% fees + 45 points, fine
  const toogood = base(P3, U3, { valueSol: 1.8, holdSol: 1, feesSol: 0.05 });            // +80% on 5% fees
  const inflated = base(P4, U4, { valueSol: 1.4, holdSol: 1.4 });                        // 1.4 reported, 1.0 on-chain 10 min later
  const reports = [ok, lucky, toogood, inflated], coins = coinsFor(reports);
  const onchain = new Map([[`${P1}:${U1}`, pass(1.1)], [`${P2}:${U2}`, pass(1.7)], [`${P3}:${U3}`, pass(1.8)], [`${P4}:${U4}`, pass(1, { chainAt: at + 10 * MIN })]]);
  const deposits = Object.fromEntries(reports.map((r) => [`${r.pool}:${r.owner}`, done(0.5)]));
  const dailyKeys = reports.map((r) => `day:2026-12-10:${r.pool}:${r.owner}`);
  const out = computeArena({ reports, coins, onchain, deposits, dailyKeys, now: IN });
  assert.deepEqual(out.board.map((e) => [e.pool, e.rank, e.underReview]), [[P2, 1, false], [P1, 2, false], [P3, null, true], [P4, null, true]]);
  assert.deepEqual(out.board.find((e) => e.pool === P3).review, ["aboveFees"]);
  assert.deepEqual(out.board.find((e) => e.pool === P4).review, ["valueAboveChain"]);
  assert.equal(REVIEW_MARGIN_PTS, 50);
  // the badge never goes to a row under review (P3's +80% is the highest), and the season standings rank it last
  assert.equal(out.season.badges.bestVsHold.pool, P2);
  for (const x of out.season.candidates.bestVsHold) assert.ok(![P3, P4].includes(x.pool));
  assert.deepEqual(out.season.standings.map((e) => [e.pool, e.rank]), [[P2, 1], [P1, 2], [P3, null], [P4, null]]);
  // the same value check with a look 2 hours before the report: price moves, not compared
  const far = computeArena({ reports, coins, onchain: new Map([...onchain, [`${P4}:${U4}`, pass(1, { chainAt: at - 2 * HOUR })]]), deposits, dailyKeys, now: IN });
  assert.equal(far.board.find((e) => e.pool === P4).underReview, false);
  // a look after the report (the keeper stopped reporting) is compared, however far: see the quiet-keeper test
  // dust in the wallet (bounded, as the on-chain check allows) isn't counted against it
  const dusty = { ...inflated, armor: { ...inflated.armor, truth: { ...inflated.armor.truth, dustSol: 0.2 } } };
  const d = computeArena({ reports: [ok, dusty], coins, onchain, deposits, dailyKeys, now: IN });
  assert.equal(d.board.find((e) => e.pool === P4).underReview, false);
});

// ---------------- M: on-chain samples break streaks ----------------

test("M: a streak is broken by an on-chain out-of-range sample, even when every report says inside", () => {
  const k = `${P1}:${U1}`;
  const rep = (at) => ({ pool: P1, owner: U1, at, armor: { range: { outSince: null, episodes: 2, trackedHours: 100 + Math.floor((at - S.startsAt) / HOUR) } } });
  const t0 = S.startsAt + HOUR;
  let t = trackStreaks(null, { reports: [rep(t0)], keys: [k], season: S, now: t0 });
  assert.equal(t.rows[k].inSince, t0);
  // samples that saw it inside, or couldn't tell (null), change nothing
  const t1 = t0 + 5 * HOUR;
  t = trackStreaks(t, { reports: [rep(t1)], keys: [k], season: S, now: t1, onchain: new Map([[k, { ok: true, inRangeSeen: true, inRangeAt: t1 - 10 * MIN }]]) });
  t = trackStreaks(t, { reports: [rep(t1 + HOUR)], keys: [k], season: S, now: t1 + HOUR, onchain: new Map([[k, { ok: true, inRangeSeen: null, inRangeAt: null }]]) });
  assert.equal(t.rows[k].inSince, t0);
  assert.equal(t.best[k].ms, 6 * HOUR);
  // an hourly look saw the price outside between two reports that both say inside: the streak restarts after it
  const out = t1 + HOUR + 30 * MIN, t2 = t1 + 2 * HOUR;
  t = trackStreaks(t, { reports: [rep(t2)], keys: [k], season: S, now: t2, onchain: new Map([[k, { ok: true, inRangeSeen: false, inRangeAt: out }]]) });
  assert.equal(t.rows[k].inSince, t2);
  assert.equal(t.rows[k].oo, out);
  assert.equal(t.best[k].ms, 6 * HOUR); // the run before the sample stays the best
  // the same (cached) sample seen again doesn't break the new streak
  const t3 = t2 + HOUR;
  t = trackStreaks(t, { reports: [rep(t3)], keys: [k], season: S, now: t3, onchain: new Map([[k, { ok: true, inRangeSeen: false, inRangeAt: out }]]) });
  assert.equal(t.rows[k].inSince, t2);
  // a new out-of-range sample with no new report stops the running streak right away
  const t4 = t3 + 10 * MIN;
  t = trackStreaks(t, { reports: [rep(t3)], keys: [k], season: S, now: t4, onchain: new Map([[k, { ok: true, inRangeSeen: false, inRangeAt: t4 }]]) });
  assert.equal(t.rows[k].inSince, null);
  // a report older than the sample can't start a streak; the next one after it can
  const k2 = `${P2}:${U2}`;
  const rep2 = (at) => ({ ...rep(at), pool: P2, owner: U2 });
  let u = trackStreaks(null, { reports: [rep2(t0)], keys: [k2], season: S, now: t0 + 5 * MIN, onchain: new Map([[k2, { inRangeSeen: false, inRangeAt: t0 + 5 * MIN }]]) });
  assert.equal(u.rows[k2].inSince, null);
  u = trackStreaks(u, { reports: [rep2(t0 + 20 * MIN)], keys: [k2], season: S, now: t0 + 20 * MIN });
  assert.equal(u.rows[k2].inSince, t0 + 20 * MIN);
  // a best already recorded across a sample seen late is cut back to the moment of the sample
  const k3 = `${P3}:${U3}`;
  const late = trackStreaks({ v: 1, season: 1, rows: { [k3]: { ep: 2, th: 300, inSince: S.startsAt, at: S.startsAt + 10 * HOUR } }, best: { [k3]: { ms: 10 * HOUR, from: S.startsAt, to: S.startsAt + 10 * HOUR } } },
    { reports: [], keys: [k3], season: S, now: S.startsAt + 10 * HOUR, onchain: new Map([[k3, { inRangeSeen: false, inRangeAt: S.startsAt + 4 * HOUR }]]) });
  assert.deepEqual(late.best[k3], { ms: 4 * HOUR, from: S.startsAt, to: S.startsAt + 4 * HOUR });
  assert.equal(late.rows[k3].inSince, S.startsAt + 10 * HOUR); // its last report (inside, after the sample) starts the next run
});

// ---------------- L: stopped at the peak ----------------

const seasonFixture = (lastAt) => {
  const at = (x) => ({ at: x });
  const peak = report(P1, U1, { valueSol: 1.4, holdSol: 1, feesSol: 0.2, days: 30, since: S.startsAt - 10 * DAY }, at(lastAt));  // +40%, the best
  const steady = report(P2, U2, { valueSol: 1.1, holdSol: 1, feesSol: 0.1, days: 30, since: S.startsAt - 10 * DAY }, at(IN - 5 * MIN)); // +10%
  const reports = [peak, steady], coins = coinsFor(reports);
  const onchain = new Map([[`${P1}:${U1}`, pass(1.4)], [`${P2}:${U2}`, pass(1.1)]]);
  const deposits = { [`${P1}:${U1}`]: done(0.5), [`${P2}:${U2}`]: done(0.5) };
  const baselines = new Map([[`${P1}:${U1}`, { at: S.startsAt - HOUR, value: 1, hold: 1, out: 0 }], [`${P2}:${U2}`, { at: S.startsAt - HOUR, value: 1, hold: 1, out: 0 }]]);
  const dailyKeys = [`day:2026-12-10:${P1}:${U1}`, `day:2026-12-10:${P2}:${U2}`];
  return { reports, coins, onchain, deposits, baselines, dailyKeys };
};

test("L: a keeper that stopped reporting more than 24 hours ago can't hold a badge; the record is re-checked at the close", () => {
  // reporting now: P1 has the badge
  const live = computeArena({ ...seasonFixture(IN - 5 * MIN), now: IN });
  assert.equal(live.season.badges.bestVsHold.pool, P1);
  // stopped 2 days ago at its peak: still on the standings, but the badge goes to the keeper still running
  const stopped = computeArena({ ...seasonFixture(IN - 2 * DAY), now: IN });
  assert.equal(stopped.season.badges.bestVsHold.pool, P2);
  assert.ok(stopped.season.standings.some((e) => e.pool === P1));
  // the record saved during the season, re-checked at its end: P1 last reported 3 days before the end → P2
  const rec = seasonRecord(live);
  assert.equal(rec.final, false);
  assert.deepEqual(rec.candidates.bestVsHold.map((e) => e.pool), [P1, P2]);
  const atEnd = finalizeSeasonRecord({ ...rec, endsAt: IN + 3 * DAY, candidates: { ...rec.candidates, bestVsHold: rec.candidates.bestVsHold.map((e) => (e.pool === P2 ? { ...e, lastReportAt: IN + 3 * DAY - HOUR } : e)) } });
  assert.equal(atEnd.final, true);
  assert.equal(atEnd.badges.bestVsHold.pool, P2);
  assert.equal(atEnd.closedAt, IN + 3 * DAY);
  // nobody in line reported in the last 24 hours: no badge; finalizing twice changes nothing
  const empty = finalizeSeasonRecord({ ...rec, endsAt: IN + 5 * DAY });
  assert.deepEqual([empty.badges.bestVsHold, empty.badges.newcomer], [null, null]);
  assert.deepEqual(finalizeSeasonRecord(atEnd), atEnd);
  // a record from before candidates were kept: its stored winner is re-checked the same way
  assert.equal(finalizeSeasonRecord({ n: 1, endsAt: IN + 12 * HOUR, badges: { bestVsHold: { pool: P1, lastReportAt: IN - 5 * MIN } } }).badges.bestVsHold.pool, P1);
  assert.equal(finalizeSeasonRecord({ n: 1, endsAt: IN + 3 * DAY, badges: { bestVsHold: { pool: P1, lastReportAt: IN - 5 * MIN } } }).badges.bestVsHold, null);
  for (const w of WALLETS) assert.ok(!JSON.stringify(atEnd).includes(w));
});

test("L: the first run after a season ends saves its record as final (the Arena function)", async () => {
  const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { m, async list(o = {}) { return { blobs: [...m.keys()].filter((k) => !o.prefix || k.startsWith(o.prefix)).map((key) => ({ key })) }; }, async get(k) { return m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null; }, async setJSON(k, v) { m.set(k, JSON.parse(JSON.stringify(v))); } }; };
  const end = SEASON_ONE + 28 * DAY;
  const e = (pool, lastReportAt) => ({ pool, lastReportAt, seasonVsHoldPct: 5 });
  const stores = { arena: mem({ "season-1": { v: 1, n: 1, startsAt: SEASON_ONE, endsAt: end, final: false, badges: { bestVsHold: e(P1, end - 3 * DAY), streak: null, newcomer: null },
    candidates: { bestVsHold: [e(P1, end - 3 * DAY), e(P2, end - HOUR)], streak: [], newcomer: [] }, standings: [] } }) };
  const out = await arenaFrom({ getStore: ({ name }) => (stores[name] ||= mem()), loadPool: async () => { throw new Error("no pools"); }, now: end + 2 * DAY, wallets: PROJECT.wallets });
  assert.equal(out.lastSeason.final, true);
  assert.equal(out.lastSeason.badges.bestVsHold.pool, P2);
  assert.equal(stores.arena.m.get("season-1").final, true);
  assert.equal(stores.arena.m.get("season-1").badges.bestVsHold.pool, P2);
});

test("L: a run that couldn't read the deposit history saves no season record (the close would see no candidates)", async () => {
  const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { m, async list(o = {}) { return { blobs: [...m.keys()].filter((k) => !o.prefix || k.startsWith(o.prefix)).map((key) => ({ key })) }; }, async get(k) { return m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null; }, async setJSON(k, v) { m.set(k, JSON.parse(JSON.stringify(v))); } }; };
  const now = SEASON_ONE + 9 * DAY;
  const r = report(P1, U1, { valueSol: 1.05, holdSol: 1, feesSol: 0.05, days: 20, since: SEASON_ONE - 11 * DAY }, { at: now - 5 * MIN });
  const pool = { tokenX: { publicKey: { toBase58: () => M1 }, mint: { decimals: 6 } }, tokenY: { publicKey: { toBase58: () => SOLM }, mint: { decimals: 9 } },
    getPositionsByUserAndLbPair: async () => ({ activeBin: { pricePerToken: "0.001" }, userPositions: [{ positionData: { totalXAmount: "0", totalYAmount: "1050000000" } }] }) };
  const world = (deposits) => ({ swarm: mem({ [`${P1}:${U1}`]: r }), coins: mem({ [`${P1}:${U1}`]: { pool: P1, owner: U1, mint: M1 } }), arena: mem(),
    "swarm-daily": mem({ [`day:2026-12-10:${P1}:${U1}`]: { at: SEASON_ONE - HOUR, value: 1, hold: 1, out: 0 } }), ...(deposits ? { deposits: mem({ "summary:v1": { entries: deposits } }) } : {}) });
  const run = async (stores) => arenaFrom({ getStore: ({ name }) => (stores[name] ||= mem()), loadPool: async () => pool, now, wallets: PROJECT.wallets });
  const without = world(null);
  const a = await run(without);
  assert.equal(a.board[0].checkingHistory, true);
  assert.equal(a.season.badges.bestVsHold, null);
  assert.equal(a.sample.depositHistory, "unavailable");
  assert.equal(without.arena.m.has("season-1"), false);
  const withIt = world({ [`${P1}:${U1}`]: done(1, 0, { feesClaimedSol: 0.05 }) }); // the 0.05 SOL of fees it reports, claimed on-chain
  const b = await run(withIt);
  assert.equal(b.season.badges.bestVsHold.pool, P1);
  assert.equal(withIt.arena.m.get("season-1").badges.bestVsHold.pool, P1);
});

// ---------------- /api/project-stats: the same floor ----------------

test("project-stats: users' totals use the chain's deposits as the hold floor; the team and the no-backfill case are unchanged", () => {
  const liar = report(P1, U1, { valueSol: 1, holdSol: 0.1, feesSol: 0.01 });
  const honest = report(P2, U2, { valueSol: 1.05, holdSol: 1, feesSol: 0.06 });
  const team = report(MAIN, DEV, { valueSol: 20, holdSol: 20 });
  const reports = [liar, honest, team];
  const coins = [...coinsFor([liar, honest]), { pool: MAIN, owner: DEV, mint: PROJECT.mint }];
  const onchain = new Map([[`${P1}:${U1}`, pass(1)], [`${P2}:${U2}`, pass(1.05)]]);
  const deposits = { [`${P1}:${U1}`]: done(0.6, 400), [`${P2}:${U2}`]: done(1), [`${MAIN}:${DEV}`]: done(500) };
  const before = computeProjectStats({ reports, coins, onchain, now: PRE });
  const after = computeProjectStats({ reports, coins, onchain, deposits, now: PRE });
  // without the floor the liar's 0.1 SOL hold makes users look +950% on 1.1 SOL put in
  assert.equal(before.stats.putInSol.byScope.users.value, 1.1);
  assert.equal(before.stats.vsHoldSol.byScope.users.value, 0.95);
  assert.equal(before.sample.holdFloor, null);
  // with it: 0.6 SOL + 400 coin at 0.001 = 1 SOL floor for the liar
  assert.equal(after.stats.putInSol.byScope.users.value, 2);
  assert.equal(after.stats.vsHoldSol.byScope.users.value, 0.05);
  assert.equal(after.stats.vsHoldMedianPct.byScope.users.value, 2.5); // median of 0% and +5%
  assert.equal(after.positions.find((p) => p.pool === P1).holdSol, 1);
  assert.deepEqual(after.sample.holdFloor, { raised: 1, notFinished: 0 });
  // the project's own keeper is trusted: never floored (its 500 SOL "deposit" is ignored here)
  assert.equal(after.stats.putInSol.byScope.project.value, 20);
  // a keeper the backfill hasn't finished keeps its reported hold, and is counted as not finished
  const partial = computeProjectStats({ reports, coins, onchain, deposits: { [`${P2}:${U2}`]: done(1) }, now: PRE });
  assert.equal(partial.stats.putInSol.byScope.users.value, 1.1);
  assert.deepEqual(partial.sample.holdFloor, { raised: 0, notFinished: 1 });
  for (const w of WALLETS) assert.ok(!JSON.stringify(after.positions).includes(w));
});

// ---------------- review fixes ----------------

test("hosted keepers: Guardian-signed reports are never floored by the owner's transfers (gas reserve and position rent never enter holdSol)", () => {
  // the owner sent 1 SOL; the keeper keeps ~0.13 SOL for gas and ~0.115 SOL of position rent, so 0.75 SOL went into the pool
  const hr = report(P3, U3, { valueSol: 0.78, holdSol: 0.75, feesSol: 0.03, since: PRE - 10 * DAY - DAY });
  const hosted = [{ pool: P3, keeper: U3, owner: U4, mintX: M1, mintY: SOLM }];
  const k = `${P3}:${U3}`;
  const onchain = new Map([[k, pass(0.78)]]);
  const deposits = { [k]: done(1, 0, { hosted: true, method: "hosted", firstAt: Math.floor((PRE - 10 * DAY) / 1000) }) };
  const { rows } = rowsFrom({ reports: [hr], hosted, onchain, deposits, now: PRE });
  assert.equal(rows[0].hosted, true); assert.equal(rows[0].scope, "users");
  assert.equal(rows[0].holdCheck, null);
  assert.equal(rows[0].truth.hold, 0.75); assert.equal(rows[0].truth.holdBasis, "card");
  const ck = integrityOf(rows[0]);
  assert.equal(ck.checking, false); assert.deepEqual(ck.review, []); assert.equal(ck.sizeOk, true);
  // project-stats: unchanged by the backfill, and not counted as "not finished" either
  const before = computeProjectStats({ reports: [hr], hosted, onchain, now: PRE });
  const after = computeProjectStats({ reports: [hr], hosted, onchain, deposits, now: PRE });
  assert.equal(after.stats.putInSol.byScope.users.value, before.stats.putInSol.byScope.users.value);
  assert.equal(after.stats.vsHoldSol.byScope.users.value, before.stats.vsHoldSol.byScope.users.value);
  assert.deepEqual(after.sample.holdFloor, { raised: 0, notFinished: 0 });
  // the Arena: on the board, no "checking history", even with no backfill entry at all
  const out = computeArena({ reports: [hr], hosted, onchain, deposits: {}, now: PRE });
  const e = out.board.find((x) => x.pool === P3);
  assert.ok(e); assert.equal(e.checkingHistory, false); assert.equal(e.holdBasis, "card"); assert.equal(e.underReview, false);
  // a self-run keeper in the same spot is still floored
  const sr = report(P1, U1, { valueSol: 0.78, holdSol: 0.75, feesSol: 0.03 });
  const { rows: r2 } = rowsFrom({ reports: [sr], coins: coinsFor([sr]), onchain: new Map([[`${P1}:${U1}`, pass(0.78)]]), deposits: { [`${P1}:${U1}`]: done(1) }, now: PRE });
  assert.equal(r2[0].truth.hold, 1); assert.equal(r2[0].truth.holdBasis, "chain");
});

test("sticky refresh: a look that found no positions (or failed) isn't repeated every 15 minutes; ttlMs applies", async () => {
  const k = `${P1}:${U1}`;
  let have = true, fail = false;
  const calls = { positions: 0 };
  const loadPool = async () => ({
    tokenX: { publicKey: { toBase58: () => M1 }, mint: { decimals: 6 } }, tokenY: { publicKey: { toBase58: () => SOLM }, mint: { decimals: 9 } },
    async getPositionsByUserAndLbPair() {
      calls.positions++;
      if (fail) throw new Error("rpc down");
      return { activeBin: { binId: 100, pricePerToken: "0.001" }, userPositions: have ? [{ positionData: { totalXAmount: "0", totalYAmount: "1000000000", lowerBinId: 90, upperBinId: 110 } }] : [] };
    } });
  const c = { load: async () => c.data, save: async (v) => { c.data = JSON.parse(JSON.stringify(v)); }, data: null };
  const cand = { key: k, owner: U1, pools: [P1], at: PRE - MIN, fp: "fp-1", valueSol: 1 };
  await verifyKeepers({ candidates: [cand], cache: c, loadPool, now: PRE });
  assert.equal(calls.positions, 1);
  // withdrew: the refresh past the hour finds nothing; the pass and its last held value stay
  have = false;
  let r = await verifyKeepers({ candidates: [cand], cache: c, loadPool, now: PRE + 70 * MIN });
  assert.equal(calls.positions, 2);
  assert.deepEqual([r.verdicts.get(k).ok, r.verdicts.get(k).via, r.verdicts.get(k).chainSol], [true, "sticky", 1]);
  // 20 and 50 minutes later: no new look (it was 15 minutes before this fix)
  await verifyKeepers({ candidates: [cand], cache: c, loadPool, now: PRE + 90 * MIN });
  await verifyKeepers({ candidates: [cand], cache: c, loadPool, now: PRE + 120 * MIN });
  assert.equal(calls.positions, 2);
  // past the hour again: one look; a failing RPC also waits the hour before the next try
  fail = true;
  r = await verifyKeepers({ candidates: [cand], cache: c, loadPool, now: PRE + 135 * MIN });
  assert.equal(calls.positions, 3); assert.equal(r.verdicts.get(k).ok, true);
  await verifyKeepers({ candidates: [cand], cache: c, loadPool, now: PRE + 160 * MIN });
  assert.equal(calls.positions, 3);
  await verifyKeepers({ candidates: [cand], cache: c, loadPool, now: PRE + 200 * MIN });
  assert.equal(calls.positions, 4);
});
