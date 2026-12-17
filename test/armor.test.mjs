// node test/armor.test.mjs
import assert from "node:assert/strict";
import { armorOpts, tickRange, rangePct, rescueAllowed, recordRescue, compoundDue, initTruth, truth50, truthAdd, truthOut, truthCompound, truthCard, truthBasis, holdBasisFor, pushEvent, telegram, armorReport } from "../keeper-src/armor.mjs";

let n = 0; const t = async (name, f) => { await f(); n++; console.log("  ✓", name); };
const H = 3_600_000, T0 = Date.UTC(2026, 11, 14, 0, 0, 0);

await t("defaults: rescue + compound on, telegram off", () => {
  const o = armorOpts({});
  assert.equal(o.enabled, true); assert.equal(o.rescue, true); assert.equal(o.compound, true);
  assert.equal(o.compoundAtSol, 0.03); assert.equal(o.telegram, null);
  assert.equal(armorOpts({ armor: { telegram: { botToken: "nope", chatId: 1 } } }).telegram, null);
  assert.ok(armorOpts({ armor: { telegram: { botToken: "123456:ABCdefGHIjklMNOpqrSTUvwxYZ01", chatId: -100 } } }).telegram);
});

await t("time in range: 45 of 60 minutes in range = 75%", () => {
  let r = null;
  for (let m = 0; m < 60; m++) r = tickRange(r, m < 45, T0 + m * 60_000).r;
  assert.equal(rangePct(r, 24, T0 + 60 * 60_000), 75);
});

await t("out / back events, with minutes out", () => {
  let x = tickRange(null, true, T0); assert.equal(x.event, null);
  x = tickRange(x.r, false, T0 + 60_000); assert.equal(x.event, "out");
  x = tickRange(x.r, false, T0 + 120_000); assert.equal(x.event, null);
  x = tickRange(x.r, true, T0 + 11 * 60_000); assert.equal(x.event.back, true); assert.equal(x.event.minutes, 10);
  assert.equal(x.r.episodes, 1);
});

await t("long gap between checks counts at most 10 minutes", () => {
  let r = tickRange(null, true, T0).r;
  r = tickRange(r, true, T0 + 5 * H).r;
  const total = r.hours.reduce((a, b) => a + b[2], 0);
  assert.ok(total <= 11);
});

await t("30 days kept, older dropped", () => {
  let r = tickRange(null, true, T0).r;
  r = tickRange(r, true, T0 + 31 * 24 * H).r;
  assert.equal(r.hours.length, 1);
});

await t("not enough data: null", () => { assert.equal(rangePct(tickRange(null, true, T0).r, 24, T0), null); });

await t("range rescue: limited per day", () => {
  const o = armorOpts({ armor: { rescuePerDay: 2 } });
  let r = null;
  assert.equal(rescueAllowed(r, o, T0), true);
  r = recordRescue(r, T0); r = recordRescue(r, T0 + 1000);
  assert.equal(rescueAllowed(r, o, T0 + 2000), false);
  assert.equal(rescueAllowed(r, o, T0 + 25 * H), true);
  assert.equal(rescueAllowed(null, armorOpts({ armor: { rangeRescue: false } }), T0), false);
});

await t("compound: needs enough fees and enough time since the last re-morph", () => {
  const o = armorOpts({});
  assert.equal(compoundDue(0.01, T0, o, T0 + 5 * H), false);
  assert.equal(compoundDue(0.05, T0, o, T0 + 1 * H), false);
  assert.equal(compoundDue(0.05, T0, o, T0 + 3 * H), true);
  assert.equal(compoundDue(0.05, T0, armorOpts({ armor: { autoCompound: false } }), T0 + 9 * H), false);
});

await t("truth: price doubles, LP ends with less coin, compares to holding", () => {
  // start: 10 SOL + 1000 coin at 0.01 SOL/coin = 20 SOL
  let tr = initTruth(null, { sol: 10, coin: 1000, price: 0.01, feesTotal: 5, now: T0 });
  // later: price 0.02; LP sold coin on the way up: 16 SOL + 400 coin = 24 SOL; hold = 10 + 1000*0.02 = 30
  let c = truthCard(tr, { sol: 16, coin: 400, price: 0.02, feesTotal: 5.5, now: T0 + 24 * H });
  assert.equal(c.valueSol, 24); assert.equal(c.holdSol, 30); assert.equal(c.vsHoldSol, -6); assert.equal(c.vsHoldPct, -20);
  assert.equal(c.feesSol, 0.5); assert.equal(c.priceChangePct, 100); assert.equal(c.days, 1);
});

await t("truth: money put in raises hold, money taken out still counts for the LP", () => {
  let tr = initTruth(null, { sol: 10, coin: 0, price: 0.01, feesTotal: 0, now: T0 });
  tr = truthAdd(tr, { sol: 2, coin: 100, creatorFees: 0.5 });
  tr = truthOut(tr, 1);
  tr = truthCompound(tr, 0.2);
  const c = truthCard(tr, { sol: 12, coin: 100, price: 0.01, feesTotal: 0.2, now: T0 + H });
  // hold = 10 + 2 + 0.5 + 100*0.01 = 13.5 ; value 13 + out 1 = 14
  assert.equal(c.holdSol, 13.5); assert.equal(c.vsHoldSol, 0.5); assert.equal(c.compounds, 1); assert.equal(c.compoundedSol, 0.2);
});

await t("events: newest 25 kept, text trimmed", () => {
  let e = [];
  for (let i = 0; i < 30; i++) e = pushEvent(e, "x", "a".repeat(400), T0 + i);
  assert.equal(e.length, 25); assert.equal(e[0].at, T0 + 5); assert.equal(e[24].text.length, 280);
});

await t("telegram: posts to the bot API, never throws", async () => {
  const o = armorOpts({ armor: { telegram: { botToken: "123456:ABCdefGHIjklMNOpqrSTUvwxYZ01", chatId: 42 } } });
  let seen = null;
  assert.equal(await telegram(o, "hi", async (url, init) => { seen = { url, body: JSON.parse(init.body) }; return { ok: true }; }), true);
  assert.match(seen.url, /api\.telegram\.org\/bot123456:/); assert.equal(seen.body.chat_id, "42");
  assert.equal(await telegram(o, "hi", async () => { throw new Error("down"); }), false);
  assert.equal(await telegram(armorOpts({}), "hi"), false);
});

await t("report shape", () => {
  let r = null; for (let m = 0; m < 30; m++) r = tickRange(r, true, T0 + m * 60_000).r;
  const rep = armorReport({ range: r, armorEvents: [{ at: T0, kind: "range", text: "x" }] }, { valueSol: 1 }, T0 + 30 * 60_000);
  assert.equal(rep.range.pct24h, 100); assert.equal(rep.events.length, 1); assert.equal(rep.truth.valueSol, 1);
});


await t("truth 50/50: deposits split half SOL half coin when they go in, compared with LP + taken out", () => {
  // start: 10 SOL + 1000 coin at 0.01 → 20 SOL; 50/50 = 10 SOL + 1000 coin
  let tr = initTruth(null, { sol: 10, coin: 1000, price: 0.01, feesTotal: 0, now: T0 });
  assert.equal(tr.h50Sol, 10); assert.equal(tr.h50Coin, 1000);
  // add 2 SOL at price 0.02 → +1 SOL, +50 coin
  tr = truthAdd(tr, { sol: 2, price: 0.02 });
  assert.equal(tr.h50Sol, 11); assert.equal(tr.h50Coin, 1050);
  tr = truthOut(tr, 1);
  // now price 0.02: hold = 11 + 1050*0.02 = 32; LP 20 SOL + 500 coin = 30, + 1 out = 31 → -1
  const c = truthCard(tr, { sol: 20, coin: 500, price: 0.02, feesTotal: 0, now: T0 + H });
  assert.equal(c.hold5050Sol, 32); assert.equal(c.vs5050Sol, -1); assert.equal(c.vs5050Pct, -3.12);
});
await t("truth 50/50: older cards get the benchmark without later additions helping or hurting", () => {
  const tr = { startAt: T0, startPrice: 0.01, baseSol: 10, baseCoin: 1000, addedSol: 4, addedCoin: 0, creatorFeesSol: 0, outSol: 0, feesAtStart: 0, compounds: 0, compoundedSol: 0 };
  truth50(tr, 0.02, T0 + H);
  // start 20 SOL split at 0.01 → 10 SOL + 1000 coin; later 4 SOL split at 0.02 → 2 SOL + 100 coin
  assert.equal(tr.h50Sol, 12); assert.equal(tr.h50Coin, 1100); assert.equal(tr.h50Legacy, true);
  const c = truthCard(tr, { sol: 24, coin: 1100, price: 0.02, feesTotal: 0, now: T0 + H });
  assert.equal(c.hold5050Sol, 34); assert.equal(c.vs5050Sol, 12);
});
await t("truth 50/50: no price, no change", () => {
  const tr = initTruth(null, { sol: 1, coin: 0, price: 0.5, now: T0 });
  truthAdd(tr, { sol: 1 }); assert.equal(tr.h50Sol, 0.5); assert.equal(tr.addedSol, 1);
});

// ---------- Truth basis: scored vs the mix the user chose ----------
const pick = (c) => ({ holdBasis: c.holdBasis, holdBasisSol: c.holdBasisSol, vsBasisSol: c.vsBasisSol, vsBasisPct: c.vsBasisPct, basisSource: c.basisSource, hbLegacy: c.hbLegacy });
await t("basis: settings mix maps to sol / token / mix (missing or both → mix)", () => {
  assert.equal(holdBasisFor("sol"), "sol"); assert.equal(holdBasisFor("token"), "token");
  assert.equal(holdBasisFor("both"), "mix"); assert.equal(holdBasisFor(undefined), "mix");
});
await t("basis sol: start value held as SOL; price doubles → hold stays 20 SOL", () => {
  const tr = initTruth(null, { sol: 10, coin: 1000, price: 0.01, feesTotal: 0, now: T0, holdBasis: "sol" });
  const c = truthCard(tr, { sol: 16, coin: 400, price: 0.02, feesTotal: 0, now: T0 + H });
  assert.deepEqual(pick(c), { holdBasis: "sol", holdBasisSol: 20, vsBasisSol: 4, vsBasisPct: 20, basisSource: "tracking", hbLegacy: false });
  assert.equal(c.holdSol, 30); assert.equal(c.vsHoldSol, -6); assert.equal(c.hold5050Sol, 30); // untouched
});
await t("basis token: start value held as coin (v0 / price)", () => {
  const tr = initTruth(null, { sol: 10, coin: 1000, price: 0.01, feesTotal: 0, now: T0, holdBasis: "token" });
  assert.equal(tr.hbCoin, 2000); assert.equal(tr.hbSol, 0);
  const c = truthCard(tr, { sol: 16, coin: 400, price: 0.02, feesTotal: 0, now: T0 + H });
  assert.equal(c.holdBasisSol, 40); assert.equal(c.vsBasisSol, -16); assert.equal(c.vsBasisPct, -40);
});
await t("basis mix: as it went in, equals holdSol", () => {
  const tr = initTruth(null, { sol: 10, coin: 1000, price: 0.01, feesTotal: 0, now: T0, holdBasis: "mix" });
  truthAdd(tr, { sol: 2, coin: 100, creatorFees: 0.5, price: 0.02 });
  const c = truthCard(tr, { sol: 16, coin: 400, price: 0.02, feesTotal: 0, now: T0 + H });
  assert.equal(c.holdBasisSol, c.holdSol); assert.equal(c.vsBasisSol, c.vsHoldSol); assert.equal(c.vsBasisPct, c.vsHoldPct);
});
await t("no basis given (old keeper) → mix, holdBasisSol === holdSol", () => {
  const tr = initTruth(null, { sol: 3, coin: 500, price: 0.004, feesTotal: 0, now: T0 });
  truthAdd(tr, { sol: 1, creatorFees: 0.2, coin: 50, price: 0.005 }); truthOut(tr, 0.3);
  const c = truthCard(tr, { sol: 4, coin: 300, price: 0.006, feesTotal: 0, now: T0 + H });
  assert.equal(c.holdBasis, "mix"); assert.equal(c.basisSource, "tracking"); assert.equal(c.holdBasisSol, c.holdSol); assert.equal(c.vsBasisSol, c.vsHoldSol);
});
await t("deposit older than tracking is the basis; newer or broken deposit falls back to tracking", () => {
  const dep = { sol: 5, coin: 0, price: 0.01, at: T0 - H };
  // pool at tracking start already moved: 4.8 SOL + 30 coin at 0.012
  let tr = initTruth(null, { sol: 4.8, coin: 30, price: 0.012, feesTotal: 0, now: T0, holdBasis: "sol", deposit: dep });
  assert.equal(tr.basisSource, "deposit"); assert.equal(tr.hbSol, 5);
  let c = truthCard(tr, { sol: 4.8, coin: 30, price: 0.012, feesTotal: 0, now: T0 + H });
  assert.equal(c.holdBasisSol, 5); assert.equal(c.vsBasisSol, 0.16); assert.equal(c.basisSource, "deposit");
  // token basis from the deposit: 5 SOL at 0.01 → 500 coin
  tr = initTruth(null, { sol: 4.8, coin: 30, price: 0.012, now: T0, holdBasis: "token", deposit: dep });
  assert.equal(tr.hbCoin, 500);
  // mix with a two-sided deposit
  tr = initTruth(null, { sol: 4.8, coin: 30, price: 0.012, now: T0, holdBasis: "mix", deposit: { sol: 2, coin: 300, price: 0.01, at: T0 - H } });
  assert.equal(tr.hbSol, 2); assert.equal(tr.hbCoin, 300);
  // deposit after tracking started, or missing a price → tracking
  tr = initTruth(null, { sol: 4.8, coin: 30, price: 0.012, now: T0, holdBasis: "sol", deposit: { ...dep, at: T0 + 1 } });
  assert.equal(tr.basisSource, "tracking"); assert.equal(tr.hbSol, 4.8 + 30 * 0.012);
  tr = initTruth(null, { sol: 4.8, coin: 30, price: 0.012, now: T0, holdBasis: "sol", deposit: { sol: 5, coin: 0, at: T0 - H } });
  assert.equal(tr.basisSource, "tracking");
});
await t("additions go into the basis the same way (sol / token / mix)", () => {
  const mk = (b) => initTruth(null, { sol: 10, coin: 0, price: 0.01, feesTotal: 0, now: T0, holdBasis: b });
  const s = truthAdd(mk("sol"), { sol: 1, coin: 100, creatorFees: 0.5, price: 0.02 });
  assert.equal(s.hbSol, 10 + 1 + 0.5 + 2); assert.equal(s.hbCoin, 0);
  const k = truthAdd(mk("token"), { sol: 1, coin: 100, creatorFees: 0.5, price: 0.02 });
  assert.equal(k.hbCoin, 1000 + 100 + 75); assert.equal(k.hbSol, 0);
  const m = truthAdd(mk("mix"), { sol: 1, coin: 100, creatorFees: 0.5, price: 0.02 });
  assert.equal(m.hbSol, 11.5); assert.equal(m.hbCoin, 100);
  // no price: can't convert, so kept as it went in
  const s0 = truthAdd(mk("sol"), { coin: 100 }); assert.equal(s0.hbCoin, 100); assert.equal(s0.hbSol, 10);
  const k0 = truthAdd(mk("token"), { sol: 1 }); assert.equal(k0.hbSol, 1); assert.equal(k0.hbCoin, 1000);
});
await t("migration: old card gets a basis; earlier additions at today's price, flagged hbLegacy", () => {
  const old = () => ({ startAt: T0, startPrice: 0.01, baseSol: 10, baseCoin: 1000, addedSol: 4, addedCoin: 0, creatorFeesSol: 1, outSol: 0, feesAtStart: 0, compounds: 0, compoundedSol: 0, h50Sol: 10, h50Coin: 1000 });
  const s = truthBasis(old(), "sol", 0.02, { now: T0 + H });
  assert.equal(s.holdBasis, "sol"); assert.equal(s.hbSol, 20 + 5); assert.equal(s.hbLegacy, true); assert.equal(s.basisSource, "tracking"); assert.equal(s.hbSince, T0 + H);
  const k = truthBasis(old(), "token", 0.02, { now: T0 + H });
  assert.equal(k.hbCoin, 2000 + 250); assert.equal(k.hbLegacy, true);
  const m = truthBasis(old(), "mix", 0.02, { now: T0 + H });
  assert.equal(m.hbSol, 15); assert.equal(m.hbCoin, 1000); assert.equal(m.hbLegacy, false);
  const cm = truthCard(m, { sol: 20, coin: 500, price: 0.02, feesTotal: 0, now: T0 + H });
  assert.equal(cm.holdBasisSol, cm.holdSol);
  // already has a basis: untouched; no price: waits (except mix, which needs none)
  assert.equal(truthBasis(s, "token", 0.05).holdBasis, "sol"); assert.equal(s.hbSol, 25);
  assert.equal(truthBasis(old(), "sol", 0).holdBasis, undefined);
  assert.equal(truthBasis(old(), "mix", 0).holdBasis, "mix");
  assert.equal(truthBasis(null, "sol", 1), null);
  // nothing added yet → not legacy; deposit older than tracking is used in migration too
  const fresh = { ...old(), addedSol: 0, creatorFeesSol: 0 };
  assert.equal(truthBasis(fresh, "sol", 0.02).hbLegacy, false);
  const dp = truthBasis(old(), "sol", 0.02, { deposit: { sol: 18, coin: 0, price: 0.01, at: T0 - H }, now: T0 + H });
  assert.equal(dp.basisSource, "deposit"); assert.equal(dp.hbSol, 18 + 5);
});
await t("truth: the starting deposit at its own price, and what went in later at its own price", () => {
  let tr = initTruth(null, { sol: 4, coin: 1000, price: 0.002, feesTotal: 0, now: T0 }); // 4 SOL + 1000 coin worth 2 SOL
  let c = truthCard(tr, { sol: 4, coin: 1000, price: 0.004, feesTotal: 0, now: T0 + H });
  assert.deepEqual([c.baseSol, c.baseCoin, c.startPrice, c.startValueSol, c.putInAtTimeSol, c.depositedSol], [4, 1000, 0.002, 6, 0, 6]);
  // 1 SOL + 0.5 SOL of creator fees + 500 coin at 0.003 (1.5 SOL then): 3 SOL in at the time, whatever the price does after
  tr = truthAdd(tr, { sol: 1, creatorFees: 0.5, coin: 500, price: 0.003 });
  c = truthCard(tr, { sol: 5.5, coin: 1500, price: 0.01, feesTotal: 0, now: T0 + 2 * H });
  assert.equal(c.putInAtTimeSol, 3); assert.equal(c.depositedSol, 9);
  assert.ok(c.holdSol > c.depositedSol, "holdSol is at today's price; depositedSol at the price it went in");
  // coin added without a price can't be valued at the time: unknown for good
  tr = truthAdd(tr, { coin: 10, price: 0 });
  c = truthCard(tr, { sol: 5.5, coin: 1510, price: 0.01, feesTotal: 0, now: T0 + 3 * H });
  assert.equal(c.putInAtTimeSol, null); assert.equal(c.depositedSol, null); assert.equal(c.startValueSol, 6);
});

await t("truth: a card from before the at-the-time sum: exact when only SOL was added, unknown once coin was", () => {
  const old = (o) => ({ startAt: T0, startPrice: 0.002, baseSol: 2, baseCoin: 500, addedSol: 1, addedCoin: 0, creatorFeesSol: 0.2, outSol: 0, feesAtStart: 0, compounds: 0, compoundedSol: 0, ...o });
  let c = truthCard(old({}), { sol: 3, coin: 500, price: 0.002, feesTotal: 0, now: T0 + H });
  assert.equal(c.putInAtTimeSol, 1.2); assert.equal(c.depositedSol, 4.2);
  const t1 = truthAdd(old({}), { sol: 0.5, price: 0.002 });
  assert.equal(truthCard(t1, { sol: 3.5, coin: 500, price: 0.002, feesTotal: 0, now: T0 + H }).putInAtTimeSol, 1.7);
  c = truthCard(old({ addedCoin: 300 }), { sol: 3, coin: 800, price: 0.002, feesTotal: 0, now: T0 + H });
  assert.equal(c.putInAtTimeSol, null); assert.equal(c.depositedSol, null);
  const t2 = truthAdd(old({ addedCoin: 300 }), { sol: 1, price: 0.002 });
  assert.equal(t2.inAtTimeSol, null);
});

await t("old card with no basis at all still reports (as mix), other values unchanged", () => {
  const tr = { startAt: T0, startPrice: 0.01, baseSol: 10, baseCoin: 1000, addedSol: 0, addedCoin: 0, creatorFeesSol: 0, outSol: 0, feesAtStart: 0, compounds: 0, compoundedSol: 0 };
  const c = truthCard(tr, { sol: 16, coin: 400, price: 0.02, feesTotal: 0, now: T0 + H });
  assert.equal(c.holdSol, 30); assert.equal(c.vsHoldSol, -6); assert.equal(c.hold5050Sol, undefined);
  assert.deepEqual(pick(c), { holdBasis: "mix", holdBasisSol: 30, vsBasisSol: -6, vsBasisPct: -20, basisSource: "tracking", hbLegacy: false });
  truthAdd(tr, { sol: 1, price: 0.02 }); assert.equal(tr.hbSol, undefined); // no basis → truthAdd doesn't invent one
});
console.log(`armor: ${n} passed`);
