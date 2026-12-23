// node --test test/arena.test.mjs — the Arena (Roadmap 2, phase 6): who is ranked (the project-stats rules, reused),
// the board and rookies, fees per SOL, genome links, no wallet addresses anywhere, Seasons and their badges, the
// function's store wiring (mocked Blobs and DLMM), and the page's HTML pieces.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { computeArena, seasonAt, seasonResult, trackStreaks, baselineKeysFor, seasonRecord, daysOf, SEASON_ONE, MIN_DAYS, STREAKS_KEY } from "../netlify/lib/arena.mjs";
import { PROJECT, MIN_PCT_HOLD_SOL } from "../netlify/lib/projectstats.mjs";
import { genomeRef, GENOME_REF } from "../netlify/lib/genomeref.mjs";
import { arenaFrom } from "../netlify/functions/arena.mjs";
import { rowHtml, seasonHtml, lastSeasonHtml, riskChip, riskPartsHtml, fmtPct, fmtSol, fmtHours, nameOf } from "../site/arena-view.mjs";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const PRE = Date.parse("2026-12-16T12:00:00Z");          // before Season 1
const IN = Date.parse("2027-01-05T12:00:00Z");           // Season 1, day 16
const SOLM = "So11111111111111111111111111111111111111112";
const addr = (c) => new PublicKey(Buffer.alloc(32, c.charCodeAt(0))).toBase58();
const DEV = PROJECT.wallets[0], MAIN = PROJECT.mainPool;
const [P1, P2, P3, P4, P5, P6, P7, P8] = ["a", "b", "c", "d", "e", "f", "g", "h"].map(addr);
const [U1, U2, KEEPER, U3, U4, U5, U6, STRANGER, M1, M2] = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"].map(addr);
const WALLETS = [DEV, U1, U2, KEEPER, U3, U4, U5, U6, STRANGER];
const GENOME = { kind: "morph-genome", v: 1, name: "Fast Flank", widths: { scalper: 16, flank: 32, backstop: 32 }, weights: { scalper: 0.4, flank: 0.35, backstop: 0.25 } };

const truth = (o, now) => ({ valueSol: 10, holdSol: 10, outSol: 0, networkFeesSol: 0, feesSol: 0, putInSol: 0, creatorFeesSol: 0, compounds: 0, compoundedSol: 0,
  days: o.days ?? 3, since: now - (o.days ?? 3) * DAY, ...o });
const report = (pool, owner, o = {}, now = PRE) => ({
  pool, owner, at: o.at ?? now - 5 * MIN, generation: 4,
  armor: { truth: truth(o.truth || {}, o.at ?? now), range: { pct24h: 90, pct7d: 80, pct30d: 70, trackedHours: 200, rescues: 0, outSince: null, episodes: 1, ...(o.range || {}) } },
  instinct: { feesTotal: 1, lossTotal: 0.4 },
  ...(o.extra || {}),
});
const OK = new Map(); // filled per fixture: users' keepers that pass the on-chain check
// a pass carries what the chain measured (chainSol; 10 SOL unless said); chainAt null = no look close to the report
const verdicts = (keys, fail = [], chain = {}) => new Map([...keys.map((k) => [k, { ok: true, chainSol: chain[k] ?? 10, chainAt: null }]), ...fail.map((k) => [k, { ok: false, reason: "noPositions" }])]);
// the deposit backfill finished for these keepers (0.5 SOL deposited: under every fixture's hold, so no floor binds)
// a finished deposit history, with the fees and outflow numbers (an entry without them is still "checking history")
const history = (keys, o = {}) => Object.fromEntries(keys.map((k) => [k, { complete: true, deposited: { sol: 0.5, coin: 0, valueSol: 0.5 }, feesClaimedSol: 0, outflowSol: 0, ...o }]));

// ---- the all-time fixture (before Season 1) ----
const pre = (() => {
  const reports = [
    report(MAIN, DEV, { truth: { valueSol: 21, holdSol: 20, feesSol: 1.5, networkFeesSol: 0.1, days: 20 } }),       // +4.5%, team
    report(P1, U1, { truth: { valueSol: 10.5, holdSol: 10, feesSol: 0.4, days: 10 }, extra: { genome: GENOME } }),   // +5%, genome on the board
    report(P2, KEEPER, { truth: { valueSol: 2, holdSol: 2.2, feesSol: 0.05, days: 8 } }),                           // −9.09%, hosted
    report(P3, U3, { truth: { valueSol: 1.1, holdSol: 1, feesSol: 0.02, days: 3 } }),                               // +10%, rookie
    report(P4, U4, { truth: { valueSol: 0.06, holdSol: 0.05, days: 30 } }),                                         // too small
    report(P5, U5, { truth: { valueSol: 50, holdSol: 10, days: 30 } }),                                             // fails the on-chain check
    report(P6, U6, { at: PRE - 5 * DAY, truth: { valueSol: 3.03, holdSol: 3, feesSol: 0.1, days: 15 }, extra: { genome: { ...GENOME, name: "Old <b>Slow</b>" } } }), // +1%, stopped, genome off the board
    report(P2, STRANGER, { truth: { valueSol: 1000, holdSol: 1, days: 30 } }),                                      // never registered
  ];
  const coins = [{ pool: MAIN, owner: DEV, mint: PROJECT.mint }, { pool: P1, owner: U1, mint: M1 }, { pool: P3, owner: U3, mint: M2 }, { pool: P4, owner: U4 }, { pool: P5, owner: U5 }, { pool: P6, owner: U6 }];
  const hosted = [{ owner: U2, pool: P2, keeper: KEEPER, mintX: M2, mintY: SOLM, status: "running" }];
  const users = [`${P1}:${U1}`, `${P2}:${KEEPER}`, `${P3}:${U3}`, `${P4}:${U4}`, `${P6}:${U6}`];
  const onchain = verdicts(users, [`${P5}:${U5}`], { [`${P4}:${U4}`]: 0.05 });
  return { reports, coins, hosted, onchain, deposits: history(users), symbols: { [M1]: "AAA", [PROJECT.mint]: "MORPH" } };
})();

test("seasons: 4 weeks from Monday Dec 21 2026 00:00 UTC; before that, Season 1 is upcoming", () => {
  assert.equal(new Date(SEASON_ONE).getUTCDay(), 1);
  const a = seasonAt(PRE);
  assert.deepEqual([a.n, a.live, a.upcoming, a.note], [1, false, true, "Season 1 starts Dec 21"]);
  const b = seasonAt(SEASON_ONE);
  assert.deepEqual([b.n, b.live, b.day, b.endsAt - b.startsAt], [1, true, 1, 28 * DAY]);
  assert.equal(seasonAt(IN).day, 16);
  const c = seasonAt(SEASON_ONE + 28 * DAY);
  assert.deepEqual([c.n, c.day, c.startsAt], [2, 1, Date.parse("2027-01-18T00:00:00Z")]);
  assert.equal(seasonAt(SEASON_ONE + 28 * DAY - 1).n, 1);
});

test("board: verified keepers with 7+ days and 0.1+ SOL, ranked by signed vs holding; rookies apart; everyone else counted", () => {
  const out = computeArena({ ...pre, now: PRE });
  assert.deepEqual(out.board.map((e) => e.pool), [P1, MAIN, P6, P2]);
  assert.deepEqual(out.board.map((e) => e.rank), [1, 2, 3, 4]);
  assert.deepEqual(out.board.map((e) => e.vsHoldPct), [5, 4.5, 1, -9.09]);
  assert.deepEqual(out.rookies.map((e) => [e.pool, e.vsHoldPct]), [[P3, 10]]);
  assert.equal(out.counts.verified, 6);
  assert.equal(out.counts.ranked, 4);
  assert.equal(out.counts.rookies, 1);
  assert.equal(out.counts.tooSmall, 1);
  assert.equal(out.counts.unverified, 2);
  assert.equal(out.counts.unverifiedReasons.noPositions, 1);
  assert.equal(out.counts.unverifiedReasons.notRegistered, 1);
  // tags and labels
  const [u1, dev, u6, u2] = out.board;
  assert.deepEqual([u1.symbol, u1.hosted, u1.team, u1.status], ["AAA", false, false, "running"]);
  assert.deepEqual([dev.symbol, dev.team], ["MORPH", true]);
  assert.deepEqual([u2.hosted, u2.symbol], [true, null]);
  assert.equal(u6.status, "stopped");
  assert.equal(u1.poolShort, `${P1.slice(0, 4)}…${P1.slice(-4)}`);
  // fees per SOL held, and per day
  assert.equal(u1.feesPerSol, 0.04);
  assert.equal(u1.feesPerSolDay, 0.004);
  assert.equal(u1.days, 10);
  assert.equal(MIN_DAYS, 7);
  assert.equal(MIN_PCT_HOLD_SOL, 0.1);
});

test("nothing ranks without the on-chain check: no verdicts = only the project's own keepers", () => {
  const out = computeArena({ ...pre, onchain: null, now: PRE });
  assert.deepEqual(out.board.map((e) => e.pool), [MAIN]);
  assert.equal(out.rookies.length, 0);
  assert.equal(out.counts.unverifiedReasons.notCheckedOnchain, 6);
});

test("genomes: a name and a short reference; Follow only for a genome on the Copy-Swarm board", () => {
  const out = computeArena({ ...pre, now: PRE });
  const u1 = out.board.find((e) => e.pool === P1), u6 = out.board.find((e) => e.pool === P6), dev = out.board.find((e) => e.pool === MAIN);
  assert.equal(u1.genome.name, "Fast Flank");
  assert.equal(u1.genome.onBoard, true);
  assert.equal(u1.genome.ref, genomeRef(`${P1}:${U1}`));
  assert.ok(GENOME_REF.test(u1.genome.ref));
  assert.equal(u1.follow, `/genomes?g=${u1.genome.ref}`);
  // stopped 5 days ago: off the Copy-Swarm board (3 days), so no Follow link, and no reference (it hashes the wallet)
  assert.equal(u6.genome.onBoard, false);
  assert.equal(u6.genome.name, "Old bSlow/b");
  assert.equal(u6.genome.ref, null);
  assert.equal(u6.follow, null);
  assert.equal(dev.genome, null);
  assert.equal(dev.follow, null);
  // the reference is stable and different per id
  assert.equal(genomeRef(`${P1}:${U1}`), genomeRef(`${P1}:${U1}`));
  assert.notEqual(genomeRef(`${P1}:${U1}`), genomeRef(`${P1}:${U2}`));
});

test("no wallet address ever leaves the Arena (keepers, owners, hosted keeper wallets, strangers)", () => {
  for (const now of [PRE, IN]) {
    const s = JSON.stringify(computeArena({ ...pre, now }));
    for (const w of WALLETS) assert.ok(!s.includes(w), `wallet ${w} leaked`);
    assert.ok(!s.includes('"owner"') && !s.includes('"key"'));
  }
});

test("before Season 1: upcoming, no badges, the all-time board", () => {
  const out = computeArena({ ...pre, now: PRE });
  assert.equal(out.season.upcoming, true);
  assert.equal(out.season.badges, null);
  assert.deepEqual(out.season.standings, []);
  assert.equal(out.season.note, "Season 1 starts Dec 21");
  assert.equal(seasonRecord(out), null);
  assert.match(out.rules.fair, /no entry fee/);
  assert.match(out.rules.fair, /no prize tied to buying any coin/);
});

// ---- Season 1, day 16 ----
const S = seasonAt(IN);
const sea = (() => {
  const r = (pool, owner, o) => report(pool, owner, o, IN);
  const V1 = r(P1, U1, { truth: { valueSol: 10.5, holdSol: 10, days: 35 }, range: { pct7d: 99, trackedHours: 300 } });      // season +0.4 → 4%
  const V2 = r(P2, KEEPER, { truth: { valueSol: 20, holdSol: 20, days: 35 }, range: { pct7d: 97 } });                          // season +1 → 5%
  const V3 = r(P6, U6, { truth: { valueSol: 9, holdSol: 3, days: 35 } });                                                       // no baseline: not measurable
  const N1 = r(P3, U3, { truth: { valueSol: 5.5, holdSol: 5, days: 4 } });                                                      // newcomer +10%
  const N2 = r(P4, U4, { truth: { valueSol: 3, holdSol: 1, days: 0.25 } });                                                     // too young for newcomer
  const OLD = { ...r(P5, U5, { truth: { valueSol: 99, holdSol: 1, days: 40 } }), at: S.startsAt - 2 * DAY };                   // reported before the season
  const TEAM = r(MAIN, DEV, { truth: { valueSol: 15, holdSol: 10, days: 60 }, range: { pct7d: 100 } });                        // +50%: on the standings, no badge
  const reports = [V1, V2, V3, N1, N2, OLD, TEAM];
  const coins = [{ pool: MAIN, owner: DEV, mint: PROJECT.mint }, { pool: P1, owner: U1, mint: M1 }, { pool: P3, owner: U3 }, { pool: P4, owner: U4 }, { pool: P5, owner: U5 }, { pool: P6, owner: U6 }];
  const hosted = [{ owner: U2, pool: P2, keeper: KEEPER, mintX: M2, mintY: SOLM, status: "running" }];
  const users = [`${P1}:${U1}`, `${P2}:${KEEPER}`, `${P3}:${U3}`, `${P4}:${U4}`, `${P5}:${U5}`, `${P6}:${U6}`];
  const onchain = verdicts(users);
  const deposits = history(users);
  const before = S.startsAt - HOUR;
  const baselines = new Map([
    [`${P1}:${U1}`, { at: before, value: 10.1, hold: 10, out: 0 }],
    [`${P2}:${KEEPER}`, { at: before, value: 19, hold: 20, out: 0 }],
    [`${MAIN}:${DEV}`, { at: before, value: 10, hold: 10, out: 0 }],
  ]);
  // the streak tracker as the function would have it: U1 the longest (team longer still, but it can't win)
  const streaks = { v: 1, season: 1, rows: { [`${P1}:${U1}`]: { ep: 3, th: 300, inSince: S.startsAt + 2 * DAY, at: IN - 5 * MIN } },
    best: { [`${P1}:${U1}`]: { ms: 6 * DAY, from: S.startsAt + 2 * DAY, to: IN - 5 * MIN }, [`${P2}:${KEEPER}`]: { ms: 2 * DAY, from: S.startsAt, to: S.startsAt + 2 * DAY },
      [`${MAIN}:${DEV}`]: { ms: 15 * DAY, from: S.startsAt, to: IN - 5 * MIN }, [`${P3}:${U3}`]: { ms: 20 * MIN, from: IN - HOUR, to: IN - 40 * MIN } } };
  // the first UTC day Morph saw each keeper (its first daily snapshot): badges count age from here
  const dailyKeys = [`day:2026-12-10:${P1}:${U1}`, `day:2026-12-11:${P1}:${U1}`, `day:2026-12-10:${P2}:${KEEPER}`, `day:2026-12-01:${MAIN}:${DEV}`,
    `day:2026-12-10:${P6}:${U6}`, `day:2027-01-01:${P3}:${U3}`, `day:2027-01-05:${P4}:${U4}`];
  return { reports, coins, hosted, onchain, deposits, baselines, streaks, dailyKeys };
})();

test("season badges: best vs holding (season only), longest in-range streak, best newcomer; team never wins; old reports don't count", () => {
  const out = computeArena({ ...sea, now: IN });
  assert.equal(out.season.live, true);
  assert.equal(out.season.n, 1);
  assert.equal(out.season.day, 16);
  const b = out.season.badges;
  assert.equal(b.bestVsHold.pool, P2);
  assert.equal(b.bestVsHold.seasonVsHoldPct, 5);
  assert.equal(b.bestVsHold.seasonVsHoldSol, 1);
  assert.equal(b.bestVsHold.basis, "snapshot");
  assert.equal(b.streak.pool, P1);
  assert.deepEqual([b.streak.streakHours, b.streak.streakLive], [144, true]);
  // a tracker from another season (or none) gives no streak badge
  assert.equal(computeArena({ ...sea, streaks: { ...sea.streaks, season: 2 }, now: IN }).season.badges.streak, null);
  assert.equal(computeArena({ ...sea, streaks: null, now: IN }).season.badges.streak, null);
  assert.equal(b.newcomer.pool, P3);
  assert.equal(b.newcomer.seasonVsHoldPct, 10);
  assert.equal(b.newcomer.basis, "card");
  // standings: 7+ day keepers measured this season, team included (it just can't take a badge)
  assert.deepEqual(out.season.standings.map((e) => [e.pool, e.seasonVsHoldPct]), [[MAIN, 50], [P2, 5], [P1, 4]]);
  assert.equal(out.season.standings[0].team, true);
  assert.ok(!out.season.standings.some((e) => e.pool === P5)); // reported before the season
  assert.ok(out.season.notMeasurable >= 1);                     // V3: no snapshot from before the season
  const rec = seasonRecord(out);
  assert.equal(rec.n, 1);
  assert.equal(rec.badges.bestVsHold.pool, P2);
  assert.ok(rec.standings.length <= 10);
});

test("badges count age as Morph saw it: a self-reported card age can't make a fresh wallet a veteran or a newcomer", () => {
  // P2 (the best vs holding) without a daily snapshot 7+ days old: off the standings, the badge goes to P1
  const young = computeArena({ ...sea, dailyKeys: sea.dailyKeys.map((k) => k.replace(`day:2026-12-10:${P2}:`, `day:2027-01-03:${P2}:`)), now: IN });
  assert.equal(young.season.badges.bestVsHold.pool, P1);
  assert.ok(!young.season.standings.some((e) => e.pool === P2));
  // no daily snapshots at all: no vs-holding badge, no newcomer, no standings (the streak badge doesn't depend on age)
  const none = computeArena({ ...sea, dailyKeys: [], now: IN });
  assert.deepEqual([none.season.badges.bestVsHold, none.season.badges.newcomer, none.season.standings.length], [null, null, 0]);
  // a wallet first seen today that claims a 4-day card started this season (and +20%): not the newcomer
  const FAKE = report(P7, STRANGER, { truth: { valueSol: 2.4, holdSol: 2, days: 4 } }, IN);
  const withFake = { ...sea, reports: [...sea.reports, FAKE], coins: [...sea.coins, { pool: P7, owner: STRANGER }],
    onchain: new Map([...sea.onchain, [`${P7}:${STRANGER}`, { ok: true, chainSol: 4 }]]), deposits: { ...sea.deposits, ...history([`${P7}:${STRANGER}`]) }, dailyKeys: [...sea.dailyKeys, `day:2027-01-05:${P7}:${STRANGER}`] };
  assert.equal(computeArena({ ...withFake, now: IN }).season.badges.newcomer.pool, P3);
  // once Morph has seen it for a day, it can win
  assert.equal(computeArena({ ...withFake, dailyKeys: [...sea.dailyKeys, `day:2027-01-04:${P7}:${STRANGER}`], now: IN }).season.badges.newcomer.pool, P7);
  // a keeper Morph saw before the season isn't a newcomer, whatever its card says
  const old = computeArena({ ...withFake, dailyKeys: [...sea.dailyKeys, `day:2026-12-15:${P7}:${STRANGER}`], now: IN });
  assert.equal(old.season.badges.newcomer.pool, P3);
});

test("season maths: a card from before the season is measured from its last pre-season snapshot; mismatched baselines are refused", () => {
  const row = { at: IN, truth: { since: S.startsAt - 10 * DAY, vsHold: 2, hold: 20 } };
  assert.deepEqual(seasonResult(row, S, { at: S.startsAt - HOUR, value: 21, hold: 20, out: 0.5 }), { vsHoldSol: 0.5, vsHoldPct: 2.5, days: (IN - S.startsAt) / DAY, basis: "snapshot", newcomer: false });
  assert.equal(seasonResult(row, S, null), null);
  assert.equal(seasonResult(row, S, { at: S.startsAt + HOUR, value: 1, hold: 1 }), null);      // taken during the season
  assert.equal(seasonResult(row, S, { at: S.startsAt - 20 * DAY, value: 1, hold: 1 }), null);  // before this card started
  assert.equal(seasonResult({ ...row, at: S.startsAt - HOUR }, S, null), null);                 // reported before the season
  assert.equal(seasonResult(row, seasonAt(PRE), null), null);                                    // no live season
  const card = seasonResult({ at: IN, truth: { since: S.startsAt + DAY, vsHold: 1, hold: 4 } }, S, null);
  assert.deepEqual([card.basis, card.newcomer, card.vsHoldPct], ["card", true, 25]);
  assert.equal(daysOf({ at: IN, truth: { days: null, since: IN - 2 * DAY } }), 2);
});

test("streaks: go on while inside with the same episode count and no missing hours; restart otherwise; only the season part counts", () => {
  const k = `${P1}:${U1}`, k2 = `${P2}:${KEEPER}`;
  const rep = (at, range, owner = U1, pool = P1) => ({ pool, owner, at, armor: { range } });
  const t0 = S.startsAt - 3 * HOUR;
  // before the season: tracked, nothing counted yet
  let t = trackStreaks(null, { reports: [rep(t0, { outSince: null, episodes: 2, trackedHours: 100 })], keys: [k], season: seasonAt(t0), now: t0 });
  assert.deepEqual(t.rows[k], { ep: 2, th: 100, inSince: t0, at: t0 });
  assert.deepEqual(t.best, {});
  assert.equal(t.season, null);
  // in the season, still inside, same episodes, hours kept up: the streak runs from the season start
  const t1 = S.startsAt + 5 * HOUR;
  t = trackStreaks(t, { reports: [rep(t1, { outSince: null, episodes: 2, trackedHours: 108 })], keys: [k], season: seasonAt(t1), now: t1 });
  assert.equal(t.rows[k].inSince, t0);
  assert.deepEqual(t.best[k], { ms: 5 * HOUR, from: S.startsAt, to: t1 });
  // the same report seen again changes nothing
  const same = trackStreaks(t, { reports: [rep(t1, { outSince: null, episodes: 2, trackedHours: 108 })], keys: [k], season: seasonAt(t1 + MIN), now: t1 + MIN });
  assert.deepEqual(same.rows, t.rows);
  // it left the shape and came back between two looks: the episode count moved, so it restarts at this report
  const t2 = t1 + 3 * HOUR;
  t = trackStreaks(t, { reports: [rep(t2, { outSince: null, episodes: 3, trackedHours: 111 })], keys: [k], season: seasonAt(t2), now: t2 });
  assert.equal(t.rows[k].inSince, t2);
  assert.equal(t.best[k].ms, 5 * HOUR); // the best stays
  // the keeper stopped checking for 6 hours (hours missing): restarts too
  const t3 = t2 + 10 * HOUR;
  t = trackStreaks(t, { reports: [rep(t3, { outSince: null, episodes: 3, trackedHours: 115 })], keys: [k], season: seasonAt(t3), now: t3 });
  assert.equal(t.rows[k].inSince, t3);
  // outside the shape now: no streak
  const t4 = t3 + HOUR;
  t = trackStreaks(t, { reports: [rep(t4, { outSince: t4 - 10 * MIN, episodes: 4, trackedHours: 116 })], keys: [k], season: seasonAt(t4), now: t4 });
  assert.equal(t.rows[k].inSince, null);
  // a long clean run beats the old best; after 30 days of hours the count stays at about 720
  let at = t4, th = 116;
  for (let i = 1; i <= 30; i++) { at += HOUR; th += 1; t = trackStreaks(t, { reports: [rep(at, { outSince: null, episodes: 4, trackedHours: th })], keys: [k], season: seasonAt(at), now: at }); }
  assert.equal(t.best[k].ms, 29 * HOUR);
  t = trackStreaks({ v: 1, season: 1, rows: { [k]: { ep: 1, th: 721, inSince: S.startsAt, at: S.startsAt + DAY } }, best: {} },
    { reports: [rep(S.startsAt + DAY + 20 * MIN, { outSince: null, episodes: 1, trackedHours: 720 })], keys: [k], season: S, now: S.startsAt + DAY + 20 * MIN });
  assert.equal(t.rows[k].inSince, S.startsAt);
  // not a verified key, or an older keeper without the counters: not tracked
  t = trackStreaks(null, { reports: [rep(t1, { outSince: null, trackedHours: 5 }), rep(t1, { outSince: null, episodes: 0, trackedHours: 5 }, KEEPER, P2)], keys: [k], season: S, now: t1 });
  assert.deepEqual(Object.keys(t.rows), []);
  // a new season starts with no bests; a keeper not seen for 30 days is dropped
  const s2 = seasonAt(S.endsAt + HOUR);
  t = trackStreaks({ v: 1, season: 1, rows: { [k]: { ep: 1, th: 9, inSince: 1, at: S.endsAt - HOUR }, [k2]: { ep: 0, th: 1, inSince: null, at: S.endsAt - 31 * DAY } }, best: { [k]: { ms: DAY } } },
    { reports: [], keys: [k], season: s2, now: S.endsAt + HOUR });
  assert.deepEqual([t.season, t.best, Object.keys(t.rows)], [2, {}, [k]]);
});

test("baseline keys: each keeper's newest daily snapshot from before the season's first day", () => {
  const k1 = `${P1}:${U1}`, k2 = `${P2}:${KEEPER}`;
  const keys = [`day:2026-12-19:${k1}`, `day:2026-12-20:${k1}`, `day:2026-12-21:${k1}`, `day:2027-01-02:${k2}`, `day:2026-12-01:${P5}:${U5}`, "junk"];
  const m = baselineKeysFor([k1, k2], keys, S.startsAt);
  assert.deepEqual([...m], [[k1, `day:2026-12-20:${k1}`]]);
});

test("one malformed report or genome never takes the Arena down", () => {
  const bad = [...pre.reports, { pool: P1, owner: U1 }, null, { ...report(P1, U1, { truth: { valueSol: 10.5, holdSol: 10, days: 10 } }), genome: { junk: true }, at: PRE - MIN }];
  const out = computeArena({ ...pre, reports: bad, now: PRE });
  assert.ok(out.board.length >= 4);
});

// ---- the function, with mocked Blobs and DLMM ----
function mem(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, writes: 0,
    async list(o = {}) { return { blobs: [...m.keys()].filter((k) => !o.prefix || k.startsWith(o.prefix)).map((key) => ({ key })) }; },
    async get(k) { return m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null; },
    async setJSON(k, v) { this.writes++; m.set(k, JSON.parse(JSON.stringify(v))); } };
}
const pk = (s) => ({ toBase58: () => s });
function mockPool(coin, holdings, priceSol = 0.001) {
  const tok = (isCoin) => ({ publicKey: pk(isCoin ? coin : SOLM), mint: { decimals: isCoin ? 6 : 9 } });
  return { tokenX: tok(true), tokenY: tok(false),
    async getPositionsByUserAndLbPair(owner) {
      const list = holdings[owner.toBase58()] || [];
      return { activeBin: { pricePerToken: String(priceSol) }, userPositions: list.map(({ sol, coin: c }) => ({ positionData: { totalXAmount: String(Math.round(c * 1e6)), totalYAmount: String(Math.round(sol * 1e9)), feeX: "0", feeY: "0" } })) };
    } };
}
function world(now) {
  const r = (pool, owner, o) => report(pool, owner, o, now);
  const reports = { [`${MAIN}:${DEV}`]: r(MAIN, DEV, { truth: { valueSol: 20.5, holdSol: 20, days: 20 } }),
    [`${P1}:${U1}`]: r(P1, U1, { truth: { valueSol: 10.5, holdSol: 10, feesSol: 0.4, days: 10 }, extra: { genome: GENOME } }),
    [`${P5}:${U5}`]: r(P5, U5, { truth: { valueSol: 50, holdSol: 10, days: 30 } }),
    [`${P7}:${STRANGER}`]: r(P7, STRANGER, { truth: { valueSol: 9, holdSol: 1, days: 30 } }) };
  const stores = {
    swarm: mem(reports),
    coins: mem({ [`${P1}:${U1}`]: { pool: P1, owner: U1, mint: M1 }, [`${P5}:${U5}`]: { pool: P5, owner: U5, mint: M2 } }),
    hosted: mem(), "swarm-daily": mem({ [`day:2026-12-20:${P1}:${U1}`]: { at: SEASON_ONE - HOUR, value: 10.2, hold: 10, out: 0 } }),
    "pump-meta": mem({ [`meta/${M1}`]: { symbol: "AAA" } }), "verified-positions": mem(), arena: mem(),
    // the chain saw P1's 0.4 SOL of LP fees claimed (its pool mock holds no unclaimed fees)
    deposits: mem({ "summary:v1": { v: 1, entries: history([`${P1}:${U1}`, `${P5}:${U5}`], { feesClaimedSol: 0.4 }) } }),
  };
  const pools = { [P1]: mockPool(M1, { [U1]: [{ sol: 5.25, coin: 5250 }] }), [P5]: mockPool(M2, {}) };
  const calls = { loads: 0 };
  return { stores, getStore: ({ name }) => (stores[name] ||= mem()), loadPool: async (p) => { calls.loads++; if (!pools[p]) throw new Error("not a pool"); return pools[p]; }, calls };
}

test("function: reads only vouched reports, checks them on-chain (cached in verified-positions), returns no wallet", async () => {
  const w = world(PRE);
  const out = await arenaFrom({ getStore: w.getStore, loadPool: w.loadPool, now: PRE, wallets: PROJECT.wallets });
  assert.deepEqual(out.board.map((e) => e.pool), [P1, MAIN]);
  assert.equal(out.board[0].symbol, "AAA");
  assert.equal(out.counts.unverifiedReasons.noPositions, 1);
  assert.equal(w.stores["verified-positions"].writes, 1);
  assert.ok(w.calls.loads >= 1);
  assert.equal(out.season.upcoming, true);
  assert.equal(out.lastSeason, null);
  assert.deepEqual([...w.stores.arena.m.keys()], [STREAKS_KEY]); // before the season only the streak tracker is kept
  assert.ok(w.stores.arena.m.get(STREAKS_KEY).rows[`${P1}:${U1}`]);
  assert.ok(!w.stores.arena.m.get(STREAKS_KEY).rows[`${P5}:${U5}`]); // failed the on-chain check: not tracked
  const s = JSON.stringify(out);
  for (const x of WALLETS) assert.ok(!s.includes(x), `wallet ${x} leaked`);
  // a second run reuses the sticky pass: no new DLMM load
  const loads = w.calls.loads;
  await arenaFrom({ getStore: w.getStore, loadPool: w.loadPool, now: PRE + MIN, wallets: PROJECT.wallets });
  assert.equal(w.calls.loads, loads);
});

test("function: during a season it reads baselines and keeps the season's standing", async () => {
  const now = SEASON_ONE + 9 * DAY;
  const w = world(now);
  const out = await arenaFrom({ getStore: w.getStore, loadPool: w.loadPool, now, wallets: PROJECT.wallets });
  assert.equal(out.season.live, true);
  const u1 = out.season.standings.find((e) => e.pool === P1);
  assert.equal(u1.seasonVsHoldPct, 3); // 0.5 now − 0.2 at the baseline, on 10 held
  assert.equal(out.season.badges.bestVsHold.pool, P1);
  const tr = w.stores.arena.m.get(STREAKS_KEY);
  assert.equal(tr.season, 1);
  assert.ok(tr.rows[`${P1}:${U1}`].inSince != null);
  assert.ok(!JSON.stringify(out).includes(STREAKS_KEY) || !JSON.stringify(out).includes(U1)); // the tracker never goes out
  const rec = w.stores.arena.m.get("season-1");
  assert.equal(rec.n, 1);
  assert.equal(rec.badges.bestVsHold.pool, P1);
  for (const x of WALLETS) assert.ok(!JSON.stringify(rec).includes(x));
});

test("function: a tracker read that fails is not a fresh start: streaks and the season record are left alone", async () => {
  const now = SEASON_ONE + 9 * DAY;
  const w = world(now);
  const kept = { v: 1, at: now - 10 * MIN, season: 1, rows: { [`${P1}:${U1}`]: { ep: 1, th: 200, inSince: SEASON_ONE, at: now - 10 * MIN } }, best: { [`${P1}:${U1}`]: { ms: 9 * DAY - 10 * MIN, from: SEASON_ONE, to: now - 10 * MIN } } };
  w.stores.arena.m.set(STREAKS_KEY, kept);
  w.stores.arena.m.set("season-1", { v: 1, n: 1, keep: true });
  const arena = w.stores.arena, slow = { ...arena, get: (k, o) => (k === STREAKS_KEY ? Promise.reject(new Error("blobs down")) : arena.get(k, o)), setJSON: arena.setJSON.bind(arena) };
  const out = await arenaFrom({ getStore: ({ name }) => (name === "arena" ? slow : w.getStore({ name })), loadPool: w.loadPool, now, wallets: PROJECT.wallets });
  assert.equal(out.season.badges.streak, null);
  assert.deepEqual(arena.m.get(STREAKS_KEY), kept);
  assert.equal(arena.m.get("season-1").keep, true);
  // the next run that can read it carries on from it
  const next = await arenaFrom({ getStore: w.getStore, loadPool: w.loadPool, now: now + MIN, wallets: PROJECT.wallets });
  assert.equal(arena.m.get(STREAKS_KEY).rows[`${P1}:${U1}`].inSince, SEASON_ONE);
  assert.ok(next.season.badges.streak);
});

test("function: in Season 2 it shows the stored Season 1", async () => {
  const now = SEASON_ONE + 30 * DAY;
  const w = world(now);
  w.stores.arena.m.set("season-1", { v: 1, n: 1, badges: { bestVsHold: null, streak: null, newcomer: null }, standings: [] });
  const out = await arenaFrom({ getStore: w.getStore, loadPool: w.loadPool, now, wallets: PROJECT.wallets });
  assert.equal(out.season.n, 2);
  assert.equal(out.lastSeason.n, 1);
});

// ---- the page's pieces ----
test("page: plain numbers, escaped data, Follow only for a checked link, the upcoming season text", () => {
  for (const v of [0.00000797, 1.8e-7, 123456.789, -0.0004]) assert.ok(!/e[-+]/i.test(fmtSol(v)), fmtSol(v));
  assert.equal(fmtSol(0.00000797), "0.00000797");
  assert.equal(fmtPct(5), "+5%");
  assert.equal(fmtPct(-9.09), "−9.09%");
  assert.equal(fmtPct(1234.5), "+1,235%");
  const out = computeArena({ ...pre, now: PRE });
  const u1 = out.board[0], u6 = out.board.find((e) => e.pool === P6);
  const h1 = rowHtml(u1, 0, { now: PRE });
  assert.match(h1, /\$AAA/);
  assert.match(h1, /Follow this genome/);
  assert.ok(h1.includes(`href="/genomes?g=${u1.genome.ref}"`));
  assert.ok(!/\+5%/.test(h1));
  const h6 = rowHtml(u6, 2, { now: PRE });
  assert.ok(!h6.includes("Follow this genome"));
  assert.ok(h6.includes("Old bSlow/b") && !h6.includes("<b>Slow")); // normalizeGenome drops < and >
  const hx = rowHtml({ ...u6, genome: { ...u6.genome, name: "<script>x</script>" } }, 2);
  assert.ok(hx.includes("&#60;script&#62;") && !hx.includes("<script>"));
  assert.match(h6, /Stopped/);
  assert.ok(!rowHtml({ ...u1, follow: "javascript:alert(1)" }, 0).includes("javascript:"));
  assert.ok(!rowHtml({ ...u1, symbol: "<img src=x onerror=alert(1)>" }, 0).includes("<img"));
  assert.equal(rowHtml({ pool: "not-an-address" }, 0), "");
  assert.equal(nameOf({ pool: P1 }), `Pool ${P1.slice(0, 4)}…${P1.slice(-4)}`);
  const sh = seasonHtml(out.season, PRE);
  assert.match(sh, /Season 1 starts Dec 21/);
  assert.match(sh, /In 5 days/);
  assert.match(sh, /all-time board/);
  const live = seasonHtml(computeArena({ ...sea, now: IN }).season, IN);
  assert.match(live, /Day 16 of 28/);
  assert.match(live, /Best result/);
  assert.ok(!/vs holding/i.test(h1 + h6 + sh + live)); // no vs-holding numbers on the page
  assert.match(live, /Longest in-range streak/);
  assert.match(live, /6 days in range, still going/);
  assert.equal(fmtHours(5), "5 hours");
  assert.equal(fmtHours(1), "1 hour");
  assert.equal(fmtHours(60), "2.5 days");
  const last = lastSeasonHtml({ n: 1, badges: { bestVsHold: { symbol: "<b>X", pool: P1, seasonVsHoldPct: 3 }, streak: { pool: P2, streakHours: 30 }, newcomer: null } });
  assert.match(last, /Season 1 results/);
  assert.ok(!/holding|3%/.test(last));
  assert.match(last, /30 hours in range/);
  assert.match(last, /nobody qualified/);
  assert.ok(!last.includes("<b>X"));
  assert.equal(lastSeasonHtml(null), "");
  for (const w of WALLETS) assert.ok(!h1.includes(w) && !live.includes(w));
});

test("page: the risk chip says the score and band, never 'safe'", () => {
  const r = { score: 42, band: { id: "some", label: "Some risk" }, parts: [{ label: "Coin checks", points: 10, max: 40, detail: "1 of 14 coin checks failed." }], disclaimer: "This score is never a promise that a pool is safe." };
  assert.deepEqual(riskChip(r).text, "Risk 42/100");
  assert.equal(riskChip(r).cls, "some");
  assert.equal(riskChip({}).text, "Risk ?");
  assert.equal(riskChip({ score: 3, band: { id: "<x>" } }).cls, "");
  for (const id of ["fewer", "some", "high", "veryhigh"]) assert.ok(!/safe/i.test(riskChip({ score: 1, band: { id, label: "x" } }).text));
  const html = riskPartsHtml(r);
  assert.match(html, /higher means riskier/);
  assert.match(html, /10 of 40/);
});
