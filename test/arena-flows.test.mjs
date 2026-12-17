// node --test test/arena-flows.test.mjs — a self-run keeper's self-reported LP fees and outSol, checked against what the
// deposit backfill read from the chain (fees claimed, what left the positions), in the Arena and in /api/project-stats;
// the value check for a keeper that went quiet; the season record keeping the winner plus 5 runners-up.
import { test } from "node:test";
import assert from "node:assert/strict";
import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";
import { computeArena, integrityOf, valueLook, seasonAt, seasonRecord, CANDIDATES, REVIEW_AFTER_MS } from "../netlify/lib/arena.mjs";
import { computeProjectStats, rowsFrom, chainFlows, claimedSince, flowReview, FLOW_TOL } from "../netlify/lib/projectstats.mjs";
import { verifyKeepers } from "../netlify/lib/verifypositions.mjs";
import { ledger, txRecord, runBackfill, SUMMARY_KEY, DLMM_PROGRAM } from "../netlify/lib/backfill.mjs";
import { rowHtml } from "../site/arena-view.mjs";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-16T12:00:00Z");
const SOLM = "So11111111111111111111111111111111111111112";
const addr = (c) => new PublicKey(Buffer.alloc(32, c.charCodeAt(0))).toBase58();
const [P1, P2, P3, P4, P5, P6, P7, P8] = ["a", "b", "c", "d", "e", "f", "g", "h"].map(addr);
const [U1, U2, U3, U4, U5, U6, U7, U8, M1, OWNER] = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "O"].map(addr);
const WALLETS = [U1, U2, U3, U4, U5, U6, U7, U8, OWNER];

const rep = (pool, owner, t = {}, o = {}) => ({ pool, owner, at: o.at ?? NOW - MIN,
  armor: { truth: { valueSol: 0.1, holdSol: 0.1, outSol: 0, networkFeesSol: 0, feesSol: 0, days: 10, since: (o.at ?? NOW) - 10 * DAY, ...t },
    range: { pct24h: 90, episodes: 1, trackedHours: 200 } } });
const coinsFor = (rs) => rs.map((r) => ({ pool: r.pool, owner: r.owner, mint: M1 }));
const look = (chainSol, o = {}) => ({ ok: true, chainSol, chainAt: NOW - MIN, priceSol: 0.001, ...o });
// a finished backfill entry with the new numbers (fees claimed, outflow); `old` = one written before them
const entry = (sol, o = {}) => ({ complete: true, method: "selfRun", deposited: { sol, coin: 0, valueSol: sol }, returned: { sol: 0, coin: 0, valueSol: 0 },
  feesClaimedSol: 0, outflowSol: 0, removedSol: 0, feesClaimedDays: null, feesClaimedUndatedSol: 0, ...o });
const old = (sol) => ({ complete: true, method: "selfRun", deposited: { sol, coin: 0, valueSol: sol } });

// the reproduction from review (/tmp/rvw/g1.mjs): 0.1 SOL on-chain, reporting 1.9 SOL sent out and 1.95 SOL of fees
const gamer = rep(P1, U1, { valueSol: 0.12, holdSol: 0.1, outSol: 1.9, feesSol: 1.95 });
const honest = rep(P2, U2, { valueSol: 10.5, holdSol: 10, feesSol: 0.8 });
const G = `${P1}:${U1}`, H = `${P2}:${U2}`;

test("the faker: 0.1 SOL on-chain, +1920% from made-up fees and outSol: under review in the Arena, left out of project-stats", () => {
  const reports = [gamer, honest], coins = coinsFor(reports);
  const onchain = new Map([[G, look(0.1)], [H, look(10.5, { chainFeesSol: 0.1 })]]);
  // the chain: the gamer claimed nothing and nothing left its positions; the honest keeper claimed 0.7 SOL since its card
  const deposits = { [G]: entry(0.1), [H]: entry(10, { feesClaimedSol: 0.7, feesClaimedDays: { "2026-12-10": 0.7 } }) };
  const out = computeArena({ reports, coins, onchain, deposits, now: NOW });
  const g = out.board.find((e) => e.pool === P1), h = out.board.find((e) => e.pool === P2);
  assert.equal(g.vsHoldPct, 1920);
  assert.equal(g.underReview, true); assert.equal(g.rank, null);
  for (const why of ["feesAboveChain", "outAboveChain", "aboveFees"]) assert.ok(g.review.includes(why), why);
  assert.deepEqual([h.rank, h.underReview, h.checkingHistory], [1, false, false]);
  assert.deepEqual(out.board.map((e) => e.pool), [P2, P1]);
  assert.equal(out.counts.underReview, 1);
  // the page says why, in plain words
  const html = rowHtml(g, 1, { now: NOW });
  assert.match(html, /Under review/); assert.match(html, /LP fees are well above/); assert.match(html, /sending out much more/);
  // project-stats: the gamer is left out of every users' total, with the reason counted
  const ps = computeProjectStats({ reports, coins, onchain, deposits, now: NOW });
  assert.equal(ps.stats.vsHoldSol.byScope.users.n, 1);
  assert.equal(ps.stats.vsHoldSol.byScope.users.value, 0.5);
  assert.equal(ps.stats.feesSol.byScope.users.value, 0.8);
  assert.equal(ps.sample.verified, 1);
  assert.equal(ps.sample.unverified, 1);
  assert.equal(ps.sample.unverifiedReasons.feesAboveChain, 1);
  assert.deepEqual(ps.sample.flowCheck, { checked: 2, notChecked: 0, excluded: 1, reasons: { feesAboveChain: 1, outAboveChain: 1 } });
  assert.ok(!ps.positions.some((p) => p.pool === P1));
  for (const w of WALLETS) { assert.ok(!JSON.stringify(out).includes(w)); assert.ok(!JSON.stringify(ps).includes(w)); }
});

test("each check alone: made-up fees only, made-up outSol only; the tolerance is 25% + 0.02 SOL", () => {
  const coins = coinsFor([gamer]);
  const run = (t, e, v = look(0.1, { chainFeesSol: 0 })) => {
    const r = rep(P1, U1, t);
    const { rows } = rowsFrom({ reports: [r], coins, onchain: new Map([[G, v]]), deposits: { [G]: e }, now: NOW });
    return { fr: flowReview(rows[0]), ck: integrityOf(rows[0]) };
  };
  // fees: 0.1 claimed + 0.02 unclaimed = 0.12 backed → up to 0.12 × 1.25 + 0.02 = 0.17
  assert.deepEqual(run({ feesSol: 0.17 }, entry(0.1, { feesClaimedSol: 0.1 }), look(0.1, { chainFeesSol: 0.02 })).fr.reasons, []);
  assert.deepEqual(run({ feesSol: 0.171 }, entry(0.1, { feesClaimedSol: 0.1 }), look(0.1, { chainFeesSol: 0.02 })).fr.reasons, ["feesAboveChain"]);
  // out: 0.2 left the positions → up to 0.27
  assert.deepEqual(run({ outSol: 0.27 }, entry(0.1, { outflowSol: 0.2 })).fr.reasons, []);
  assert.deepEqual(run({ outSol: 0.28 }, entry(0.1, { outflowSol: 0.2 })).ck.review.includes("outAboveChain"), true);
  assert.deepEqual(FLOW_TOL, { mult: 1.25, sol: 0.02 });
  // money taken out and put back in counts once on the chain side: the reported hold above the chain's deposits is
  // room for it (raising hold and outSol together doesn't move vs holding)
  assert.deepEqual(run({ valueSol: 1, holdSol: 1.5, outSol: 0.5 }, entry(1)).fr.reasons, []);
  assert.deepEqual(run({ valueSol: 1, holdSol: 1, outSol: 0.5 }, entry(1)).fr.reasons, ["outAboveChain"]);
  // the look didn't measure unclaimed fees (an older cache entry): the whole position value stands in (upper bound)
  assert.deepEqual(run({ feesSol: 0.14 }, entry(0.1), look(0.1)).fr.reasons, []);
  // a claim the backfill couldn't price: the fee check can't bound it and doesn't run (the outflow check still does)
  assert.equal(run({ feesSol: 5 }, entry(0.1, { flowPriceMissing: 1 })).fr.feesBackedSol, null);
});

test("an honest self-run keeper whose chain claims match is unaffected; fees count since the card started when the days are known", () => {
  const card = NOW - 10 * DAY;
  const r = rep(P2, U2, { valueSol: 10.5, holdSol: 10, feesSol: 0.8, outSol: 0.3, since: card });
  const coins = coinsFor([r]);
  const onchain = new Map([[H, look(10.5, { chainFeesSol: 0.1 })]]);
  const days = { "2026-12-01": 3, "2026-12-08": 0.4, "2026-12-12": 0.3 }; // the card started Dec 6: the 3 SOL before it don't count
  const deposits = { [H]: entry(10, { feesClaimedSol: 3.7, feesClaimedDays: days, outflowSol: 0.3 }) };
  const { rows } = rowsFrom({ reports: [r], coins, onchain, deposits, now: NOW });
  const fr = flowReview(rows[0]);
  assert.deepEqual([fr.checked, fr.reasons, fr.basis], [true, [], "sinceCard"]);
  assert.ok(Math.abs(fr.feesBackedSol - 0.8) < 1e-9); // 0.4 + 0.3 claimed since, 0.1 unclaimed
  const out = computeArena({ reports: [r], coins, onchain, deposits, now: NOW });
  assert.deepEqual([out.board[0].rank, out.board[0].underReview, out.board[0].checkingHistory], [1, false, false]);
  const ps = computeProjectStats({ reports: [r], coins, onchain, deposits, now: NOW });
  assert.equal(ps.stats.vsHoldSol.byScope.users.n, 1);
  assert.deepEqual(ps.sample.flowCheck, { checked: 1, notChecked: 0, excluded: 0, reasons: {} });
  // the same card claiming the 3 SOL from before it started as its own fees: flagged (only 0.8 SOL is backed)
  const greedy = rep(P2, U2, { valueSol: 10.5, holdSol: 10, feesSol: 3.5, since: card });
  assert.ok(integrityOf(rowsFrom({ reports: [greedy], coins, onchain, deposits, now: NOW }).rows[0]).review.includes("feesAboveChain"));
  // without per-day numbers: all-time claims are the bound (an upper bound, so the same card passes)
  const allTime = { [H]: entry(10, { feesClaimedSol: 3.7, feesClaimedDays: null, outflowSol: 0.3 }) };
  const fa = flowReview(rowsFrom({ reports: [greedy], coins, onchain, deposits: allTime, now: NOW }).rows[0]);
  assert.deepEqual([fa.basis, fa.reasons], ["allTime", []]);
  assert.deepEqual(claimedSince(chainFlows(allTime[H]), card), { sol: 3.7, basis: "allTime" });
  // aboveFees counts only the fees the chain backs: a +70% card on 3.5 SOL of reported fees
  const lucky = rep(P2, U2, { valueSol: 17, holdSol: 10, feesSol: 3.5, since: card });
  const ck = integrityOf(rowsFrom({ reports: [lucky], coins, onchain: new Map([[H, look(17, { chainFeesSol: 0.1 })]]), deposits: allTime, now: NOW }).rows[0]);
  assert.deepEqual(ck.review, []); // all-time bound: 3.7 + 0.1 backed, so 35% of fees + 50 points explain +70%
  // with the days known only 0.8 SOL is backed: 8% of fees + 50 points don't explain +70%
  const ck2 = integrityOf(rowsFrom({ reports: [lucky], coins, onchain: new Map([[H, look(17, { chainFeesSol: 0.1 })]]), deposits, now: NOW }).rows[0]);
  assert.ok(ck2.review.includes("aboveFees") && ck2.review.includes("feesAboveChain"));
});

test("hosted keepers (Guardian-signed) are unaffected: not checked against the chain's fees and outflow, never checking history", () => {
  const k = `${P3}:${U3}`;
  const hr = rep(P3, U3, { valueSol: 0.12, holdSol: 0.1, outSol: 1.9, feesSol: 1.95 });
  const hosted = [{ pool: P3, keeper: U3, owner: OWNER, mintX: M1, mintY: SOLM }];
  const onchain = new Map([[k, look(0.12)]]);
  for (const deposits of [{}, { [k]: old(1) }, { [k]: entry(1, { method: "hosted", hosted: true }) }]) {
    const { rows } = rowsFrom({ reports: [hr], hosted, onchain, deposits, now: NOW });
    assert.equal(rows[0].flows, null); assert.equal(flowReview(rows[0]), null);
    const ck = integrityOf(rows[0]);
    assert.deepEqual([ck.checking, ck.review], [false, []]);
    const out = computeArena({ reports: [hr], hosted, onchain, deposits, now: NOW });
    assert.deepEqual([out.board[0].underReview, out.board[0].checkingHistory, out.board[0].rank], [false, false, 1]);
    const ps = computeProjectStats({ reports: [hr], hosted, onchain, deposits, now: NOW });
    assert.equal(ps.stats.vsHoldSol.byScope.users.n, 1);
    assert.deepEqual(ps.sample.flowCheck, { checked: 0, notChecked: 0, excluded: 0, reasons: {} });
  }
});

test("a finished backfill entry without the new numbers (an older summary) = checking history: ranked after checked rows, no badge", () => {
  const S = seasonAt(Date.parse("2027-01-05T12:00:00Z")), at = S.startsAt + 15 * DAY;
  const big = rep(P1, U1, { valueSol: 1.3, holdSol: 1, feesSol: 0.3, days: 10, since: S.startsAt + 2 * DAY }, { at });
  const small = rep(P2, U2, { valueSol: 1.05, holdSol: 1, feesSol: 0.05, days: 10, since: S.startsAt + 2 * DAY }, { at });
  const reports = [big, small], coins = coinsFor(reports);
  const onchain = new Map([[G, look(1.3, { chainAt: at, chainFeesSol: 0.3 })], [H, look(1.05, { chainAt: at, chainFeesSol: 0.05 })]]);
  const deposits = { [G]: old(1), [H]: entry(1) };
  const dailyKeys = reports.map((r) => `day:2027-01-01:${r.pool}:${r.owner}`);
  const out = computeArena({ reports, coins, onchain, deposits, dailyKeys, now: at + MIN });
  const b = out.board.find((e) => e.pool === P1);
  assert.deepEqual([b.checkingHistory, b.underReview, b.rank], [true, false, 2]);
  assert.deepEqual(out.board.map((e) => e.pool), [P2, P1]); // +30% never above the checked +5%
  assert.equal(out.counts.checkingHistory, 1);
  assert.equal(out.season.badges.bestVsHold?.pool ?? null, null); // 13 days by Morph's count: too new; newcomer instead
  assert.equal(out.season.badges.newcomer.pool, P2);
  assert.ok(!out.season.candidates.newcomer.some((e) => e.pool === P1));
  // project-stats: an older entry's keeper still counts (as before), counted as not checked yet
  const ps = computeProjectStats({ reports, coins, onchain, deposits, now: at + MIN });
  assert.equal(ps.stats.vsHoldSol.byScope.users.n, 2);
  assert.deepEqual(ps.sample.flowCheck, { checked: 1, notChecked: 1, excluded: 0, reasons: {} });
  assert.deepEqual(chainFlows(old(1)), { complete: false, missing: true });
  // while its claims aren't read, a self-run keeper's fees count only as far as the look's unclaimed fees: the
  // faker with an old entry is under review (aboveFees) instead of ranking #1
  const g = computeArena({ reports: [gamer, honest], coins: coinsFor([gamer, honest]), onchain: new Map([[G, look(0.1)], [H, look(10.5)]]),
    deposits: { [G]: old(0.1), [H]: old(10) }, now: NOW });
  assert.deepEqual(g.board.map((e) => [e.pool, e.rank, e.underReview, e.checkingHistory]), [[P2, 1, false, true], [P1, null, true, true]]);
});

test("valueAboveChain on a keeper that went quiet: compared with the first look after its last report, else the latest look", () => {
  const at = NOW - 6 * HOUR;
  const r = rep(P4, U4, { valueSol: 1.4, holdSol: 1.4, feesSol: 0.05 }, { at });
  const coins = coinsFor([r]), k = `${P4}:${U4}`;
  const deposits = { [k]: entry(1.4, { feesClaimedSol: 0.05 }) };
  const run = (v) => computeArena({ reports: [r], coins, onchain: new Map([[k, v]]), deposits, now: NOW }).rookies.concat(computeArena({ reports: [r], coins, onchain: new Map([[k, v]]), deposits, now: NOW }).board)[0];
  // stopped 6 hours ago; the latest look (1 minute ago) finds 1.0 SOL: before, never compared (not within 30 min)
  assert.deepEqual(run(look(1, { chainAt: NOW - MIN })).review, ["valueAboveChain"]);
  // the first look after the report (40 min later) found 1.38 SOL: that is what it's compared with (the price fell later)
  const v = look(1, { chainAt: NOW - MIN, afterSol: 1.38, afterAt: at + 40 * MIN });
  assert.equal(run(v).underReview, false);
  assert.equal(valueLook(rowsFrom({ reports: [r], coins, onchain: new Map([[k, v]]), now: NOW }).rows[0]).basis, "afterReport");
  // a first look after it more than 2 hours later: the latest look
  assert.equal(REVIEW_AFTER_MS, 2 * HOUR);
  assert.deepEqual(run(look(1, { chainAt: NOW - MIN, afterSol: 1.38, afterAt: at + 3 * HOUR })).review, ["valueAboveChain"]);
  // a look older than the report (a keeper still reporting) far from it: not compared, as before
  const live = rep(P4, U4, { valueSol: 1.4, holdSol: 1.4, feesSol: 0.05 }, { at: NOW - MIN });
  assert.equal(valueLook(rowsFrom({ reports: [live], coins, onchain: new Map([[k, look(1, { chainAt: NOW - 2 * HOUR })]]), now: NOW }).rows[0]), null);
});

test("the verifier records the first look after each report (afterSol / afterAt) and the unclaimed fees (chainFeesSol)", async () => {
  const k = `${P4}:${U4}`;
  let sol = 1.4;
  const loadPool = async () => ({
    tokenX: { publicKey: { toBase58: () => M1 }, mint: { decimals: 6 } }, tokenY: { publicKey: { toBase58: () => SOLM }, mint: { decimals: 9 } },
    getPositionsByUserAndLbPair: async () => ({ activeBin: { binId: 100, pricePerToken: "0.001" },
      userPositions: [{ positionData: { totalXAmount: "0", totalYAmount: String(Math.round(sol * 1e9)), feeX: "20000000", feeY: "10000000", lowerBinId: 90, upperBinId: 110 } }] }) });
  const c = { load: async () => c.data, save: async (v) => { c.data = JSON.parse(JSON.stringify(v)); }, data: null };
  const at = NOW - 6 * HOUR, cand = { key: k, owner: U4, pools: [P4], at, fp: "fp-quiet", valueSol: 1.4 };
  let v = (await verifyKeepers({ candidates: [cand], cache: c, loadPool, now: at + 40 * MIN })).verdicts.get(k);
  assert.deepEqual([v.ok, v.afterSol, v.afterAt], [true, sol + 0.03, at + 40 * MIN]);
  assert.ok(Math.abs(v.chainFeesSol - 0.03) < 1e-9); // 0.01 SOL + 20 coin at 0.001
  // the keeper stays quiet, the price falls: hourly refreshes move chainSol, never the look after the report
  sol = 1;
  v = (await verifyKeepers({ candidates: [cand], cache: c, loadPool, now: NOW })).verdicts.get(k);
  assert.deepEqual([v.via, v.chainSol, v.chainAt, v.afterSol, v.afterAt], ["sticky", 1.03, NOW, 1.43, at + 40 * MIN]);
  // a newer report: the older report's look doesn't stand in for it
  v = (await verifyKeepers({ candidates: [{ ...cand, at: NOW + MIN, fp: "fp-new" }], cache: c, loadPool, now: NOW + 2 * MIN })).verdicts.get(k);
  assert.equal(v.via, "cached"); assert.equal(v.afterAt, null);
});

test("the season record keeps the winner plus 5 runners-up per badge", () => {
  const S = seasonAt(Date.parse("2027-01-05T12:00:00Z")), at = S.startsAt + 15 * DAY;
  const pools = [P1, P2, P3, P4, P5, P6, P7, P8], users = [U1, U2, U3, U4, U5, U6, U7, U8];
  const reports = pools.map((p, i) => rep(p, users[i], { valueSol: 1 + 0.01 * (i + 1), holdSol: 1, feesSol: 0.01 * (i + 1), days: 12, since: S.startsAt + DAY }, { at }));
  const coins = coinsFor(reports);
  const onchain = new Map(reports.map((r) => [`${r.pool}:${r.owner}`, look(r.armor.truth.valueSol, { chainAt: at })]));
  const deposits = Object.fromEntries(reports.map((r) => [`${r.pool}:${r.owner}`, entry(1, { feesClaimedSol: r.armor.truth.feesSol })]));
  const dailyKeys = reports.map((r) => `day:2027-01-02:${r.pool}:${r.owner}`);
  const out = computeArena({ reports, coins, onchain, deposits, dailyKeys, now: at + MIN });
  assert.equal(CANDIDATES, 5);
  assert.equal(out.season.candidates.newcomer.length, 1 + CANDIDATES);
  assert.equal(out.season.candidates.newcomer[0].pool, P8);
  assert.deepEqual(out.season.candidates.newcomer.map((e) => e.pool), [P8, P7, P6, P5, P4, P3]);
  const rec = seasonRecord(out);
  assert.equal(rec.candidates.newcomer.length, 6);
  assert.equal(rec.badges.newcomer.pool, P8);
});

// ---------------- the backfill's new numbers ----------------

const SOL = SOLM, COIN = bs58.encode(Buffer.alloc(32, 3)), SELF = bs58.encode(Buffer.alloc(32, 6)), POOL = bs58.encode(Buffer.alloc(32, 1)), POS = bs58.encode(Buffer.alloc(32, 7));
const META = { x: COIN, y: SOL, decX: 6, decY: 9, binStep: 100 }; // bin 0 = 0.001 SOL per coin
const TAG = Buffer.from("e445a52e51cb9a1d", "hex");
const DISC = { add: [31, 94, 125, 90, 227, 52, 61, 186], remove: [116, 244, 97, 232, 103, 31, 152, 58], claim: [75, 122, 154, 48, 140, 74, 123, 163] };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(Math.round(v))); return b; };
const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
const pkb = (k) => Buffer.from(bs58.decode(k));
const body = ({ kind, who, sol = 0, coin = 0, bin = 0 }) => (kind === "claim"
  ? Buffer.concat([Buffer.from(DISC.claim), pkb(POOL), pkb(POS), pkb(who), u64(coin * 1e6), u64(sol * 1e9)])
  : Buffer.concat([Buffer.from(DISC[kind]), pkb(POOL), pkb(who), pkb(POS), u64(coin * 1e6), u64(sol * 1e9), i32(bin)]));
const tx = ({ slot, t, events }) => ({ slot, blockTime: t,
  transaction: { message: { accountKeys: [SELF, DLMM_PROGRAM], header: { numRequiredSignatures: 1 }, instructions: [] } },
  meta: { err: null, fee: 5000, preBalances: [1e9, 1], postBalances: [1e9, 1], preTokenBalances: [], postTokenBalances: [],
    innerInstructions: [{ index: 0, instructions: events.map((e) => ({ programIdIndex: 1, accounts: [], data: bs58.encode(Buffer.concat([TAG, body(e)])) })) }],
    logMessages: [], loadedAddresses: { writable: [], readonly: [] } } });
const D1 = Date.parse("2026-12-01T10:00:00Z") / 1000, D2 = Date.parse("2026-12-10T10:00:00Z") / 1000;
const TXS = [
  tx({ slot: 1, t: D1, events: [{ kind: "add", who: SELF, sol: 2, coin: 1000, bin: 0 }] }),                            // 3 SOL in
  tx({ slot: 2, t: D1 + 60, events: [{ kind: "claim", who: SELF, sol: 0.1, coin: 100 }, { kind: "add", who: SELF, sol: 0.05 }] }), // fees 0.2, half back in
  tx({ slot: 3, t: D2, events: [{ kind: "claim", who: SELF, sol: 0.05 }, { kind: "remove", who: SELF, sol: 1, coin: 500, bin: 70 }] }),
];

test("ledger: LP fees claimed (at the claim's price, SOL part exact, per day), liquidity removed and what left (outflow)", () => {
  const recs = TXS.map((t, i) => txRecord(t, `s${i}`, { wallet: SELF, owner: SELF, mints: new Set([COIN, SOL]), minSol: 0.001 })).filter(Boolean);
  const l = ledger(recs, { pools: [POOL], meta: { [POOL]: META } });
  // the first claim has no bin (ClaimFee): its coin at the nearest event's price (slot 1's add, bin 0 = 0.001)
  assert.deepEqual(l.feesClaimed, { sol: 0.15, coin: 100, valueSol: 0.25 });
  assert.deepEqual(l.feesClaimedDays, { "2026-12-01": 0.2, "2026-12-10": 0.05 });
  assert.equal(l.feesClaimedUndatedSol, 0);
  const p70 = 0.001 * 1.01 ** 70;
  assert.equal(l.removed.sol, 1); assert.equal(l.removed.coin, 500); assert.ok(Math.abs(l.removed.valueSol - (1 + 500 * p70)) < 1e-6);
  assert.equal(l.outflowSol, l.returned.valueSol);
  assert.ok(l.outflowSol > 1); // 0.05 + 0.1 SOL of fees and 100 coin not put back, plus the 1 SOL + 500 coin removed
  assert.equal(l.flowPriceMissing, 0);
});

test("ledger: a self-run keeper's outflow keeps the price its coin came out at when the coin fell since (outSol is valued then)", () => {
  const recs = (txs) => txs.map((t, i) => txRecord(t, `f${i}`, { wallet: SELF, owner: SELF, mints: new Set([COIN, SOL]), minSol: 0.001 })).filter(Boolean);
  const p70 = 0.001 * 1.01 ** 70;
  const base = [
    tx({ slot: 1, t: D1, events: [{ kind: "add", who: SELF, sol: 2, coin: 1000, bin: 0 }] }),
    tx({ slot: 2, t: D1 + 60, events: [{ kind: "remove", who: SELF, coin: 1000, bin: 70 }] }),   // 1,000 coin out at ~0.002
  ];
  // the price halves afterwards (a later event at bin 0): the latest price would value that coin at 1 SOL; it came out at ~2
  const a = ledger(recs([...base, tx({ slot: 3, t: D2, events: [{ kind: "remove", who: SELF, sol: 0.01, bin: 0 }] })]), { pools: [POOL], meta: { [POOL]: META } });
  assert.ok(Math.abs(a.returned.valueSol - 1.01) < 1e-6);
  assert.ok(Math.abs(a.outflowSol - (0.01 + 1000 * p70)) < 1e-6);
  // half of that coin is used again (an add's swap leg at bin 0): the rest keeps its own price share
  const b = ledger(recs([...base, tx({ slot: 3, t: D2, events: [{ kind: "add", who: SELF, sol: 0.5, bin: 0 }] })]), { pools: [POOL], meta: { [POOL]: META } });
  assert.ok(Math.abs(b.outflowSol - 500 * p70) < 1e-6);
  // a coin that rose since: the latest price (as before)
  const c = ledger(recs([tx({ slot: 1, t: D1, events: [{ kind: "remove", who: SELF, coin: 1000, bin: 0 }] }), tx({ slot: 2, t: D2, events: [{ kind: "remove", who: SELF, sol: 0.01, bin: 70 }] })]), { pools: [POOL], meta: { [POOL]: META } });
  assert.equal(c.outflowSol, c.returned.valueSol);
});

test("runBackfill publishes feesClaimedSol / removedSol / outflowSol in the summary (no wallets); an older entry is redone", async () => {
  const m = new Map();
  const store = { get: async (k) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null), set: async (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); } };
  const sigs = TXS.map((_, i) => ({ signature: `s${i}`, blockTime: TXS[i].blockTime, err: null })).reverse();
  const rpc = { signatures: async () => sigs, transactions: async (want) => want.map((s) => TXS[Number(s.slice(1))]) };
  const target = { key: `${POOL}:${SELF}`, pool: POOL, wallet: SELF, owner: SELF, hosted: false, scope: "users", pools: [POOL], floorAt: null };
  // a summary written before these fields: finished and looked at a minute ago, but redone because it lacks them
  m.set(SUMMARY_KEY, { v: 1, entries: { [target.key]: { complete: true, deposited: { sol: 1, coin: 0, valueSol: 1 }, updatedAt: NOW - MIN } } });
  const run = await runBackfill({ targets: [target], store, rpc, loadPoolMeta: async () => META, now: NOW, opts: { startedAt: Date.now() } });
  assert.equal(run.worked, 1);
  const e = m.get(SUMMARY_KEY).entries[target.key];
  assert.equal(e.complete, true);
  assert.equal(e.feesClaimedSol, 0.25); assert.ok(e.removedSol > 1); assert.equal(e.outflowSol, e.returned.valueSol);
  assert.deepEqual(e.feesClaimedDays, { "2026-12-01": 0.2, "2026-12-10": 0.05 });
  assert.ok(!JSON.stringify(e).includes(SELF));
  assert.equal(chainFlows(e).complete, true);
  // the next run within refreshMs leaves it alone (no RPC)
  let asked = 0;
  await runBackfill({ targets: [target], store, rpc: { ...rpc, signatures: async () => { asked++; return []; } }, loadPoolMeta: async () => META, now: NOW + MIN, opts: { startedAt: Date.now() } });
  assert.equal(asked, 0);
});
