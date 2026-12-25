// node --test test/perps-engine.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import * as E from "../netlify/lib/perps-engine.mjs";
import { make, buy, sell, rent, giveBack } from "../research/perps/attacks.mjs";
const H = 3600e3, near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) <= e, `${a} vs ${b}`);
const pool = (o = {}) => ({ step: 0.01, active: 0, fee: 0, protocolFee: 0.1, depth: () => 100, lpFeesDay: 24, ageDays: 30, ...o });
const ask = (o = {}) => ({ side: "short", size: 50, budget: 2, width: 0.1, hours: 24, ...o });
const at = (P, o = {}) => pool({ active: Math.round(Math.log(P) / Math.log(1.01)), price: P, ...o });
let z = 3; const rnd = () => (z = (z * 1664525 + 1013904223) % 4294967296) / 4294967296;

test("quote: bins, share, pace, limits by hand", () => {
  const q = E.quote(pool(), ask());
  assert.deepEqual(q.legs.map((l) => l.k), [-1, -2, -3, -4, -5, -6, -7, -8, -9, -10, -11]); // ln(1/0.9)/ln(1.01) = 10.6
  near(q.share, 50 / 1100); near(q.perHour, (1.25 * (50 / 1100) * 24) / 24); near(q.estHours, 24); near(q.maxLoss, 2); near(q.leverage, 25); assert.ok(q.ok, q.errors.join());
  assert.deepEqual(E.quote(pool(), ask({ side: "long" })).legs.map((l) => l.k).slice(0, 2), [1, 2]);
  near(q.maxSize, 1100 * E.washSafeShare(0.1)); near(E.washSafeShare(0.1), 0.1 / 0.9 / 1.125);
  near(E.quote(pool({ protocolFee: 0.2 }), ask()).maxSize, 110);
});
test("every limit refuses", () => {
  const bad = (p, a, re) => { const q = E.quote(p, a); assert.ok(!q.ok && q.errors.some((e) => re.test(e)), `${re}: ${q.errors}`); assert.throws(() => E.open(q, 0)); };
  bad(pool(), ask({ size: 120 }), /at most/); bad(pool(), ask({ size: 0.5 }), /at least 1 SOL/); bad(pool(), ask({ budget: 0.1 }), /budget/); bad(pool({ lpFeesDay: 0 }), ask({ size: 1, budget: 0.01 }), /0\.02/);
  bad(pool(), ask({ hours: 100 }), /time/); bad(pool(), ask({ width: 0.6 }), /width/); bad(pool(), ask({ gap: 0.1 }), /gap/); bad(pool({ depth: () => 1 }), ask({ size: 1 }), /thin/); bad(pool({ ageDays: 1 }), ask(), /young/);
  bad(pool({ ageDays: undefined }), ask(), /young/); bad(pool({ depth: () => 0 }), ask(), /at most 0\.00/);
  bad(pool({ rented: (k) => (k === -5 ? 9 : 0) }), ask({ size: 20 }), /at most/); // one nearly full bin limits the whole range
  bad(pool({ locked: () => 100 }), ask({ size: 1 }), /at most 0\.00/); // Evolving Lock liquidity is never rentable
  for (const a of [{ size: NaN }, { size: -1 }, { budget: 0 }, { hours: Infinity }, { side: "up" }, { width: 1 }, { gap: -1 }]) assert.throws(() => E.quote(pool(), ask(a)));
});
test("payoff matches the per-bin formulas", () => {
  const s = E.open(E.quote(pool(), ask()), 0), l = E.open(E.quote(pool(), ask({ side: "long" })), 0), y = 50 / 11;
  near(E.intrinsic(s, 1), 0); near(E.intrinsic(l, 1), 0); near(E.intrinsic(s, 0), 50);
  near(E.intrinsic(s, 0.95), [1, 2, 3, 4, 5].reduce((t, k) => t + y * (1 - 0.95 * 1.01 ** k), 0)); near(E.intrinsic(s, 1.5), 0);
  near(E.intrinsic(l, 2), Array.from({ length: l.legs.length }, (_, i) => (50 / l.legs.length) * (2 / 1.01 ** (i + 1) - 1)).reduce((a, b) => a + b));
  const q = E.quote(pool({ fee: 0.01 }), ask()), g = q.legs.reduce((t, x) => t + Math.max(0, x.sol * (1 - q.breakEven / x.p / 0.99)), 0); near(g, 2, 1e-6);
});
test("the meter: only time in range costs fees, the floor always runs, never above the budget", () => {
  const p = pool(), pos = E.open(E.quote(p, ask()), 0);
  near(E.accrue(pos, { fees: 1, lo: 1, hi: 1.05, now: H }, p).rent, (0.002 * 50) / 24); // price above the range
  near(E.accrue(pos, { fees: 1, lo: 0.95, hi: 0.98, now: H }, p).rent, 1.25 * (50 / 1100)); // all inside
  const half = E.accrue(pos, { fees: 1, lo: 1 / 1.02, hi: 1.02, now: H }, p).rent; near(half, 1.25 * (50 / 1100) / 2, 1e-9);
  const out = E.accrue(pos, { fees: 1e6, lo: 0.95, hi: 0.98, now: H }, p); near(out.rent, 2); assert.ok(E.isOver(out, H) && !E.isOver(pos, H) && E.isOver(pos, 24 * H));
  assert.equal(E.accrue(out, { fees: 1, lo: 0.95, hi: 0.96, now: 2 * H }, p).rent, 2); assert.equal(pos.rent, 0);
  for (const m of [{ fees: -1, lo: 1, hi: 1, now: H }, { fees: 1, lo: 2, hi: 1, now: H }, { fees: 1, lo: 1, hi: 1, now: -1 }, { fees: NaN, lo: 1, hi: 1, now: H }]) assert.throws(() => E.accrue(pos, m, p));
});
test("closing: refund, split and price impact add up", () => {
  const p = pool(), q = E.quote(p, ask()); let pos = E.accrue(E.open(q, 0), { fees: 4, lo: 0.8, hi: 1, now: 5 * H }, p);
  assert.throws(() => E.close(pos, p, 6 * H));
  const free = at(0.8, { depth: () => 1e9 }), c = E.close(pos, free, 5 * H);
  near(c.traderGets, 2 + c.pnl); near(c.rent, c.lpRent + c.protocolGets); near(c.pnl, E.intrinsic(pos, 1.01 ** free.active) - pos.rent, 1e-5); assert.equal(c.converted.length, 11);
  const thin = E.close(pos, at(0.8, { depth: () => 5 }), 5 * H); assert.ok(thin.pnl < c.pnl);
  const empty = E.close(pos, at(0.8, { depth: () => 0 }), 5 * H); near(empty.pnl, -pos.rent); assert.equal(empty.converted.length, 0);
});
test("max loss: 20,000 random positions, prices from zero to 1000x, any depth, never lose more than the budget", () => {
  for (let i = 0; i < 20000; i++) {
    const side = rnd() < 0.5 ? "short" : "long", depth = () => 10 ** (rnd() * 6 - 1), fee = rnd() * 0.1, p = pool({ fee, lpFeesDay: rnd() * 100 }), q = E.quote(p, ask({ side, size: 1 + rnd() * 80, budget: 5, width: 0.02 + rnd() * 0.4 }));
    if (!q.ok) continue;
    const P = 10 ** (rnd() * 9 - 6), n = at(P, { fee, depth: ((d) => (k) => d * (1 + (Math.abs(k) % 7)))(rnd() < 0.2 ? 0 : rnd() * 200) });
    let pos = E.accrue(E.open(q, 0), { fees: rnd() * 1000, lo: Math.min(1, P), hi: Math.max(1, P), now: rnd() * 90 * H }, p);
    const v = E.value(pos, n), c = E.close(pos, n, pos.meteredAt);
    assert.ok(c.pnl >= -pos.budget - 1e-9 && c.traderGets >= -1e-9 && v.payoff >= 0); near(v.pnl, c.pnl); 
  }
});
test("LP gets at least what the bins would hold, whatever the trader hands back", () => {
  const pos = E.open(E.quote(pool(), ask()), 0);
  for (let i = 0; i < 2000; i++) { const P = 10 ** (rnd() * 6 - 4); let got = 0, held = 0; for (const l of pos.legs) { const coin = (l.sol / l.p) * P; got += rnd() < 0.5 ? l.sol : coin; held += Math.min(l.sol, coin); } assert.ok(got >= held - 1e-9); }
});
test("no money machine: 3,000 random sequences of buy, sell, rent and return never profit from the pool (fees and rent set to zero)", () => {
  for (let i = 0; i < 3000; i++) {
    const p = make(0); let sol = 0, coin = 0, legs = [];
    for (let j = 0; j < 12; j++) {
      const r = rnd();
      if (r < 0.35) { const b = buy(p, rnd() * 20); sol -= b.spent; coin += b.got; }
      else if (r < 0.6) { const s = sell(p, coin * rnd()); sol += s.got; coin -= s.sold; }
      else if (r < 0.8) legs.push(...rent(p, rnd() < 0.5 ? "short" : "long", rnd() * 0.9, 1 + Math.floor(rnd() * 30)));
      else legs = legs.filter((l) => { if (rnd() < 0.5) return true; const c = l.side === "long" || coin >= l.t / 1.01 ** (l.i - 120) ? rnd() < 0.7 : false, [ds, dc] = giveBack(p, l, c); sol += ds; coin += dc; return false; });
    }
    for (const l of legs) giveBack(p, l, false);
    const s = sell(p, coin); sol += s.got; assert.ok(sol <= 1e-6, `made ${sol}`);
  }
});
test("same numbers whichever units bin 0 is priced in, and default width follows volatility", () => {
  const a = E.quote(pool(), ask()), b = E.quote(pool({ unit: 1e-6 }), ask()); near(a.breakEven, b.breakEven * 1e6, 1e-6); near(a.perHour, b.perHour);
  assert.equal(E.typicalWidth("short", [1, 1, 1], 30), 0.02); near(E.typicalWidth("long", [1, 1.01, 1], 30), Math.exp(Math.log(1.01) * Math.sqrt(48)) - 1); assert.equal(E.typicalWidth("short", [1, 3, 1], 30), 0.5);
});
