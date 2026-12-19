// netlify/lib/shapepnl.mjs: Morph shapes' PNL from Meteora's indexer for /api/project-stats.
import test from "node:test";
import assert from "node:assert/strict";
import { pnlFrom, shapeCandidates, shapePnl, SENT_CUTOVER } from "../netlify/lib/shapepnl.mjs";

const W = (c) => c.repeat(44).slice(0, 44);
const U1 = W("A"), U2 = W("B"), PROJ = W("C"), KEEP = W("D"), P1 = W("E"), P2 = W("F"), P3 = W("G");

test("pnlFrom: open + closed, % over what's still in, none when more came out", () => {
  const { all } = pnlFrom({ pnlSol: 1, balancesSol: 5, unclaimedFeesSol: 0.2, totalDepositSol: 4 }, { pnlSol: 2, totalDepositSol: 3, totalWithdrawalSol: 2, totalFeeSol: 1.5 });
  assert.equal(all.pnlSol, 3); assert.equal(all.valueSol, 5); assert.equal(all.feesSol, 1.7); assert.equal(all.depositedSol, 7);
  assert.ok(Math.abs(all.pct - 60) < 1e-9);
  assert.equal(pnlFrom(null, { pnlSol: 1, totalDepositSol: 1, totalWithdrawalSol: 2 }).all.pct, null);
});

test("shapeCandidates: registry + hosted keepers, project scope by owner", () => {
  const c = shapeCandidates({ coins: [{ pool: P1, owner: U1 }, { pool: P2, owner: PROJ }, { pool: "junk", owner: U1 }],
    hosted: [{ pool: P3, keeper: KEEP, owner: PROJ }], projectWallets: [PROJ] });
  assert.deepEqual(c.map((x) => [x.pool, x.wallet, x.scope]), [[P2, PROJ, "project"], [P3, KEEP, "project"], [P1, U1, "users"]]);
  assert.equal(c[1].who, PROJ);
});

test("shapeCandidates: a newer registry entry counts only once sent through Morph or reported; older ones as they are", () => {
  const t = SENT_CUTOVER + 1;
  const coins = [{ pool: P1, owner: U1, first: t }, { pool: P2, owner: U2, first: t }, { pool: P3, owner: U1, first: t }, { pool: P1, owner: U2, first: 1 }];
  const c = shapeCandidates({ coins, projectWallets: [], sent: { [U1]: new Set([P1]) }, reported: new Set([`${P2}:${U2}`]) });
  assert.deepEqual(c.map((x) => `${x.pool}:${x.wallet}`).sort(), [`${P1}:${U1}`, `${P2}:${U2}`, `${P1}:${U2}`].sort());
});

function fakeFetch(data, calls) {
  return async (url) => {
    calls.push(url);
    const user = new URL(url).searchParams.get("user");
    if (!data[user]) return { ok: false, status: 500 };
    const open = url.includes("/portfolio/open");
    return { ok: true, json: async () => (open ? { pools: data[user].open } : { pools: data[user].closed, hasNext: false }) };
  };
}

test("shapePnl: sums by scope, best users first, no wallet in the answer, cache reused", async () => {
  const data = {
    [U1]: { open: [{ poolAddress: P1, tokenX: "TECH", tokenY: "SOL", pnlSol: 3, balancesSol: 7, unclaimedFeesSol: 0.5, totalDepositSol: 4 }], closed: [{ poolAddress: P1, totalFeeSol: 3, pnlSol: 0.4 }] },
    [U2]: { open: [], closed: [{ poolAddress: P2, pnlSol: -0.2, totalDepositSol: 1, totalWithdrawalSol: 0.8, totalFeeSol: 0.1 }] },
    [PROJ]: { open: [{ poolAddress: P3, pnlSol: -1, balancesSol: 2, totalDepositSol: 3 }], closed: [] },
  };
  const calls = [], saved = { v: null };
  const cache = { load: async () => saved.v, save: async (v) => { saved.v = v; } };
  const args = { coins: [{ pool: P1, owner: U1 }, { pool: P2, owner: U2 }, { pool: P3, owner: PROJ }, { pool: P2, owner: PROJ }], hosted: [], projectWallets: [PROJ], cache };
  const out = await shapePnl({ ...args, now: 1e12, opts: { fetchFn: fakeFetch(data, calls) } });
  assert.equal(out.byScope.users.pools, 2); assert.equal(out.byScope.users.wallets, 2); assert.equal(out.byScope.users.winning, 1);
  assert.equal(out.byScope.users.pnlSol, 3.2); assert.equal(out.byScope.users.feesSol, 3.6);
  assert.equal(out.byScope.project.pools, 1); // PROJ has nothing in P2 at Meteora: left out
  assert.equal(out.top[0].pool, P1); assert.equal(out.top[0].symbol, "TECH/SOL"); assert.equal(out.top[0].ticker, false); assert.equal(out.top[0].open, true);
  assert.ok(!JSON.stringify(out).includes(U1) && !JSON.stringify(out).includes(PROJ), "no wallet leaves the module");
  assert.equal(out.summary.looked, 3);
  const n = calls.length;
  const again = await shapePnl({ ...args, now: 1e12 + 60_000, opts: { fetchFn: fakeFetch(data, calls) } });
  assert.equal(calls.length, n); assert.equal(again.summary.cached, 3); assert.equal(again.byScope.users.pnlSol, 3.2);
});

test("shapePnl: a failed look keeps the last good one (stale), else the wallet is left out; never throws", async () => {
  const saved = { v: { [U1]: { at: 1e12, ok: true, open: [{ poolAddress: P1, pnlSol: 1, totalDepositSol: 1 }], closed: [] } } };
  const cache = { load: async () => saved.v, save: async (v) => { saved.v = v; } };
  const out = await shapePnl({ coins: [{ pool: P1, owner: U1 }, { pool: P2, owner: U2 }], hosted: [], projectWallets: [], cache,
    now: 1e12 + 20 * 60_000, opts: { fetchFn: async () => { throw new Error("down"); } } });
  assert.equal(out.summary.stale, 1); assert.equal(out.summary.failed, 1); assert.equal(out.byScope.users.pnlSol, 1);
  const bad = await shapePnl({ coins: null, hosted: null, projectWallets: [], cache: { load: async () => { throw new Error("x"); }, save: async () => {} }, now: 1 });
  assert.equal(bad.byScope.users.pools, 0);
});

test("shapePnl: a hanging Meteora ends by the deadline; the blob keeps only Morph pools; an unreadable cache is never overwritten", async () => {
  const t0 = Date.now();
  const hang = await shapePnl({ coins: [{ pool: P1, owner: U1 }], hosted: [], projectWallets: [], now: 1,
    opts: { startedAt: t0, deadlineMs: 300, timeoutMs: 10_000, fetchFn: () => new Promise(() => {}) } });
  assert.ok(Date.now() - t0 < 1_000); assert.equal(hang.summary.failed, 1);
  const data = { [U1]: { open: [{ poolAddress: P1, pnlSol: 1 }, { poolAddress: P2, pnlSol: 9 }], closed: [{ poolAddress: P3, pnlSol: 5 }] } };
  const saved = { v: null };
  await shapePnl({ coins: [{ pool: P1, owner: U1 }], hosted: [], projectWallets: [], now: 1,
    cache: { load: async () => null, save: async (v) => { saved.v = v; } }, opts: { fetchFn: fakeFetch(data, []) } });
  assert.deepEqual(saved.v[U1].open.map((p) => p.poolAddress), [P1]); assert.deepEqual(saved.v[U1].closed, []);
  let wrote = false;
  await shapePnl({ coins: [{ pool: P1, owner: U1 }], hosted: [], projectWallets: [], now: 1,
    cache: { load: async () => { throw new Error("blobs down"); }, save: async () => { wrote = true; } }, opts: { fetchFn: fakeFetch(data, []) } });
  assert.equal(wrote, false);
});

test("shapePnl: private wallets count in the totals but never in the list; a real ticker is marked", async () => {
  const data = { [U1]: { open: [{ poolAddress: P1, pnlSol: 2, totalDepositSol: 1 }], closed: [] }, [U2]: { open: [{ poolAddress: P2, pnlSol: 1, totalDepositSol: 1 }], closed: [] } };
  const out = await shapePnl({ coins: [{ pool: P1, owner: U1, mint: P3 }, { pool: P2, owner: U2 }], hosted: [], projectWallets: [], privateWallets: [U1],
    symbols: { [P3]: "TECH" }, now: 1e12, opts: { fetchFn: fakeFetch(data, []) } });
  assert.equal(out.byScope.users.pnlSol, 3);
  assert.deepEqual(out.top.map((r) => r.pool), [P2]);
  const pub = await shapePnl({ coins: [{ pool: P1, owner: U1, mint: P3 }], hosted: [], projectWallets: [], symbols: { [P3]: "TECH" }, now: 1e12, opts: { fetchFn: fakeFetch(data, []) } });
  assert.equal(pub.top[0].symbol, "TECH"); assert.equal(pub.top[0].ticker, true);
});
