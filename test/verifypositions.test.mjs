// node --test test/verifypositions.test.mjs — the on-chain check behind /api/project-stats (no network: the RPC is mocked
// at the DLMM SDK boundary, and the Blobs cache is an in-memory object)
import { test } from "node:test";
import assert from "node:assert/strict";
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import { positionValueSol, judge, verifyKeepers, VERIFY_DEFAULTS } from "../netlify/lib/verifypositions.mjs";
import { computeProjectStats, verificationCandidates, concentration, PROJECT } from "../netlify/lib/projectstats.mjs";

const SOLM = "So11111111111111111111111111111111111111112";
const NOW = Date.parse("2026-12-16T12:00:00Z"), MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
// real 32-byte addresses (the check turns the keeper wallet into a PublicKey)
const addr = (c) => new PublicKey(Buffer.alloc(32, c.charCodeAt(0))).toBase58();
const P1 = addr("A"), P2 = addr("C"), BS = addr("M"), U1 = addr("B"), U2 = addr("D"), KEEPER = addr("E"), FAKE = addr("F"), M1 = addr("G"), M2 = addr("H"), RICH = addr("N");
const DEV = PROJECT.wallets[0], MAIN = PROJECT.mainPool;
const pk = (s) => ({ toBase58: () => s });

// a mocked DLMM SDK instance: coin has 6 decimals, SOL 9; priceSol = SOL per coin
function mockPool({ coin = M1, coinIsX = true, priceSol = 0.001, holdings = {}, fail = null, calls }) {
  const tok = (isCoin) => ({ publicKey: pk(isCoin ? coin : SOLM), mint: { decimals: isCoin ? 6 : 9 } });
  return {
    tokenX: tok(coinIsX), tokenY: tok(!coinIsX),
    async getPositionsByUserAndLbPair(owner) {
      if (calls) calls.positions = (calls.positions || 0) + 1;
      if (fail) throw new Error(fail);
      const list = holdings[owner.toBase58()] || [];
      return {
        activeBin: { pricePerToken: String(coinIsX ? priceSol : 1 / priceSol) },
        userPositions: list.map(({ sol = 0, coin: c = 0, feeSol = 0, feeCoin = 0 }) => {
          const s = BigInt(Math.round(sol * 1e9)), k = BigInt(Math.round(c * 1e6)), fs = Math.round(feeSol * 1e9), fk = Math.round(feeCoin * 1e6);
          return { positionData: coinIsX
            ? { totalXAmount: String(k), totalYAmount: String(s), feeX: new BN(fk), feeY: new BN(fs) }
            : { totalXAmount: String(s), totalYAmount: String(k), feeX: new BN(fs), feeY: new BN(fk) } };
        }),
      };
    },
  };
}
const memCache = (init = null) => { const c = { data: init, saves: 0, load: async () => c.data, save: async (v) => { c.saves++; c.data = JSON.parse(JSON.stringify(v)); } }; return c; };
const loader = (pools, calls) => async (p) => { calls.loads = (calls.loads || 0) + 1; calls.byPool = { ...(calls.byPool || {}), [p]: ((calls.byPool || {})[p] || 0) + 1 }; if (!pools[p]) throw new Error("not a Meteora DLMM pool"); return pools[p]; };
// fp stands in for the report hash: same at and numbers = same report
const cand = (key, o = {}) => { const [pool, owner] = key.split(":"); const c = { key, owner, pools: [pool], at: NOW - 5 * MIN, valueSol: 1, ...o }; return { fp: `${c.at}:${c.valueSol}:${c.flowSol}`, ...c }; };

test("positionValueSol: amounts plus unclaimed fees, coin valued at the active price, either token order", async () => {
  // 0.4 SOL + 600 coin at 0.001 = 0.6 → 1.0, plus fees 0.01 SOL and 10 coin (0.01) → 1.02
  const holdings = { [U1]: [{ sol: 0.3, coin: 400, feeSol: 0.01 }, { sol: 0.1, coin: 200, feeCoin: 10 }] };
  for (const coinIsX of [true, false]) {
    const r = await positionValueSol(mockPool({ coinIsX, holdings }), U1);
    assert.equal(r.positions, 2);
    assert.ok(Math.abs(r.valueSol - 1.02) < 1e-9, `${coinIsX} ${r.valueSol}`);
    assert.ok(Math.abs(r.feesSol - 0.02) < 1e-9, `${coinIsX} fees ${r.feesSol}`); // the unclaimed fees inside it
  }
  assert.deepEqual(await positionValueSol(mockPool({ holdings }), U2), { valueSol: 0, feesSol: 0, positions: 0, priceSol: 0.001, inRange: null });
  const usdc = mockPool({ holdings });
  usdc.tokenY.publicKey = pk(addr("U"));
  await assert.rejects(positionValueSol(usdc, U1), (e) => e.reason === "notSolPair");
});

test("judge: no positions out, value above the chain (beyond tolerance) out, under-reporting fine", () => {
  assert.deepEqual(judge({ chainSol: 0, positions: 0 }, 0), { ok: false, reason: "noPositions" });
  assert.deepEqual(judge(null, 1), { ok: false, reason: "noPositions" });
  const obs = { chainSol: 2, positions: 3 };
  assert.equal(judge(obs, 2).ok, true);
  assert.equal(judge(obs, 3.05).ok, true); // 2 × 1.5 + 0.05
  assert.deepEqual(judge(obs, 3.06), { ok: false, reason: "valueAboveChain" });
  assert.equal(judge(obs, 0.1).ok, true);
  assert.equal(judge(obs, null).ok, true); // no Truth Card yet: holding positions is enough
  assert.equal(judge({ chainSol: 0.01, positions: 1 }, 0.06).ok, true); // dust positions get the absolute slack
});

test("the attack: a registered wallet with no deposit, or a tiny one reporting 1000 SOL, isn't counted", async () => {
  const calls = {};
  const pools = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1, coin: 1000 }], [RICH]: [{ sol: 0.5 }] } }) };
  const { verdicts, summary } = await verifyKeepers({
    candidates: [cand(`${P1}:${U1}`, { valueSol: 2.1 }), cand(`${P1}:${FAKE}`, { valueSol: 50 }), cand(`${P1}:${RICH}`, { valueSol: 1000 })],
    cache: memCache(), loadPool: loader(pools, calls), now: NOW,
  });
  assert.equal(verdicts.get(`${P1}:${U1}`).ok, true);
  assert.equal(verdicts.get(`${P1}:${U1}`).chainSol, 2);
  assert.deepEqual([verdicts.get(`${P1}:${FAKE}`).ok, verdicts.get(`${P1}:${FAKE}`).reason], [false, "noPositions"]);
  assert.deepEqual([verdicts.get(`${P1}:${RICH}`).ok, verdicts.get(`${P1}:${RICH}`).reason], [false, "valueAboveChain"]);
  assert.equal(calls.loads, 1, "one pool load shared by all three keepers");
  assert.equal(summary.checked, 3); assert.deepEqual(summary.excluded, { noPositions: 1, valueAboveChain: 1 });
});

test("a report covering the 2% pool is checked against both pools", async () => {
  const calls = {};
  const pools = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] } }), [BS]: mockPool({ holdings: { [U1]: [{ sol: 2 }] } }) };
  const { verdicts } = await verifyKeepers({ candidates: [cand(`${P1}:${U1}`, { pools: [P1, BS], valueSol: 3 })], cache: memCache(), loadPool: loader(pools, calls), now: NOW });
  assert.equal(verdicts.get(`${P1}:${U1}`).ok, true); assert.equal(verdicts.get(`${P1}:${U1}`).chainSol, 3);
  assert.equal(calls.loads, 2);
  // a "2% pool" that is some other pair doesn't count toward this report
  const other = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] } }), [BS]: mockPool({ coin: M2, holdings: { [U1]: [{ sol: 50 }] } }) };
  const r = await verifyKeepers({ candidates: [cand(`${P1}:${U1}`, { pools: [P1, BS], valueSol: 40 })], cache: memCache(), loadPool: loader(other, {}), now: NOW });
  assert.equal(r.verdicts.get(`${P1}:${U1}`).reason, "valueAboveChain"); assert.equal(r.verdicts.get(`${P1}:${U1}`).chainSol, 1);
});

test("cache: a look is reused for an hour (no RPC), new reports are judged against it, then it is looked at again", async () => {
  const calls = {}, cache = memCache();
  const pools = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] }, calls }) };
  const k = `${P1}:${U1}`;
  await verifyKeepers({ candidates: [cand(k, { valueSol: 1 })], cache, loadPool: loader(pools, calls), now: NOW });
  assert.equal(calls.positions, 1);
  // a newer report 20 minutes later: judged against the cached look, no RPC; an inflated one is caught without RPC too
  let r = await verifyKeepers({ candidates: [cand(k, { at: NOW + 15 * MIN, valueSol: 1.2 })], cache, loadPool: loader(pools, calls), now: NOW + 20 * MIN });
  assert.equal(calls.positions, 1); assert.equal(r.verdicts.get(k).ok, true); assert.equal(r.verdicts.get(k).via, "cached");
  r = await verifyKeepers({ candidates: [cand(k, { at: NOW + 25 * MIN, valueSol: 40 })], cache, loadPool: loader(pools, calls), now: NOW + 30 * MIN });
  assert.equal(calls.positions, 1); assert.equal(r.verdicts.get(k).reason, "valueAboveChain");
  // past the hour: looked at again
  r = await verifyKeepers({ candidates: [cand(k, { at: NOW + 70 * MIN, valueSol: 1 })], cache, loadPool: loader(pools, calls), now: NOW + 75 * MIN });
  assert.equal(calls.positions, 2); assert.equal(r.verdicts.get(k).via, "checked");
});

test("sticky: a report that passed keeps passing after the keeper stops and withdraws (its chain value is refreshed, the pass stays)", async () => {
  const calls = {}, cache = memCache(), k = `${P1}:${U1}`, at = NOW - 5 * MIN;
  const pools = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] }, calls }) };
  await verifyKeepers({ candidates: [cand(k, { at })], cache, loadPool: loader(pools, calls), now: NOW });
  // within the hour: no RPC for a sticky pass
  const r0 = await verifyKeepers({ candidates: [cand(k, { at })], cache, loadPool: loader(pools, calls), now: NOW + 30 * MIN });
  assert.equal(r0.verdicts.get(k).via, "sticky"); assert.equal(calls.positions, 1); assert.equal(r0.verdicts.get(k).chainSol, 1);
  const empty = { [P1]: mockPool({ holdings: {}, calls }) };
  const r = await verifyKeepers({ candidates: [cand(k, { at })], cache, loadPool: loader(empty, calls), now: NOW + 3 * DAY });
  assert.equal(r.verdicts.get(k).ok, true); assert.equal(r.verdicts.get(k).via, "sticky"); assert.equal(calls.positions, 2);
  // the look found nothing: the pass keeps the value its report was backed by (and when that was measured)
  assert.deepEqual([r.verdicts.get(k).chainSol, r.verdicts.get(k).chainAt], [1, NOW]);
  // a NEW report after the withdrawal isn't sticky: it is looked at and fails
  const r2 = await verifyKeepers({ candidates: [cand(k, { at: NOW + 3 * DAY })], cache, loadPool: loader(empty, calls), now: NOW + 3 * DAY + MIN });
  assert.equal(r2.verdicts.get(k).reason, "noPositions");
});

test("budget: at most maxChecks looks per run, newest reports first; the rest are pending (not counted) until a later run", async () => {
  const calls = {}, cache = memCache();
  const owners = [U1, U2, KEEPER, RICH].map((w, i) => ({ w, at: NOW - (i + 1) * MIN }));
  const pools = { [P1]: mockPool({ holdings: Object.fromEntries(owners.map((o) => [o.w, [{ sol: 1 }]])), calls }) };
  const cs = owners.map((o) => cand(`${P1}:${o.w}`, { at: o.at }));
  const r = await verifyKeepers({ candidates: cs, cache, loadPool: loader(pools, calls), now: NOW, opts: { maxChecks: 2 } });
  assert.equal(calls.positions, 2);
  assert.equal(r.verdicts.get(`${P1}:${U1}`).ok, true); assert.equal(r.verdicts.get(`${P1}:${U2}`).ok, true);
  assert.equal(r.verdicts.get(`${P1}:${RICH}`).reason, "pending"); assert.equal(r.summary.pending, 2);
  const r2 = await verifyKeepers({ candidates: cs, cache, loadPool: loader(pools, calls), now: NOW + MIN, opts: { maxChecks: 2 } });
  assert.equal(calls.positions, 4);
  assert.ok(cs.every((c) => r2.verdicts.get(c.key).ok));
});

test("RPC trouble: an older look stands in (stale), no look = not counted, failures aren't retried for 15 minutes; timeouts count as failures", async () => {
  const calls = {}, cache = memCache(), k1 = `${P1}:${U1}`, k2 = `${P2}:${U2}`;
  const good = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] }, calls }) };
  await verifyKeepers({ candidates: [cand(k1)], cache, loadPool: loader(good, calls), now: NOW });
  const bad = { [P1]: mockPool({ fail: "429 Too Many Requests", calls }), [P2]: mockPool({ fail: "429", calls }) };
  const t = NOW + 2 * HOUR;
  const r = await verifyKeepers({ candidates: [cand(k1, { at: t - MIN }), cand(k2, { at: t - MIN })], cache, loadPool: loader(bad, calls), now: t });
  assert.equal(r.verdicts.get(k1).ok, true); assert.equal(r.verdicts.get(k1).stale, true);
  assert.equal(r.verdicts.get(k2).reason, "rpcError");
  const before = calls.positions;
  const r2 = await verifyKeepers({ candidates: [cand(k1, { at: t + 4 * MIN }), cand(k2, { at: t + 4 * MIN })], cache, loadPool: loader(bad, calls), now: t + 5 * MIN });
  assert.equal(calls.positions, before, "no retry inside failTtlMs");
  assert.equal(r2.verdicts.get(k1).ok, true); assert.equal(r2.verdicts.get(k2).ok, false);
  // a pool that won't load (not DLMM) and a look that hangs
  const hang = { [P1]: { ...mockPool({}), getPositionsByUserAndLbPair: () => new Promise(() => {}) } };
  const r3 = await verifyKeepers({ candidates: [cand(`${P1}:${RICH}`), cand(`${addr("Z")}:${RICH}`)], cache: memCache(), loadPool: loader(hang, calls), now: NOW, opts: { checkTimeoutMs: 30 } });
  assert.equal(r3.verdicts.get(`${P1}:${RICH}`).reason, "rpcError");
  assert.equal(r3.verdicts.get(`${addr("Z")}:${RICH}`).reason, "rpcError");
});

test("cache housekeeping: one blob, entries not asked about for 30 days are dropped, a broken blob starts empty", async () => {
  const cache = memCache({ v: 1, entries: { old: { seen: NOW - 31 * DAY, okAt: 1 }, recent: { seen: NOW - DAY, okAt: 1 } } });
  const calls = {};
  await verifyKeepers({ candidates: [cand(`${P1}:${U1}`)], cache, loadPool: loader({ [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] } }) }, calls), now: NOW });
  assert.equal(cache.saves, 1);
  assert.ok(!cache.data.entries.old); assert.ok(cache.data.entries.recent); assert.ok(cache.data.entries[`${P1}:${U1}`].obs);
  const broken = { load: async () => { throw new Error("blobs down"); }, save: async () => { throw new Error("blobs down"); } };
  const r = await verifyKeepers({ candidates: [cand(`${P1}:${U1}`)], cache: broken, loadPool: loader({ [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] } }) }, calls), now: NOW });
  assert.equal(r.verdicts.get(`${P1}:${U1}`).ok, true);
  // nothing to check: no RPC at all
  const none = {};
  await verifyKeepers({ candidates: [], cache: memCache(), loadPool: loader({}, none), now: NOW });
  assert.equal(none.loads, undefined);
  assert.equal(VERIFY_DEFAULTS.ttlMs, HOUR);
});

// ---------- wired into the stats ----------

const truth = (o) => ({ valueSol: 1, holdSol: 1, outSol: 0, networkFeesSol: 0, feesSol: 0, putInSol: 0, creatorFeesSol: 0, days: 3, since: NOW - 3 * DAY, ...o });
const report = (pool, owner, t = {}, extra = {}) => ({ pool, owner, at: NOW - 5 * MIN, armor: { truth: truth(t), range: {} }, ...extra });

test("candidates: users' registered and hosted keepers (keeper wallet, 2% pool included), never project wallets or strangers", () => {
  const reports = [report(MAIN, DEV, { valueSol: 20, holdSol: 20 }), report(P1, U1, { valueSol: 2 }, { backstopPool: BS }), report(P2, KEEPER), report(P2, FAKE)];
  const coins = [{ pool: MAIN, owner: DEV, mint: PROJECT.mint }, { pool: P1, owner: U1, mint: M1 }];
  const hosted = [{ owner: U2, pool: P2, keeper: KEEPER, mintX: M2, mintY: SOLM }];
  const cs = verificationCandidates({ reports, coins, hosted, now: NOW });
  assert.deepEqual(cs.map((c) => c.key).sort(), [`${P1}:${U1}`, `${P2}:${KEEPER}`].sort());
  const u1 = cs.find((c) => c.owner === U1);
  assert.deepEqual(u1.pools, [P1, BS]); assert.equal(u1.valueSol, 2); assert.equal(u1.at, NOW - 5 * MIN);
  assert.equal(cs.find((c) => c.key.endsWith(KEEPER)).owner, KEEPER); // positions are owned by the keeper wallet
});

test("end to end: the fake 1000 SOL report is left out of every number; the project's keeper needs no check", async () => {
  const reports = [report(MAIN, DEV, { valueSol: 20, holdSol: 20 }), report(P1, U1, { valueSol: 1, holdSol: 1, feesSol: 0.1 }),
    report(P1, FAKE, { valueSol: 1000, holdSol: 1, feesSol: 999, vsHoldSol: 999 })];
  const coins = [{ pool: MAIN, owner: DEV, mint: PROJECT.mint }, { pool: P1, owner: U1, mint: M1 }, { pool: P1, owner: FAKE, mint: M1 }];
  const calls = {};
  const pools = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }], [FAKE]: [{ sol: 0.01 }] }, calls }) };
  const { verdicts } = await verifyKeepers({ candidates: verificationCandidates({ reports, coins, now: NOW }), cache: memCache(), loadPool: loader(pools, calls), now: NOW });
  assert.equal(calls.byPool[MAIN], undefined, "the project's pool isn't looked up");
  const s = computeProjectStats({ reports, coins, now: NOW, onchain: verdicts });
  assert.equal(s.sample.verified, 2); assert.equal(s.sample.unverified, 1);
  assert.deepEqual(s.sample.unverifiedReasons, { valueAboveChain: 1 });
  assert.equal(s.stats.feesSol.value, 0.1); assert.equal(s.stats.tvlSol.value, 21); assert.equal(s.stats.walletsEver.value, 1);
  assert.equal(s.stats.tvlSol.byScope.project.value, 20);
});

test("no verdicts at all: users' keepers aren't counted (safe default), the project's still are", () => {
  const reports = [report(MAIN, DEV, { valueSol: 20, holdSol: 20 }), report(P1, U1)];
  const coins = [{ pool: MAIN, owner: DEV, mint: PROJECT.mint }, { pool: P1, owner: U1, mint: M1 }];
  const s = computeProjectStats({ reports, coins, now: NOW });
  assert.equal(s.sample.verified, 1); assert.deepEqual(s.sample.unverifiedReasons, { notCheckedOnchain: 1 });
  assert.equal(s.stats.tvlSol.value, 20);
  // a verdict function that throws counts as no verdict
  const s2 = computeProjectStats({ reports, coins, now: NOW, onchain: () => { throw new Error("x"); } });
  assert.equal(s2.sample.verified, 1);
});

test("concentration: one users' keeper over half of a users' total is flagged, with its pool and n, no wallets", () => {
  assert.equal(concentration([{ x: 1, pool: "a" }, { x: 1, pool: "b" }]), null); // exactly half isn't over
  assert.deepEqual(concentration([{ x: 9, pool: "a" }, { x: 1, pool: "b" }]), { share: 0.9, pool: "a", n: 2 });
  assert.deepEqual(concentration([{ x: -9, pool: "a" }, { x: 10, pool: "b" }, { x: 1, pool: "c" }]), null); // 10/20 = 50%
  assert.equal(concentration([{ x: 0, pool: "a" }]), null);
  assert.equal(concentration([]), null);
  const P3 = addr("P"), U3 = addr("Q");
  const reports = [report(MAIN, DEV, { valueSol: 500, holdSol: 500 }), report(P1, U1, { valueSol: 1, holdSol: 1 }), report(P2, U2, { valueSol: 1, holdSol: 1 }),
    report(P3, U3, { valueSol: 100, holdSol: 100, feesSol: 0.1 })];
  const coins = [{ pool: P1, owner: U1, mint: M1 }, { pool: P2, owner: U2, mint: M2 }, { pool: P3, owner: U3, mint: addr("R") }];
  const s = computeProjectStats({ reports, coins, now: NOW, onchain: () => ({ ok: true }) });
  const f = s.flags.find((x) => x.stat === "tvlSol");
  assert.ok(f, JSON.stringify(s.flags)); assert.equal(f.pool, P3); assert.equal(f.n, 3); assert.equal(f.scope, "users"); assert.ok(f.share > 0.9);
  assert.equal(s.stats.putInSol.byScope.users.concentration.pool, P3);
  assert.ok(!s.flags.some((x) => x.pool === MAIN), "the project's own keeper is never the flagged users' outlier");
  const json = JSON.stringify(s.flags);
  for (const w of [U1, U2, U3, DEV]) assert.ok(!json.includes(w));
  // even users: nothing flagged
  const even = computeProjectStats({ reports: reports.slice(0, 3), coins, now: NOW, onchain: () => ({ ok: true }) });
  assert.ok(!even.flags.some((x) => x.stat === "tvlSol" || x.stat === "putInSol"), JSON.stringify(even.flags));
});

// ---------- review follow-ups ----------

test("bypass: a passed report can't be re-sent with the same `at` and new numbers (sticky is keyed on the report hash)", async () => {
  const coins = [{ pool: P1, owner: U1, mint: M1 }], cache = memCache(), calls = {};
  const pools = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] }, calls }) };
  const honest = report(P1, U1, { valueSol: 1, holdSol: 1 });
  let cs = verificationCandidates({ reports: [honest], coins, now: NOW });
  let r = await verifyKeepers({ candidates: cs, cache, loadPool: loader(pools, calls), now: NOW });
  assert.equal(r.verdicts.get(`${P1}:${U1}`).ok, true);
  // /api/swarm stores a report with the same `at` over the old one: same at, inflated numbers
  const forged = report(P1, U1, { valueSol: 1, holdSol: 1, outSol: 500, feesSol: 500 });
  cs = verificationCandidates({ reports: [forged], coins, now: NOW });
  r = await verifyKeepers({ candidates: cs, cache, loadPool: loader(pools, calls), now: NOW + MIN });
  assert.notEqual(r.verdicts.get(`${P1}:${U1}`).via, "sticky");
  assert.equal(r.verdicts.get(`${P1}:${U1}`).reason, "flowsAboveChain");
  // the honest report itself is still sticky
  cs = verificationCandidates({ reports: [honest], coins, now: NOW });
  r = await verifyKeepers({ candidates: cs, cache, loadPool: loader({}, {}), now: NOW + 3 * DAY });
  assert.equal(r.verdicts.get(`${P1}:${U1}`).via, "sticky");
});

test("bypass: a tiny real position can't carry huge reported flows (out, fees, hold); honest wide ranges still pass", () => {
  const tiny = { chainSol: 0.01, positions: 1 };
  assert.deepEqual(judge(tiny, { valueSol: 0.06, flowSol: 1000 }), { ok: false, reason: "flowsAboveChain" });
  assert.equal(judge(tiny, { valueSol: 0.01, flowSol: 0.2 }).ok, true); // 0.01 × 20 + 0.05
  const obs = { chainSol: 2, positions: 1 };
  assert.equal(judge(obs, { valueSol: 2, flowSol: 30 }).ok, true); // e.g. a 15x pump the position sold into
  assert.equal(judge(obs, { valueSol: 2, flowSol: 41 }).reason, "flowsAboveChain");
  // the candidate's flowSol is the largest flow the Truth Card claims
  const reports = [report(P1, U1, { valueSol: 1, holdSol: 2, outSol: 7, feesSol: 3, networkFeesSol: 0.1 })];
  const [c] = verificationCandidates({ reports, coins: [{ pool: P1, owner: U1, mint: M1 }], now: NOW });
  assert.equal(c.flowSol, 7); assert.ok(c.fp && c.fp.length > 10);
});

test("dust: pool money waiting in the wallet (dustSol) is taken off before the value check, bounded", () => {
  const small = { chainSol: 0.05, positions: 1 }; // a small hosted wallet with 0.09 SOL of re-morph leftovers
  assert.equal(judge(small, { valueSol: 0.14 }).reason, "valueAboveChain");
  assert.equal(judge(small, { valueSol: 0.14, dustSol: 0.09 }).ok, true);
  // a made-up dustSol buys at most chain × 5% + 0.1
  assert.equal(judge(small, { valueSol: 1, dustSol: 1000 }).reason, "valueAboveChain");
  const big = { chainSol: 10, positions: 1 };
  assert.equal(judge(big, { valueSol: 10.05, dustSol: 0.05 }).ok, true);
  const [c] = verificationCandidates({ reports: [report(P1, U1, { valueSol: 1, dustSol: 0.02 })], coins: [{ pool: P1, owner: U1, mint: M1 }], now: NOW });
  assert.equal(c.dustSol, 0.02);
});

test("empty positions don't count, and a look that found nothing is retried after 15 minutes, not an hour", async () => {
  assert.equal(judge({ chainSol: 0, positions: 2 }, 0).reason, "noPositions");
  const calls = {}, cache = memCache(), k = `${P1}:${U1}`;
  let pools = { [P1]: mockPool({ holdings: {}, calls }) };
  let r = await verifyKeepers({ candidates: [cand(k)], cache, loadPool: loader(pools, calls), now: NOW });
  assert.equal(r.verdicts.get(k).reason, "noPositions");
  pools = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] }, calls }) };
  r = await verifyKeepers({ candidates: [cand(k, { at: NOW + 10 * MIN })], cache, loadPool: loader(pools, calls), now: NOW + 10 * MIN });
  assert.equal(r.verdicts.get(k).via, "cached");
  r = await verifyKeepers({ candidates: [cand(k, { at: NOW + 16 * MIN })], cache, loadPool: loader(pools, calls), now: NOW + 16 * MIN });
  assert.equal(r.verdicts.get(k).ok, true); assert.equal(r.verdicts.get(k).via, "checked");
});

test("one 2% pool backs one report per keeper wallet; a cached look is only reused for the same pools", async () => {
  const reports = [{ ...report(P1, U1), backstopPool: BS, at: NOW - MIN }, { ...report(P2, U1), backstopPool: BS, at: NOW - 2 * MIN }];
  const coins = [{ pool: P1, owner: U1, mint: M1 }, { pool: P2, owner: U1, mint: M1 }];
  const cs = verificationCandidates({ reports, coins, now: NOW });
  assert.deepEqual(cs.find((c) => c.key === `${P1}:${U1}`).pools, [P1, BS]);
  assert.deepEqual(cs.find((c) => c.key === `${P2}:${U1}`).pools, [P2]);
  const calls = {}, cache = memCache(), k = `${P1}:${U1}`;
  const pools = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] }, calls }), [BS]: mockPool({ holdings: { [U1]: [{ sol: 5 }] }, calls }) };
  await verifyKeepers({ candidates: [cand(k)], cache, loadPool: loader(pools, calls), now: NOW });
  const r = await verifyKeepers({ candidates: [cand(k, { at: NOW, pools: [P1, BS], valueSol: 6 })], cache, loadPool: loader(pools, calls), now: NOW + MIN });
  assert.equal(r.verdicts.get(k).via, "checked"); assert.equal(r.verdicts.get(k).chainSol, 6); assert.equal(r.verdicts.get(k).ok, true);
});

test("time: the run is bounded from startedAt (store reads before it count), a hung RPC can't hold the function", async () => {
  const calls = {}, k = `${P1}:${U1}`;
  const pools = { [P1]: mockPool({ holdings: { [U1]: [{ sol: 1 }] }, calls }) };
  const late = await verifyKeepers({ candidates: [cand(k)], cache: memCache(), loadPool: loader(pools, calls), now: NOW, opts: { startedAt: Date.now() - 8_000 } });
  assert.equal(late.verdicts.get(k).reason, "pending"); assert.equal(calls.loads, undefined);
  const hang = async () => new Promise(() => {});
  const t0 = Date.now();
  const r = await verifyKeepers({ candidates: [cand(k), cand(`${P2}:${U2}`)], cache: memCache(), loadPool: hang, now: NOW, opts: { deadlineMs: 120, checkTimeoutMs: 5_000 } });
  assert.ok(Date.now() - t0 < 1_000, `took ${Date.now() - t0} ms`);
  assert.equal(r.verdicts.get(k).ok, false); assert.equal(r.verdicts.get(`${P2}:${U2}`).ok, false);
  // a cache that can't be read is never written over; a hung cache doesn't hold the run either
  const saves = [], unreadable = { load: async () => { throw new Error("down"); }, save: async (v) => saves.push(v) };
  await verifyKeepers({ candidates: [cand(k)], cache: unreadable, loadPool: loader(pools, {}), now: NOW });
  assert.equal(saves.length, 0);
  const t1 = Date.now();
  await verifyKeepers({ candidates: [cand(k)], cache: { load: hang, save: hang }, loadPool: loader(pools, {}), now: NOW, opts: { cacheTimeoutMs: 50 } });
  assert.ok(Date.now() - t1 < 1_000);
});

test("positionValueSol reads SDK amounts in exponent form (decimal.js past 1e21)", async () => {
  const dlmm = mockPool({});
  dlmm.getPositionsByUserAndLbPair = async () => ({ activeBin: { pricePerToken: "0.000000001" }, userPositions: [{ positionData: { totalXAmount: "2e+21", totalYAmount: "1000000000", feeX: new BN(0), feeY: new BN(0) } }] });
  const r = await positionValueSol(dlmm, U1);
  assert.ok(Math.abs(r.valueSol - (1 + 2e15 * 1e-9)) < 1e-6, String(r.valueSol));
});
