// Adversarial / regression tests from the security review (H-1, M-1, L-1, L-2) plus the reviewer's fuzz and
// edge tests. Uses the same fixture as hook.test.mjs.
import { describe, it, before, beforeEach, afterEach } from "node:test";
import {
  setup, provider, ethers, assert, expectRevert, increaseTime, snapshot, revertTo, sortTokens, poolKey,
  balanceOf, slot0, vaultObj, Q96, E18, MIN_SQRT_PRICE, MAX_SQRT_PRICE, sqrtAt, floorTo, now,
  keeperView, honestShape,
} from "./helpers.mjs";

let F, snap;
const ZERO = ethers.ZeroAddress;
const vault = async (key) => vaultObj(await F.hook.vaultOf(key));
const errs = () => [F.hook.interface, wrapped];
const wrapped = new ethers.Interface(["error WrappedError(address target, bytes4 selector, bytes reason, bytes details)"]);
const refTick = async (key) => Number((await F.hook.referenceOf(key)).tick);

async function swapLim(signer, key, zeroForOne, amountIn, limit) {
  const tx = await F.swapRouter.connect(signer).swap(
    key, { zeroForOne, amountSpecified: -amountIn, sqrtPriceLimitX96: limit },
    { takeClaims: false, settleUsingBurn: false }, "0x", { value: zeroForOne && key.currency0 === ZERO ? amountIn : 0n });
  return tx.wait();
}
async function reshapeOpen(key, rs, signer) {
  return (await F.hook.connect(signer).reshape(key, rs, MIN_SQRT_PRICE, MAX_SQRT_PRICE)).wait();
}
async function pool({ dep = 10n * E18, keeper = true, tickSpacing = 60 } = {}) {
  const [a, b] = sortTokens(F.tokens[0], F.tokens[1]);
  const key = poolKey(a.target, b.target, F.hook.target, { tickSpacing });
  await (await F.pm.connect(F.owner).initialize(key, Q96)).wait();
  if (dep) await (await F.hook.deposit(key, dep, dep)).wait();
  if (keeper) await (await F.hook.configure(key, await F.keeper.getAddress(), 500, 20000)).wait();
  return key;
}
/** A shape that satisfies every keeper rule in both regimes (price near or away from the reference): bids and
 *  asks only, with a narrow (core) piece next to the reference on each side and one spacing of slack. */
async function validKeeperRanges(key) {
  const s = Number(key.tickSpacing);
  const b = await F.hook.keeperBounds(key);
  const lo = Math.min(Number(b.tick), Number(b.ref));
  const hi = Math.max(Number(b.tick), Number(b.ref));
  const bidTop = floorTo(lo, s) - 2 * s;
  const askBot = floorTo(hi, s) + 3 * s;
  return [
    { tickLower: bidTop - 6 * s, tickUpper: bidTop, weightBps: 2500 },
    { tickLower: bidTop - 20 * s, tickUpper: bidTop - 6 * s, weightBps: 2500 },
    { tickLower: askBot, tickUpper: askBot + 6 * s, weightBps: 2500 },
    { tickLower: askBot + 6 * s, tickUpper: askBot + 20 * s, weightBps: 2500 },
  ];
}
async function value(key, who) {
  return (await balanceOf(key.currency0, who)) + (await balanceOf(key.currency1, who)); // price ~1
}
async function vaultValue(key) {
  const v = await vault(key);
  const [p0, p1] = await F.hook.positionAmounts(key);
  const [c0, c1] = await F.hook.claimsOf(key);
  return p0 + p1 + v.idle0 + v.idle1 + c0 + c1; // valued at the fair price 1.0 (tick 0)
}

describe("security review regressions", () => {
  before(async () => { F = await setup(); });
  beforeEach(async () => { snap = await snapshot(); });
  afterEach(async () => { await revertTo(snap); });

  it("H-1 walk attack: keeper cannot park liquidity away from the reference, walking costs money, drain reshape reverts", async () => {
    const key = await pool();
    const K = F.keeper;
    const T = F.trader; // attacker's trading wallet
    // (a) reviewer's step: park everything ±18000 ticks away -> no core near the reference
    await expectRevert(reshapeOpen(key, [
      { tickLower: 18000, tickUpper: 19980, weightBps: 5000 },
      { tickLower: -19980, tickUpper: -18000, weightBps: 5000 },
    ], K), "CoreTooThin", errs());
    // a single huge straddle is not "core" either (core ranges are <= 8 spacings wide)
    await expectRevert(reshapeOpen(key, [{ tickLower: -19980, tickUpper: 19980, weightBps: 10000 }], K), "CoreTooThin", errs());
    // most hostile shape still allowed: the minimum 20% narrow core, the rest far away
    await reshapeOpen(key, [
      { tickLower: -60, tickUpper: 60, weightBps: 2000 },
      { tickLower: 18000, tickUpper: 19980, weightBps: 4000 },
      { tickLower: -19980, tickUpper: -18000, weightBps: 4000 },
    ], K);
    const vault0 = await vaultValue(key);
    const start = await value(key, await T.getAddress());
    // (b) 1-wei swaps no longer walk the price: the core liquidity absorbs them
    for (let i = 1; i <= 5; i++) await swapLim(T, key, false, 1n, sqrtAt(190 * i));
    assert.ok((await slot0(F.pm, key)).tick <= 1, "1-wei swaps cannot move the price through core liquidity");
    // real-money walk, 190 ticks per ~12 s block for 21 blocks (as in the review)
    let cur = 0;
    for (let i = 0; i < 21; i++) {
      cur += 190;
      await increaseTime(11);
      await swapLim(T, key, false, 100n * E18, sqrtAt(cur));
    }
    const p = await slot0(F.pm, key);
    assert.ok(p.tick > 3500, `walked to ${p.tick}`);
    assert.ok((await refTick(key)) <= 30, `reference barely moved: ${await refTick(key)}`);
    await increaseTime(600);
    // (c) bids just below the inflated price: rejected (reference still far away)
    const top = floorTo(p.tick, 60);
    await expectRevert(reshapeOpen(key, [
      { tickLower: top - 120, tickUpper: top, weightBps: 5000 },
      { tickLower: top + 3000, tickUpper: top + 6000, weightBps: 5000 },
    ], K), "AnchorDrift", errs());
    // attacker unwinds to the fair price: net loss (paid fees, bought the core above fair)
    await swapLim(T, key, true, 100n * E18, sqrtAt(0));
    const end = await value(key, await T.getAddress());
    console.log(`    walk attack: attacker P&L ${ethers.formatEther(end - start)}, vault ${ethers.formatEther(vault0)} -> ${ethers.formatEther(await vaultValue(key))}`);
    assert.ok(end <= start, `attacker P&L ${ethers.formatEther(end - start)}`);
    assert.ok((await vaultValue(key)) >= vault0, "vault not drained (earned fees)");
  });

  it("H-1 single 199-tick push: keeper bids above the reference revert; owner may (bypass)", async () => {
    const key = await pool();
    await reshapeOpen(key, [{ tickLower: 600, tickUpper: 1200, weightBps: 5000 }, { tickLower: -1200, tickUpper: -600, weightBps: 5000 }], F.owner);
    await increaseTime(600);
    await swapLim(F.trader, key, false, 1n, sqrtAt(199)); // free push through the owner's gap
    assert.ok((await slot0(F.pm, key)).tick >= 190);
    const attack = [{ tickLower: 120, tickUpper: 180, weightBps: 5000 }, { tickLower: 600, tickUpper: 1200, weightBps: 5000 }];
    await expectRevert(reshapeOpen(key, attack, F.keeper), "SideRule", errs());
    await reshapeOpen(key, attack, F.owner); // owner's own money: reference rules do not apply
  });

  it("price away from the reference (> d): only bids below and asks above both; no range may hold the price", async () => {
    const key = await pool();
    await reshapeOpen(key, [{ tickLower: 600, tickUpper: 1200, weightBps: 5000 }, { tickLower: -1200, tickUpper: -600, weightBps: 5000 }], F.owner);
    await increaseTime(600);
    await swapLim(F.trader, key, false, 1n, sqrtAt(150)); // price 150, reference 0, d = 5 (minFee 500)
    const b = await F.hook.keeperBounds(key);
    assert.equal(Number(b.ref), 0);
    assert.equal(Number(b.d), 5);
    assert.equal(b.near, false);
    const K = F.keeper;
    const bid = { tickLower: -480, tickUpper: 0, weightBps: 5000 }; // edge: ends exactly at floor(min(tick, ref)), <= 8 spacings
    const ask = { tickLower: 180, tickUpper: 660, weightBps: 5000 }; // edge: starts exactly at ceil(max(tick+1, ref))
    const e = await F.hook.keeperBounds(key);
    assert.equal(Number(e.bidEdge), 0);
    assert.equal(Number(e.askEdge), 180);
    assert.equal(e.spotCovered, false);
    const cases = [
      ["bid ends above min(price, ref)", [{ ...bid, tickUpper: 60 }, ask], "SideRule"],
      ["ask starts below max(price, ref)", [bid, { ...ask, tickLower: 120 }], "SideRule"],
      ["bids leave a gap below the reference", [{ ...bid, tickUpper: -60 }, ask], "EdgeGap"],
      ["asks leave a gap above the price", [bid, { ...ask, tickLower: 240 }], "EdgeGap"],
      ["edge bid wider than 8 spacings does not count", [{ ...bid, tickLower: -1200 }, ask], "EdgeGap"],
      ["edge ask under 10% of currency0 weight", [{ ...bid, weightBps: 5000 }, { ...ask, tickUpper: 240, weightBps: 400 }, { tickLower: 240, tickUpper: 1200, weightBps: 4600 }], "EdgeGap"],
      ["range holding price and reference (reviewer's slice)", [{ tickLower: 0, tickUpper: 180, weightBps: 5000 }, bid], "SideRule"],
      ["range holding the price only", [{ tickLower: 120, tickUpper: 180, weightBps: 5000 }, bid], "SideRule"],
      ["range beyond MAX_TICK_DISTANCE of reference", [bid, { ...ask, tickUpper: 20100 }], "BadRanges"],
    ];
    for (const [name, rs, err] of cases) {
      await expectRevert(reshapeOpen(key, rs, K), err, errs()).catch((x) => { throw new Error(name + ": " + x.message); });
    }
    // compliant: edges on both sides, no straddle
    await reshapeOpen(key, [bid, ask], K);
  });

  it("price near the reference (<= d): narrow core >= 20% per currency; wide straddles do not count", async () => {
    const key = await pool();
    const K = F.keeper;
    const core = { tickLower: -120, tickUpper: 120, weightBps: 4000 }; // 4 spacings, holds price and reference
    const bid = { tickLower: -1200, tickUpper: -60, weightBps: 3000 };
    const ask = { tickLower: 60, tickUpper: 1200, weightBps: 3000 };
    assert.equal((await F.hook.keeperBounds(key)).near, true);
    await expectRevert(reshapeOpen(key, [{ ...core, weightBps: 1000 }, { ...bid, weightBps: 1000 }, { tickLower: 3000, tickUpper: 6000, weightBps: 8000 }], K), "CoreTooThin", errs());
    await expectRevert(reshapeOpen(key, [{ ...core, weightBps: 1000 }, { tickLower: -6000, tickUpper: -3000, weightBps: 8000 }, { ...ask, weightBps: 1000 }], K), "CoreTooThin", errs());
    await expectRevert(reshapeOpen(key, [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }], K), "CoreTooThin", errs()); // 20 spacings wide
    await expectRevert(reshapeOpen(key, [{ tickLower: -60, tickUpper: 0, weightBps: 5000 }, { ...ask, weightBps: 5000 }], K), "CoreTooThin", errs()); // no straddle holds the price
    await reshapeOpen(key, [core, bid, ask], K);
    await increaseTime(600);
    await reshapeOpen(key, [{ ...core, weightBps: 2000 }, { ...bid, weightBps: 4000 }, { ...ask, weightBps: 4000 }], K); // exactly 20% + narrow bid/ask parts
    // d follows the owner's minFee bound: minFee 2000 -> d = 20 ticks
    await (await F.hook.configure(key, await K.getAddress(), 2000, 20000)).wait();
    assert.equal(Number((await F.hook.keeperBounds(key)).d), 20);
  });

  it("slow reference: a genuine trend keeps the honest keeper working; past the anchor band it waits for the owner's ack", async () => {
    const key = await pool();
    await reshapeOpen(key, [{ tickLower: -3000, tickUpper: 3000, weightBps: 10000 }], F.owner);
    const view = () => keeperView(F.hook, key);
    let target = 0;
    for (let m = 1; m <= 40; m++) {
      await increaseTime(60);
      target += 5; // 5 ticks / minute
      await swapLim(F.trader, key, false, 10n * E18, sqrtAt(target));
      if (m % 10 === 0) await reshapeOpen(key, honestShape(await view(), 60), F.keeper);
    }
    let b = await view();
    assert.ok(b.tick >= 195 && b.ref >= 120, `price ${b.tick}, reference ${b.ref} followed the trend`);
    // a genuine jump through vault liquidity past the anchor band (0 +- 300): keeper waits, owner acks
    await increaseTime(600);
    await swapLim(F.trader, key, false, 100n * E18, sqrtAt(b.tick + 400));
    b = await view();
    assert.equal(b.covered, true, "the jump ended inside vault asks");
    await expectRevert(reshapeOpen(key, honestShape(b, 60), F.keeper), "AnchorDrift", errs());
    // while the price sits inside vault liquidity the reference moves 30 ticks per 5 minutes, up to the band edge
    const r0 = b.ref;
    await increaseTime(300);
    assert.equal((await view()).ref - r0, 30);
    await increaseTime(3600);
    assert.equal((await view()).ref, 300, "clamped to anchor + maxAnchorDrift");
    await (await F.hook.ackReference(key)).wait();
    await increaseTime(3600);
    await reshapeOpen(key, honestShape(await view(), 60), F.keeper);
  });

  it("reference has no banked allowance and ignores prices held for seconds", async () => {
    const key = await pool();
    await reshapeOpen(key, [{ tickLower: -120, tickUpper: 120, weightBps: 10000 }], F.keeper);
    await increaseTime(86400); // a quiet day
    await swapLim(F.trader, key, false, 100n * E18, sqrtAt(500));
    await increaseTime(12);
    await swapLim(F.trader, key, true, 100n * E18, sqrtAt(0.5)); // pushed price held 12 s, then back
    await increaseTime(1800);
    assert.ok(Math.abs(await refTick(key)) <= 2, `reference ${await refTick(key)}`);
  });

  it("M-1: exit + per-currency claim when one token cannot be transferred", async () => {
    const [x, y] = sortTokens(F.blockable, F.tokens[0]);
    const key = poolKey(x.target, y.target, F.hook.target);
    await (await F.pm.connect(F.owner).initialize(key, Q96)).wait();
    await (await F.hook.deposit(key, 5n * E18, 5n * E18)).wait();
    await reshapeOpen(key, [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }], F.owner);
    await (await F.hook.extendLock(key, (await now()) + 100)).wait();
    await expectRevert(F.hook.exit(key), "Locked", errs());
    await increaseTime(100);
    const to = await F.lp.getAddress();
    await (await F.blockable.setBlocked(to, true)).wait();
    await expectRevert(F.hook.withdraw(key, to)); // all-or-nothing path fails
    await expectRevert(F.hook.claim(key, x.target, to), "NotExited", errs());
    await (await F.hook.exit(key)).wait();
    const v = await vault(key);
    assert.equal(v.paused, true);
    assert.equal((await F.hook.rangesOf(key))[1].length, 0);
    const blockedCur = F.blockable.target;
    const goodCur = blockedCur === x.target ? y.target : x.target;
    const [c0, c1] = await F.hook.claimsOf(key);
    const goodTotal = blockedCur === x.target ? v.idle1 + c1 : v.idle0 + c0; // ERC6909 claims + hook-held idle
    const b = await balanceOf(goodCur, to);
    await (await F.hook.claim(key, goodCur, to)).wait();
    assert.equal((await balanceOf(goodCur, to)) - b, goodTotal, "good currency claimed on its own");
    await expectRevert(F.hook.claim(key, blockedCur, to)); // stays idle, claimable later
    await expectRevert(F.hook.claim(key, F.tokens[2].target, to), "WrongCurrency", errs());
    await expectRevert(F.hook.connect(F.keeper).claim(key, goodCur, to), "NotOwner", errs());
    await (await F.blockable.setBlocked(to, false)).wait();
    await (await F.hook.claim(key, blockedCur, to)).wait();
    const after = await vault(key);
    assert.equal(after.idle0 + after.idle1, 0n);
    assert.equal(await vaultValue(key), 0n);
    assert.equal(await balanceOf(x.target, F.hook.target), 0n);
    assert.equal(await balanceOf(y.target, F.hook.target), 0n);
  });

  it("M-1: a token that blocks the HOOK cannot brick exit; the other token and the claims part still come out", async () => {
    const [x, y] = sortTokens(F.blockable, F.tokens[0]);
    const key = poolKey(x.target, y.target, F.hook.target);
    await (await F.pm.connect(F.owner).initialize(key, Q96)).wait();
    await (await F.hook.deposit(key, 5n * E18, 5n * E18)).wait();
    // leave some idle in the hook as well (one-sided bid range takes only currency1)
    await reshapeOpen(key, [{ tickLower: -600, tickUpper: 600, weightBps: 5000 }, { tickLower: -1200, tickUpper: -600, weightBps: 5000 }], F.owner);
    await (await F.blockable.setBlocked(F.hook.target, true)).wait();
    const to = ethers.Wallet.createRandom().address;
    await expectRevert(F.hook.withdraw(key, to)); // convenience path moves both tokens: reverts
    await (await F.hook.exit(key)).wait(); // only mints ERC6909 claims: works
    const before = await vaultValue(key);
    const blockedCur = F.blockable.target;
    const goodCur = blockedCur === x.target ? y.target : x.target;
    const isGood0 = goodCur === x.target;
    const [c0, c1] = await F.hook.claimsOf(key);
    const v = await vault(key);
    await (await F.hook.claim(key, goodCur, to)).wait();
    assert.equal(await balanceOf(goodCur, to), isGood0 ? c0 + v.idle0 : c1 + v.idle1);
    // blocked token: claims part comes straight from PoolManager; the hook-held idle part stays for later
    const idleBlocked = isGood0 ? v.idle1 : v.idle0;
    const claimBlocked = isGood0 ? c1 : c0;
    await (await F.hook.claim(key, blockedCur, to)).wait();
    assert.equal(await balanceOf(blockedCur, to), claimBlocked);
    const v2 = await vault(key);
    assert.equal(isGood0 ? v2.idle1 : v2.idle0, idleBlocked);
    await (await F.blockable.setBlocked(F.hook.target, false)).wait();
    await (await F.hook.claim(key, blockedCur, to)).wait();
    assert.equal(await balanceOf(blockedCur, to), claimBlocked + idleBlocked);
    assert.equal((await balanceOf(goodCur, to)) + (await balanceOf(blockedCur, to)), before);
    assert.equal(await vaultValue(key), 0n);
  });

  it("L-1: acceptOwnership clears the keeper and the pending owner", async () => {
    const key = await pool({ dep: 0n });
    await (await F.hook.transferOwnership(key, await F.lp.getAddress())).wait();
    await (await F.hook.connect(F.lp).acceptOwnership(key)).wait();
    const v = await vault(key);
    assert.equal(v.keeper, ZERO);
    assert.equal(await F.hook.pendingOwnerOf(key), ZERO);
    await expectRevert(F.hook.connect(F.keeper).setFee(key, 3000), "NotKeeperOrOwner", errs());
  });

  it("L-2: beta allow-list for registering pools; admin can only manage the list and open the beta", async () => {
    const [a, b] = sortTokens(F.tokens[0], F.tokens[2]);
    const key = poolKey(a.target, b.target, F.hook.target);
    const e = await expectRevert(F.pm.connect(F.trader).initialize(key, Q96), "WrappedError", errs());
    assert.equal(wrapped.parseError(e.data).args.reason, F.hook.interface.getError("NotAllowed").selector);
    await expectRevert(F.hook.connect(F.stranger).setAllowedInitializer(await F.trader.getAddress(), true), "NotAdmin", errs());
    await expectRevert(F.hook.connect(F.stranger).openBeta(), "NotAdmin", errs());
    // admin has no power over vaults
    const own = await pool({ dep: E18, keeper: false });
    for (const call of [
      F.hook.connect(F.admin).configure(own, await F.admin.getAddress(), 100, 50000),
      F.hook.connect(F.admin).withdraw(own, await F.admin.getAddress()),
      F.hook.connect(F.admin).exit(own),
      F.hook.connect(F.admin).pause(own),
    ]) await expectRevert(call, "NotOwner", errs());
    await expectRevert(F.hook.connect(F.admin).setFee(own, 3000), "NotKeeperOrOwner", errs());
    await (await F.hook.connect(F.admin).openBeta()).wait();
    assert.equal(await F.hook.betaOpen(), true);
    await expectRevert(F.hook.connect(F.admin).openBeta(), "BetaIsOpen", errs());
    await expectRevert(F.hook.connect(F.admin).setAllowedInitializer(await F.trader.getAddress(), false), "BetaIsOpen", errs());
    await (await F.pm.connect(F.trader).initialize(key, Q96)).wait();
    assert.equal((await vault(key)).owner, await F.trader.getAddress());
  });

  // ---- reviewer's general tests (owner path), kept as regressions

  it("fuzz: random owner reshapes + swaps keep hook balance == idle and withdraw returns all", async () => {
    const [a, b] = sortTokens(F.tokens[0], F.tokens[1]);
    for (const ts of [1, 60, 200]) {
      const key = poolKey(a.target, b.target, F.hook.target, { tickSpacing: ts });
      await (await F.pm.connect(F.owner).initialize(key, Q96)).wait();
      await (await F.hook.deposit(key, 3n * E18 + 12345n, 7n * E18 + 999n)).wait();
      let seed = 7 + ts;
      const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
      for (let it = 0; it < 12; it++) {
        const { tick } = await slot0(F.pm, key);
        const n = 1 + rnd(8);
        const rs = [];
        let rem = 10000;
        for (let i = 0; i < n; i++) {
          const lo = floorTo(tick - 15000 + rnd(28000), ts);
          const width = ts * (1 + rnd(Math.max(1, Math.floor(4000 / ts))));
          const hi = Math.min(lo + width, floorTo(tick + 20000, ts));
          const w = i === n - 1 ? rem : Math.max(1, Math.min(rem - (n - 1 - i), 1 + rnd(Math.floor(10000 / n))));
          rem -= w;
          rs.push({ tickLower: lo, tickUpper: hi > lo ? hi : lo + ts, weightBps: w });
        }
        await reshapeOpen(key, rs, F.owner).catch(() => {});
        const zf = rnd(2) === 0;
        const tk = (await slot0(F.pm, key)).tick;
        await swapLim(F.trader, key, zf, BigInt(1 + rnd(1000)) * 10n ** 15n, sqrtAt(zf ? tk - 150 : tk + 150)).catch(() => {});
        const v = await vault(key);
        assert.equal(await balanceOf(key.currency0, F.hook.target), v.idle0);
        assert.equal(await balanceOf(key.currency1, F.hook.target), v.idle1);
        await increaseTime(61);
      }
      const v = await vault(key);
      const [p0, p1] = await F.hook.positionAmounts(key);
      const to = ethers.Wallet.createRandom().address;
      await (await F.hook.withdraw(key, to)).wait();
      const g0 = await balanceOf(key.currency0, to), g1 = await balanceOf(key.currency1, to);
      assert.ok(g0 - (p0 + v.idle0) >= -1n && g0 - (p0 + v.idle0) <= 1n);
      assert.ok(g1 - (p1 + v.idle1) >= -1n && g1 - (p1 + v.idle1) <= 1n);
      assert.equal(await balanceOf(key.currency0, F.hook.target), 0n);
      assert.equal(await balanceOf(key.currency1, F.hook.target), 0n);
    }
  });

  it("extreme ticks near MAX / MIN: reshape and withdraw work (dust only)", async () => {
    const [a, b] = sortTokens(F.tokens[0], F.tokens[1]);
    const key = poolKey(a.target, b.target, F.hook.target, { tickSpacing: 60 });
    await (await F.pm.connect(F.owner).initialize(key, sqrtAt(887000))).wait();
    await (await F.hook.deposit(key, 5n * E18, 5n * E18)).wait();
    const { tick } = await slot0(F.pm, key);
    const t = floorTo(tick, 60);
    // 5 tokens of currency0 above a price near MAX_TICK need more than uint128 liquidity: PoolManager-side
    // SafeCastOverflow (keeper: treat as "skip and wait", see INTERFACE.md); nothing moves
    const ce = new ethers.Interface(["error SafeCastOverflow()"]);
    await expectRevert(reshapeOpen(key, [
      { tickLower: t + 60, tickUpper: floorTo(887272, 60), weightBps: 5000 },
      { tickLower: t - 19800, tickUpper: t - 60, weightBps: 4999 },
      { tickLower: t - 1200, tickUpper: t - 600, weightBps: 1 },
    ], F.owner), "SafeCastOverflow", [ce]);
    await reshapeOpen(key, [
      { tickLower: t - 19800, tickUpper: t - 60, weightBps: 9999 },
      { tickLower: t - 1200, tickUpper: t - 600, weightBps: 1 },
    ], F.owner);
    // (at this price 5 tokens of currency1 are worth less than 1 unit of liquidity: ranges get 0 and are skipped)
    const to = ethers.Wallet.createRandom().address;
    await (await F.hook.withdraw(key, to)).wait();
    assert.ok(5n * E18 - (await balanceOf(key.currency0, to)) <= 10n);
    assert.ok(5n * E18 - (await balanceOf(key.currency1, to)) <= 10n);
    const key2 = poolKey(a.target, b.target, F.hook.target, { tickSpacing: 10 });
    await (await F.pm.connect(F.owner).initialize(key2, sqrtAt(-886000))).wait();
    await (await F.hook.deposit(key2, 5n * E18, 5n * E18)).wait();
    const t2 = (await slot0(F.pm, key2)).tick;
    await reshapeOpen(key2, [{ tickLower: floorTo(-887272, 10) + 10, tickUpper: floorTo(t2, 10) + 100, weightBps: 10000 }], F.owner).catch(() => {});
    await (await F.hook.withdraw(key2, to)).wait();
    assert.equal(await balanceOf(key2.currency0, F.hook.target), 0n);
  });

  it("native ETH: wrong msg.value rejected; full cycle leaves no ETH in the hook", async () => {
    const key = poolKey(ZERO, F.tokens[2].target, F.hook.target);
    await (await F.pm.connect(F.owner).initialize(key, Q96)).wait();
    await expectRevert(F.hook.deposit(key, 0n, E18, { value: 1n }), "BadAmount", errs());
    await expectRevert(F.hook.deposit(key, E18, 0n, { value: E18 + 1n }), "BadAmount", errs());
    await (await F.hook.deposit(key, E18, E18, { value: E18 })).wait();
    await reshapeOpen(key, [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }], F.owner);
    await swapLim(F.trader, key, true, E18 / 10n, MIN_SQRT_PRICE + 1n);
    await (await F.hook.withdraw(key, await F.owner.getAddress())).wait();
    assert.equal(await provider.getBalance(F.hook.target), 0n);
  });
});
