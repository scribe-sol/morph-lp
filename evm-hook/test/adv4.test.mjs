// Fourth review regressions: outsider holding the price inside vault liquidity vs the honest keeper (High),
// malicious keeper walking the reference with thin wide coverage (Medium), the reference movement budget, and a
// randomized 8 h run with a "hold inside vault liquidity" outsider vs the honest keeper policy.
// Vault value is measured at the fair price 1.0 (tick 0).
import { describe, it, before, beforeEach, afterEach } from "node:test";
import {
  setup, ethers, assert, increaseTime, snapshot, revertTo, sortTokens, poolKey, balanceOf, slot0, vaultObj,
  Q96, E18, MIN_SQRT_PRICE, MAX_SQRT_PRICE, sqrtAt, floorTo, now, keeperView, honestShape, expectRevert,
} from "./helpers.mjs";

let F, snap;
const ZERO = ethers.ZeroAddress;
const vault = async (key) => vaultObj(await F.hook.vaultOf(key));
const kv = (key) => keeperView(F.hook, key);
const errs = () => [F.hook.interface, F.pm.interface];
async function swapLim(signer, key, zeroForOne, amountIn, limit) {
  const tx = await F.swapRouter.connect(signer).swap(
    key, { zeroForOne, amountSpecified: -amountIn, sqrtPriceLimitX96: limit },
    { takeClaims: false, settleUsingBurn: false }, "0x", { value: zeroForOne && key.currency0 === ZERO ? amountIn : 0n });
  return tx.wait();
}
const moveTo = async (s, key, t) => { const cur = (await slot0(F.pm, key)).tick; if (cur === t) return; await swapLim(s, key, t < cur, 10n ** 24n, sqrtAt(t + 0.5)); };
const reshapeOpen = async (key, rs, s) => (await F.hook.connect(s).reshape(key, rs, MIN_SQRT_PRICE, MAX_SQRT_PRICE)).wait();
const errName = (e) => {
  for (const i of [F.hook.interface, F.pm.interface]) { try { const p = i.parseError(e?.data ?? e?.info?.error?.data); if (p) return p.name; } catch {} }
  return e?.shortMessage ?? String(e);
};
const tryReshape = (key, rs, s) => reshapeOpen(key, rs, s).then(() => "ok", (e) => errName(e));
async function pool({ dep = 10n * E18, tickSpacing = 60, minFee = 500, pair = [0, 1] } = {}) {
  const [x, y] = sortTokens(F.tokens[pair[0]], F.tokens[pair[1]]);
  const key = poolKey(x.target, y.target, F.hook.target, { tickSpacing });
  await (await F.pm.connect(F.owner).initialize(key, Q96)).wait();
  if (dep) await (await F.hook.deposit(key, dep, dep)).wait();
  await (await F.hook.configure(key, await F.keeper.getAddress(), minFee, 20000)).wait();
  return key;
}
const fmt = (x) => (Number(x) / 1e18).toFixed(4);
const tval = async (key, s) => (await balanceOf(key.currency0, await s.getAddress())) + (await balanceOf(key.currency1, await s.getAddress()));
async function vaultValue(key) {
  const v = await vault(key);
  const [p0, p1] = await F.hook.positionAmounts(key);
  const [c0, c1] = await F.hook.claimsOf(key);
  return p0 + p1 + v.idle0 + v.idle1 + c0 + c1;
}
const pct = (a, b) => (Number(((a - b) * 1000000n) / b) / 10000).toFixed(2) + "%";

describe("fourth review regressions", () => {
  before(async () => { F = await setup(); });
  beforeEach(async () => { snap = await snapshot(); });
  afterEach(async () => { await revertTo(snap); });

  it("High: outsider pushes to ±299 inside vault liquidity and holds, 12 h vs the honest keeper (reshape every window): no loss", async () => {
    const key = await pool();
    const T = F.lp, m = 60;
    const honest = async () => tryReshape(key, honestShape(await kv(key), m), F.keeper);
    const t0 = await tval(key, T), v0 = await vaultValue(key);
    const res = { [await honest()]: 1 };
    for (let c = 0; c < 6; c++) {
      await moveTo(T, key, c % 2 === 0 ? 299 : -299);
      for (let i = 0; i < 6; i++) { await increaseTime(600); const r = await honest(); res[r] = (res[r] ?? 0) + 1; }
      await moveTo(T, key, 0);
      for (let i = 0; i < 6; i++) { await increaseTime(600); const r = await honest(); res[r] = (res[r] ?? 0) + 1; }
    }
    const t1 = await tval(key, T), v1 = await vaultValue(key);
    const a = await F.hook.anchorOf(key);
    console.log(`    honest keeper 12 h: outsider ${fmt(t1 - t0)}, vault ${fmt(v0)} -> ${fmt(v1)}, keeper ${JSON.stringify(res)}, ref budget ${a.refUsed}/${a.refBudget}`);
    assert.ok(v1 + 1000n >= v0, "no vault loss at fair");
    assert.ok(t1 <= t0, "outsider does not profit");
  });

  it("High, old 'wait while covered' keeper: the budget stops the band being reused; loss stops growing after it is spent", async () => {
    const key = await pool({ pair: [0, 2] });
    const T = F.lp, m = 60;
    const lazy = async () => { const b = await kv(key); if (!b.near && b.covered) return "wait"; return tryReshape(key, honestShape(b, m), F.keeper); };
    const v0 = await vaultValue(key);
    await lazy();
    const after = [];
    for (let c = 0; c < 6; c++) {
      await moveTo(T, key, c % 2 === 0 ? 299 : -299);
      for (let i = 0; i < 6; i++) { await increaseTime(600); await lazy(); }
      await moveTo(T, key, 0);
      for (let i = 0; i < 6; i++) { await increaseTime(600); await lazy(); }
      after.push(await vaultValue(key));
    }
    const a = await F.hook.anchorOf(key);
    console.log(`    lazy keeper per 2 h cycle: ${after.map((x) => pct(x, v0)).join(", ")}; budget ${a.refUsed}/${a.refBudget}`);
    assert.equal(a.refUsed, a.refBudget, "budget spent -> reference frozen");
    assert.ok(after[5] + 1000n >= after[2], "no further loss once the budget is spent");
    assert.ok(after[5] * 10000n >= v0 * 9400n, "total loss within 2 x maxAnchorDrift (6%)");
  });

  it("Medium: malicious keeper with thin wide coverage, 12 h, never acked: wide edges rejected, no loss", async () => {
    const key = await pool();
    const K = F.keeper, T = F.trader, m = 60, D = 300;
    const v0 = await vaultValue(key), t0 = await tval(key, T);
    const log = [await tryReshape(key, [{ tickLower: 0, tickUpper: m, weightBps: 2000 }, { tickLower: m, tickUpper: 18000, weightBps: 4000 }, { tickLower: -18000, tickUpper: 0, weightBps: 4000 }], K)];
    for (let r = 0; r < 3; r++) {
      for (const dir of [1, -1]) {
        await moveTo(T, key, dir * (D + 100));
        await increaseTime((D * 2 + 60) * 10);
        await moveTo(T, key, dir * D);
        const rs = dir > 0
          ? [{ tickLower: D, tickUpper: D + m, weightBps: 2000 }, { tickLower: D - m, tickUpper: D, weightBps: 6000 }, { tickLower: D + m, tickUpper: D + 16980, weightBps: 2000 }]
          : [{ tickLower: -D, tickUpper: -D + m, weightBps: 2000 }, { tickLower: -D + m, tickUpper: -D + 2 * m, weightBps: 6000 }, { tickLower: -D - 16980, tickUpper: -D, weightBps: 2000 }];
        const r1 = await tryReshape(key, rs, K);
        await moveTo(T, key, 0);
        await increaseTime(601);
        const b = await kv(key);
        const r2 = await tryReshape(key, [{ tickLower: b.bidEdge - 16980, tickUpper: b.bidEdge, weightBps: 5000 }, { tickLower: b.askEdge, tickUpper: b.askEdge + 16980, weightBps: 5000 }], K);
        log.push(`${dir > 0 ? "+" : "-"}: drain ${r1}, wide edges ${r2}, ref ${b.ref}`);
        assert.notEqual(r2, "ok", "thin wide edges are rejected");
      }
    }
    const v1 = await vaultValue(key), t1 = await tval(key, T);
    console.log(`    ${log.join(" | ")}\n    vault ${fmt(v0)} -> ${fmt(v1)}, attacker ${fmt(t1 - t0)}`);
    assert.ok(v1 + 1000n >= v0 && t1 <= t0);
  });

  it("Medium, smart variant: dense narrow coverage walk + near drain; loss capped by the budget, frozen until ack", async () => {
    const key = await pool({ pair: [1, 2] });
    const K = F.keeper, T = F.trader, m = 60, D = 300;
    const v0 = await vaultValue(key), t0 = await tval(key, T);
    const vals = [];
    for (let r = 0; r < 3; r++) {
      for (const dir of [1, -1]) {
        await increaseTime(601);
        let b = await kv(key);
        // dense narrow ranges next to the price so a held price counts as covered
        const L = floorTo(Math.min(b.tick, b.ref), m), U = floorTo(Math.max(b.tick, b.ref), m) + m;
        const walk = b.near
          ? [{ tickLower: L, tickUpper: U, weightBps: 2000 }, { tickLower: L - 8 * m, tickUpper: L, weightBps: 4000 }, { tickLower: U, tickUpper: U + 8 * m, weightBps: 4000 }]
          : [{ tickLower: b.bidEdge - 8 * m, tickUpper: b.bidEdge, weightBps: 5000 }, { tickLower: b.askEdge, tickUpper: b.askEdge + 8 * m, weightBps: 5000 }];
        await tryReshape(key, walk, K);
        await moveTo(T, key, b.ref + dir * D);
        await increaseTime(2 * 3600); // hold inside dense vault liquidity
        await moveTo(T, key, (await kv(key)).ref);
        await increaseTime(601);
        b = await kv(key);
        const Lb = floorTo(Math.min(b.tick, b.ref), m);
        const drain = dir > 0
          ? [{ tickLower: Lb, tickUpper: Lb + m, weightBps: 2000 }, { tickLower: Lb - m, tickUpper: Lb, weightBps: 8000 }]
          : [{ tickLower: Lb, tickUpper: Lb + m, weightBps: 2000 }, { tickLower: Lb + m, tickUpper: Lb + 2 * m, weightBps: 8000 }];
        await tryReshape(key, drain, K);
        await moveTo(T, key, 0);
        vals.push(await vaultValue(key));
      }
    }
    const a = await F.hook.anchorOf(key);
    const v1 = await vaultValue(key), t1 = await tval(key, T);
    console.log(`    smart walk per swing: ${vals.map((x) => pct(x, v0)).join(", ")}; budget ${a.refUsed}/${a.refBudget}; attacker ${fmt(t1 - t0)}`);
    assert.ok(a.refUsed <= a.refBudget);
    assert.ok(vals.every((x) => x * 10000n >= v0 * 9400n), "loss within 2 x maxAnchorDrift (6%) at every point");
    assert.ok(v1 + 1000n >= vals[3], "no further loss after the budget is spent");
  });

  it("budget: cumulative reference movement capped at 2 x maxAnchorDrift, frozen until the owner acks", async () => {
    const key = await pool();
    await reshapeOpen(key, [{ tickLower: -3000, tickUpper: 3000, weightBps: 10000 }], F.owner); // owner ranges count
    let a = await F.hook.anchorOf(key);
    assert.equal(Number(a.refBudget), 600);
    await moveTo(F.trader, key, 200);
    await increaseTime(3600);
    assert.equal((await kv(key)).ref, 200);
    await moveTo(F.trader, key, -250);
    await increaseTime(3 * 3600);
    let b = await kv(key);
    a = await F.hook.anchorOf(key);
    assert.equal(b.ref, -200, "200 up + 400 down = 600 = budget");
    assert.equal(Number(a.refUsed), 600);
    await moveTo(F.trader, key, 250);
    await increaseTime(5 * 3600);
    assert.equal((await kv(key)).ref, -200, "frozen while the budget is spent");
    await expectRevert(F.hook.connect(F.keeper).ackReference(key), "NotOwner", errs());
    await (await F.hook.ackReference(key)).wait();
    a = await F.hook.anchorOf(key);
    assert.equal(Number(a.anchorTick), -200);
    assert.equal(Number(a.refUsed), 0);
    await increaseTime(3600);
    assert.equal((await kv(key)).ref, 100, "moves again after the ack, up to the new band (-200 + 300)");
  });

  it("randomized 8 h: 'hold inside vault liquidity' outsider vs the honest keeper policy, three setups", async () => {
    for (const [ts, seed0, pair] of [[60, 21, [0, 1]], [10, 33, [0, 2]], [200, 45, [1, 2]]]) {
      const key = await pool({ tickSpacing: ts, pair });
      let seed = seed0;
      const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
      const honest = async () => tryReshape(key, honestShape(await kv(key), ts), F.keeper);
      await honest();
      const A = F.lp;
      const t0 = await tval(key, A), v0 = await vaultValue(key);
      let elapsed = 0, ok = 0;
      const why = {};
      while (elapsed < 8 * 3600) {
        if (rnd(3) > 0) await moveTo(A, key, (rnd(2) ? 1 : -1) * (1 + rnd(320))); // push into vault liquidity (fair = 0)
        const hold = 600 * (1 + rnd(6)); // hold 10-60 min while the honest keeper reshapes every window
        for (let w = 0; w < hold; w += 600) { await increaseTime(600); const r = await honest(); if (r === "ok") ok++; why[r] = (why[r] ?? 0) + 1; }
        elapsed += hold;
        if (rnd(2)) await moveTo(A, key, 0); // back to fair
      }
      await moveTo(A, key, 0);
      const t1 = await tval(key, A), v1 = await vaultValue(key);
      const a = await F.hook.anchorOf(key);
      console.log(`    spacing ${ts}: ${ok} honest reshapes, vault ${fmt(v0)} -> ${fmt(v1)}, outsider ${fmt(t1 - t0)}, budget ${a.refUsed}/${a.refBudget} ${JSON.stringify(why)}`);
      assert.ok(v1 + 1000n >= v0, "no vault loss at fair");
      assert.ok(t1 <= t0, "outsider does not profit");
      assert.ok(ok >= 15, "honest keeper keeps working");
    }
  });
});
