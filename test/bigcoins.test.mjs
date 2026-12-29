// Big coins (Phase 20): the calm setting (netlify/lib/calmwall.mjs), pool choice and replay (netlify/lib/bigcoins.mjs), the
// scheduled job, what the owner signs, and the real keeper program running on it. node --test test/bigcoins.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { withCalm, calmBins, guardianHasCalm } from "../netlify/lib/calmwall.mjs";
import { normalizeGenome } from "../netlify/lib/genome.mjs";
import { cleanHostedOptions, hostedMessage, hostedSettingsSummary } from "../netlify/lib/hosted.mjs";
import { hostedKeeperSettings } from "../guardian-src/hosted.mjs";
import * as B from "../netlify/lib/bigcoins.mjs";
import { SOL } from "../netlify/lib/seeit.mjs";
import { run, tick } from "../netlify/functions/bigcoins-tick.mjs";
import { list } from "../netlify/functions/bigcoins.mjs";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initialGenome } from "../keeper-src/swarm.mjs";
import { runKeeper } from "./keeper-mock.mjs";

const pk = () => Keypair.generate().publicKey.toBase58(), DAY = 86400, T0 = 1_790_000_000 - (1_790_000_000 % DAY);
/** Hourly candles around `mid(i)` with a day's high / low about `day` apart. */
const hours = (n, mid, day = 0.04, v = 100) => Array.from({ length: n }, (_, i) => { const s = Math.exp((day / 2) * Math.sin((i / 24) * 2 * Math.PI)), p = mid(i) * s, q = mid(i + 1) * Math.exp((day / 2) * Math.sin(((i + 1) / 24) * 2 * Math.PI)); return { t: T0 + i * 3600, o: p, c: q, h: Math.max(p, q), l: Math.min(p, q), v }; });
const prof = (tvl) => { const g = Array.from({ length: 141 }, (_, i) => Math.exp(-(((i - 70) / 25) ** 2) / 2)), s = g.reduce((a, b) => a + b); return g.map((x) => (x / s) * tvl); };
const facts = (o = {}) => ({ pool: "P", binStep: 20, baseFeePct: 0.2, lpFrac: 0.9, tvlSol: 2000, extProfile: prof(2000), ...o });
const row = (mint, o = {}) => ({ address: pk(), token_x: { address: mint, symbol: "X", price: 90 }, token_y: { address: SOL, price: 60 }, pool_config: { bin_step: 20, base_fee_pct: 0.2 }, tvl: 100_000, volume: { "24h": 50_000 }, ...o });

test("calm: only a whole depth of 30 to 120 bins; anything else leaves the settings alone", () => {
  for (const v of [30, 77, 120]) assert.equal(calmBins(v), v);
  for (const v of [null, undefined, 0, 29, 121, 50.5, "60", NaN, true, {}]) { assert.equal(calmBins(v), null, String(v)); const s = { a: 1 }; assert.equal(withCalm(s, v), s); }
});
test("calm: every depth gives bands the keeper takes as they are, that deep, mostly at the bottom", () => {
  for (let n = 30; n <= 120; n++) {
    const s = withCalm({ policy: { genes: { x: 1 } }, armor: { telegram: 1 } }, n), { genome, problems } = normalizeGenome(s.genome);
    assert.deepEqual(problems, [], String(n)); assert.equal(genome.widths.scalper + genome.widths.flank + genome.widths.backstop, n); assert.equal(genome.weights.backstop, 0.75);
    assert.equal(s.minWidthBins, 2 * n + 1); assert.equal(s.maxReMorphsPerDay, 1); assert.equal(s.policy.solBelow, true); assert.equal(s.policy.reoffer, true); assert.deepEqual(s.policy.genes, { pumpWidth: 1 }); assert.equal(s.calmWall, true); assert.equal(s.policy.allowExit, false);
    assert.equal(s.armor.rangeRescue, false); assert.equal(s.armor.telegram, 1);
  }
});
test("what the owner signs: the depth is in the text, and it never comes without the wall", () => {
  const { options, error } = cleanHostedOptions({ mix: "sol", solBelow: true, calm: 90 }); assert.equal(error, null); assert.equal(options.calm, 90);
  const at = 1, owner = pk(), pool = pk(), text = hostedMessage("enroll", { owner, pool, at, ...options });
  assert.match(text, /Calm setting: on \(the wall is 90 bins deep and moves at most once a day\)\n/);
  assert.doesNotMatch(hostedMessage("enroll", { owner, pool, at, mix: "sol", solBelow: true }), /Calm/);
  for (const b of [{ calm: 90 }, { calm: 500, solBelow: true }, { calm: "90", solBelow: true }, { calm: 90, solBelow: true, mix: "token" }, { calm: 90, solBelow: true, volShape: true }, { calm: 90, solBelow: true, router: true }]) assert.ok(cleanHostedOptions(b).error, JSON.stringify(b));
  assert.deepEqual(cleanHostedOptions({ calm: 90, solBelow: false }), { options: { solBelow: false }, error: null }, "turning the wall off drops calm");
  assert.equal(hostedSettingsSummary({ solBelow: true, calm: 90 }).calm, 90); assert.equal(hostedSettingsSummary({ solBelow: false, calm: 90 }).calm, undefined);
  assert.equal(guardianHasCalm("1.6.0"), false); assert.equal(guardianHasCalm("1.7.0"), true); assert.equal(guardianHasCalm(undefined), false);
});
test("Morph Guardian: calm only with the wall on; without it the settings are what they always were", () => {
  const rec = { pool: pk(), coin: pk(), keeper: pk(), owner: pk(), subOrgId: "x", settings: { mix: "sol", solBelow: true } }, opt = { site: "s", dir: "/d" }, make = (settings) => hostedKeeperSettings({ ...rec, settings }, opt);
  const plain = make({ mix: "sol", solBelow: true }), calm = make({ mix: "sol", solBelow: true, calm: 90 });
  assert.equal(plain.minWidthBins, undefined); assert.equal(calm.minWidthBins, 181); assert.deepEqual(calm.hosted, plain.hosted); assert.equal(calm.pool, plain.pool); assert.equal(calm.walletSolReserve, plain.walletSolReserve);
  assert.deepEqual(make({ mix: "sol", solBelow: false, calm: 90 }), make({ mix: "sol", solBelow: false })); assert.deepEqual(make({ mix: "sol", solBelow: true, calm: 9000 }), plain);
});

test("the depth: three daily swings, 30 to 120 bins, and no pool whose steps can't hold two", () => {
  assert.ok(Math.abs(B.swing(hours(24 * 14, () => 100)) - 0.04) < 0.006); assert.equal(B.swing(hours(24 * 3, () => 100)), null);
  assert.equal(B.depthFor(0.04, 20), 60); assert.equal(B.depthFor(0.04, 80), 30); assert.equal(B.depthFor(0.05, 10), 120); assert.equal(B.depthFor(0.04, 4), null); assert.equal(B.depthFor(null, 20), null);
});
test("the pool: deepest one that fits, with money and trading in it, for exactly this coin", () => {
  const m = B.BIG[0].mint, fine = row(m, { tvl: 900_000, pool_config: { bin_step: 2, base_fee_pct: 0.03 } }), good = row(m), small = row(m, { tvl: 500 }), dead = row(m, { tvl: 5e6, volume: { "24h": 0 } }), other = row(pk(), { tvl: 9e6 }), rows = [small, other, good, dead, fine];
  assert.equal(B.pricePool(rows, m), fine); assert.equal(B.pickPool(rows, m, 0.04), good); assert.equal(B.pickPool([fine], m, 0.04), null); assert.equal(B.pickPool(null, m, 0.04), null);
  assert.equal(new Set(B.BIG.map((c) => c.mint)).size, B.BIG.length);
});
test("the replay: a flat price earns only fees, a crash loses less than the coin, a climb never sells below cost", () => {
  const flat = B.replayWall(hours(24 * 21, () => 100), { bins: 60, pool: facts() }); assert.ok(flat.pct > 0 && flat.feePct > 0 && flat.moves === 0, JSON.stringify(flat));
  assert.ok(Math.abs(B.replayWall(hours(24 * 21, () => 100, 0.04, 0), { bins: 60, pool: facts() }).pct) < 0.1);
  const crash = B.replayWall(hours(24 * 21, (i) => 100 * 0.999 ** i, 0.01, 0), { bins: 60, pool: facts() }), coin = (0.999 ** 504 - 1) * 100; assert.ok(crash.pct < -20 && crash.pct > coin, `${crash.pct} vs ${coin}`);
  const up = B.replayWall(hours(24 * 21, (i) => 100 * 1.001 ** i, 0.01, 0), { bins: 60, pool: facts() }); assert.ok(up.pct > -0.5 && up.moves >= 3 && up.moves <= 21, JSON.stringify(up));
  assert.ok(B.replayWall(hours(24 * 21, () => 100), { bins: 60, pool: facts(), others: 2 }).feePct < flat.feePct);
});

const mem = () => { const m = new Map(); return { get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : null), setJSON: async (k, v) => void m.set(k, structuredClone(v)) }; };
test("the job: one coin a turn, every coin in turn, and a stuck one doesn't hold up the rest", async () => {
  const store = mem(), now = Date.now(), seen = [], cs = hours(24 * 28, () => 100);
  const rows = async (m) => { seen.push(m); if (m === B.BIG[1].mint) throw new Error("down"); return [row(m)]; }, load = async ({ pool }) => ({ facts: facts({ pool }), candles: cs, failedRequests: 0 });
  for (let i = 0; i < B.BIG.length; i++) await tick({ store, rows, load, no: async () => false, now: now + i }).catch(() => null);
  assert.deepEqual(seen, B.BIG.map((c) => c.mint));
  const { coins } = list(await store.get("cards"), now + 100); assert.equal(coins.length, B.BIG.length); assert.equal(coins[1].pool, undefined);
  assert.equal(coins[0].bins, 60); assert.ok(["ahead", "level", "behind"].includes(coins[0].replay.call)); assert.equal(coins[0].tried, undefined);
  assert.equal(list(await store.get("cards"), now + 25 * 3600e3).coins[0].pool, undefined, "a card a day old isn't shown"); assert.equal(list(null).coins.length, B.BIG.length);
  await tick({ store, rows: async () => [], load, now: now + 200 }); assert.equal((await store.get("cards"))[B.BIG[0].id].pool, null);
  await assert.rejects(tick({ store, rows: async (m) => [row(m)], load: async () => ({ facts: facts(), candles: cs, failedRequests: 1 }), now: now + 300 }));
});

// The keeper program itself, told it is a hosted one (the mock has no Turnkey): only that one check is changed, so its first deposit runs.
const src = fileURLToPath(new URL("../keeper-src/", import.meta.url)), dir = mkdtempSync(join(tmpdir(), "morph-big-")), entry = join(dir, "entry.mjs"); process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const code = readFileSync(join(src, "entry.mjs"), "utf8"), check = "!s && key.hosted &&"; assert.equal(code.split(check).length, 2);
symlinkSync(join(src, "../node_modules"), join(dir, "node_modules"));
writeFileSync(entry, code.replace(check, "!s &&").replace(/(from\s+|import\()"(\.\.?\/[^"]+)"/g, (_, a, f) => `${a}${JSON.stringify(join(src, f))}`));
test("the real keeper: a first deposit opens the whole calm wall, SOL only, and then leaves it alone", async () => {
  const calm = withCalm({ mix: "sol", coinCap: 0 }, 90), r = await runKeeper({ sol: 3, active: 200, ms: 12000, entry, settings: calm });
  assert.equal(r.build.length, 1, r.log.slice(-2500)); assert.equal(r.rebalance.length, 0, "one open, no re-morph");
  const legs = r.build[0].legs.filter((l) => l.amountY > 0), all = legs.reduce((t, l) => t + l.amountY, 0), deep = legs.filter((l) => l.toOffset <= -60).reduce((t, l) => t + l.amountY, 0);
  assert.equal(Math.min(...legs.map((l) => l.fromOffset)), -90); assert.ok(r.build[0].legs.every((l) => !(l.amountX > 0) && l.toOffset <= 0)); assert.ok(all > 2.3 && Math.abs(deep / all - 0.75) < 0.03, `${all} ${deep / all}`);
  const usual = await runKeeper({ sol: 3, active: 200, ms: 4000, entry, settings: { mix: "sol", swarm: { enabled: true } } }); assert.equal(Math.min(...usual.build[0].legs.map((l) => l.fromOffset)), -34, "every other keeper starts as before");
});
test("the real keeper: a wall the price left below follows it up once", async () => {
  const r = await runKeeper({ sol: 0.4, positions: [{ lo: 20, hi: 60, x: 0, y: 3 }], active: 100, ms: 20000, settings: withCalm({ mix: "sol", coinCap: 0 }, 90) });
  assert.equal(r.rebalance.length, 1, r.log.slice(-2500)); const b = r.rebalance[0]; assert.ok(Math.min(...b.legs.map((l) => l.fromOffset)) <= -90); assert.ok(b.legs.every((l) => l.toOffset <= 0));
});
test("the real keeper: price inside the calm wall, or a little above it: idle SOL and price never move it", async () => {
  const day = Date.now() - 26 * 3600e3, set = (calm) => ({ ...withCalm({ mix: "sol", coinCap: 0, walletSolReserve: 0.05, sweepMinSol: 0.02 }, 90), ...(calm ? {} : { calmWall: false }), remorph: { minMinutes: 0, maxPerDay: 1, payback: 0 } });
  const go = (active, calm) => runKeeper({ sol: 0.6, positions: [{ lo: 10, hi: 99, x: 0, y: 3 }], active, ms: 6000, settings: set(calm), state: { swarm: { ...initialGenome(), widths: { scalper: 30, flank: 30, backstop: 30 }, weights: { scalper: 0.1, flank: 0.15, backstop: 0.75 } }, lastRemorphAt: day, sbWall: { bin: 100, price: 0.001, at: day }, solBelow: { coin: 0, cost: 0, snap: { sol: 3, coin: 0, ledger: 0 } }, remorph: { lastAt: day, anchor: { bin: 100 }, times: [] } } });
  const [inside, plain, above] = await Promise.all([go(60, true), go(60, false), go(103, true)]);
  assert.equal(inside.rebalance.length, 0, inside.log.slice(-1500)); assert.ok(plain.rebalance.length >= 1, "the same without calm does move: " + plain.log.slice(-1500));
  assert.ok(above.rebalance.every((b) => b.addSol > 0), "only to add idle SOL once price is above the wall");
});
test("right after a deploy the job fills several cards in one go, then does one a turn", async () => {
  const store = mem(); let n = 0; const one = async () => { const all = (await store.get("cards")) || {}, c = B.BIG.find((x) => !all[x.id]) || B.BIG[0]; n++; await store.setJSON("cards", { ...all, [c.id]: { tried: 1 } }); if (n === 2) throw new Error("x"); };
  await run({ store, one }); assert.equal(n, B.BIG.length); await run({ store, one }); assert.equal(n, B.BIG.length + 1);
});
test("a pool that lists SOL first is never picked, and the keeper puts nothing into one", async () => {
  const m = B.BIG[3].mint, r0 = row(m), first = { ...r0, address: pk(), token_x: r0.token_y, token_y: r0.token_x, tvl: 9e6 };
  assert.equal(B.pickPool([first], m, 0.04), null); assert.equal(B.pricePool([first, r0], m), r0);
  for (const settings of [withCalm({ mix: "sol", coinCap: 0 }, 90), { mix: "sol", swarm: { enabled: true } }]) {
    const r = await runKeeper({ sol: 3, token: 5, active: 200, ms: 5000, entry, settings, solFirst: true });
    assert.equal(r.build.length + r.rebalance.length + r.sent.length, 0); assert.match(r.log, /lists SOL first/);
  }
});
