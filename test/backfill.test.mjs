// node --test test/backfill.test.mjs — the deposit backfill: DLMM event decoding, what counts as a user deposit (hosted
// transfers, self-run adds beyond what was taken out), keeper-internal moves that must not count (re-morphs, compounding,
// creator fees, Fee Ladder moves), withdrawals, paging across runs under budgets, and the stats that read it.
import { test } from "node:test";
import assert from "node:assert/strict";
import bs58 from "bs58";
import { dlmmEvents, txRecord, ledger, binPriceSol, backfillTargets, runBackfill, makeRpc, DLMM_PROGRAM, SUMMARY_KEY } from "../netlify/lib/backfill.mjs";
import { computeProjectStats, PROJECT } from "../netlify/lib/projectstats.mjs";
import { drafts, CA } from "../scripts/stats-post.mjs";

const SOL = "So11111111111111111111111111111111111111112";
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const key = (n) => bs58.encode(Buffer.alloc(32, n));
const POOL = key(1), POOL2 = key(2), COIN = key(3), KEEPER = key(4), OWNER = key(5), SELF = key(6), POS = key(7), GUARD = key(8), OTHER = key(9);
// coin is X (6 decimals), SOL is Y (9 decimals), bin step 1%: bin 0 = 0.001 SOL per coin
const META = { x: COIN, y: SOL, decX: 6, decY: 9, binStep: 100 };
const meta = { [POOL]: META, [POOL2]: META };

const TAG = Buffer.from("e445a52e51cb9a1d", "hex");
const DISC = { add: [31, 94, 125, 90, 227, 52, 61, 186], remove: [116, 244, 97, 232, 103, 31, 152, 58], claim: [75, 122, 154, 48, 140, 74, 123, 163] };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(Math.round(v))); return b; };
const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
const pkb = (k) => Buffer.from(bs58.decode(k));
// an event: kind add / remove with { pool, who, sol, coin, bin }, or claim
const evBody = ({ kind, pool = POOL, who, sol = 0, coin = 0, bin = 0 }) => {
  const x = coin * 1e6, y = sol * 1e9;
  return kind === "claim" ? Buffer.concat([Buffer.from(DISC.claim), pkb(pool), pkb(POS), pkb(who), u64(x), u64(y)])
    : Buffer.concat([Buffer.from(DISC[kind]), pkb(pool), pkb(who), pkb(POS), u64(x), u64(y), i32(bin)]);
};

/** A JSON-encoded transaction. bal: { address: [pre SOL, post SOL] }; tok: [{ owner, mint, pre, post, dec }]. */
function tx({ signers, events = [], cf = false, bal = {}, tok = [], fee = 0.000005, slot = 100, viaLogs = false, err = null }) {
  const keys = [...signers];
  const idx = (k) => { let i = keys.indexOf(k); if (i < 0) { keys.push(k); i = keys.length - 1; } return i; };
  for (const k of Object.keys(bal)) idx(k);
  const dl = idx(DLMM_PROGRAM), pump = cf ? idx(PUMP) : -1;
  const inner = viaLogs ? [] : [{ index: 0, instructions: events.map((e) => ({ programIdIndex: dl, accounts: [], data: bs58.encode(Buffer.concat([TAG, evBody(e)])) })) }];
  const logs = viaLogs ? [`Program ${DLMM_PROGRAM} invoke [1]`, ...events.map((e) => `Program data: ${evBody(e).toString("base64")}`), `Program ${DLMM_PROGRAM} success`] : [];
  const pre = keys.map((k) => Math.round((bal[k]?.[0] ?? 1) * 1e9)), post = keys.map((k) => Math.round((bal[k]?.[1] ?? 1) * 1e9));
  const tb = (which) => tok.filter((t) => t[which] != null).map((t, i) => ({ accountIndex: 50 + i, mint: t.mint, owner: t.owner, uiTokenAmount: { amount: String(Math.round(t[which] * 10 ** (t.dec ?? 6))), decimals: t.dec ?? 6 } }));
  return {
    slot, blockTime: 1_765_000_000 + slot,
    transaction: { message: { accountKeys: keys, header: { numRequiredSignatures: signers.length }, instructions: [{ programIdIndex: dl, accounts: [], data: "" },
      ...(cf ? [{ programIdIndex: pump, accounts: [], data: bs58.encode(Buffer.from([20, 22, 86, 123, 198, 28, 219, 132, 0])) }] : [])] } },
    meta: { err, fee: Math.round(fee * 1e9), preBalances: pre, postBalances: post, preTokenBalances: tb("pre"), postTokenBalances: tb("post"), innerInstructions: inner, logMessages: logs, loadedAddresses: { writable: [], readonly: [] } },
  };
}
const MINTS = new Set([COIN, SOL]);
const recs = (txs, wallet, owner) => txs.map((t, i) => txRecord(t, `sig${i}`, { wallet, owner, mints: MINTS, minSol: 0.001 })).filter(Boolean);

test("price of a bin, either way round", () => {
  assert.ok(Math.abs(binPriceSol(META, 0) - 0.001) < 1e-12);
  assert.ok(Math.abs(binPriceSol(META, 70) - 0.001 * 1.01 ** 70) < 1e-12);
  assert.ok(Math.abs(binPriceSol({ x: SOL, y: COIN, decX: 9, decY: 6, binStep: 100 }, 0) - 0.001) < 1e-12);
  assert.equal(binPriceSol({ x: COIN, y: key(30), decX: 6, decY: 6, binStep: 100 }, 0), null);
});

test("DLMM events decode from self-CPI event instructions and from Program data logs", () => {
  const e = { kind: "add", who: SELF, sol: 2.5, coin: 1000, bin: -12 };
  for (const viaLogs of [false, true]) {
    const [ev] = dlmmEvents(tx({ signers: [SELF], events: [e], viaLogs }));
    assert.deepEqual(ev.slice(0, 6), ["a", POOL, SELF, 1000 * 1e6, 2.5 * 1e9, -12]);
  }
  // a "Program data" line from some other program isn't a DLMM event
  const t = tx({ signers: [SELF], events: [], viaLogs: true });
  t.meta.logMessages = [`Program ${PUMP} invoke [1]`, `Program data: ${evBody(e).toString("base64")}`, `Program ${PUMP} success`];
  assert.deepEqual(dlmmEvents(t), []);
});

test("hosted keeper: the owner's transfer is the deposit; re-morphs inside the keeper wallet never count; withdrawal is returned", () => {
  const txs = [
    // the site's deposit transaction: the owner sends 2 SOL and 1,000 coin to the keeper wallet
    tx({ slot: 10, signers: [OWNER], bal: { [OWNER]: [10, 7.999995], [KEEPER]: [0, 2] }, tok: [{ owner: KEEPER, mint: COIN, pre: null, post: 1000 }, { owner: OWNER, mint: COIN, pre: 5000, post: 4000 }] }),
    // the keeper deposits it (bin 0: 0.001 SOL per coin)
    tx({ slot: 11, signers: [KEEPER], events: [{ kind: "add", who: KEEPER, sol: 1.9, coin: 1000 }], bal: { [KEEPER]: [2, 0.1] }, tok: [{ owner: KEEPER, mint: COIN, pre: 1000, post: 0 }] }),
    // a re-morph: everything out, then back in (keeper-internal)
    tx({ slot: 20, signers: [KEEPER], events: [{ kind: "remove", who: KEEPER, sol: 1.5, coin: 1400 }, { kind: "add", who: KEEPER, sol: 1.5, coin: 1400 }] }),
    // the Guardian pulls the position into the keeper wallet (keeper didn't sign): a DLMM event, so not an inflow
    tx({ slot: 25, signers: [GUARD], events: [{ kind: "remove", who: KEEPER, sol: 1.5, coin: 1400 }], bal: { [KEEPER]: [0.1, 1.6] } }),
    // someone else sends the keeper wallet 0.5 SOL: kept apart, not the owner's deposit
    tx({ slot: 26, signers: [OTHER], bal: { [OTHER]: [9, 8.5], [KEEPER]: [1.6, 2.1] } }),
    // dust spam: ignored
    tx({ slot: 27, signers: [OTHER], bal: { [OTHER]: [8.5, 8.4999], [KEEPER]: [2.1, 2.1001] } }),
    // the withdraw: the keeper wallet sends 2.05 SOL and 1,400 coin back to the owner (slot 30: valued at the nearest price)
    tx({ slot: 30, signers: [KEEPER], events: [], bal: { [KEEPER]: [2.1, 0.049995], [OWNER]: [7.999995, 10.049995] }, tok: [{ owner: OWNER, mint: COIN, pre: 4000, post: 5400 }, { owner: KEEPER, mint: COIN, pre: 1400, post: 0 }] }),
  ];
  const r = recs(txs, KEEPER, OWNER);
  assert.equal(r.length, 6); // the dust transfer isn't even kept
  const l = ledger(r, { pools: [POOL], meta, hosted: true });
  assert.equal(l.method, "hosted");
  assert.deepEqual(l.deposited, { sol: 2, coin: 1000, valueSol: 3 });
  assert.deepEqual(l.otherInflow, { sol: 0.5, coin: 0, valueSol: 0.5 });
  assert.deepEqual(l.returned, { sol: 2.05, coin: 1400, valueSol: 3.45 });
  assert.equal(l.net, -0.45);
  assert.equal(l.counts.deposits, 1); assert.equal(l.counts.withdrawals, 1);
});

test("self-run keeper: first deposit and a top-up count; re-morph with its swap, compounding, creator fees and Fee Ladder moves don't; what's taken out and kept is returned", () => {
  const W = SELF;
  const txs = [
    // 1. first deposit: 5 SOL into the pool
    tx({ slot: 1, signers: [W], events: [{ kind: "add", who: W, sol: 5 }], bal: { [W]: [20, 15] } }),
    // 2. re-morph: out 4 SOL + 1,000 coin (worth 1 SOL), swap 500 coin to 0.5 SOL, back in 4.5 SOL + 500 coin
    tx({ slot: 2, signers: [W], events: [{ kind: "remove", who: W, sol: 4, coin: 1000 }, { kind: "add", who: W, sol: 4.5, coin: 500 }] }),
    // 3. compounding: claim 0.1 SOL of LP fees, put it back
    tx({ slot: 3, signers: [W], events: [{ kind: "claim", who: W, sol: 0.1 }, { kind: "add", who: W, sol: 0.1 }] }),
    // 4. creator fees: 0.3 SOL claimed from pump.fun and added in the same transaction
    tx({ slot: 4, signers: [W], cf: true, events: [{ kind: "add", who: W, sol: 0.3 }], bal: { [W]: [15, 14.999995] } }),
    // 5. Fee Ladder: out of the main pool, into the 2% pool
    tx({ slot: 5, signers: [W], events: [{ kind: "remove", who: W, sol: 2 }, { kind: "add", who: W, pool: POOL2, sol: 2 }] }),
    // 6. the user tops up 2 SOL
    tx({ slot: 6, signers: [W], events: [{ kind: "add", who: W, sol: 2 }] }),
    // 7. the user takes 3 SOL out and keeps it
    tx({ slot: 7, signers: [W], events: [{ kind: "remove", who: W, sol: 3 }] }),
    // not this keeper's: someone else's add in the same pool, and a failed transaction
    tx({ slot: 8, signers: [OTHER], events: [{ kind: "add", who: OTHER, sol: 50 }] }),
    tx({ slot: 9, signers: [W], events: [{ kind: "add", who: W, sol: 99 }], err: { InstructionError: [0, "x"] } }),
  ];
  const r = recs(txs, W, W);
  assert.equal(r.length, 7);
  const l = ledger(r, { pools: [POOL, POOL2], meta, hosted: false });
  assert.equal(l.method, "selfRun");
  assert.deepEqual(l.deposited, { sol: 7, coin: 0, valueSol: 7 });
  assert.deepEqual(l.returned, { sol: 3, coin: 0, valueSol: 3 });
  assert.equal(l.net, 4);
  assert.equal(l.counts.deposits, 2); assert.equal(l.counts.creatorFeeTxs, 1); assert.equal(l.counts.internalAdds, 4);
  // without the 2% pool in the pair, the Ladder move looks like money taken out, which then pays for the top-up:
  // the gross figures are off (floors), as documented
  const one = ledger(r, { pools: [POOL], meta, hosted: false });
  assert.equal(one.deposited.valueSol, 5); assert.equal(one.returned.valueSol, 3);
});

test("self-run: a re-morph alone (out and back in, nothing new) adds no deposit; leftover coin is valued at the last price", () => {
  const W = SELF;
  const r = recs([
    tx({ slot: 1, signers: [W], events: [{ kind: "add", who: W, sol: 1, coin: 2000, bin: 0 }] }),
    tx({ slot: 2, signers: [W], events: [{ kind: "remove", who: W, sol: 1, coin: 2000, bin: 70 }, { kind: "add", who: W, sol: 1, coin: 1500, bin: 70 }] }),
  ], W, W);
  const l = ledger(r, { pools: [POOL], meta });
  assert.deepEqual(l.deposited, { sol: 1, coin: 2000, valueSol: 3 });
  assert.equal(l.counts.deposits, 1);
  assert.equal(l.returned.coin, 500); assert.ok(Math.abs(l.returned.valueSol - 500 * 0.001 * 1.01 ** 70) < 1e-6);
});

test("ledger refuses pools it can't value", () => {
  assert.equal(ledger([], { pools: [POOL], meta: {} }).error, "noPoolMeta");
  assert.equal(ledger([], { pools: [POOL], meta: { [POOL]: { x: COIN, y: key(30), decX: 6, decY: 6, binStep: 10 } } }).error, "notSolPair");
});

// ---------- who is scanned ----------

const NOW = Date.parse("2026-12-16T12:00:00Z"), DAY = 86_400_000;
const rep = (pool, owner, o = {}) => ({ pool, owner, at: NOW - 60_000, armor: { truth: { valueSol: 1, holdSol: 1, since: NOW - DAY } }, ...o });

test("targets: verified users' keepers and the project's, with the 2% pool, hosted owner and the history floor", () => {
  const U = key(40), UNVER = key(41), P = key(42), HK = key(43), HO = key(44), HP = key(45), BP = key(46);
  const t = backfillTargets({
    reports: [rep(P, U, { backstopPool: BP }), rep(P, UNVER), rep(HP, HK), rep(PROJECT.mainPool, PROJECT.wallets[0])],
    coins: [{ pool: P, owner: U, first: NOW - 5 * DAY }, { pool: P, owner: UNVER, first: 1 }, { pool: PROJECT.mainPool, owner: PROJECT.wallets[0], first: 0 }],
    hosted: [{ pool: HP, keeper: HK, owner: HO }],
    verified: (k) => k !== `${P}:${UNVER}`, now: NOW,
  });
  assert.equal(t.length, 3);
  const u = t.find((x) => x.wallet === U);
  assert.deepEqual(u.pools, [P, BP]); assert.equal(u.owner, U); assert.equal(u.hosted, false); assert.equal(u.floorAt, NOW - 7 * DAY);
  const h = t.find((x) => x.wallet === HK);
  assert.equal(h.owner, HO); assert.equal(h.hosted, true); assert.equal(h.floorAt, null);
  const d = t.find((x) => x.scope === "project");
  assert.equal(d.floorAt, null); // no registry date: the whole history
  assert.deepEqual(d.pools, [PROJECT.mainPool, PROJECT.backstopPool]); // the project's 2% pool even when the report doesn't name it
});

// ---------- runs: paging, budgets, resuming, new transactions only ----------

function fakeChain(txList) {
  // txList newest last; signatures listed newest first like the RPC
  const all = txList.map((t, i) => ({ signature: `S${i}`, slot: t.slot, blockTime: t.blockTime, err: t.meta.err, tx: t }));
  const calls = { sigs: 0, txs: 0 };
  const missing = new Set();
  return {
    calls, missing, all,
    rpc: {
      async signatures(_addr, { before, until, limit }) {
        calls.sigs++;
        let list = all.slice().reverse();
        if (before) list = list.slice(list.findIndex((s) => s.signature === before) + 1);
        if (until) { const j = list.findIndex((s) => s.signature === until); if (j >= 0) list = list.slice(0, j); }
        return list.slice(0, limit).map(({ tx, ...s }) => s);
      },
      async transactions(sigs) { calls.txs += sigs.length; return sigs.map((s) => (missing.has(s) ? null : all.find((x) => x.signature === s).tx)); },
    },
  };
}
const memStore = () => { const m = new Map(); return { m, get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : null), set: async (k, v) => { m.set(k, structuredClone(v)); } }; };

test("runs page through history under a transaction budget, resume where they stopped, then read only new transactions", async () => {
  const W = SELF;
  const txs = [tx({ slot: 1, signers: [W], events: [{ kind: "add", who: W, sol: 5 }] })];
  for (let s = 2; s < 40; s++) txs.push(tx({ slot: s, signers: [W], bal: { [W]: [10, 9.99] } })); // unrelated wallet activity
  txs.push(tx({ slot: 40, signers: [W], events: [{ kind: "remove", who: W, sol: 1 }, { kind: "add", who: W, sol: 1 }] }));
  const chain = fakeChain(txs), store = memStore();
  const target = { key: `${POOL}:${W}`, pool: POOL, wallet: W, owner: W, hosted: false, scope: "users", pools: [POOL], floorAt: null };
  const go = (now = NOW) => runBackfill({ targets: [target], store, rpc: chain.rpc, loadPoolMeta: async () => META, now, opts: { maxTx: 15, sigPage: 10, batch: 5, lockMs: 0 } });
  let r = await go();
  assert.equal(r.fetched, 15); assert.equal(r.completed, 0);
  let sum = (await store.get(SUMMARY_KEY)).entries[target.key];
  assert.equal(sum.complete, false);
  r = await go(); r = await go();
  assert.equal(r.completed, 1);
  sum = (await store.get(SUMMARY_KEY)).entries[target.key];
  assert.equal(sum.complete, true); assert.equal(sum.deposited.valueSol, 5); assert.equal(sum.sigs, 40);
  assert.equal(chain.calls.txs, 40); // every transaction fetched exactly once
  // new activity: a 2 SOL top-up. The next run reads only it.
  chain.all.push({ signature: "S40", slot: 41, blockTime: 1, err: null, tx: tx({ slot: 41, signers: [W], events: [{ kind: "add", who: W, sol: 2 }] }) });
  const sigCalls = chain.calls.sigs;
  await go(NOW + 10 * 60_000); // a finished key isn't looked at again within 30 minutes: no RPC at all
  assert.equal(chain.calls.sigs, sigCalls); assert.equal(chain.calls.txs, 40);
  await go(NOW + 31 * 60_000);
  assert.equal(chain.calls.txs, 41);
  sum = (await store.get(SUMMARY_KEY)).entries[target.key];
  assert.equal(sum.deposited.valueSol, 7); assert.equal(sum.counts.deposits, 2);
  // no wallet address in the entries the stats read (only in their keys, which the stats never output)
  assert.ok(!JSON.stringify(Object.values((await store.get(SUMMARY_KEY)).entries)).includes(W));
});

test("a transaction the RPC can't return is retried, then skipped; failed ones aren't fetched; the floor stops the scan", async () => {
  const W = SELF;
  const txs = [tx({ slot: 1, signers: [W], events: [{ kind: "add", who: W, sol: 9 }] }), // before the floor: never read
    tx({ slot: 2_000_000, signers: [W], events: [{ kind: "add", who: W, sol: 1 }] }),
    tx({ slot: 2_000_001, signers: [W], events: [{ kind: "add", who: W, sol: 50 }], err: { x: 1 } }),
    tx({ slot: 2_000_002, signers: [W], events: [{ kind: "add", who: W, sol: 2 }] })];
  const chain = fakeChain(txs), store = memStore();
  chain.missing.add("S3");
  const target = { key: `${POOL}:${W}`, pool: POOL, wallet: W, owner: W, hosted: false, scope: "users", pools: [POOL], floorAt: (1_765_000_000 + 1000) * 1000 };
  const go = () => runBackfill({ targets: [target], store, rpc: chain.rpc, loadPoolMeta: async () => META, now: NOW, opts: { lockMs: 0, maxMisses: 2 } });
  await go();
  assert.equal((await store.get(SUMMARY_KEY)).entries[target.key].complete, false);
  await go(); // second miss: skipped, scan goes on
  const e = (await store.get(SUMMARY_KEY)).entries[target.key];
  assert.equal(e.complete, true); assert.equal(e.skipped, 1); assert.equal(e.deposited.valueSol, 1);
});

test("a run doesn't start while another holds the lock; an RPC error is counted, never thrown", async () => {
  const store = memStore();
  await store.set(SUMMARY_KEY, { v: 1, entries: {}, lock: NOW - 30_000 });
  const t = { key: `${POOL}:${SELF}`, pool: POOL, wallet: SELF, owner: SELF, hosted: false, pools: [POOL], floorAt: null };
  const r = await runBackfill({ targets: [t], store, rpc: {}, loadPoolMeta: async () => META, now: NOW });
  assert.match(r.skipped, /another run/);
  const bad = { signatures: async () => { throw new Error("boom"); }, transactions: async () => [] };
  const r2 = await runBackfill({ targets: [t], store, rpc: bad, loadPoolMeta: async () => META, now: NOW + 10 * 60_000 });
  assert.deepEqual(r2.errors, { boom: 1 });
  assert.equal((await store.get(SUMMARY_KEY)).lock, null);
});

test("RPC client: one batched request, falls back to single requests, never leaks the URL", async () => {
  const URL_ = "https://rpc.example/?api-key=SECRET";
  let posts = 0;
  const ok = makeRpc(URL_, { fetchFn: async (_u, init) => { posts++; const b = JSON.parse(init.body); return { ok: true, json: async () => b.map((x) => ({ id: x.id, result: { slot: x.id } })) }; } });
  assert.deepEqual(await ok.transactions(["a", "b", "c"]), [{ slot: 0 }, { slot: 1 }, { slot: 2 }]); assert.equal(posts, 1);
  const nob = makeRpc(URL_, { fetchFn: async (_u, init) => { const b = JSON.parse(init.body); if (Array.isArray(b)) return { ok: false, status: 413 }; return { ok: true, json: async () => ({ result: { s: b.params[0] } }) }; } });
  assert.deepEqual(await nob.transactions(["a", "b"]), [{ s: "a" }, { s: "b" }]);
  const down = makeRpc(URL_, { fetchFn: async () => { throw new Error(`connect failed ${URL_}`); } });
  await assert.rejects(down.signatures("x"), (e) => !e.message.includes("SECRET") && !e.message.includes("rpc.example"));
});

test("review fixes: an RPC error is never a miss; a half-read refresh isn't published; slow pool reads and the deadline are bounded; no URL in errors", async () => {
  const W = SELF;
  const txs = [tx({ slot: 1, signers: [W], events: [{ kind: "add", who: W, sol: 3 }] }), tx({ slot: 2, signers: [W], events: [{ kind: "add", who: W, sol: 1 }] })];
  const chain = fakeChain(txs), store = memStore();
  const target = { key: `${POOL}:${W}`, pool: POOL, wallet: W, owner: W, hosted: false, scope: "users", pools: [POOL], floorAt: null };
  // a rate-limited RPC (undefined per signature) for many runs: nothing skipped, nothing lost
  const base = chain.rpc.transactions;
  chain.rpc.transactions = async (sigs) => sigs.map(() => undefined);
  for (let i = 0; i < 5; i++) await runBackfill({ targets: [target], store, rpc: chain.rpc, loadPoolMeta: async () => META, now: NOW + i, opts: { lockMs: 0, maxMisses: 2 } });
  let e = (await store.get(SUMMARY_KEY)).entries[target.key];
  assert.equal(e.complete, false); assert.equal(e.skipped, 0);
  chain.rpc.transactions = base;
  await runBackfill({ targets: [target], store, rpc: chain.rpc, loadPoolMeta: async () => META, now: NOW + 10, opts: { lockMs: 0 } });
  e = (await store.get(SUMMARY_KEY)).entries[target.key];
  assert.equal(e.complete, true); assert.equal(e.skipped, 0); assert.equal(e.deposited.valueSol, 4);
  // new activity: a re-morph out and back in. The refresh pass stops after the add (newest first), before the remove:
  // the published ledger stays the last complete one (4), not 4 + a phantom 2 SOL deposit
  chain.all.push({ signature: "S2", slot: 3, blockTime: 1, err: null, tx: tx({ slot: 3, signers: [W], events: [{ kind: "remove", who: W, sol: 2 }] }) });
  chain.all.push({ signature: "S3", slot: 4, blockTime: 1, err: null, tx: tx({ slot: 4, signers: [W], events: [{ kind: "add", who: W, sol: 2 }] }) });
  const later = NOW + 31 * 60_000;
  chain.rpc.transactions = async (sigs) => sigs.map((g) => (g === "S3" ? chain.all.find((x) => x.signature === g).tx : undefined));
  await runBackfill({ targets: [target], store, rpc: chain.rpc, loadPoolMeta: async () => META, now: later, opts: { lockMs: 0, batch: 1 } });
  e = (await store.get(SUMMARY_KEY)).entries[target.key];
  assert.equal(e.deposited.valueSol, 4);
  chain.rpc.transactions = base;
  await runBackfill({ targets: [target], store, rpc: chain.rpc, loadPoolMeta: async () => META, now: later + 31 * 60_000, opts: { lockMs: 0 } });
  e = (await store.get(SUMMARY_KEY)).entries[target.key];
  assert.equal(e.deposited.valueSol, 4); assert.equal(e.counts.internalAdds, 1);
  // a pool read that never answers doesn't hang the run
  const t0 = Date.now();
  const t2 = { ...target, key: `${POOL2}:${OTHER}`, wallet: OTHER, owner: OTHER, pools: [POOL2] };
  const r = await runBackfill({ targets: [t2], store, rpc: chain.rpc, loadPoolMeta: () => new Promise(() => {}), now: later + 99 * 60_000, opts: { lockMs: 0, requestTimeoutMs: 50 } });
  assert.ok(Date.now() - t0 < 2000); assert.deepEqual(r.errors, { noPoolMeta: 1 });
  // an error that carries the RPC URL is logged without it
  const leaky = { signatures: async () => { throw new Error("bad gateway at https://rpc.example/?api-key=SECRET"); }, transactions: async () => [] };
  const r2 = await runBackfill({ targets: [target], store: memStore(), rpc: leaky, loadPoolMeta: async () => META, now: NOW, opts: { lockMs: 0 } });
  assert.ok(!JSON.stringify(r2).includes("SECRET") && !JSON.stringify(r2).includes("rpc.example"));
  // RPC client: an error entry in a batch is undefined (retry), a null result is null (miss); the one-by-one fallback
  // doesn't start past the deadline
  const mixed = makeRpc("https://x.example", { fetchFn: async (_u, init) => { const b = JSON.parse(init.body); return { ok: true, json: async () => b.map((x) => (x.id === 0 ? { id: 0, error: { code: 429 } } : { id: x.id, result: null })) }; } });
  assert.deepEqual(await mixed.transactions(["a", "b"]), [undefined, null]);
  let singles = 0;
  const nob = makeRpc("https://x.example", { fetchFn: async (_u, init) => { const b = JSON.parse(init.body); if (Array.isArray(b)) return { ok: false, status: 413 }; singles++; return { ok: true, json: async () => ({ result: {} }) }; } });
  assert.deepEqual(await nob.transactions(["a", "b"], { deadline: Date.now() - 1 }), [undefined, undefined]); assert.equal(singles, 0);
});

test("hosted: a creator-fee claim the owner cranks into the keeper wallet isn't a deposit", () => {
  const t = tx({ signers: [OWNER], cf: true, bal: { [KEEPER]: [0, 0.4] } });
  const l = ledger(recs([t], KEEPER, OWNER), { pools: [POOL], meta, hosted: true });
  assert.equal(l.deposited.valueSol, 0); assert.equal(l.otherInflow.sol, 0.4);
});

test("traction post: deposits by users never fall back to the project's own numbers", () => {
  const st = { solDeposited: { value: 20, n: 1, note: null, byScope: { users: { value: null }, project: { value: 20 } } }, solReturned: { value: 1, n: 1, note: null, byScope: { users: { value: null }, project: { value: 1 } } } };
  const t = drafts({ stats: st, window: { days: 7 } }).find((d) => d.set === "traction");
  assert.ok(!t || !/Deposited by users/.test(t.text));
  st.solDeposited.byScope.users.value = 5; st.solReturned.byScope.users.value = 2;
  const t2 = drafts({ stats: st, window: { days: 7 } }).find((d) => d.set === "traction");
  assert.match(t2.text, /Deposited by users, all time \(valued when it went in\): 5 SOL; returned to them: 2 SOL/);
});

// ---------- the stats read it ----------

test("stats: chain deposits come first, the Truth Card fills in, unfinished scans don't count; returned and net; tripod says SOL deposited", () => {
  const U1 = key(60), U2 = key(61), HK = key(62), HO = key(63), P1 = key(64), P2 = key(65), DEV = PROJECT.wallets[0];
  const truth = (o) => ({ valueSol: 10, holdSol: 10, outSol: 0, networkFeesSol: 0, feesSol: 0.5, putInSol: 0, creatorFeesSol: 0, days: 3, since: NOW - 3 * DAY, compounds: 0, compoundedSol: 0, ...o });
  const r = (pool, owner, t = {}) => ({ pool, owner, at: NOW - 5 * 60_000, armor: { truth: truth(t) } });
  const reports = [r(PROJECT.mainPool, DEV), r(P1, U1, { depositedSol: 99, creatorFeesSol: 1 }), r(P2, HK), r(P1, U2, { depositedSol: 4.5, creatorFeesSol: 0.5, baseSol: 3, putInSol: 0.5 })];
  const coins = [{ pool: PROJECT.mainPool, owner: DEV }, { pool: P1, owner: U1 }, { pool: P1, owner: U2 }];
  const hosted = [{ pool: P2, keeper: HK, owner: HO }];
  const e = (dep, ret, o = {}) => ({ complete: true, method: "selfRun", deposited: { sol: dep, coin: 0, valueSol: dep }, returned: { sol: ret, coin: 0, valueSol: ret }, ...o });
  const deposits = {
    [`${PROJECT.mainPool}:${DEV}`]: e(20, 1),
    [`${P1}:${U1}`]: e(6, 2), // chain beats the card's 99
    [`${P2}:${HK}`]: { ...e(3, 0, { method: "hosted" }), complete: false }, // still scanning: not counted
  };
  const s = computeProjectStats({ reports, coins, hosted, now: NOW, onchain: () => ({ ok: true }), deposits });
  const d = s.stats.solDeposited;
  assert.equal(d.value, 30); assert.equal(d.n, 3); assert.equal(d.of, 4); assert.equal(d.fromChain, 2); assert.equal(d.fromCard, 1);
  assert.equal(d.byScope.users.value, 10); assert.equal(d.byScope.project.value, 20);
  assert.match(d.note, /1 still being read from the chain/); assert.match(d.note, /1 from the keeper's Truth Card/);
  assert.equal(d.solOnly, 29.5); // 20 + 6 + (3 + 0.5)
  assert.equal(s.stats.solReturned.value, 3); assert.equal(s.stats.solReturned.n, 2); assert.equal(s.stats.solReturned.byScope.users.value, 2);
  assert.equal(s.stats.netDeposited.value, 23); assert.equal(s.stats.netDeposited.byScope.users.value, 4);
  assert.ok(!s.notComputable.some((x) => x.id === "solDeposited" || x.id === "solReturned"));
  for (const w of [U1, U2, HK, HO, DEV]) assert.ok(!JSON.stringify(s).includes(w));
  // tripod: deposits known for 3 of the 4 keepers in it → the value at today's price, labelled, plus the partial line
  let t = drafts(JSON.parse(JSON.stringify(s)))[0];
  // one of the known three is a Truth Card (it can miss deposits from before it started): no "deposited" line at all
  assert.match(t.text, /Value put in: 40 SOL \(at today's price\)/); assert.ok(!/Deposited/i.test(t.text));
  // the hosted scan finishes, but U2 is still only known from its Truth Card: still the value at today's price
  deposits[`${P2}:${HK}`].complete = true;
  const s2 = JSON.parse(JSON.stringify(computeProjectStats({ reports, coins, hosted, now: NOW, onchain: () => ({ ok: true }), deposits })));
  t = drafts(s2)[0];
  assert.match(t.text, /Value put in: 40 SOL \(at today's price\)/); assert.ok(!/Deposited/i.test(t.text));
  assert.equal(s2.stats.solDeposited.inWindow.fromChain, 3);
  // every tripod keeper read from the chain, all SOL → "SOL deposited" replaces the value at today's price
  deposits[`${P1}:${U2}`] = e(5, 0);
  const s3 = JSON.parse(JSON.stringify(computeProjectStats({ reports, coins, hosted, now: NOW, onchain: () => ({ ok: true }), deposits })));
  t = drafts(s3)[0];
  assert.match(t.text, /\nSOL deposited: 34 SOL\n/); assert.ok(!/today's price/.test(t.text));
  assert.deepEqual(t.stats, ["solDeposited", "feesSol", "vsHoldSol"]);
  // some of it went in as coin: not called SOL; an unpriced coin deposit or a skipped transaction: not used at all
  deposits[`${P1}:${U2}`] = { ...e(5, 0), deposited: { sol: 2, coin: 3000, valueSol: 5 } };
  t = drafts(JSON.parse(JSON.stringify(computeProjectStats({ reports, coins, hosted, now: NOW, onchain: () => ({ ok: true }), deposits }))))[0];
  assert.match(t.text, /\nDeposited: 34 SOL \(coin valued at the price it went in\)\n/);
  for (const bad of [{ priceMissing: 1 }, { skipped: 2 }]) {
    deposits[`${P1}:${U2}`] = { ...e(5, 0), ...bad };
    t = drafts(JSON.parse(JSON.stringify(computeProjectStats({ reports, coins, hosted, now: NOW, onchain: () => ({ ok: true }), deposits }))))[0];
    assert.match(t.text, /Value put in: 40 SOL \(at today's price\)/);
  }
  deposits[`${P1}:${U2}`] = e(5, 0);
  assert.equal(t.text.split("\n").pop(), CA); assert.ok(t.text.length <= 600); assert.ok(!/\$MORPH/i.test(t.text));
  // a users' deposit sum carried by one keeper is flagged (first run: 6 of 10), and not once it isn't (6 of 13)
  assert.ok(s.flags.some((f) => f.stat === "solDeposited")); assert.ok(!s2.flags.some((f) => f.stat === "solDeposited"));
});

test("stats: malformed backfill entries are ignored, never thrown", () => {
  const U1 = key(70), P1 = key(71);
  const reports = [{ pool: P1, owner: U1, at: NOW - 60_000, armor: { truth: { valueSol: 1, holdSol: 1 } } }];
  for (const bad of [{ [`${P1}:${U1}`]: null }, { [`${P1}:${U1}`]: { complete: true, deposited: { valueSol: "x" } } }, { [`${P1}:${U1}`]: { complete: true, error: "notSolPair", deposited: { valueSol: 1 } } }, "nope", []]) {
    const s = computeProjectStats({ reports, coins: [{ pool: P1, owner: U1 }], now: NOW, onchain: () => ({ ok: true }), deposits: bad });
    assert.equal(s.stats.solDeposited.value, null); assert.equal(s.stats.solReturned.value, null);
  }
});
