// node test/instinct.test.mjs
import assert from "node:assert/strict";
import { initialGenome, markout, fitnessOf, evolve } from "../keeper-src/swarm.mjs";
import { review, initJarvis } from "../keeper-src/jarvis.mjs";
let n = 0; const t = (name, f) => { f(); n++; console.log("  ✓", name); };
const pos = (price, list, center = 1000, half = 80) => ({ price, summary: { center, halfWidth: half }, positions: list });
const P = (address, lo, hi, x, y) => ({ address, lowerBinId: lo, upperBinId: hi, amountX: x, amountY: y, feeX: 0, feeY: 0 });

t("markout: position sold coin as price rose, then price kept rising = loss", () => {
  const g = initialGenome();
  markout(g, pos(1, [P("a", 990, 1010, 100, 100)]));            // 100 coin + 100 SOL at price 1
  const s = markout(g, pos(1.2, [P("a", 990, 1010, 50, 155)])); // sold 50 coin for 55 SOL (avg 1.1), price now 1.2
  // hold = 100*1.2 + 100 = 220; now = 50*1.2 + 155 = 215 → lost 5
  assert.equal(Math.round(s.scalper * 1000) / 1000, 5);
  assert.equal(Math.round(g.loss.scalper * 1000) / 1000, 5);
});

t("markout: trades at a better price than where price ends = gain (negative loss)", () => {
  const g = initialGenome();
  markout(g, pos(1, [P("a", 990, 1010, 100, 100)]));
  const s = markout(g, pos(1.0, [P("a", 990, 1010, 50, 155)])); // sold 50 coin for 55 SOL, price back at 1
  assert.ok(s.scalper < 0);
});

t("markout: new positions (re-morph) are skipped for that step", () => {
  const g = initialGenome();
  markout(g, pos(1, [P("a", 990, 1010, 100, 100)]));
  const s = markout(g, pos(2, [P("b", 990, 1010, 10, 300)]));
  assert.equal(s.scalper, 0);
});

t("markout: backstop pool positions count for the Backstop", () => {
  const g = initialGenome();
  markout(g, pos(1, [P("a", 990, 1010, 10, 10)]), { positions: [P("z", 0, 10, 100, 0)] });
  const s = markout(g, pos(1, [P("a", 990, 1010, 10, 10)]), { positions: [P("z", 0, 10, 0, 90)] });
  assert.equal(s.backstop, 10);
});

t("fitness: an agent that earns fees but loses more to price moves ranks below one that nets positive", () => {
  const g = initialGenome();
  g.fees = { scalper: 0.05, flank: 0.02, backstop: 0.01 };
  g.loss = { scalper: 0.08, flank: 0, backstop: 0 };
  const f = fitnessOf(g, ["scalper", "flank", "backstop"]);
  assert.ok(f.scalper < f.flank && f.scalper < f.backstop);
  g.netWeight = 0; // settings swarm.netFitness: false no longer gives fees only: fees alone never win
  const f0 = fitnessOf(g, ["scalper", "flank", "backstop"]);
  assert.ok(f0.scalper < f0.flank);
});

t("evolve: records loss and net per generation, resets loss", () => {
  const g = initialGenome(); g.startedAt = Date.now() - 61 * 60_000;
  g.fees = { scalper: 0.05, flank: 0.02, backstop: 0.01 }; g.loss = { scalper: 0.08, flank: 0.001, backstop: 0 };
  const ev = evolve(g, 60, () => 0.5);
  assert.equal(ev.entry.net.scalper, -0.03); assert.equal(ev.entry.netFitness, true);
  assert.ok(g.weights.scalper < 0.4, "capital moved away from the net-losing Scalper");
  assert.deepEqual(g.loss, { scalper: 0, flank: 0, backstop: 0 });
});

t("jarvis: an agent net negative while others net positive fails; all negative fails nobody", () => {
  const mk = (net) => ({ generation: 5, endedAt: Date.now(), fees: { scalper: 0.01, flank: 0.01, backstop: 0.01 }, net, netFitness: true,
    weightsBefore: { scalper: 0.4, flank: 0.35, backstop: 0.25 }, weightsAfter: { scalper: 0.4, flank: 0.35, backstop: 0.25 }, widthsBefore: { scalper: 16, flank: 32, backstop: 32 }, widthsAfter: { scalper: 16, flank: 32, backstop: 32 } });
  let g = initialGenome(); g.history = [mk({ scalper: -0.02, flank: 0.01, backstop: 0.01 })];
  let r = review(g, { ...initJarvis(), seeded: true });
  assert.equal(r.j.streak.scalper, 1); assert.equal(r.j.streak.flank, 0);
  g = initialGenome(); g.history = [mk({ scalper: -0.02, flank: -0.01, backstop: -0.03 })];
  r = review(g, { ...initJarvis(), seeded: true });
  assert.deepEqual(r.j.streak, { scalper: 0, flank: 0, backstop: 0 });
});
console.log(`instinct: ${n} passed`);
