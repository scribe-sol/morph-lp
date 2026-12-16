// Phase 4 (Species), site side: a genome as /app deploy segments, and the hosted keeper's signed genome / Router options.
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { genomePlan, bandLegs, scaleWidths, shortGenomeId, BUILD_MAX_LEGS, MAX_POSITION_BINS } from "../site/genome-shape.mjs";
import { legsOf } from "../keeper-src/swarm.mjs";
import { hostedMessage, cleanHostedOptions, genomeLine, hostedGenome, hostedSettingsSummary } from "../netlify/lib/hosted.mjs";

const G = { kind: "morph-genome", v: 1, name: "Test", widths: { scalper: 16, flank: 32, backstop: 32 }, weights: { scalper: 0.4, flank: 0.35, backstop: 0.25 } };
const sum = (a, k) => a.reduce((t, x) => t + x[k], 0);
const owner = Keypair.generate().publicKey.toBase58(), pool = Keypair.generate().publicKey.toBase58();

test("band legs match the keeper's legsOf() exactly", () => {
  for (const widths of [G.widths, { scalper: 40, flank: 60, backstop: 20 }, { scalper: 5, flank: 10, backstop: 10 }]) {
    const mine = bandLegs(widths, G.weights).map(({ fromOffset, toOffset, agent, xValueShare, yValueShare }) => ({ fromOffset, toOffset, agent, xValueShare, yValueShare }));
    assert.deepEqual(mine, legsOf({ widths, weights: G.weights }));
  }
});

test("genome plan: the genome's own widths at factor 1, shares sum to 1, coin above and SOL at/below price", () => {
  const p = genomePlan(G);
  assert.deepEqual(p.widths, G.widths);
  assert.equal(p.halfWidth, 80);
  assert.equal(p.factor, 1);
  assert.equal(p.segments.length, 5);
  assert.ok(Math.abs(sum(p.segments, "valueShare") - 1) < 1e-9);
  // half the value on each side of price, like the keeper's Swarm deploys it
  assert.ok(Math.abs(sum(p.segments, "xValueShare") - 0.5) < 1e-9 && Math.abs(sum(p.segments, "yValueShare") - 0.5) < 1e-9);
  for (const s of p.segments) {
    if (s.toOffset < 0) assert.equal(s.xValueShare, 0);
    if (s.fromOffset > 0) assert.equal(s.yValueShare, 0);
  }
  // each agent keeps its share of the value
  for (const a of ["scalper", "flank", "backstop"]) assert.ok(Math.abs(sum(p.segments.filter((s) => s.agent === a), "valueShare") - G.weights[a]) < 1e-9);
});

test("genome plan: the economics factor scales every band; limits hold (±200 bins, < 70 bins a position, ≤ 8 positions)", () => {
  const wide = { ...G, widths: { scalper: 40, flank: 60, backstop: 60 } };
  for (const factor of [0.5, 0.8, 1, 1.25, 2, 3]) for (const maxLegs of [7, 8]) {
    const p = genomePlan(wide, { factor, maxR: 200, maxLegs });
    assert.ok(p.segments.length <= maxLegs, `${factor}: ${p.segments.length} legs`);
    for (const s of p.segments) {
      assert.ok(s.toOffset - s.fromOffset + 1 <= MAX_POSITION_BINS);
      assert.ok(Math.abs(s.fromOffset) <= 200 && Math.abs(s.toOffset) <= 200);
    }
    assert.ok(p.halfWidth <= 200);
    assert.ok(Math.abs(sum(p.segments, "valueShare") - 1) < 1e-9);
  }
  const t = genomePlan(G, { factor: 0.8 });
  assert.deepEqual(t.widths, { scalper: 13, flank: 26, backstop: 26 });
  assert.equal(t.factor, 0.813);
  // a coin-side gap shrinks the room: the shape stays inside it
  assert.ok(genomePlan(wide, { factor: 2, maxR: 150 }).halfWidth <= 150);
  assert.ok(BUILD_MAX_LEGS === 8);
});

test("genome plan: junk is clamped or refused", () => {
  assert.equal(genomePlan("not json"), null);
  assert.equal(genomePlan({ kind: "other", widths: {} }), null);
  const p = genomePlan({ widths: { scalper: 999, flank: -5, backstop: "x" }, weights: { scalper: 50 } });
  assert.ok(p && p.problems.length > 0);
  assert.ok(p.widths.scalper <= 40 && p.widths.flank >= 10);
  assert.deepEqual(scaleWidths({ scalper: 100, flank: 100, backstop: 100 }, 1, 150), { scalper: 50, flank: 50, backstop: 50 });
  assert.equal(shortGenomeId(`${pool}:${owner}`).split(":").length, 2);
});

test("hosted: a request with no options signs exactly the old message", () => {
  const old = `Morph hosted keeper: enroll\nCreate my Morph keeper wallet for this pool. Morph Guardian may run the keeper in it: Meteora moves in this pool only, money out only to my wallet.\nwallet: ${owner}\npool: ${pool}\ntime: 5`;
  assert.equal(hostedMessage("enroll", { owner, pool, at: 5 }), old);
  assert.equal(hostedMessage("enroll", { owner, pool, at: 5, ...cleanHostedOptions({}).options }), old);
});

test("hosted: genome and Router options are part of what the owner signs", () => {
  const id = `${pool}:${owner}`;
  const m = hostedMessage("enroll", { owner, pool, at: 5, genome: id, router: true });
  assert.ok(m.includes(`genome: ${id}`) && m.includes("multi-pool router: on"));
  assert.notEqual(m, hostedMessage("enroll", { owner, pool, at: 5, genome: id, router: false }));
  const f = hostedMessage("resume", { owner, pool, at: 5, genome: G });
  assert.ok(f.includes('genome: file "Test"; scalper 16 bins 40%, flank 32 bins 35%, backstop 32 bins 25%'));
  // a different shape is a different message
  assert.notEqual(genomeLine(G), genomeLine({ ...G, widths: { ...G.widths, flank: 33 } }));
  assert.notEqual(genomeLine(G), genomeLine({ ...G, weights: { scalper: 0.401, flank: 0.349, backstop: 0.25 } }));
});

test("hosted: options are validated; junk is refused", () => {
  const id = `${pool}:${owner}`;
  assert.deepEqual(cleanHostedOptions({ genome: id, router: false }), { options: { genome: id, router: false }, error: null });
  assert.ok(cleanHostedOptions({ genome: "abc:def" }).error);
  assert.ok(cleanHostedOptions({ genome: `${pool}:${owner}:x` }).error);
  assert.ok(cleanHostedOptions({ genome: { kind: "evil" } }).error);
  assert.ok(cleanHostedOptions({ genome: { widths: { scalper: 10 }, pad: "x".repeat(5000) } }).error);
  assert.ok(cleanHostedOptions({ genome: [1, 2] }).error);
  assert.ok(cleanHostedOptions({ router: "yes" }).error);
  assert.equal(cleanHostedOptions({ genome: G }).error, null);
});

test("hosted: the keeper gets only the signed parts of a file genome", () => {
  const g = hostedGenome({ ...G, widths: { scalper: 500, flank: 32, backstop: 32 }, results: { vsHoldPct: 99 }, traits: { turnover: 3 }, origin: { pool, owner, generation: 7 }, extra: "x" });
  assert.deepEqual(Object.keys(g).sort(), ["kind", "name", "origin", "v", "weights", "widths"]);
  assert.equal(g.widths.scalper, 40);
  assert.deepEqual(g.origin, { pool, owner, generation: 7 });
  assert.equal(hostedGenome(`${pool}:${owner}`), `${pool}:${owner}`);
  assert.equal(hostedGenome("junk"), null);
  assert.deepEqual(hostedSettingsSummary({ genome: `${pool}:${owner}`, router: true }), { genome: { id: `${pool}:${owner}` }, router: true });
  assert.ok(genomeLine({ ...G, origin: { pool, owner } }).includes(`copied from ${pool}:${owner}`));
});
