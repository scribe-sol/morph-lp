// Regression tests from the second security review (H-1 slice cycle, outsider freeze, M-1 hook-blocked token,
// edges) plus a randomized malicious-keeper test. The vault is valued at the fair price 1.0 (tick 0): the attacker
// always trades the pool back to fair, as outside arbitrage would.
import { describe, it, before, beforeEach, afterEach } from "node:test";
import {
  setup, ethers, assert, expectRevert, increaseTime, snapshot, revertTo, sortTokens, poolKey,
  balanceOf, slot0, vaultObj, Q96, E18, MIN_SQRT_PRICE, MAX_SQRT_PRICE, sqrtAt, floorTo,
  keeperView, randomShape,
} from "./helpers.mjs";

let F, snap;
const ZERO = ethers.ZeroAddress;
const wrapped = new ethers.Interface(["error WrappedError(address target, bytes4 selector, bytes reason, bytes details)"]);
const errs = () => [F.hook.interface, wrapped, F.pm.interface];
const vault = async (key) => vaultObj(await F.hook.vaultOf(key));
const refTick = async (key) => Number((await F.hook.referenceOf(key)).tick);
const ceilTo = (t, s) => Math.ceil(t / s) * s;
const fmt = (x) => (Number(x) / 1e18).toFixed(6);
const who = (s) => s.getAddress();
const tval = async (key, s) => (await balanceOf(key.currency0, await who(s))) + (await balanceOf(key.currency1, await who(s)));
const errName = (e) => {
  for (const i of [F.hook.interface, F.pm.interface]) {
    try {
      const p = i.parseError(e?.data ?? e?.info?.error?.data);
      if (p) return p.name;
    } catch {}
  }
  return e?.shortMessage ?? String(e);
};

async function swapLim(signer, key, zeroForOne, amountIn, limit) {
  const tx = await F.swapRouter.connect(signer).swap(
    key, { zeroForOne, amountSpecified: -amountIn, sqrtPriceLimitX96: limit },
    { takeClaims: false, settleUsingBurn: false }, "0x", { value: zeroForOne && key.currency0 === ZERO ? amountIn : 0n });
  return tx.wait();
}
/** move the pool price to (just inside) `target` tick, paying whatever it costs */
async function moveTo(signer, key, target) {
  const { tick } = await slot0(F.pm, key);
  if (tick === target) return;
  await swapLim(signer, key, target < tick, 10n ** 24n, sqrtAt(target + 0.5));
}
const reshapeOpen = async (key, rs, s) => (await F.hook.connect(s).reshape(key, rs, MIN_SQRT_PRICE, MAX_SQRT_PRICE)).wait();
const tryReshape = (key, rs, s) => reshapeOpen(key, rs, s).then(() => "ok", (e) => errName(e));

async function pool({ dep = 10n * E18, tickSpacing = 60, a = F.tokens[0], b = F.tokens[1] } = {}) {
  const [x, y] = sortTokens(a, b);
  const key = poolKey(x.target, y.target, F.hook.target, { tickSpacing });
  await (await F.pm.connect(F.owner).initialize(key, Q96)).wait();
  if (dep) await (await F.hook.deposit(key, dep, dep)).wait();
  await (await F.hook.configure(key, await F.keeper.getAddress(), 500, 20000)).wait();
  return key;
}
async function vaultValue(key) {
  const v = await vault(key);
  const [p0, p1] = await F.hook.positionAmounts(key);
  const [c0, c1] = await F.hook.claimsOf(key);
  return p0 + p1 + v.idle0 + v.idle1 + c0 + c1; // valued at fair price 1.0
}
async function lowerFeeTo500(key) {
  for (const f of [1250, 625, 500]) {
    await (await F.hook.connect(F.keeper).setFee(key, f)).wait();
    await increaseTime(300);
  }
}

async function sliceCycles(lowFee, cycles) {
  const key = await pool();
  const K = F.keeper, T = F.trader, m = 60;
  if (lowFee) await lowerFeeTo500(key);
  // thinnest core the rules allow + a huge straddle (reviewer's "cheap to walk" setup)
  assert.equal(await tryReshape(key, [{ tickLower: -19980, tickUpper: 19980, weightBps: 10000 }], K), "CoreTooThin");
  await reshapeOpen(key, [{ tickLower: -120, tickUpper: 120, weightBps: 2000 }, { tickLower: -19980, tickUpper: 19980, weightBps: 8000 }], K);
  const v0 = await vaultValue(key), t0 = await tval(key, T);
  const outcomes = {};
  for (let c = 0; c < cycles; c++) {
    await increaseTime(61);
    const ref = await refTick(key);
    const base = floorTo(ref, m);
    const up = c % 2 === 0;
    // (1) reviewer's slice: push 179 ticks, straddle from ref to just past the price, arb back
    await moveTo(T, key, up ? base + 179 : base - 179);
    const { tick } = await slot0(F.pm, key);
    const st = up ? { tickLower: base, tickUpper: floorTo(tick, m) + m, weightBps: 8000 } : { tickLower: floorTo(tick, m), tickUpper: base + m, weightBps: 8000 };
    const r1 = await tryReshape(key, [st, { tickLower: base - 19800, tickUpper: base - 18000, weightBps: 1000 }, { tickLower: base + 18000, tickUpper: base + 19800, weightBps: 1000 }], K);
    outcomes[r1] = (outcomes[r1] ?? 0) + 1;
    // (2) best allowed variant: push to just inside d and put everything in a narrow straddle around both
    const b = await F.hook.keeperBounds(key);
    const d = Number(b.d);
    await moveTo(T, key, up ? ref + d - 1 : ref - d + 1);
    const r2 = await tryReshape(key, [{ tickLower: base - m, tickUpper: base + 2 * m, weightBps: 10000 }], K);
    outcomes["near:" + r2] = (outcomes["near:" + r2] ?? 0) + 1;
    // (3) trade back to fair
    await moveTo(T, key, 0);
  }
  const v1 = await vaultValue(key), t1 = await tval(key, T);
  console.log(`    fee ${lowFee ? 500 : 2500}, ${cycles} cycles: vault ${fmt(v0)} -> ${fmt(v1)}, attacker ${fmt(t1 - t0)}, keeper results ${JSON.stringify(outcomes)}`);
  assert.ok(v1 + BigInt(cycles) * 100n >= v0, "vault does not lose value at the fair price");
  assert.ok(t1 <= t0, "attacker does not profit");
}

describe("second review regressions", () => {
  before(async () => { F = await setup(); });
  beforeEach(async () => { snap = await snapshot(); });
  afterEach(async () => { await revertTo(snap); });

  it("H-1 SLICE cycle at fee 2500: 60 cycles, vault keeps its value", async () => {
    await sliceCycles(false, 60);
  });

  it("H-1 SLICE cycle at fee 500: 60 cycles, vault keeps its value", async () => {
    await sliceCycles(true, 60);
  });

  it("randomized malicious keeper + attacker: vault value at fair never drops beyond rounding", async () => {
    for (const [lowFee, tickSpacing, seed0, other] of [[false, 60, 11, 1], [true, 60, 29, 2], [true, 10, 47, 1]]) {
      const key = await pool({ tickSpacing, b: F.tokens[other] });
      if (lowFee) await lowerFeeTo500(key);
      let seed = seed0;
      const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
      await reshapeOpen(key, randomShape(await keeperView(F.hook, key), tickSpacing, rnd), F.keeper);
      let prev = await vaultValue(key);
      const t0 = await tval(key, F.trader);
      let placed = 0;
      for (let c = 0; c < 40; c++) {
        await increaseTime(1 + rnd(700));
        const ref = await refTick(key);
        const d = Number((await F.hook.keeperBounds(key)).d);
        const dist = rnd(2) ? 1 + rnd(Math.max(1, d - 1)) : d + 1 + rnd(250);
        await moveTo(F.trader, key, rnd(2) ? ref + dist : ref - dist);
        const r = await tryReshape(key, randomShape(await keeperView(F.hook, key), tickSpacing, rnd), F.keeper);
        if (r === "ok") placed++;
        else assert.ok(["TooSoon", "KeeperTooSoon", "AnchorDrift"].includes(r), `unexpected revert ${r}`);
        await moveTo(F.trader, key, 0);
        const now = await vaultValue(key);
        assert.ok(now + 100n >= prev, `cycle ${c}: vault ${fmt(prev)} -> ${fmt(now)}`);
        prev = now;
      }
      const t1 = await tval(key, F.trader);
      console.log(`    fee ${lowFee ? 500 : 2500}, spacing ${tickSpacing}: ${placed}/40 keeper reshapes placed, vault ${fmt(prev)}, attacker ${fmt(t1 - t0)}`);
      assert.ok(placed >= 5, "the random shapes really get placed");
      assert.ok(t1 <= t0, "attacker does not profit");
    }
  });

  it("outsider block-boundary sandwich no longer moves the reference (time-weighted)", async () => {
    const key = await pool();
    await reshapeOpen(key, [{ tickLower: -120, tickUpper: 120, weightBps: 4000 }, { tickLower: -1200, tickUpper: -180, weightBps: 3000 }, { tickLower: 180, tickUpper: 1200, weightBps: 3000 }], F.keeper);
    const T = F.lp; // an outsider with tokens, not the keeper
    await swapLim(T, key, false, 10n ** 24n, sqrtAt(300.5)); // end of block N
    await swapLim(T, key, true, 10n ** 24n, sqrtAt(0.5)); // first swap of N+1: observes 300, held 1 s
    await increaseTime(1800);
    assert.ok(Math.abs(await refTick(key)) <= 1, `reference ${await refTick(key)}`);
  });

  it("griefing: an hour of sandwiches every 5 minutes does not freeze the keeper", async () => {
    const key = await pool();
    await reshapeOpen(key, [{ tickLower: -120, tickUpper: 120, weightBps: 4000 }, { tickLower: -1200, tickUpper: -180, weightBps: 3000 }, { tickLower: 180, tickUpper: 1200, weightBps: 3000 }], F.keeper);
    for (let i = 0; i < 12; i++) {
      await swapLim(F.trader, key, false, 10n ** 24n, sqrtAt(600.5));
      await swapLim(F.trader, key, true, 10n ** 24n, sqrtAt(0.5));
      await increaseTime(300);
    }
    const ref = await refTick(key);
    assert.ok(Math.abs(ref) <= 6, `reference ${ref}`);
    await reshapeOpen(key, [{ tickLower: -120, tickUpper: 120, weightBps: 4000 }, { tickLower: -1200, tickUpper: -180, weightBps: 3000 }, { tickLower: 180, tickUpper: 1200, weightBps: 3000 }], F.keeper);
  });

  it("M-1 residual fixed: a token that blocks the HOOK no longer bricks exit or the other token", async () => {
    const key = await pool({ a: F.blockable, b: F.tokens[0], dep: 5n * E18 });
    await reshapeOpen(key, [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }], F.owner);
    await (await F.blockable.setBlocked(F.hook.target, true)).wait();
    await (await F.hook.exit(key)).wait();
    const other = key.currency0 === F.blockable.target ? key.currency1 : key.currency0;
    const to = await F.owner.getAddress();
    const b = await balanceOf(other, to);
    await (await F.hook.claim(key, other, to)).wait();
    assert.ok((await balanceOf(other, to)) - b > 4n * E18);
  });

  it("exit/claim edges: claim twice, claim then withdraw, keeper blocked after exit, wrong currency", async () => {
    const key = await pool();
    await reshapeOpen(key, [{ tickLower: -240, tickUpper: 240, weightBps: 10000 }], F.keeper);
    await (await F.hook.exit(key)).wait();
    const to = ethers.Wallet.createRandom().address;
    await (await F.hook.claim(key, key.currency0, to)).wait();
    await (await F.hook.claim(key, key.currency0, to)).wait(); // second claim pays 0
    await expectRevert(F.hook.claim(key, F.tokens[2].target, to), "WrongCurrency", errs());
    const g0 = await balanceOf(key.currency0, to);
    await (await F.hook.withdraw(key, to)).wait(); // pays the remaining currency1 claims
    assert.equal(await balanceOf(key.currency0, to), g0);
    assert.ok((await balanceOf(key.currency1, to)) > 9n * E18);
    assert.equal(await vaultValue(key), 0n);
    assert.equal(await balanceOf(key.currency0, F.hook.target), 0n);
    assert.equal(await balanceOf(key.currency1, F.hook.target), 0n);
    await increaseTime(600);
    await expectRevert(reshapeOpen(key, [{ tickLower: -240, tickUpper: 240, weightBps: 10000 }], F.keeper), "IsPaused", errs());
  });

  it("exit, unpause, reshape folds the ERC6909 claims back into liquidity", async () => {
    const key = await pool();
    await reshapeOpen(key, [{ tickLower: -240, tickUpper: 240, weightBps: 10000 }], F.owner);
    const before = await vaultValue(key);
    await (await F.hook.exit(key)).wait();
    const [c0, c1] = await F.hook.claimsOf(key);
    assert.ok(c0 > 0n && c1 > 0n);
    await (await F.hook.unpause(key)).wait();
    await increaseTime(60);
    await reshapeOpen(key, [{ tickLower: -240, tickUpper: 240, weightBps: 10000 }], F.owner);
    const [d0, d1] = await F.hook.claimsOf(key);
    assert.equal(d0 + d1, 0n);
    assert.ok(before - (await vaultValue(key)) <= 4n);
  });

  it("ownership: accept clears keeper; old owner cannot accept", async () => {
    const key = await pool();
    await (await F.hook.transferOwnership(key, await F.lp.getAddress())).wait();
    await (await F.hook.configure(key, await F.keeper.getAddress(), 100, 50000)).wait();
    await (await F.hook.connect(F.lp).acceptOwnership(key)).wait();
    assert.equal((await vault(key)).keeper, ZERO);
    await expectRevert(F.hook.connect(F.keeper).setFee(key, 3000), "NotKeeperOrOwner", errs());
    await expectRevert(F.hook.connect(F.owner).acceptOwnership(key), "NotPendingOwner", errs());
  });

  it("admin: revocation does not affect existing vaults; openBeta is one way and reverts twice", async () => {
    const key = await pool();
    await (await F.hook.connect(F.admin).setAllowedInitializer(await F.owner.getAddress(), false)).wait();
    await reshapeOpen(key, [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }], F.owner);
    await (await F.hook.withdraw(key, await F.owner.getAddress())).wait();
    await (await F.hook.connect(F.admin).openBeta()).wait();
    await expectRevert(F.hook.connect(F.admin).setAllowedInitializer(await F.trader.getAddress(), false), "BetaIsOpen", errs());
    await expectRevert(F.hook.connect(F.admin).openBeta(), "BetaIsOpen", errs());
  });
});
