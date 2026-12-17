// node --test test/projectstats.test.mjs — project stats: verification, scopes, windows, the value-weighted ledger,
// impermanent loss, traction from daily snapshots, leaderboards, engine stats, and the X post drafts
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeProjectStats, rowsFrom, median, PROJECT, NOT_COMPUTABLE } from "../netlify/lib/projectstats.mjs";
import { drafts, plain, CA } from "../scripts/stats-post.mjs";

const NOW = Date.parse("2026-12-16T12:00:00Z"), DAY = 86_400_000, MIN = 60_000;
// every users' keeper passes the on-chain check (the check itself is tested in test/verifypositions.test.mjs)
const OK = () => ({ ok: true });
const addr = (c) => c.repeat(40).slice(0, 40);
const DEV = PROJECT.wallets[0], MAIN = PROJECT.mainPool;
const P1 = addr("A"), U1 = addr("B"), P2 = addr("C"), U2 = addr("D"), KEEPER = addr("E"), U3 = addr("F"), M1 = addr("G"), M2 = addr("H"), STRANGER = addr("J"), REF = addr("K");

const truth = (o) => ({ valueSol: 10, holdSol: 10, outSol: 0, networkFeesSol: 0, feesSol: 0, putInSol: 0, creatorFeesSol: 0, days: 3, since: NOW - 3 * DAY, compounds: 0, compoundedSol: 0, ...o });
const report = (pool, owner, o = {}) => ({
  pool, owner, at: NOW - 5 * MIN, generation: 4,
  armor: { truth: truth(o.truth || {}), range: { pct24h: 80, pct7d: 70, pct30d: 60, trackedHours: 72, rescues: 1, ...(o.range || {}) } },
  remorph: { last24h: 2, costSol24h: 0.01, feesSol24h: 0.05, blocked: null, ...(o.remorph || {}) },
  instinct: { feesTotal: 1, lossTotal: 0.4, since: NOW - 5 * DAY },
  ...(o.extra || {}),
});

// dev on the main pool: 20 in → 21 now, 1.5 fees, 0.1 network fees  → vs hold +0.9
const devR = report(MAIN, DEV, { truth: { valueSol: 21, holdSol: 20, feesSol: 1.5, networkFeesSol: 0.1, vsHoldSol: 0.9 }, range: { pct7d: 95, trackedHours: 200 },
  extra: { regime: { name: "chop", changes: [{ from: "chop", to: "pump" }, { from: "pump", to: "dump" }, { from: "dump", to: "chop" }] },
    ladder: { moves: [{ at: NOW - DAY }, { at: NOW - 9 * DAY }] }, launch: { on: true }, feeSplit: { toTreasury: 0.2, toReferrer: 0.05, toOwner: 0.3, referrer: REF },
    lastStand: { totalSol: 0.7, burns: [{}, {}] },
    history: [{ generation: 1, net: { scalper: 0.03, flank: 0.01, backstop: 0 }, weightsBefore: { scalper: 0.4, flank: 0.35, backstop: 0.25 } },
      { generation: 2, net: { scalper: 0, flank: 0, backstop: 0 }, weightsBefore: { scalper: 0.4, flank: 0.35, backstop: 0.25 } },
      { generation: 3, net: { scalper: 0.01, flank: 0.02, backstop: -0.01 }, weightsBefore: { scalper: 0.5, flank: 0.25, backstop: 0.25 } }] } });
// user 1 (registered): 4 in → 3.5 now + 0.2 out, 0.3 fees, 0.02 network fees → vs hold −0.32
const u1R = report(P1, U1, { truth: { valueSol: 3.5, holdSol: 4, outSol: 0.2, feesSol: 0.3, networkFeesSol: 0.02, vsHoldSol: -0.32 } });
// user 2's hosted keeper (signed by the keeper wallet; counts for U2): 1 in → 1.05 now, 0.06 fees
const u2R = report(P2, KEEPER, { truth: { valueSol: 1.05, holdSol: 1, feesSol: 0.06, vsHoldSol: 0.05 }, remorph: { blocked: "fees haven't paid for it" } });
// user 3: last reported 10 days ago (out of the 7-day window, still a wallet that ran a keeper)
const u3R = { ...report(P1, U3, { truth: { valueSol: 50, holdSol: 40 } }), at: NOW - 10 * DAY };
// a stranger's signed report for a pool Morph never built for them: not counted
const strangerR = report(P2, STRANGER, { truth: { valueSol: 1000, holdSol: 1 } });

const coins = [{ pool: MAIN, owner: DEV, mint: PROJECT.mint }, { pool: P1, owner: U1, mint: M1 }, { pool: P1, owner: U3, mint: M1 }];
const hosted = [{ owner: U2, pool: P2, keeper: KEEPER, mintX: M2, mintY: "So11111111111111111111111111111111111111112", status: "running" }];
const day = (n) => new Date(NOW - n * DAY).toISOString().slice(0, 10);
const dailyKeys = [
  // dev: tracked from day 12 (the first tracked day: not new) to today → retained
  ...[12, 11, 5, 4, 0].map((n) => `day:${day(n)}:${MAIN}:${DEV}`),
  // U1 first seen 9 days ago, still reporting today → retained, new in the previous week
  ...[9, 8, 1].map((n) => `day:${day(n)}:${P1}:${U1}`),
  // U3 first seen 11 days ago, gone after 2 days → not retained
  ...[11, 10].map((n) => `day:${day(n)}:${P1}:${U3}`),
  // U2's hosted keeper started 2 days ago → new this week, too young for retention
  ...[2, 1, 0].map((n) => `day:${day(n)}:${P2}:${KEEPER}`),
  `day:${day(3)}:${P2}:${STRANGER}`, // unverified: ignored
];
const referrals = [{ kind: "lp", ref: REF, mint: M1, owner: U1 }, { kind: "coin", ref: REF, mint: M2, owner: U2 }];
const guardianEvents = [[{ kind: "pull", ok: true, at: NOW - DAY }, { kind: "pull", ok: false, at: NOW - 20 * DAY }, { kind: "other" }]];
const backtests = { lp: { generatedAt: "2026-12-15T08:00:00Z", testCoins: ["A", "B", "C"], evolved: { test: { medianOfCoinsPct: 0.08, medianAllWindowsPct: 0.01, breakEvenPct: 52, windows: 142, perCoin: [] } }, oldMorph: { test: { medianOfCoinsPct: -0.27 } } } };
const run = (extra = {}) => computeProjectStats({ reports: [devR, u1R, u2R, u3R, strangerR], dailyKeys, coins, hosted, referrals, guardianEvents, backtests, symbols: { [M1]: "AAA" }, now: NOW, onchain: OK, ...extra });

test("median", () => {
  assert.equal(median([3, 1, 2]), 2); assert.equal(median([4, 1, 2, 3]), 2.5); assert.equal(median([]), null);
});

test("verification and scope: strangers out, hosted keeper counted for its owner, dev is project", () => {
  const { rows, unverified } = rowsFrom({ reports: [devR, u1R, u2R, u3R, strangerR], coins, hosted, now: NOW, onchain: OK });
  assert.equal(unverified, 1);
  assert.equal(rows.length, 4);
  assert.equal(rows.find((r) => r.pool === MAIN).scope, "project");
  const h = rows.find((r) => r.pool === P2);
  assert.equal(h.owner, U2); assert.equal(h.hosted, true); assert.equal(h.mint, M2); assert.equal(h.scope, "users");
});

test("dedupe by pool + keeper wallet: the newest report wins", () => {
  const older = { ...u1R, at: NOW - 2 * DAY, armor: { truth: truth({ valueSol: 99, holdSol: 1 }) } };
  const s = computeProjectStats({ reports: [older, u1R], coins, now: NOW, onchain: OK });
  assert.equal(s.sample.verified, 1);
  assert.equal(s.stats.tvlSol.value, 3.5);
});

test("tripod: value-weighted vs holding, split users / project, 7-day window", () => {
  const s = run();
  assert.deepEqual(s.tripod, ["putInSol", "feesSol", "vsHoldSol"]);
  assert.equal(s.sample.inWindow.all, 3); // u3 is 10 days old
  assert.equal(s.stats.putInSol.value, 25); // 20 + 4 + 1
  assert.equal(s.stats.feesSol.value, 1.86);
  // Σ(value + out − network fees) − Σ hold = (20.9 + 3.68 + 1.05) − 25 = 0.63
  const v = s.stats.vsHoldSol;
  assert.equal(v.value, 0.63); assert.equal(v.pct, 2.52); assert.equal(v.n, 3);
  assert.equal(v.byScope.users.value, -0.27); assert.equal(v.byScope.users.n, 2); assert.equal(v.byScope.users.pct, -5.4);
  assert.equal(v.byScope.project.value, 0.9);
  // equals the keepers' own signed vsHoldSol added up
  assert.equal(Math.round((0.9 - 0.32 + 0.05) * 1e6) / 1e6, v.value);
  // median keeper: +4.5%, −8%, +5% → +4.5; 2 of 3 beat holding
  assert.equal(s.stats.vsHoldMedianPct.value, 4.5); assert.equal(s.stats.vsHoldMedianPct.beating, 2);
  assert.equal(s.stats.vsHoldMedianPct.byScope.users.value, -1.5);
});

test("impermanent loss = vs hold − fees + network fees; fees vs IL net", () => {
  const s = run();
  // dev 0.9 − 1.5 + 0.1 = −0.5; u1 −0.32 − 0.3 + 0.02 = −0.6; u2 0.05 − 0.06 = −0.01 → −1.11
  assert.equal(s.stats.priceMoveSol.value, -1.11);
  assert.equal(s.stats.feesMinusIlSol.value, 0.75); // 1.86 − 1.11
  assert.equal(s.stats.networkFeesSol.value, 0.12);
  // fees + IL − network fees = vs hold
  assert.equal(Math.round((s.stats.feesMinusIlSol.value - s.stats.networkFeesSol.value) * 1e6) / 1e6, s.stats.vsHoldSol.value);
  const u1 = s.positions.find((p) => p.pool === P1);
  assert.equal(u1.priceMoveSol, -0.6); assert.equal(u1.vsHoldSol, -0.32);
});

test("capital: TVL, median vs average position", () => {
  const s = run();
  assert.equal(s.stats.tvlSol.value, 25.55);
  assert.equal(s.stats.positionSize.value, 3.5); assert.equal(s.stats.positionSize.average, 8.516667);
  assert.equal(s.stats.tvlSol.byScope.users.value, 4.55);
});

test("re-morphs and range use fresh reports; cost gate snapshot", () => {
  const stale = { ...u1R, at: NOW - 5 * 3_600_000 };
  const s = computeProjectStats({ reports: [devR, stale, u2R], coins, hosted, now: NOW, onchain: OK });
  assert.equal(s.stats.remorphs24h.value, 4); assert.equal(s.stats.remorphs24h.n, 2);
  assert.equal(s.stats.remorphCost24h.value, 0.02); assert.equal(s.stats.remorphCost24h.avgSol, 0.005);
  assert.equal(s.stats.costGateHeldNow.value, 1);
  assert.equal(s.stats.inRange24h.n, 2);
  assert.equal(s.stats.inRange7d.n, 3); assert.equal(s.stats.inRange7d.value, 70);
});

test("traction: wallets, keepers by window, coins, new wallets, retention", () => {
  const s = run();
  assert.equal(s.stats.walletsEver.value, 3); // U1, U2, U3 (dev left out)
  assert.equal(s.stats.walletsEver.byScope.project.value, 1);
  assert.equal(s.stats.keepersRunningNow.value, 3);
  assert.equal(s.stats.keepers7d.value, 3); assert.equal(s.stats.keepers7d.byScope.users.wallets, 2);
  assert.equal(s.stats.coinsWithLiquidity.value, 3); assert.equal(s.stats.coinsWithLiquidity.byScope.users.value, 2);
  assert.equal(s.stats.coinsBuilt.value, 2);
  const nw = s.stats.newWallets7d;
  assert.equal(nw.trackedSince, day(12));
  assert.equal(nw.value, 1); // U2
  assert.equal(nw.previous7d, 2); // U1 (9 days ago) and U3 (11 days ago)
  const r = s.stats.retention7d;
  assert.equal(r.n, 2); assert.equal(r.retained, 1); assert.equal(r.value, 50); // U1 yes, U3 no
  assert.equal(r.byScope.all.n, 3); assert.equal(r.byScope.all.retained, 2);
  assert.equal(s.stats.hostedKeepers.value, 1);
});

test("leaderboards: no wallet addresses, week in range needs a full week, pump and dump", () => {
  const s = run();
  const json = JSON.stringify({ lb: s.leaderboards, pos: s.positions });
  for (const w of [U1, U2, U3, KEEPER, DEV, STRANGER]) assert.ok(!json.includes(w), "no wallet in leaderboards");
  assert.equal(s.leaderboards.topByFees[0].pool, MAIN);
  assert.equal(s.leaderboards.topByVsHoldPct[0].pool, P2); // +5%
  assert.equal(s.leaderboards.biggestLoss.users.pool, P1);
  assert.equal(s.leaderboards.biggestWin.users.pool, P2);
  assert.equal(s.stats.inRange90Week.value, 1); assert.equal(s.stats.inRange90Week.n, 1);
  assert.equal(s.stats.pumpAndDump.value, 1);
  assert.equal(s.positions.find((p) => p.pool === P1).symbol, "AAA");
});

test("engine: Evolution 2 from the backtest file; swarm win rates skip idle generations", () => {
  const s = run();
  assert.equal(s.stats.evolution2MedianPct.value, 0.08); assert.equal(s.stats.evolution2MedianPct.n, 3);
  assert.equal(s.stats.swarmWinRates.n, 2);
  // gen 1: scalper 0.075 per share > flank; gen 3: flank 0.08 > scalper 0.02
  assert.deepEqual(s.stats.swarmWinRates.value, { scalper: 50, flank: 50, backstop: 0 });
  assert.equal(s.stats.fittestSpreadSol.value, 0.03); // gaps 0.03 and 0.03
});

test("other: launch, guardian pulls, ladder, referrals, fee split, Last Stand", () => {
  const s = run();
  assert.equal(s.stats.launchArmorOnNow.value, 1);
  assert.equal(s.stats.guardianPulls.value, 2); assert.equal(s.stats.guardianPulls.ok, 1); assert.equal(s.stats.guardianPulls.last7d, 1);
  assert.equal(s.stats.ladderMoves7d.value, 1); assert.equal(s.stats.ladderMoves7d.lowerBound, false);
  assert.equal(s.stats.treasuryPaidSol.value, 0.2); assert.equal(s.stats.treasuryPaidSol.referrerPaidSol, 0.05);
  assert.equal(s.stats.referrals.value, 1); assert.equal(s.stats.referrals.coinsReferred, 1);
  assert.equal(s.stats.ownerShareSol.value, 0.3);
  assert.equal(s.stats.lastStandBurnSol.value, 0.7);
});

test("every stat has a definition, a window and a sample size; notComputable has reasons", () => {
  const s = run();
  for (const st of Object.values(s.stats)) {
    assert.ok(st.definition && st.definition.length > 20, `${st.id} definition`);
    assert.ok(st.window, `${st.id} window`);
    assert.ok("n" in st, `${st.id} n`);
  }
  assert.ok(NOT_COMPUTABLE.length >= 10);
  for (const x of s.notComputable) assert.ok(x.id && x.reason && x.needs);
});

test("empty stores: nulls, not zeros pretending to be data", () => {
  const s = computeProjectStats({ reports: [], now: NOW, onchain: OK });
  assert.equal(s.stats.vsHoldSol.value, null); assert.equal(s.stats.vsHoldSol.n, 0);
  assert.equal(s.stats.tvlSol.value, null);
  assert.equal(s.stats.newWallets7d.value, null);
  assert.equal(s.stats.retention7d.value, null);
});

// ---------- the X post drafts ----------

test("plain numbers: never scientific notation", () => {
  assert.equal(plain(0.00000018), "0.00000018");
  assert.equal(plain(1.8e-7, 4), "0");
  assert.equal(plain(-0.27), "-0.27");
  assert.equal(plain(1234.5678, 2), "1,234.57");
  for (const x of [1e-9, 3.3e-7, 12e21 / 1e21, -5e-8]) assert.ok(!/e/i.test(plain(x)), plain(x));
});

test("drafts: tripod first, three stats each, CA on the last line, under 600 chars, no wallets", () => {
  const s = JSON.parse(JSON.stringify(run()));
  const ds = drafts(s);
  assert.equal(ds.length, 4);
  assert.equal(ds[0].set, "tripod");
  assert.deepEqual(ds.map((d) => d.set), ["tripod", "traction", "leaderboard", "engine"]);
  for (const d of ds) {
    const lines = d.text.split("\n");
    assert.equal(lines[lines.length - 1], CA);
    assert.ok(d.text.length <= 600, `${d.set} ${d.text.length}`);
    assert.ok(!/\$MORPH/i.test(d.text));
    assert.ok(!/\de[-+]?\d/.test(d.text.replace(CA, "")), "no scientific notation");
    for (const w of [U1, U2, U3, KEEPER, DEV, STRANGER, REF]) assert.ok(!d.text.includes(w));
    assert.equal(d.stats.length, 3);
  }
  assert.match(ds[0].text, /25 SOL/); assert.match(ds[0].text, /1\.86 SOL/); assert.match(ds[0].text, /\+0\.63 SOL/);
  // overall ahead, users behind (−0.27): the users' line is there and so is the owner's placeholder
  assert.match(ds[0].text, /Users only[^\n]*-0\.27 SOL \(-5\.4%\)/);
  assert.ok(ds[0].text.includes("[WHAT WE'RE FIXING]"));
  // everyone ahead: no placeholder
  s.stats.vsHoldSol.byScope.users.value = 0.1; s.stats.vsHoldSol.byScope.users.pct = 2;
  assert.ok(!drafts(s)[0].text.includes("[WHAT WE'RE FIXING]"));
});

test("drafts: a negative vs holding is said plainly, with the owner's placeholder", () => {
  const s = JSON.parse(JSON.stringify(run()));
  s.stats.vsHoldSol.value = -0.5; s.stats.vsHoldSol.pct = -2;
  const t = drafts(s)[0].text;
  assert.match(t, /-0\.5 SOL/); assert.match(t, /-2%/);
  assert.match(t, /behind/i);
  assert.ok(t.includes("[WHAT WE'RE FIXING]"));
  assert.ok(t.length <= 600);
});

test("drafts: rotation picks one post by number", () => {
  const s = JSON.parse(JSON.stringify(run()));
  assert.equal(drafts(s, { post: 1 })[0].set, "tripod");
  assert.equal(drafts(s, { post: 3 })[0].set, "leaderboard");
  assert.equal(drafts(s, { post: 5 })[0].set, "tripod");
});

// ---------- review fixes ----------

test("the owner's hosted keeper wallet counts as the project's even when its owner wallet isn't listed", () => {
  const OURKEEPER = PROJECT.wallets[1], OWNER = addr("L");
  const r = report(P2, OURKEEPER, { truth: { valueSol: 2, holdSol: 2 } });
  const h = [{ owner: OWNER, pool: P2, keeper: OURKEEPER, mintX: M2, mintY: "So11111111111111111111111111111111111111112", status: "running" }];
  const { rows } = rowsFrom({ reports: [r], hosted: h, now: NOW, onchain: OK });
  assert.equal(rows[0].scope, "project");
  const s = computeProjectStats({ reports: [r], hosted: h, now: NOW, onchain: OK });
  assert.equal(s.stats.hostedKeepers.value, 0); // ours, not a user's
});

test("a 2% pool report by the wallet whose main report already covers it isn't counted twice", () => {
  const BS = PROJECT.backstopPool;
  const main = { ...devR, backstopPool: BS };
  const second = report(BS, DEV, { truth: { valueSol: 5, holdSol: 5 } });
  const c = [...coins, { pool: BS, owner: DEV, mint: PROJECT.mint }];
  const s = computeProjectStats({ reports: [main, second], coins: c, now: NOW, onchain: OK });
  assert.equal(s.sample.verified, 1); assert.equal(s.sample.coveredByMainReport, 1);
  assert.equal(s.stats.putInSol.value, 20);
  // two reports naming each other: the newer is kept, never both dropped
  const a = { ...report(P1, U1), backstopPool: P2, at: NOW - 2 * MIN }, b = { ...report(P2, U1), backstopPool: P1, at: NOW - 3 * MIN };
  const s2 = computeProjectStats({ reports: [a, b], coins: [{ pool: P1, owner: U1, mint: M1 }, { pool: P2, owner: U1, mint: M2 }], now: NOW, onchain: OK });
  assert.equal(s2.sample.verified, 1); assert.equal(s2.positions[0].pool, P1);
});

test("one malformed verified report is skipped, never throws; negative outSol and valueSol can't flatter", () => {
  const broken = { ...u1R, regime: { name: "chop", changes: "not an array" } };
  const s = computeProjectStats({ reports: [devR, broken], coins, now: NOW, onchain: OK });
  assert.equal(s.sample.verified, 2);
  const neg = report(P1, U1, { truth: { valueSol: 3, holdSol: 4, outSol: -100 } });
  assert.equal(computeProjectStats({ reports: [neg], coins, now: NOW, onchain: OK }).stats.vsHoldSol.value, -1);
  const negV = report(P1, U1, { truth: { valueSol: -3, holdSol: 4 } });
  assert.equal(computeProjectStats({ reports: [negV], coins, now: NOW, onchain: OK }).stats.vsHoldSol.value, null);
});

test("TVL counts keepers that reported in the last 24 hours only", () => {
  const old = { ...u1R, at: NOW - 3 * DAY };
  const s = computeProjectStats({ reports: [devR, old], coins, now: NOW, onchain: OK });
  assert.equal(s.stats.tvlSol.value, 21); assert.equal(s.stats.tvlSol.n, 1);
  assert.equal(s.stats.putInSol.value, 24); // the 7-day tripod still has both
});

test("no wallet address anywhere in the API output", () => {
  const json = JSON.stringify(run());
  for (const w of [U1, U2, U3, KEEPER, STRANGER, REF, ...PROJECT.wallets]) assert.ok(!json.includes(w), w);
});

test("drafts: no data gives no zeros; signed zero has no plus; users-behind line survives length pressure", () => {
  assert.equal(plain(null), "?"); assert.equal(plain(undefined), "?");
  const empty = drafts(JSON.parse(JSON.stringify(computeProjectStats({ reports: [], now: NOW, onchain: OK }))))[0];
  assert.ok(!/\b0 SOL/.test(empty.text), empty.text); assert.match(empty.text, /no keeper/i);
  assert.equal(empty.text.split("\n").pop(), CA);
  const s = JSON.parse(JSON.stringify(run()));
  s.stats.vsHoldSol.byScope.users.value = 0.001; s.stats.vsHoldSol.byScope.users.pct = 0.001;
  assert.ok(!/\+0%/.test(drafts(s)[0].text));
  // huge numbers everywhere: still ≤ 600, CA last, and the users' numbers stay when users are behind
  const big = JSON.parse(JSON.stringify(run()));
  for (const k of ["putInSol", "feesSol", "priceMoveSol", "networkFeesSol"]) big.stats[k].value = -123456789.123456;
  Object.assign(big.stats.vsHoldSol, { value: -123456789.123456, pct: -99.99, n: 12345 });
  Object.assign(big.stats.vsHoldSol.byScope.users, { value: -123456789.123456, pct: -99.99, n: 12345 });
  big.window.days = 30;
  const t = drafts(big)[0].text;
  assert.ok(t.length <= 600, String(t.length)); assert.equal(t.split("\n").pop(), CA);
  assert.match(t, /Users only/); assert.ok(t.includes("[WHAT WE'RE FIXING]"));
  assert.throws(() => drafts(s, { post: Number("abc") }));
});

test("% stats (median keeper, top by %) ignore positions under 0.1 SOL held", () => {
  const big = report(P1, U1, { truth: { valueSol: 1, holdSol: 2, vsHoldSol: -1 } });
  const tiny = report(P2, KEEPER, { truth: { valueSol: 0.05, holdSol: 0.001, vsHoldSol: 0.049 } }); // +4900%
  const out = computeProjectStats({ reports: [big, tiny], coins, hosted, now: NOW, onchain: OK });
  const med = out.stats.vsHoldMedianPct;
  assert.equal(med.byScope.users.value, -50);
  assert.equal(med.byScope.users.n, 1);
  assert.ok(out.leaderboards.topByVsHoldPct.every((p) => p.holdSol >= 0.1));
  assert.ok(!out.leaderboards.topByVsHoldPct.some((p) => p.vsHoldPct > 1000));
});

// ---------- stats newer keepers publish (lifetime counters, the deposit at its own price, pools created) ----------

test("older reports: the six newer stats are null and stay in notComputable", () => {
  const s = run();
  for (const id of ["solDeposited", "poolsCreated", "remorphsTotal", "remorphsBlockedTotal", "launchArmorActivations", "feeLadderSwitchesTotal"]) {
    assert.equal(s.stats[id].value, null, id); assert.equal(s.stats[id].n, 0, id);
    assert.ok(s.notComputable.some((x) => x.id === id), `${id} still not computable`);
  }
  assert.ok(s.notComputable.some((x) => x.id === "holderCount"));
});

test("newer reports: lifetime counters, deposit at its own price and pools created are computed, with a note for older keepers", () => {
  const newer = (r, o) => ({ ...r, ...o, remorph: { ...r.remorph, ...(o.remorph || {}) }, armor: { ...r.armor, truth: { ...r.armor.truth, ...(o.truth || {}) } } });
  const dev = newer(devR, {
    remorph: { total: 40, main: 30, failedTotal: 2, blockedTotal: 25, blockedChecks: 900, costSolTotal: 0.2, feesSolTotal: 1.1, countingSince: NOW - 9 * DAY },
    truth: { baseSol: 12, baseCoin: 1000, startPrice: 0.004, startValueSol: 16, putInAtTimeSol: 2, depositedSol: 18 },
    launch: { on: true, activations: 1 }, ladder: { moves: [{ at: NOW - DAY }], switches: 31, switchesLowerBound: true },
    poolsCreated: [{ pool: MAIN, role: "main", at: NOW - 30 * DAY, hadNone: true, source: "settings" }, { pool: addr("Q"), role: "backstop", at: NOW - 20 * DAY, hadNone: false, source: "keeper" }],
  });
  const u1 = newer(u1R, { remorph: { total: 10, main: 10, failedTotal: 0, blockedTotal: 5, blockedChecks: 60, costSolTotal: 0.05, feesSolTotal: 0.1, countingSince: NOW - 2 * DAY },
    truth: { depositedSol: 3.9, startValueSol: 3.9, putInAtTimeSol: 0 }, launch: { on: false, activations: 0 } });
  const s = computeProjectStats({ reports: [dev, u1, u2R, u3R], dailyKeys, coins, hosted, referrals, guardianEvents, backtests, symbols: { [PROJECT.mint]: "MORPH" }, now: NOW, onchain: OK });
  const st = s.stats;
  // re-morphs: u2 (older keeper) and u3 (older, any age) report no counters → the note says so
  assert.equal(st.remorphsTotal.value, 50); assert.equal(st.remorphsTotal.n, 2); assert.equal(st.remorphsTotal.mainPool, 40); assert.equal(st.remorphsTotal.failed, 2);
  assert.equal(st.remorphsTotal.costSol, 0.25); assert.equal(st.remorphsTotal.avgCostSol, 0.005); assert.equal(st.remorphsTotal.since, NOW - 9 * DAY);
  assert.match(st.remorphsTotal.note, /older keepers: 2 of 4 keepers/);
  assert.equal(st.remorphsTotal.byScope.users.value, 10); assert.equal(st.remorphsTotal.byScope.project.value, 40);
  assert.equal(st.remorphsBlockedTotal.value, 30); assert.equal(st.remorphsBlockedTotal.checks, 960);
  // deposit at its own price, from the Truth Cards (no chain backfill here): all time; u2 and u3 without it → note
  assert.equal(st.solDeposited.value, 21.9); assert.equal(st.solDeposited.n, 2); assert.equal(st.solDeposited.of, 4); assert.equal(st.solDeposited.fromCard, 2);
  assert.equal(st.solDeposited.solOnly, null); // u1's card has no baseSol
  assert.match(st.solDeposited.note, /not known yet for 2 of 4 keepers/); assert.match(st.solDeposited.note, /2 from the keeper's Truth Card/);
  assert.deepEqual(st.solDeposited.inWindow, { value: 21.9, n: 2, of: 3, fromChain: 0, solOnly: null, clean: false }); // u3 is out of the 7-day window
  assert.equal(st.solReturned.value, null); assert.ok(s.notComputable.some((x) => x.id === "solReturned"), "returned needs the chain");
  assert.equal(st.launchArmorActivations.value, 1); assert.equal(st.launchArmorActivations.keepersActivated, 1); assert.equal(st.launchArmorActivations.n, 2);
  assert.equal(st.feeLadderSwitchesTotal.value, 31); assert.equal(st.feeLadderSwitchesTotal.lowerBound, true);
  assert.deepEqual(st.feeLadderSwitchesTotal.perCoin, [{ mint: PROJECT.mint, symbol: "MORPH", switches: 31 }]);
  assert.equal(st.poolsCreated.value, 1); assert.equal(st.poolsCreated.mainCreated, 1); assert.equal(st.poolsCreated.twoPctCreated, 1);
  assert.equal(st.poolsCreated.byScope.project.value, 1); assert.equal(st.poolsCreated.byScope.users.value, 0);
  // computed now: gone from notComputable; the others stay
  for (const id of ["solDeposited", "poolsCreated", "remorphsTotal", "remorphsBlockedTotal", "launchArmorActivations", "feeLadderSwitchesTotal"]) assert.ok(!s.notComputable.some((x) => x.id === id), id);
  assert.ok(s.notComputable.some((x) => x.id === "holderCount"));
  // still no wallet addresses in the output
  const txt = JSON.stringify(s);
  for (const w of [DEV, U1, U2, U3, KEEPER]) assert.ok(!txt.includes(w), "no wallet");
  // the engine draft carries the all-time re-morph line
  const eng = drafts(JSON.parse(txt)).find((d) => d.set === "engine");
  assert.match(eng.text, /all time \(keepers that count it\): 50, and the cost gate held a due one back 30 times until fees paid for it/);
  // the tripod: deposits known for 2 of the 3 keepers in it → value at today's price, labelled, plus the partial line
  const tri = drafts(JSON.parse(txt))[0];
  assert.match(tri.text, /Value put in: [\d.,]+ SOL \(at today's price\)/); assert.ok(!/Deposited/i.test(tri.text)); // Truth Card deposits only (they can miss what went in before the card started): never posted as "deposited"
  assert.ok(tri.text.length <= 600);
  assert.deepEqual(tri.stats, ["putInSol", "feesSol", "vsHoldSol"]);
  assert.ok(eng.text.length <= 600);
});

test("a malformed poolsCreated / counters never throws or counts", () => {
  const bad = { ...u1R, poolsCreated: [null, { pool: "nope", role: "main", hadNone: true }, { pool: addr("Z"), role: "other" }], remorph: { ...u1R.remorph, total: "x" }, launch: { activations: "lots" }, ladder: { switches: null } };
  const s = computeProjectStats({ reports: [bad], coins, now: NOW, onchain: OK });
  assert.equal(s.stats.poolsCreated.value, null); assert.equal(s.stats.remorphsTotal.value, null);
  assert.equal(s.stats.launchArmorActivations.value, null); assert.equal(s.stats.feeLadderSwitchesTotal.value, null);
  assert.equal(s.sample.malformed, 0);
});
