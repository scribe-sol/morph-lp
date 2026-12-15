// node test/armor.test.mjs
import assert from "node:assert/strict";
import { armorOpts, tickRange, rangePct, rescueAllowed, recordRescue, compoundDue, initTruth, truth50, truthAdd, truthOut, truthCompound, truthCard, pushEvent, telegram, armorReport } from "../keeper-src/armor.mjs";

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
console.log(`armor: ${n} passed`);
