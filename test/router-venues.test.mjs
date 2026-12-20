// Router across venues (roadmap 3, Phase 10 "Everywhere"): keeper-src/router.mjs with the coin's Raydium CLMM and Orca
// Whirlpool pools in its list. Fixtures only, no network: reader parsing, targets and the priced plan, report-only
// without the venue keeper's hook, and Meteora-only output byte-identical to before venues existed.
// Run: node --test test/router-venues.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { routerOpts, routerTargets, routerPools, routerReport, routerLadder, routerVenuePlan, routerLive, readRouterVenues, readRouterVolumes, VENUE_COST } from "../keeper-src/router.mjs";
import { TICK_ARRAY_RENT_LAMPORTS as RAY_RENT } from "../netlify/lib/venue-raydium.mjs";
import { TICK_ARRAY_RENT_LAMPORTS as ORCA_RENT } from "../netlify/lib/venue-orca.mjs";

const SOL = "So11111111111111111111111111111111111111112";
const COIN = "Coin111111111111111111111111111111111111111";
const A = "MainPoo1111111111111111111111111111111111111", B = "BackPoo1111111111111111111111111111111111111", C = "ExtraPoo111111111111111111111111111111111111";
const R = "RaydPoo1111111111111111111111111111111111111", R2 = "RaydPoo2222222222222222222222222222222222222", W = "WhirPoo1111111111111111111111111111111111111";
const CLMM = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", AMM = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const ON = routerOpts({ router: { enabled: true } });
const NOW = 1e13;
const hook = { valueSol: () => 0, move: async () => ({ ok: true }) };

test("venue rent matches what the venue builders charge", () => {
  assert.equal(Math.round(VENUE_COST["raydium-clmm"].tickArrayRentSol * 1e9), RAY_RENT);
  assert.equal(Math.round(VENUE_COST.orca.tickArrayRentSol * 1e9), ORCA_RENT);
});

test("reader: Raydium CLMM and Orca coin/SOL pools only, bad data refused, never throws", async () => {
  const ray = { success: true, data: { data: [
    { id: R, programId: CLMM, mintA: { address: COIN }, mintB: { address: SOL }, feeRate: 0.0025, config: { tickSpacing: 60 }, tvl: 2000, day: { volume: 400, volumeFee: 1 } },
    { id: R2, programId: CLMM, mintA: { address: SOL }, mintB: { address: COIN }, tvl: 900, day: { volume: "n/a" } }, // volume not a number: no reading
    { id: "RaydAmm1111111111111111111111111111111111111", programId: AMM, mintA: { address: COIN }, mintB: { address: SOL }, tvl: 5000, day: { volume: 50 } }, // AMM: not a CLMM
    { id: "RaydFake111111111111111111111111111111111111", programId: "Fake111111111111111111111111111111111111111", mintA: { address: COIN }, mintB: { address: SOL }, tvl: 9e9, day: { volume: 9e9 } },
    { id: "bad id 0OIl", programId: CLMM, mintA: { address: COIN }, mintB: { address: SOL }, tvl: 1, day: { volume: 1 } },
    { id: "RaydUsdc111111111111111111111111111111111111", programId: CLMM, mintA: { address: COIN }, mintB: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }, tvl: 1, day: { volume: 1 } },
    null, "x",
  ] } };
  const orca = { data: [
    { address: W, tokenA: { address: SOL }, tokenB: { address: COIN }, feeRate: 3000, tickSpacing: 64, tvlUsdc: "1500", stats: { "24h": { volume: "250", fees: "0.75" } } },
    { address: "Whir<script>", tokenA: { address: SOL }, tokenB: { address: COIN }, tvlUsdc: 1, stats: { "24h": { volume: 1 } } },
    { address: "WhirOther11111111111111111111111111111111111", tokenA: { address: "Other11111111111111111111111111111111111111" }, tokenB: { address: COIN }, stats: { "24h": { volume: 1 } } },
  ] };
  const fake = async (url) => {
    if (url.startsWith("https://api-v3.raydium.io/")) return { ok: true, json: async () => ray };
    if (url.startsWith("https://api.orca.so/")) return { ok: true, json: async () => orca };
    throw new Error("unexpected " + url);
  };
  const out = await readRouterVenues({ coin: COIN, fetchFn: fake });
  assert.deepEqual(out, [
    { pool: R, role: "venue", venue: "raydium-clmm", vol24Usd: 400, tvlUsd: 2000, fees24hUsd: 1, feePct: 0.25 },
    { pool: R2, role: "venue", venue: "raydium-clmm", vol24Usd: null, tvlUsd: 900 },
    { pool: W, role: "venue", venue: "orca", vol24Usd: 250, tvlUsd: 1500, fees24hUsd: 0.75, feePct: 0.3 },
  ]);
  // venues down, junk answers, a bad coin, SOL itself: nothing, no throw
  assert.deepEqual(await readRouterVenues({ coin: COIN, fetchFn: async () => { throw new Error("down"); } }), []);
  assert.deepEqual(await readRouterVenues({ coin: COIN, fetchFn: async () => ({ ok: false, status: 500 }) }), []);
  assert.deepEqual(await readRouterVenues({ coin: COIN, fetchFn: async () => ({ ok: true, json: async () => ({ data: "nope" }) }) }), []);
  assert.deepEqual(await readRouterVenues({ coin: COIN, fetchFn: async () => ({ ok: true, json: async () => { throw new SyntaxError("bad json"); } }) }), []);
  assert.deepEqual(await readRouterVenues({ coin: "not a coin", fetchFn: fake }), []);
  assert.deepEqual(await readRouterVenues({ coin: SOL, fetchFn: fake }), []);
  // a venue row with no volume reading is left out of the targets; nothing fails
  const t = routerTargets(routerPools([{ pool: A, vol24Usd: 600 }, ...out], A, null, 10, 0), ON);
  assert.equal(t.ok, true);
  assert.equal(t.targets.find((x) => x.pool === R2).target, null);
  assert.ok(t.reasons.some((s) => /RaydPoo2|Rayd…2222: no volume reading, left out/.test(s)));
});

test("Meteora reader: fee and TVL readings ride along only when real numbers", async () => {
  const fake = async (url) => {
    if (url.endsWith(A)) return { ok: true, json: async () => ({ volume: { "24h": 100 }, tvl: 5000, fees: { "24h": 20 }, protocol_fees: { "24h": 2 }, pool_config: { base_fee_pct: "0.2" } }) };
    if (url.endsWith(B)) return { ok: true, json: async () => ({ volume: { "24h": 50 }, tvl: "lots", fees: { "24h": -1 } }) };
    return { ok: true, json: async () => ({ data: [] }) };
  };
  const out = await readRouterVolumes({ main: A, backstop: B, coin: COIN, o: { pools: [], discover: false }, fetchFn: fake });
  assert.deepEqual(out, [{ pool: A, role: "main", vol24Usd: 100, tvlUsd: 5000, fees24hUsd: 18, feePct: 0.2 }, { pool: B, role: "backstop", vol24Usd: 50 }]);
});

// main pool: 600 of volume, 0.3%/day fee yield; Raydium CLMM: 400 of volume, 1%/day before its cut (0.8%/day counted)
const main = (valueSol) => ({ pool: A, vol24Usd: 600, tvlUsd: 10_000, fees24hUsd: 30, feePct: 0.25, _v: valueSol });
const ven = (pool, venue, extra = {}) => ({ pool, role: "venue", venue, vol24Usd: 400, tvlUsd: 2000, fees24hUsd: 20, feePct: 0.25, ...extra });
const setup = (vols, mainV, held = {}, o = ON) => {
  const pools = routerPools(vols, A, null, mainV, 0, (p) => held[p] || 0);
  return { pools, t: routerTargets(pools, o) };
};

test("targets by volume share across venues, same DEAD threshold and floor", () => {
  const { t } = setup([main(), ven(R, "raydium-clmm"), ven(W, "orca", { vol24Usd: 5 })], 10);
  const tg = (p) => t.targets.find((x) => x.pool === p).target;
  assert.equal(t.ok, true);
  assert.ok(Math.abs(tg(A) + tg(R) + tg(W) - 1) < 1e-9);
  assert.equal(tg(W), 0); // under 1% of the volume: not trading
  assert.ok(Math.abs(tg(R) - 400 / 1005) < 0.01);
  assert.ok(t.reasons.some((s) => /\(Raydium CLMM\)/.test(s)) && t.reasons.some((s) => /\(Orca Whirlpool\).*too little/.test(s)));
});

test("cost gate: a move happens only when the volume difference pays for it", () => {
  // 10 SOL: 2.5 SOL would move; Raydium's tick-array rent (about 0.144 SOL) isn't paid back in a week
  let { pools, t } = setup([main(), ven(R, "raydium-clmm")], 10);
  let p = routerVenuePlan(pools, t, ON, 0, NOW);
  assert.equal(p.from, A); assert.equal(p.to, R); assert.equal(p.valueSol, 2.5);
  assert.equal(p.cost.rentSol, 0.144323); assert.equal(p.cost.txSol, 0.006);
  assert.equal(p.gainSolDay, 0.0125); assert.equal(p.pays, false); assert.equal(p.live, false);
  assert.match(p.line, /^Router: holding\. .*wouldn't pay back within 7 days\.$/);
  // the same move into Orca (rent about 0.004 SOL) pays
  ({ pools, t } = setup([main(), ven(W, "orca")], 10));
  p = routerVenuePlan(pools, t, ON, 0, NOW);
  assert.equal(p.to, W); assert.equal(p.pays, true);
  assert.ok(p.costSol < 0.02 && p.gainSolDay * 7 >= p.costSol);
  // 100 SOL: a 25 SOL move into Raydium pays for its rent
  ({ pools, t } = setup([main(), ven(R, "raydium-clmm")], 100));
  p = routerVenuePlan(pools, t, ON, 0, NOW);
  assert.equal(p.valueSol, 25); assert.equal(p.pays, true);
  // no fee or TVL reading on the venue: can't be priced, holds
  ({ pools, t } = setup([main(), ven(R, "raydium-clmm", { tvlUsd: undefined })], 100));
  p = routerVenuePlan(pools, t, ON, 0, NOW);
  assert.equal(p.pays, false); assert.equal(p.gainSolDay, null); assert.match(p.line, /can't be priced/);
  assert.ok(!JSON.stringify(p).match(/e-\d/)); // plain numbers
});

test("hysteresis and cool-down: no flip-flop", () => {
  const vols = [main(), ven(W, "orca")];
  // at 100 SOL the target for the Orca pool is 40%
  let { pools, t } = setup(vols, 75, { [W]: 25 });
  assert.equal(routerVenuePlan(pools, t, ON, 0, NOW).to, W); // 15 points under: another step
  assert.equal(routerVenuePlan(pools, t, ON, NOW - 30 * 60_000, NOW), null); // inside the cool-down
  ({ pools, t } = setup(vols, 65, { [W]: 35 }));
  assert.equal(routerVenuePlan(pools, t, ON, 0, NOW), null); // 5 points off, band 10: stays
  ({ pools, t } = setup(vols, 55, { [W]: 45 }));
  assert.equal(routerVenuePlan(pools, t, ON, 0, NOW), null); // 5 over: stays
  // well over target: the plan points back, but taking it out of the better-paying pool doesn't pay: holds
  ({ pools, t } = setup(vols, 40, { [W]: 60 }));
  const back = routerVenuePlan(pools, t, ON, 0, NOW);
  assert.equal(back.from, W); assert.equal(back.to, A); assert.equal(back.pays, false); assert.ok(back.gainSolDay < 0);
  // the volume left the venue (under 1%): moving back out pays (main pool earns more now)
  ({ pools, t } = setup([main(), ven(W, "orca", { vol24Usd: 2, fees24hUsd: 0.1 })], 40, { [W]: 60 }));
  const out = routerVenuePlan(pools, t, ON, 0, NOW);
  assert.equal(out.from, W); assert.equal(out.to, A); assert.equal(out.pays, true); assert.equal(out.cost.rentSol, 0);
});

test("report-only without the hook; live only for a venue pool turned on in settings", () => {
  const vols = [main(), ven(W, "orca")];
  const { pools, t } = setup(vols, 10);
  // no hook
  const p0 = routerVenuePlan(pools, t, ON, 0, NOW);
  assert.equal(p0.pays, true); assert.equal(p0.live, false);
  assert.match(p0.line, /^Router: would move 2\.500 SOL from the main pool to Orca Whirlpool pool Whir…1111 .*Report only: the keeper can't move liquidity on Orca Whirlpool yet\.$/);
  assert.equal(routerVenuePlan(pools, t, ON, 0, NOW, routerLive({ venues: [{ pool: W, enabled: true }] }, null)).live, false);
  assert.equal(routerVenuePlan(pools, t, ON, 0, NOW, routerLive({ venues: [{ pool: W, enabled: true }] }, { valueSol: () => 0 })).live, false); // no move function
  // hook, but the pool isn't turned on (or the entry is junk)
  for (const venues of [undefined, [{ pool: W }], [{ pool: W, enabled: "true" }], [{ pool: "bad", enabled: true }], "x"]) {
    const p = routerVenuePlan(pools, t, ON, 0, NOW, routerLive({ venues }, hook));
    assert.equal(p.live, false); assert.match(p.line, /Report only: Orca Whirlpool moves are off for this pool \(turn it on in settings "venues"\)/);
  }
  // hook and turned on: live
  const p1 = routerVenuePlan(pools, t, ON, 0, NOW, routerLive({ venues: [{ pool: W, enabled: true }] }, hook));
  assert.equal(p1.live, true); assert.match(p1.line, /^Router: moving 2\.500 SOL from the main pool to Orca Whirlpool pool/);
  // a move that doesn't pay is never live, hook or not
  const r = setup([main(), ven(R, "raydium-clmm")], 10);
  assert.equal(routerVenuePlan(r.pools, r.t, ON, 0, NOW, routerLive({ venues: [{ pool: R, enabled: true }] }, hook)).live, false);
  // with one venue live, the others stay out of the moves
  const two = setup([main(), ven(W, "orca", { vol24Usd: 100 }), ven(R2, "raydium-clmm", { vol24Usd: 500 })], 100);
  const pl = routerVenuePlan(two.pools, two.t, ON, 0, NOW, routerLive({ venues: [{ pool: W, enabled: true }] }, hook));
  assert.equal(pl.to, W);
  // router off: nothing
  assert.equal(routerVenuePlan(pools, t, { ...ON, enabled: false }, 0, NOW), null);

  // the report shows every venue's volume share, value and target, and the move in plain words
  const held = setup(vols, 8, { [W]: 2 });
  const vp = routerVenuePlan(held.pools, held.t, ON, 0, NOW);
  const rep = routerReport(held.pools, held.t, ON, { at: 5, readAt: 4, venuePlan: vp });
  assert.deepEqual(rep.pools[1], { pool: W, role: "venue", name: undefined, vol24Usd: 400, volSharePct: 40, ourSharePct: 20, targetPct: 40, valueSol: 2, venue: "Orca Whirlpool" });
  assert.equal(rep.pools[0].valueSol, 8);
  assert.deepEqual(rep.venue.move, { from: A, to: W, valueSol: 2, costSol: vp.costSol, gainSolDay: vp.gainSolDay, pays: true, live: false });
  assert.match(rep.venue.line, /Report only/);
  const quiet = routerReport(held.pools, held.t, ON, { venuePlan: null });
  assert.equal(quiet.venue.move, null); assert.match(quiet.venue.line, /^No move between venues now/);
  assert.equal(rep.moves, "report-only");
  assert.ok(!JSON.stringify(rep).match(/e-\d/));
});

test("Meteora only: decisions and report byte-identical to before venues", () => {
  const vols = [{ pool: A, vol24Usd: 300 }, { pool: B, vol24Usd: 600 }, { pool: C, vol24Usd: 100, name: "COIN-USDC" }];
  const p = routerPools(vols, A, B, 9, 1), t = routerTargets(p, ON);
  assert.equal(routerVenuePlan(p, t, ON, 0, NOW, routerLive({ venues: [{ pool: C, enabled: true }] }, hook)), null);
  // golden strings: the output of keeper-src/router.mjs before this change (HEAD 6cbd966), for the same inputs
  const REPORT = '{"at":5,"readAt":4,"everyMinutes":60,"moves":"main+backstop","pools":[{"pool":"MainPoo1111111111111111111111111111111111111","role":"main","vol24Usd":300,"volSharePct":30,"ourSharePct":90,"targetPct":30},{"pool":"BackPoo1111111111111111111111111111111111111","role":"backstop","vol24Usd":600,"volSharePct":60,"ourSharePct":10,"targetPct":60},{"pool":"ExtraPoo111111111111111111111111111111111111","role":"extra","name":"COIN-USDC","vol24Usd":100,"volSharePct":10,"ourSharePct":0,"targetPct":10}],"idle":["10% of this coin\'s volume trades in pool COIN-USDC Extr…1111 where Morph holds 0% (report only: the keeper doesn\'t move liquidity there)."],"reasons":["Pool Main…1111 (main): 30% of the volume. Target 30%.","Pool Back…1111 (backstop): 60% of the volume. Target 60%.","Pool Extr…1111 (extra): 10% of the volume. Target 10%."],"why":null}';
  const LADDER = '{"t":{"rung":"router","k":1,"target":0.5,"volTarget":0.667},"plan":{"dir":"up","share":0.1,"target":0.5,"hold":0.278,"line":"Multi-pool Router: the 2% pool has 60% of this pair\'s volume and 10% of the liquidity (target 50%; 66.7% by volume, held to the Fee Ladder\'s cap). Moving 27.8% of the main pool there..."},"targets":{"ok":true,"targets":[{"pool":"MainPoo1111111111111111111111111111111111111","role":"main","volShare":0.3,"target":0.3},{"pool":"BackPoo1111111111111111111111111111111111111","role":"backstop","volShare":0.6,"target":0.6},{"pool":"ExtraPoo111111111111111111111111111111111111","role":"extra","volShare":0.1,"target":0.1}],"reasons":["Pool Main…1111 (main): 30% of the volume. Target 30%.","Pool Back…1111 (backstop): 60% of the volume. Target 60%.","Pool Extr…1111 (extra): 10% of the volume. Target 10%."]}}';
  assert.equal(JSON.stringify(routerReport(p, t, ON, { at: 5, readAt: 4, venuePlan: routerVenuePlan(p, t, ON, 0, NOW) })), REPORT);
  assert.equal(JSON.stringify(routerLadder(vols, A, B, 9, 1, ON, 0, NOW)), LADDER);
  // Meteora's new fee / TVL readings change nothing the Router decides or reports
  const withFees = vols.map((v) => ({ ...v, tvlUsd: 1000, fees24hUsd: 5, feePct: 0.2 }));
  const p2 = routerPools(withFees, A, B, 9, 1), t2 = routerTargets(p2, ON);
  assert.equal(JSON.stringify(routerReport(p2, t2, ON, { at: 5, readAt: 4 })), REPORT);
  assert.equal(JSON.stringify(routerLadder(withFees, A, B, 9, 1, ON, 0, NOW)), LADDER);
  // report-only venue rows never change the main/2% split, even when they hold most of the volume
  const withVenue = [...vols, { pool: R, role: "venue", venue: "raydium-clmm", vol24Usd: 1e6, tvlUsd: 1, fees24hUsd: 1 }];
  assert.equal(JSON.stringify(routerLadder(withVenue, A, B, 9, 1, ON, 0, NOW)), LADDER);
});
