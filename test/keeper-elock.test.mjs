// Evolving Lock in the keeper (keeper-src/elock.mjs): options, the roll planner, the trigger, the guard and one round.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import { elockOpts, describeElock, planRoll, elockDecide, checkLockTx, elockRound, binsFor, depthBand, ALL } from "../keeper-src/elock.mjs";
import { ratchetOk, reshapeIx } from "../netlify/lib/lock.mjs";

const LOCK = "Lock111111111111111111111111111111111111111";
const cfg = { rpc: "https://rpc.example", lock: { address: LOCK, enabled: true } };
const bins = (lo, hi, side, amt = 100n) => Array.from({ length: hi - lo + 1 }, (_, i) => ({ binId: lo + i, x: side === "x" ? amt : 0n, y: side === "y" ? amt : 0n }));

test("elock options: off by default, refused on hosted / without rpc / bad address", () => {
  assert.equal(elockOpts({}).on, false);
  assert.equal(elockOpts({ lock: { address: LOCK } }).on, false);
  assert.match(elockOpts({ ...cfg, hosted: true }).refused, /hosted/);
  assert.match(elockOpts({ lock: cfg.lock }).refused, /rpc/);
  assert.match(elockOpts({ ...cfg, lock: { enabled: true, address: "nope" } }).refused, /address/);
  const o = elockOpts(cfg);
  assert.equal(o.on, true); assert.equal(o.rollAsks, true); assert.equal(o.rollBids, false);
  assert.equal(o.pumpPct, 8); assert.equal(o.chunkPct, 5); assert.equal(o.cooldownMin, 10);
  assert.match(describeElock(o), /only allows SOL to move lower and coin higher/);
});

test("roll asks: the lowest chunk of coin goes above the ladder when the position has room", () => {
  const positions = [{ key: "P", lo: 1, hi: 40, bins: bins(1, 20, "x") }];
  const p = planRoll({ positions, active: 0, side: "x", chunk: 5 });
  assert.deepEqual(p.from, [1, 5]); assert.deepEqual(p.to, [21, 25]);
  assert.deepEqual(p.removes, [{ position: "P", lo: 1, hi: 5 }]);
  assert.equal(p.adds[0].amountX, ALL); assert.equal(p.adds[0].amountY, 0n); assert.equal(p.moved, 500n);
  assert.ok(ratchetOk({ removes: p.removes.map((r) => ({ ...r, x: p.moved, y: 0n })), adds: p.adds.map((a) => ({ ...a, x: p.moved, y: 0n })) }).ok);
});

test("roll asks: with no room above, the chunk spreads over the rest of the ladder", () => {
  const positions = [{ key: "P", lo: 1, hi: 20, bins: bins(1, 20, "x") }];
  const p = planRoll({ positions, active: 0, side: "x", chunk: 5 });
  assert.deepEqual(p.from, [1, 5]); assert.deepEqual(p.to, [6, 20]);
  // only one chunk left and nowhere higher: nothing to do
  assert.equal(planRoll({ positions: [{ key: "P", lo: 1, hi: 5, bins: bins(1, 5, "x") }], active: 0, side: "x", chunk: 5 }), null);
});

test("roll asks across two positions, into a higher position", () => {
  const positions = [{ key: "A", lo: 1, hi: 3, bins: bins(1, 3, "x") }, { key: "B", lo: 4, hi: 60, bins: bins(4, 20, "x") }];
  const p = planRoll({ positions, active: 0, side: "x", chunk: 5 });
  assert.deepEqual(p.removes, [{ position: "A", lo: 1, hi: 3 }, { position: "B", lo: 4, hi: 5 }]);
  assert.equal(p.adds[0].position, "B"); assert.deepEqual(p.to, [21, 25]);
});

test("roll bids: the highest chunk of SOL goes below the wall", () => {
  const positions = [{ key: "P", lo: -40, hi: -1, bins: bins(-20, -1, "y") }];
  const p = planRoll({ positions, active: 0, side: "y", chunk: 5 });
  assert.deepEqual(p.from, [-5, -1]); assert.deepEqual(p.to, [-25, -21]);
  assert.equal(p.adds[0].amountY, ALL);
  assert.ok(ratchetOk({ removes: p.removes.map((r) => ({ ...r, y: p.moved, x: 0n })), adds: p.adds.map((a) => ({ ...a, y: p.moved, x: 0n })) }).ok);
  const tight = planRoll({ positions: [{ key: "P", lo: -20, hi: -1, bins: bins(-20, -1, "y") }], active: 0, side: "y", chunk: 5 });
  assert.deepEqual(tight.to, [-20, -6]);
});

test("planner never moves SOL up or coin down, whatever the book (random books)", () => {
  let seed = 7; const r = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 3000; i++) {
    const active = r(20) - 10, side = r(2) ? "x" : "y", chunk = 1 + r(8);
    const positions = Array.from({ length: 1 + r(3) }, (_, k) => {
      const lo = active - 40 + r(80), hi = Math.min(lo + r(69), lo + 69);
      return { key: "P" + k, lo, hi, bins: bins(lo, hi, side).filter(() => r(3) > 0) };
    });
    const p = planRoll({ positions, active, side, chunk });
    if (!p) continue;
    const xy = (v) => (side === "x" ? { x: v, y: 0n } : { x: 0n, y: v });
    assert.ok(ratchetOk({ removes: p.removes.map((q) => ({ ...q, ...xy(p.moved) })), adds: p.adds.map((q) => ({ ...q, ...xy(p.moved) })) }).ok, JSON.stringify(p, (k, v) => typeof v === "bigint" ? String(v) : v));
    const a = p.adds[0];
    assert.ok(side === "x" ? a.lo > active : a.hi < active, "never the active bin");
    const target = positions.find((q) => q.key === a.position);
    assert.ok(target.lo <= a.lo && a.hi <= target.hi && a.lo <= a.hi, "add inside one position");
  }
});

test("trigger: rolls asks only on a pump that's about to reach the coin, and not inside the cooldown", () => {
  const o = elockOpts(cfg), now = 10_000_000, step = 100;
  const pump = binsFor(8, step), chunk = binsFor(5, step);
  const positions = [{ key: "P", lo: 1, hi: 60, bins: bins(chunk, chunk + 20, "x") }];
  const samples = [{ t: now - 50 * 60_000, active: -pump }];
  assert.ok(elockDecide({ o, samples, now, positions, active: 0, binStep: step }));
  assert.equal(elockDecide({ o, samples: [{ t: now - 50 * 60_000, active: -pump + 1 }], now, positions, active: 0, binStep: step }), null, "not enough of a move");
  assert.equal(elockDecide({ o, samples, now, positions, active: 0, binStep: step, last: now - 5 * 60_000 }), null, "cooldown");
  const far = [{ key: "P", lo: 1, hi: 60, bins: bins(chunk + 5, chunk + 20, "x") }];
  assert.equal(elockDecide({ o, samples, now, positions: far, active: 0, binStep: step }), null, "coin not near yet");
  assert.equal(elockDecide({ o, samples: [{ t: now, active: pump }], now, positions: [{ key: "P", lo: -60, hi: -1, bins: bins(-chunk - 10, -1, "y") }], active: 0, binStep: step }), null, "bids off by default");
});

test("guard: only reshape, signed by this wallet, for this lock, fee capped", () => {
  const me = Keypair.generate().publicKey, program = Keypair.generate().publicKey;
  const z = PublicKey.default;
  const b = { program, address: new PublicKey(LOCK), lbPair: z, mintX: z, mintY: z, vaultX: z, vaultY: z };
  const ix = reshapeIx({ b, pair: { reserveX: z, reserveY: z }, operator: me, activeId: 0, removes: [{ position: z, lo: 1, hi: 5 }], adds: [{ position: z, lo: 6, hi: 9, amountX: 5, amountY: 0 }] });
  const tx = (ixs, payer = me) => { const t = new Transaction({ feePayer: payer, recentBlockhash: "11111111111111111111111111111111" }); t.add(...ixs); return t; };
  const cb = [ComputeBudgetProgram.setComputeUnitLimit({ units: 900_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 })];
  const ctx = { me: me.toBase58(), program: program.toBase58(), lock: LOCK };
  assert.equal(checkLockTx(tx([...cb, ix]), ctx), null);
  assert.match(checkLockTx(tx([...cb, ix], Keypair.generate().publicKey), ctx), /fee payer/);
  assert.match(checkLockTx(tx([...cb, ix]), { ...ctx, lock: Keypair.generate().publicKey.toBase58() }), /lock/);
  assert.match(checkLockTx(tx([...cb, ix]), { ...ctx, program: Keypair.generate().publicKey.toBase58() }), /unexpected program/);
  assert.match(checkLockTx(tx([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000_000 }), ix]), ctx), /priority/);
  const other = { ...ix, data: Buffer.concat([Buffer.alloc(8, 1), ix.data.subarray(8)]) };
  assert.match(checkLockTx(tx([...cb, other]), ctx), /only reshape/);
});

test("round: reads, decides, guards, simulates, then signs and sends one reshape", async () => {
  const me = Keypair.generate(), program = Keypair.generate().publicKey;
  const z = PublicKey.default;
  const b = { program, address: new PublicKey(LOCK), lbPair: z, mintX: z, mintY: z, vaultX: z, vaultY: z };
  const o = elockOpts(cfg), now = 10_000_000;
  let state = { elock: { samples: [{ t: now - 40 * 60_000, active: -10 }], last: 0 } };
  const sent = [], logs = [];
  const chain = {
    read: async () => ({ program: program.toBase58(), active: 0, binStep: 100, lockKeeper: me.publicKey.toBase58(), lockDev: "dev", sealed: true, unlocked: false,
      positions: [{ key: Keypair.generate().publicKey.toBase58(), lo: 1, hi: 60, bins: bins(2, 20, "x") }] }),
    build: async (plan) => { const t = new Transaction({ feePayer: me.publicKey, recentBlockhash: "11111111111111111111111111111111" });
      t.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 900_000 }), reshapeIx({ b, pair: { reserveX: z, reserveY: z }, operator: me.publicKey, activeId: 0, removes: plan.removes, adds: plan.adds })); return t; },
    simulate: async () => null,
  };
  const io = { o, me: me.publicKey.toBase58(), chain, signer: me, say: (m) => logs.push(m), get: () => state, put: (p) => { state = { ...state, ...p }; }, now,
    send: async (tx, signer) => { sent.push({ tx, signer }); return "SIG"; } };
  await elockRound(io);
  assert.equal(sent.length, 1); assert.match(logs.at(-1), /lifted locked coin/);
  assert.equal(state.elock.last, now); assert.equal(state.elock.rolls, 1);
  // cooldown: nothing more this round
  await elockRound({ ...io, now: now + 60_000 });
  assert.equal(sent.length, 1);
  // not the keeper: never sends
  await elockRound({ ...io, now: now + 3_600_000, chain: { ...chain, read: async () => ({ ...(await chain.read()), lockKeeper: "someone" }) } });
  assert.equal(sent.length, 1); assert.match(logs.at(-1), /isn't the lock's keeper/);
  // simulation fails: skipped, cooldown starts
  state = { elock: { samples: [{ t: now - 40 * 60_000, active: -10 }], last: 0 } };
  await elockRound({ ...io, chain: { ...chain, simulate: async () => "SolUp" } });
  assert.equal(sent.length, 1); assert.match(logs.at(-1), /would fail/);
});

test("rolls stay where the program allows them: 4x from the price, and from the highest price for SOL", () => {
  assert.deepEqual([100, 200, 400].map(depthBand), [139, 70, 35]); // depth_band_bins in morph-lock
  const o = elockOpts(cfg), samples = [{ t: 0, active: -2 }];
  const up = elockDecide({ o, samples, now: 3e6, active: 0, binStep: 400, positions: [{ key: "P", lo: 1, hi: 70, bins: bins(1, 70, "x") }] });
  assert.deepEqual([up.from, up.to], [[1, 2], [3, 35]]);
  const down = elockDecide({ o: { ...o, rollBids: true }, samples: [{ t: 0, active: 2 }], now: 3e6, active: 0, anchor: 5, binStep: 400, positions: [{ key: "P", lo: -70, hi: -1, bins: bins(-70, -1, "y") }] });
  assert.deepEqual([down.from, down.to], [[-2, -1], [-30, -3]]);
});
