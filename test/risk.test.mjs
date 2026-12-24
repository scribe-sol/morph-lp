// node --test test/risk.test.mjs — the Pool Risk Score (Roadmap 2, phase 6): its four parts, the bands (never "safe"),
// missing data counted as half, the readers with mocked Jupiter / Meteora / DexScreener / Rug Radar / Blobs, the time
// budget, and that no wallet address comes back. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { RISK_CAPS, bandOf, checksPart, liquidityPart, organicPart, toxicPart, instinctFrom, radarSummary, riskScore, readRisk, plainSol, FORMULA, DISCLAIMER, jupSearchUrl } from "../netlify/lib/risk.mjs";
import { verifiedReportsOn, riskFrom } from "../netlify/functions/risk.mjs";
import { SOL, METEORA_API, DEX_API } from "../netlify/lib/discover.mjs";

const key = () => Keypair.generate().publicKey.toBase58();
const NOW = Date.UTC(2026, 11, 17, 12);
const POOL = key(), COIN = key(), OTHER = key(), DEVW = key(), W2 = key(), K1 = key(), K2 = key(), STRANGER = key();

test("caps add up to 100; bands go up with the score and never say safe", () => {
  assert.equal(Object.values(RISK_CAPS).reduce((a, b) => a + b, 0), 100);
  assert.deepEqual([0, 24, 25, 49, 50, 74, 75, 100].map((s) => bandOf(s).id), ["fewer", "fewer", "some", "some", "high", "high", "veryhigh", "veryhigh"]);
  for (const s of [0, 30, 60, 90]) assert.ok(!/safe/i.test(bandOf(s).label));
  assert.match(DISCLAIMER, /never a promise/);
  assert.ok(FORMULA.some((l) => /Higher = riskier/.test(l)));
});

test("coin checks: failed count whole, unknown count half, none read = half the cap", () => {
  const ck = (status, label = "x") => ({ id: label, label, status });
  const all = checksPart(Array.from({ length: 14 }, () => ck("pass")));
  assert.deepEqual([all.points, all.known], [0, true]);
  assert.match(all.detail, /All 14 coin checks passed/);
  const mixed = checksPart([ck("fail", "Nobody can print more"), ck("unknown"), ...Array.from({ length: 6 }, () => ck("pass"))]);
  assert.equal(mixed.points, (40 * 1.5) / 8);
  assert.match(mixed.detail, /1 of 8 coin checks failed, 1 couldn't be read/);
  assert.match(mixed.detail, /Failed: Nobody can print more/);
  assert.deepEqual([checksPart(null).points, checksPart(null).known], [20, false]);
});

test("who holds the liquidity: concentration, the launcher, locks, drains; a tiny pool is the full 25", () => {
  const base = { totalSol: 50, wallets: 4, topSharePct: 85, topIsDev: true, lockedPct: 0, drains: 1 };
  const p = liquidityPart(base);
  assert.equal(p.points, 25); // 12 + 3 + 4 + 6
  assert.match(p.detail, /the wallet that launched the coin holds 85%/);
  assert.match(p.detail, /none of it is locked/);
  const calm = liquidityPart({ totalSol: 50, wallets: 30, topSharePct: 20, topIsDev: false, lockedPct: 80, drains: 0 });
  assert.equal(calm.points, 0);
  assert.equal(liquidityPart({ ...base, totalSol: 0.4 }).points, 25);
  assert.match(liquidityPart({ ...base, totalSol: 0.00000797 }).detail, /0\.00000797 SOL/); // plain decimals
  assert.equal(liquidityPart({ totalSol: 50, wallets: 3, topSharePct: 60, lockedPct: 30, drains: 0 }).points, 8); // 6 + 2
  assert.deepEqual([liquidityPart(null).points, liquidityPart(null).known], [12.5, false]);
});

test("real trading and toxic flow", () => {
  assert.equal(organicPart(100).points, 0);
  assert.equal(organicPart(40).points, 9);
  assert.equal(organicPart(null).points, 7.5);
  assert.equal(organicPart(-5).points, 15); // clamped
  assert.equal(toxicPart(null).points, 10);
  assert.match(toxicPart(null).detail, /No Morph keeper measures this pool/);
  assert.equal(toxicPart({ fees: 0.0001, loss: 1, keepers: 1 }).known, false); // too few fees to mean anything
  assert.equal(toxicPart({ fees: 1, loss: 0.75, keepers: 2 }).points, 10);
  assert.equal(toxicPart({ fees: 1, loss: 9, keepers: 1 }).points, 20);
  assert.equal(toxicPart({ fees: 1, loss: -2, keepers: 1 }).points, 0);
  assert.deepEqual(instinctFrom([{ instinct: { feesTotal: 1, lossTotal: 0.5 } }, { instinct: { feesTotal: "2", lossTotal: 1 } }, { instinct: {} }, null]), { fees: 3, loss: 1.5, keepers: 2 });
  assert.equal(instinctFrom([]), null);
  for (const v of [0.00000797, 1.8e-7, 0.5, 12.345]) assert.ok(!/e/i.test(plainSol(v)), plainSol(v));
});

test("the score: parts always listed in plain words, missing data never makes a pool look better", () => {
  const none = riskScore({});
  assert.equal(none.score, 50);
  assert.equal(none.unknownParts, 4);
  assert.deepEqual(none.parts.map((p) => p.label), ["Coin checks", "Who holds the liquidity", "Real trading", "Toxic flow (Instinct)"]);
  for (const p of none.parts) assert.ok(typeof p.detail === "string" && p.detail.length > 10 && p.max > 0);
  const good = riskScore({ checks: Array.from({ length: 14 }, () => ({ status: "pass" })), radar: { totalSol: 100, wallets: 40, topSharePct: 10, lockedPct: 90, drains: 0 }, organicScore: 100, instinct: { fees: 2, loss: 0, keepers: 3 } });
  assert.deepEqual([good.score, good.band.id, good.unknownParts], [0, "fewer", 0]);
  assert.ok(good.score < none.score);
  const bad = riskScore({ checks: Array.from({ length: 14 }, () => ({ status: "fail" })), radar: { totalSol: 0.1 }, organicScore: 0, instinct: { fees: 1, loss: 5, keepers: 1 } });
  assert.deepEqual([bad.score, bad.band.id], [100, "veryhigh"]);
});

test("Rug Radar summary keeps numbers only: no wallet or position address", () => {
  const raw = { pool: POOL, coin: COIN, dev: DEVW, totalSol: 12, wallets: 2, positions: 3, lockedPct: 10,
    top: [{ owner: DEVW, sharePct: 70, dev: true }, { owner: W2, sharePct: 30 }], drains: [{ owner: W2, fromSol: 5, toSol: 1 }],
    flags: [`held by ${"x".repeat(300)}`], notes: ["n"], mintAuthority: true, freezeAuthority: false, watchingSince: "2026-12-01" };
  const s = radarSummary(raw);
  assert.deepEqual([s.totalSol, s.topSharePct, s.topIsDev, s.drains, s.mintAuthority], [12, 70, true, 1, true]);
  assert.ok(s.flags[0].length <= 200);
  const j = JSON.stringify(s);
  for (const w of [DEVW, W2]) assert.ok(!j.includes(w));
  assert.equal(radarSummary({ error: "x" }), null);
});

// ---- the readers, with a mocked world ----
const jupToken = (id, o = {}) => ({ id, symbol: "GOOD", name: "Good", mcap: 2_000_000, usdPrice: 0.002, liquidity: 300_000, holderCount: 5000, organicScore: 80,
  audit: { isSus: false, mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 20 },
  stats1h: { buyOrganicVolume: 20_000, sellOrganicVolume: 15_000, priceChange: 3, numNetBuyers: 20 }, stats24h: { priceChange: 5 },
  firstPool: { createdAt: new Date(NOW - 20 * 86_400_000).toISOString() }, ...o });
const meteoraPool = (address, coin) => ({ address, name: "GOOD-SOL", token_x: { address: coin, symbol: "GOOD", name: "Good", decimals: 6, market_cap: 2_000_000 }, token_y: { address: SOL, symbol: "SOL", price: 200 },
  tvl: 80_000, volume: { "24h": 1_000_000 }, fees: { "24h": 9_000 }, protocol_fees: { "24h": 300 }, pool_config: { bin_step: 100, base_fee_pct: 1 }, created_at: Math.floor((NOW - 20 * 86_400_000) / 1000), reserve_x: key(), reserve_y: key() });
function world({ listed = true, jup = true, slow = 0 } = {}) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    if (slow) await new Promise((r) => setTimeout(r, slow));
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (url.startsWith(jupSearchUrl(""))) return ok(jup ? [jupToken(url.split("query=")[1])] : []);
    if (url.startsWith(`${METEORA_API}/pools`)) {
      const f = decodeURIComponent(url);
      const m = /\[([^\]]+)\]/.exec(f)?.[1];
      return ok({ data: listed && m === COIN && f.includes(`token_x=[`) ? [meteoraPool(POOL, COIN)] : [] });
    }
    if (url.startsWith(DEX_API)) return ok([]);
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetchFn, calls };
}
const RADAR = { pool: POOL, coin: COIN, dev: DEVW, totalSol: 40, wallets: 12, positions: 14, lockedPct: 0, top: [{ owner: DEVW, sharePct: 55, dev: true }], drains: [], flags: [], notes: [] };

test("readRisk: Rug Radar's coin wins over the query; every part known; no wallet in the answer", async () => {
  const w = world();
  const r = await readRisk({ pool: POOL, mint: OTHER, fetchFn: w.fetchFn, readRadar: async () => RADAR, readInstinct: async () => [{ instinct: { feesTotal: 1, lossTotal: 0.3 } }], now: NOW });
  assert.equal(r.mint, COIN);
  assert.ok(w.calls.some((u) => u.includes(`query=${COIN}`)));
  assert.equal(r.unknownParts, 0);
  assert.equal(r.organicScore, 80);
  assert.ok(r.checks.length >= 12);
  assert.ok(r.score >= 0 && r.score <= 100);
  assert.equal(r.higherIsRiskier, true);
  assert.deepEqual(r.instinct, { keepers: 1, feesSol: 1, lossSol: 0.3 });
  const j = JSON.stringify(r);
  for (const x of [DEVW, W2]) assert.ok(!j.includes(x));
  assert.ok(!/safe/i.test(r.band.label));
});

test("readRisk: without Rug Radar, a coin from the link counts only if Meteora lists this pool for it", async () => {
  const listed = await readRisk({ pool: POOL, mint: COIN, fetchFn: world().fetchFn, readRadar: async () => { throw new Error("down"); }, readInstinct: async () => [], now: NOW });
  assert.equal(listed.mint, COIN);
  assert.equal(listed.parts[0].known, true);
  assert.equal(listed.parts[1].known, false);
  const wrong = await readRisk({ pool: POOL, mint: OTHER, fetchFn: world().fetchFn, readRadar: async () => null, readInstinct: async () => [], now: NOW });
  assert.equal(wrong.mint, null);
  assert.equal(wrong.parts[0].known, false);
  assert.equal(wrong.parts[0].points, 20);
  assert.ok(wrong.notes.some((n) => /Couldn't confirm which coin/.test(n)));
  const none = await readRisk({ pool: POOL, fetchFn: world().fetchFn, readRadar: async () => null, readInstinct: async () => null, now: NOW });
  assert.equal(none.score, 50);
  await assert.rejects(readRisk({ pool: "nope" }), /invalid pool/);
});

test("readRisk: a stuck Rug Radar or slow APIs can't hold it past its budget", async () => {
  const t0 = Date.now();
  const r = await readRisk({ pool: POOL, fetchFn: world({ slow: 5_000 }).fetchFn, readRadar: () => new Promise(() => {}), readInstinct: () => new Promise(() => {}), now: NOW, budgetMs: 1200, radarMs: 300 });
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  assert.equal(r.score, 50);
  const t1 = Date.now();
  const s = await readRisk({ pool: POOL, mint: COIN, fetchFn: world({ slow: 5_000 }).fetchFn, readRadar: async () => RADAR, readInstinct: async () => [], now: NOW, budgetMs: 2500, radarMs: 300 });
  assert.ok(Date.now() - t1 < 3000, `took ${Date.now() - t1} ms`);
  assert.equal(s.parts[1].known, true);
});

// ---- the function's store wiring ----
function mem(init = {}) {
  const m = new Map(Object.entries(init));
  return { async list(o = {}) { return { blobs: [...m.keys()].filter((k) => !o.prefix || k.startsWith(o.prefix)).map((key) => ({ key })) }; },
    async get(k) { return m.has(k) ? m.get(k) : null; }, async setJSON(k, v) { m.set(k, v); } };
}

test("toxic flow reads only reports Morph can vouch for (a registered coin or a hosted keeper) on that pool", async () => {
  const rep = (owner, f) => ({ pool: POOL, owner, at: NOW, instinct: { feesTotal: f, lossTotal: f / 2 } });
  const stores = {
    swarm: mem({ [`${POOL}:${K1}`]: rep(K1, 1), [`${POOL}:${K2}`]: rep(K2, 2), [`${POOL}:${STRANGER}`]: rep(STRANGER, 100), [`${OTHER}:${K1}`]: rep(K1, 50) }),
    coins: mem({ [`${POOL}:${K1}`]: { pool: POOL, owner: K1 } }),
    hosted: mem({ [`${W2}:${POOL}`]: { owner: W2, pool: POOL, keeper: K2 } }),
    "verified-positions": mem({ v1: { v: 1, entries: { [`${POOL}:${K1}`]: { okFp: "a" }, [`${POOL}:${K2}`]: { okFp: "b" }, [`${POOL}:${STRANGER}`]: { okFp: "c" } } } }),
  };
  const got = await verifiedReportsOn(POOL, ({ name }) => stores[name]);
  assert.deepEqual(got.map((r) => r.owner).sort(), [K1, K2].sort());
  assert.deepEqual(instinctFrom(got), { fees: 3, loss: 1.5, keepers: 2 });
  // registered or hosted is not enough: the wallet must have passed the on-chain position check (registering proves nothing)
  stores["verified-positions"] = mem({ v1: { v: 1, entries: { [`${POOL}:${K1}`]: { okFp: "a" }, [`${POOL}:${K2}`]: { obs: { positions: 0 } } } } });
  assert.deepEqual((await verifiedReportsOn(POOL, ({ name }) => stores[name])).map((r) => r.owner), [K1]);
  stores["verified-positions"] = mem();
  assert.deepEqual(await verifiedReportsOn(POOL, ({ name }) => stores[name]), []);
  // the project's own keepers (its wallets, or a hosted keeper it owns) are trusted without the check
  assert.deepEqual((await verifiedReportsOn(POOL, ({ name }) => stores[name], [K1])).map((r) => r.owner), [K1]);
  assert.deepEqual((await verifiedReportsOn(POOL, ({ name }) => stores[name], [W2])).map((r) => r.owner), [K2]);
});

test("riskFrom: checks the query, reads Rug Radar from this site, returns the score", async () => {
  await assert.rejects(riskFrom(new Request("https://morph.test/api/risk?pool=x")), /pool/);
  await assert.rejects(riskFrom(new Request(`https://morph.test/api/risk?pool=${POOL}&mint=bad`)), /invalid mint/);
  const w = world();
  const seen = [];
  const fetchFn = async (url, o) => {
    if (String(url).startsWith("https://morph.test/api/radar")) { seen.push(url); return { ok: true, status: 200, json: async () => RADAR }; }
    return w.fetchFn(url, o);
  };
  const stores = { swarm: mem(), coins: mem(), hosted: mem() };
  const r = await riskFrom(new Request(`https://morph.test/api/risk?pool=${POOL}`), { fetchFn, getStore: ({ name }) => stores[name], rpcUrls: [] });
  assert.deepEqual(seen, [`https://morph.test/api/radar?pool=${POOL}`]);
  assert.equal(r.mint, COIN);
  assert.equal(r.parts.length, 4);
  assert.equal(r.parts[3].known, false); // no keeper on this pool
  assert.ok(!JSON.stringify(r).includes(DEVW));
});

test("an Evolving Lock counts as locked, and as nobody's wallet", async () => {
  const { readBonds } = await import("../netlify/functions/radar.mjs"), { LOCK_PROGRAMS, LOCK_ACCOUNT_DISC } = await import("../netlify/lib/lock.mjs"), { PublicKey } = await import("@solana/web3.js");
  const acc = (unlock, pool = POOL, program = LOCK_PROGRAMS["mainnet-beta"]) => { const d = Buffer.alloc(338); LOCK_ACCOUNT_DISC.copy(d); new PublicKey(pool).toBuffer().copy(d, 72); d.writeBigInt64LE(unlock, 248); return { owner: new PublicKey(program), data: d }; };
  const read = async (a) => (await readBonds({ getMultipleAccountsInfo: async () => [a] }, [W2], POOL)).get(W2);
  assert.deepEqual(await read(acc(1806000000n)), { evolving: true, unlockAt: 1806000000000 });
  assert.equal((await read(acc(9223372036854775807n))).unlockAt, Infinity);
  assert.equal(await read(acc(1806000000n, COIN)), undefined); // another pool's lock
  assert.equal(await read(acc(1806000000n, POOL, "11111111111111111111111111111111")), undefined); // a look-alike from another program
  const s = radarSummary({ totalSol: 5.36, wallets: 2, lockedPct: 75, top: [{ owner: W2, valueSol: 4.01, lockedSol: 4.01, sharePct: 75 }, { owner: DEVW, valueSol: 1.35, lockedSol: 0, sharePct: 25, dev: true }], drains: [] });
  assert.equal(s.topSharePct, 25); assert.match(liquidityPart(s).detail, /biggest wallet holds 25% of it, 75% of it is locked/);
});
