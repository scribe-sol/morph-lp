import { describe, it, before, beforeEach, afterEach } from "node:test";
import {
  setup, provider, ethers, assert, expectRevert, increaseTime, now, snapshot, revertTo, sortTokens, poolKey, swap,
  balanceOf, slot0, vaultObj, parseEvents, deploy, Q96, E18, HOOK_CFG, DYNAMIC_FEE_FLAG, rpc, MAX_SQRT_PRICE,
} from "./helpers.mjs";

const ZERO = ethers.ZeroAddress;
let F; // fixture
let snap;

const vault = async (key) => vaultObj(await F.hook.vaultOf(key));
const ranges = async (key) => {
  const [rs, liq] = await F.hook.rangesOf(key);
  return { rs: rs.map((r) => ({ tickLower: Number(r.tickLower), tickUpper: Number(r.tickUpper), weightBps: Number(r.weightBps) })), liq };
};
const floorTo = (t, s) => Math.floor(t / s) * s;
const band = (sqrtP, bps = 50n) => [(sqrtP * (10000n - bps)) / 10000n, (sqrtP * (10000n + bps)) / 10000n];

async function reshapeAt(key, rs, signer = F.owner) {
  const { sqrtPriceX96 } = await slot0(F.pm, key);
  const [lo, hi] = band(sqrtPriceX96);
  return (await F.hook.connect(signer).reshape(key, rs, lo, hi)).wait();
}

/** ranges above / below / straddling the current tick */
async function threeRanges(key) {
  const { tick } = await slot0(F.pm, key);
  const s = Number(key.tickSpacing);
  const t = floorTo(tick, s);
  return [
    { tickLower: t + 10 * s, tickUpper: t + 30 * s, weightBps: 3000 }, // above: currency0 only
    { tickLower: t - 30 * s, tickUpper: t - 10 * s, weightBps: 3000 }, // below: currency1 only
    { tickLower: t - 10 * s, tickUpper: t + 10 * s, weightBps: 4000 }, // straddling: both
  ];
}

async function erc20Pool({ deposit = 10n * E18 } = {}) {
  const [a, b] = sortTokens(F.tokens[0], F.tokens[1]);
  const key = poolKey(a.target, b.target, F.hook.target);
  await (await F.pm.connect(F.owner).initialize(key, Q96)).wait();
  if (deposit) await (await F.hook.deposit(key, deposit, deposit)).wait();
  return key;
}

async function nativePool({ dep0 = 5n * E18, dep1 = 20n * E18 } = {}) {
  const key = poolKey(ZERO, F.tokens[2].target, F.hook.target);
  await (await F.pm.connect(F.owner).initialize(key, Q96 * 2n)).wait(); // price 4 coins per ETH
  if (dep0 || dep1) await (await F.hook.deposit(key, dep0, dep1, { value: dep0 })).wait();
  return key;
}

const errs = () => [F.hook.interface, F.pm.interface];

describe("MorphHook on the real v4 PoolManager (Cancun, local)", () => {
  before(async () => {
    F = await setup();
  });
  beforeEach(async () => {
    snap = await snapshot();
  });
  afterEach(async () => {
    await revertTo(snap);
  });

  it("is deployed at a CREATE2 address whose low 14 bits are exactly afterInitialize|beforeSwap", async () => {
    assert.equal(BigInt(F.hook.target) & 0x3fffn, 0x1080n);
    assert.equal(await F.hook.poolManager(), F.pm.target);
    assert.equal(await F.hook.defaultFee(), 2500n);
    assert.equal(await F.hook.betaCap0(), HOOK_CFG.betaCap0);
  });

  it("rejects pools initialized without the dynamic-fee flag", async () => {
    const [a, b] = sortTokens(F.tokens[0], F.tokens[1]);
    const key = poolKey(a.target, b.target, F.hook.target, { fee: 3000 });
    const wrapped = new ethers.Interface(["error WrappedError(address target, bytes4 selector, bytes reason, bytes details)"]);
    const e = await expectRevert(F.pm.connect(F.owner).initialize(key, Q96), "WrappedError", [wrapped]);
    const w = wrapped.parseError(e.data);
    assert.equal(w.args.target, F.hook.target);
    assert.equal(w.args.reason, F.hook.interface.getError("NotDynamicFee").selector); // hook's own revert reason
  });

  it("registers owner = initializer with default fee and bounds; fee mirrored into slot0", async () => {
    const key = await erc20Pool({ deposit: 0n });
    const v = await vault(key);
    assert.equal(v.owner, await F.owner.getAddress());
    assert.equal(v.keeper, ZERO);
    assert.equal(v.fee, 2500n);
    assert.equal(v.minFee, 500n);
    assert.equal(v.maxFee, 20000n);
    assert.equal(v.lockUntil, 0n);
    assert.equal((await slot0(F.pm, key)).lpFee, 2500);
    const ref = await F.hook.referenceOf(key); // initialize tick is the first reference
    assert.equal(ref.tick, 0n);
    assert.ok(ref.blockNumber > 0n && ref.timestamp > 0n);
    // a second pool initialized by someone else gets its own owner
    const [b, c] = sortTokens(F.tokens[1], F.tokens[2]);
    const key2 = poolKey(b.target, c.target, F.hook.target);
    await (await F.pm.connect(F.stranger).initialize(key2, Q96)).wait();
    assert.equal((await vault(key2)).owner, await F.stranger.getAddress());
  });

  it("deposit: owner only, exact native value, beta caps, fee-on-transfer rejected, no-return tokens ok", async () => {
    const key = await erc20Pool({ deposit: 0n });
    await expectRevert(F.hook.connect(F.stranger).deposit(key, 1n, 1n), "NotOwner", errs());
    await expectRevert(F.hook.deposit(key, 0n, 0n), "BadAmount", errs());
    await expectRevert(F.hook.deposit(key, 1n, 0n, { value: 1n }), "BadAmount", errs()); // no ETH on ERC20 pools
    await expectRevert(F.hook.deposit(key, HOOK_CFG.betaCap0 + 1n, 0n), "CapExceeded", errs());
    await (await F.hook.deposit(key, HOOK_CFG.betaCap0, 7n)).wait();
    await expectRevert(F.hook.deposit(key, 1n, 0n), "CapExceeded", errs()); // cumulative
    let v = await vault(key);
    assert.equal(v.idle0, HOOK_CFG.betaCap0);
    assert.equal(v.deposited1, 7n);

    // native pool: msg.value must equal amount0
    const nkey = await nativePool({ dep0: 0n, dep1: 0n });
    await expectRevert(F.hook.deposit(nkey, E18, 0n, { value: E18 - 1n }), "BadAmount", errs());
    await (await F.hook.deposit(nkey, E18, 3n * E18, { value: E18 })).wait();
    v = await vault(nkey);
    assert.equal(v.idle0, E18);
    assert.equal(await provider.getBalance(F.hook.target), E18);

    // fee-on-transfer token
    const [x, y] = sortTokens(F.fot, F.tokens[0]);
    const fkey = poolKey(x.target, y.target, F.hook.target);
    await (await F.pm.connect(F.owner).initialize(fkey, Q96)).wait();
    const fotIs0 = x.target === F.fot.target;
    await expectRevert(F.hook.deposit(fkey, fotIs0 ? E18 : 0n, fotIs0 ? 0n : E18), "TransferFailed", errs());

    // USDT-style token without return values is accepted
    const [p, q] = sortTokens(F.noRet, F.tokens[0]);
    const rkey = poolKey(p.target, q.target, F.hook.target);
    await (await F.pm.connect(F.owner).initialize(rkey, Q96)).wait();
    await (await F.hook.deposit(rkey, E18, E18)).wait();
    assert.equal((await vault(rkey)).idle0, E18);
  });

  it("reshape places liquidity above / below / straddling with no swap; leftover stays idle in the hook", async () => {
    const key = await erc20Pool();
    const before = await slot0(F.pm, key);
    const rs = await threeRanges(key);
    const pmBal0 = await balanceOf(key.currency0, F.pm.target);
    const rc = await reshapeAt(key, rs);
    const after = await slot0(F.pm, key);
    assert.equal(after.sqrtPriceX96, before.sqrtPriceX96, "price unchanged: no swap");
    assert.equal(parseEvents(rc, F.pm.interface).filter((e) => e.name === "Swap").length, 0);

    const { liq } = await ranges(key);
    assert.ok(liq.every((l) => l > 0n), "every range funded");
    const v = await vault(key);
    // above range took only currency0, below only currency1; straddle limits one side => leftover idle
    const [p0, p1] = await F.hook.positionAmounts(key);
    const dep = 10n * E18;
    assert.ok(p0 + v.idle0 <= dep && dep - (p0 + v.idle0) <= 3n, "currency0 conserved (±rounding)");
    assert.ok(p1 + v.idle1 <= dep && dep - (p1 + v.idle1) <= 3n, "currency1 conserved (±rounding)");
    // the hook holds exactly the idle balances; the rest sits in PoolManager positions owned by the hook
    assert.equal(await balanceOf(key.currency0, F.hook.target), v.idle0);
    assert.equal(await balanceOf(key.currency1, F.hook.target), v.idle1);
    assert.equal((await balanceOf(key.currency0, F.pm.target)) - pmBal0, dep - v.idle0);
    // weights: above got 30/70 of currency0, straddle 40/70
    assert.ok(v.idle0 > 0n || v.idle1 > 0n, "straddle leaves one side partly idle");

    const ev = parseEvents(rc, F.hook.interface).find((e) => e.name === "Reshaped");
    assert.equal(ev.args.liquidityPerRange.length, 3);
    assert.equal(ev.args.idle0, v.idle0);
  });

  it("rejects bad ranges: count, weights, alignment, distance", async () => {
    const key = await erc20Pool();
    const ok = { tickLower: -600, tickUpper: 600, weightBps: 10000 };
    await expectRevert(reshapeAt(key, []), "BadRanges", errs());
    await expectRevert(reshapeAt(key, Array(9).fill({ ...ok, weightBps: 1000 }).map((r, i) => (i === 8 ? { ...r, weightBps: 2000 } : r))), "BadRanges", errs());
    await expectRevert(reshapeAt(key, [{ ...ok, weightBps: 9999 }]), "BadRanges", errs());
    await expectRevert(reshapeAt(key, [{ ...ok, tickLower: -610 }]), "BadRanges", errs());
    await expectRevert(reshapeAt(key, [{ ...ok, tickUpper: 20040 }]), "BadRanges", errs());
    await expectRevert(reshapeAt(key, [{ ...ok, tickLower: 600, tickUpper: 600 }]), "BadRanges", errs());
    await expectRevert(reshapeAt(key, [{ ...ok, weightBps: 0 }, ok]), "BadRanges", errs());
  });

  it("swaps pay the hook's current fee, set by setFee", async () => {
    const key = await erc20Pool();
    await reshapeAt(key, [{ tickLower: -1200, tickUpper: 1200, weightBps: 10000 }]);
    let rc = await swap(F.swapRouter, F.trader, key, true, E18 / 10n);
    let sw = parseEvents(rc, F.pm.interface).find((e) => e.name === "Swap");
    assert.equal(sw.args.fee, 2500n);
    await (await F.hook.setFee(key, 5000)).wait();
    assert.equal((await slot0(F.pm, key)).lpFee, 5000);
    rc = await swap(F.swapRouter, F.trader, key, false, E18 / 10n);
    sw = parseEvents(rc, F.pm.interface).find((e) => e.name === "Swap");
    assert.equal(sw.args.fee, 5000n);
  });

  it("setFee: bounds, x2 / ÷2 step, 5 minute interval", async () => {
    const key = await erc20Pool({ deposit: 0n });
    await expectRevert(F.hook.setFee(key, 5001), "BadFee", errs()); // > 2x of 2500
    await expectRevert(F.hook.setFee(key, 1249), "BadFee", errs()); // < half
    await (await F.hook.setFee(key, 5000)).wait();
    await expectRevert(F.hook.setFee(key, 4000), "TooSoon", errs());
    await increaseTime(300);
    await (await F.hook.setFee(key, 10000)).wait();
    await increaseTime(300);
    await (await F.hook.setFee(key, 20000)).wait();
    await increaseTime(300);
    await expectRevert(F.hook.setFee(key, 20001), "BadFee", errs()); // > maxFee
    await (await F.hook.configure(key, ZERO, 100, 50000)).wait();
    await expectRevert(F.hook.configure(key, ZERO, 99, 50000), "BadFee", errs());
    await expectRevert(F.hook.configure(key, ZERO, 100, 50001), "BadFee", errs());
    await expectRevert(F.hook.configure(key, ZERO, 3000, 2000), "BadFee", errs());
    // narrowing the bounds clamps the live fee
    await (await F.hook.configure(key, ZERO, 500, 8000)).wait();
    assert.equal((await vault(key)).fee, 8000n);
    await (await F.hook.configure(key, ZERO, 100, 50000)).wait();
    await increaseTime(300);
    await expectRevert(F.hook.setFee(key, 400), "BadFee", errs()); // ÷2 floor is 4000... 400 too low
    await (await F.hook.setFee(key, 4000)).wait();
  });

  it("only owner or keeper can reshape / setFee; keeper cannot do owner things", async () => {
    const key = await erc20Pool();
    const r = [{ tickLower: -240, tickUpper: 240, weightBps: 10000 }]; // narrow: counts as core for keeper rules
    await expectRevert(reshapeAt(key, r, F.keeper), "NotKeeperOrOwner", errs());
    await expectRevert(F.hook.connect(F.keeper).setFee(key, 3000), "NotKeeperOrOwner", errs());
    await (await F.hook.configure(key, await F.keeper.getAddress(), 500, 20000)).wait();
    await reshapeAt(key, r, F.keeper);
    await increaseTime(60);
    await expectRevert(reshapeAt(key, r, F.keeper), "KeeperTooSoon", errs()); // 600 s for the keeper
    await reshapeAt(key, r); // owner only waits 60 s
    await (await F.hook.connect(F.keeper).setFee(key, 3000)).wait();
    for (const call of [
      F.hook.connect(F.keeper).withdraw(key, await F.keeper.getAddress()),
      F.hook.connect(F.keeper).configure(key, await F.keeper.getAddress(), 100, 50000),
      F.hook.connect(F.keeper).extendLock(key, 1),
      F.hook.connect(F.keeper).pause(key),
      F.hook.connect(F.keeper).transferOwnership(key, await F.keeper.getAddress()),
      F.hook.connect(F.keeper).deposit(key, 1n, 0n),
    ]) {
      await expectRevert(call, "NotOwner", errs());
    }
    await expectRevert(F.hook.setFee({ ...key, tickSpacing: 10 }, 3000), "UnknownPool", errs());
  });

  it("sqrtPrice band guard and reshape rate limit", async () => {
    const key = await erc20Pool();
    const r = [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }];
    const { sqrtPriceX96 } = await slot0(F.pm, key);
    await expectRevert(F.hook.reshape(key, r, sqrtPriceX96 + 1n, sqrtPriceX96 * 2n), "PriceOutOfBand", errs());
    await expectRevert(F.hook.reshape(key, r, 0n, sqrtPriceX96 - 1n), "PriceOutOfBand", errs());
    await (await F.hook.reshape(key, r, sqrtPriceX96, sqrtPriceX96)).wait(); // inclusive band
    await expectRevert(reshapeAt(key, r), "TooSoon", errs());
    await increaseTime(60);
    await reshapeAt(key, r);
  });

  it("compounds fees earned on the next reshape and reports them in views and events", async () => {
    const key = await erc20Pool();
    await reshapeAt(key, [{ tickLower: -1200, tickUpper: 1200, weightBps: 10000 }]);
    const amt = E18 / 2n;
    await swap(F.swapRouter, F.trader, key, true, amt); // pays currency0 fees
    await swap(F.swapRouter, F.trader, key, false, amt); // pays currency1 fees
    const [p0, p1] = await F.hook.positionAmounts(key); // includes uncollected fees
    const vBefore = await vault(key);
    await increaseTime(60);
    const rc = await reshapeAt(key, await threeRanges(key));
    const v = await vault(key);
    const expected = (amt * 2500n) / 1_000_000n;
    for (const got of [v.feesEarned0, v.feesEarned1]) {
      assert.ok(got <= expected + 1n && expected - got <= 10n, `fee ${got} vs ${expected}`);
    }
    const ev = parseEvents(rc, F.hook.interface).find((e) => e.name === "Reshaped");
    assert.equal(ev.args.fees0, v.feesEarned0);
    assert.equal(ev.args.fees1, v.feesEarned1);
    // compounded: everything that came out (principal + fees) is now in the new positions or idle
    const [n0, n1] = await F.hook.positionAmounts(key);
    const tot0 = vBefore.idle0 + p0;
    const tot1 = vBefore.idle1 + p1;
    assert.ok(tot0 - (n0 + v.idle0) <= 3n && tot0 >= n0 + v.idle0);
    assert.ok(tot1 - (n1 + v.idle1) <= 3n && tot1 >= n1 + v.idle1);
  });

  it("withdraw: locked until lockUntil, then returns everything (matches positionAmounts + idle)", async () => {
    const key = await erc20Pool();
    await reshapeAt(key, await threeRanges(key));
    await swap(F.swapRouter, F.trader, key, true, E18 / 3n);
    const until = (await now()) + 3600;
    await (await F.hook.extendLock(key, until)).wait();
    const to = await F.lp.getAddress();
    await expectRevert(F.hook.withdraw(key, to), "Locked", errs());
    await expectRevert(F.hook.withdraw(key, ZERO), "ZeroAddress", errs());
    await increaseTime(3600);
    const [p0, p1] = await F.hook.positionAmounts(key);
    const v = await vault(key);
    const b0 = await balanceOf(key.currency0, to);
    const b1 = await balanceOf(key.currency1, to);
    const rc = await (await F.hook.withdraw(key, to)).wait();
    const got0 = (await balanceOf(key.currency0, to)) - b0;
    const got1 = (await balanceOf(key.currency1, to)) - b1;
    const d0 = got0 - (p0 + v.idle0);
    const d1 = got1 - (p1 + v.idle1);
    assert.ok(d0 >= -1n && d0 <= 1n, `currency0 diff ${d0}`);
    assert.ok(d1 >= -1n && d1 <= 1n, `currency1 diff ${d1}`);
    const ev = parseEvents(rc, F.hook.interface).find((e) => e.name === "Withdrawn");
    assert.equal(ev.args.amount0, got0);
    const after = await vault(key);
    assert.equal(after.idle0 + after.idle1 + after.deposited0 + after.deposited1, 0n);
    assert.equal(await balanceOf(key.currency0, F.hook.target), 0n);
    assert.equal(await balanceOf(key.currency1, F.hook.target), 0n);
    const { liq } = await ranges(key);
    assert.equal(liq.length, 0);
    assert.ok(after.feesEarned0 > 0n, "fees collected on withdraw are counted");
  });

  it("extendLock only increases", async () => {
    const key = await erc20Pool({ deposit: 0n });
    const t = BigInt(await now()) + 1000n;
    await (await F.hook.extendLock(key, t)).wait();
    await expectRevert(F.hook.extendLock(key, t), "LockNotIncreased", errs());
    await expectRevert(F.hook.extendLock(key, t - 1n), "LockNotIncreased", errs());
    await (await F.hook.extendLock(key, t + 1n)).wait();
    assert.equal((await vault(key)).lockUntil, t + 1n);
  });

  it("pause blocks reshape and setFee (fee stays), never withdraw", async () => {
    const key = await erc20Pool();
    await reshapeAt(key, [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }]);
    await (await F.hook.pause(key)).wait();
    await increaseTime(600);
    await expectRevert(reshapeAt(key, [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }]), "IsPaused", errs());
    await expectRevert(F.hook.setFee(key, 3000), "IsPaused", errs());
    const rc = await swap(F.swapRouter, F.trader, key, true, E18 / 100n);
    assert.equal(parseEvents(rc, F.pm.interface).find((e) => e.name === "Swap").args.fee, 2500n);
    await (await F.hook.withdraw(key, await F.owner.getAddress())).wait();
    await (await F.hook.unpause(key)).wait();
    await (await F.hook.setFee(key, 3000)).wait();
  });

  it("callbacks only from PoolManager; ETH only from PoolManager; re-entry is blocked", async () => {
    const key = await erc20Pool();
    await expectRevert(F.hook.unlockCallback(ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [1])), "NotPoolManager", errs());
    await expectRevert(F.hook.afterInitialize(await F.owner.getAddress(), key, Q96, 0), "NotPoolManager", errs());
    await expectRevert(F.hook.beforeSwap(await F.owner.getAddress(), key, { zeroForOne: true, amountSpecified: -1, sqrtPriceLimitX96: 1 }, "0x"), "NotPoolManager", errs());
    await expectRevert(F.owner.sendTransaction({ to: F.hook.target, value: 1n }), "NotPoolManager", errs());

    // a contract owner that tries to re-enter withdraw when it receives ETH
    const ro = await deploy("ReentrantOwner", [F.hook.target, F.pm.target], F.owner);
    await (await F.hook.connect(F.admin).setAllowedInitializer(ro.target, true)).wait();
    const nkey = poolKey(ZERO, F.tokens[2].target, F.hook.target, { tickSpacing: 30 });
    await (await ro.init(nkey, Q96)).wait();
    assert.equal((await vault(nkey)).owner, ro.target);
    await (await ro.deposit(E18, { value: E18 })).wait();
    await (await ro.withdraw()).wait();
    assert.equal(await ro.reentered(), false);
    const err = await ro.lastError();
    assert.equal(err.slice(0, 10), F.hook.interface.getError("Reentrancy").selector);
    assert.equal(await provider.getBalance(ro.target), E18);
  });

  it("other LPs keep normal permissionless liquidity next to the hook", async () => {
    const key = await erc20Pool();
    await reshapeAt(key, [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }]);
    const params = { tickLower: -120, tickUpper: 120, liquidityDelta: 10n ** 18n, salt: ethers.ZeroHash };
    await (await F.lpRouter.connect(F.lp)["modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)"](key, params, "0x")).wait();
    await swap(F.swapRouter, F.trader, key, true, E18 / 50n);
    await (await F.lpRouter.connect(F.lp)["modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)"](key, { ...params, liquidityDelta: -(10n ** 18n) }, "0x")).wait();
  });

  it("two-step ownership transfer", async () => {
    const key = await erc20Pool({ deposit: 0n });
    const newOwner = await F.lp.getAddress();
    await (await F.hook.transferOwnership(key, newOwner)).wait();
    await expectRevert(F.hook.connect(F.stranger).acceptOwnership(key), "NotPendingOwner", errs());
    assert.equal((await vault(key)).owner, await F.owner.getAddress());
    await (await F.hook.connect(F.lp).acceptOwnership(key)).wait();
    assert.equal((await vault(key)).owner, newOwner);
    await expectRevert(F.hook.pause(key), "NotOwner", errs());
  });

  it("native ETH pool: deposit, reshape, swap with ETH, compound, withdraw all ETH + coin", async () => {
    const key = await nativePool();
    await reshapeAt(key, await threeRanges(key));
    assert.equal(await provider.getBalance(F.hook.target), (await vault(key)).idle0);
    await swap(F.swapRouter, F.trader, key, true, E18 / 4n);
    await swap(F.swapRouter, F.trader, key, false, E18);
    await increaseTime(60);
    await reshapeAt(key, await threeRanges(key));
    const v = await vault(key);
    assert.ok(v.feesEarned0 > 0n && v.feesEarned1 > 0n);
    assert.equal(await provider.getBalance(F.hook.target), v.idle0);
    const to = ethers.Wallet.createRandom().address;
    const [p0, p1] = await F.hook.positionAmounts(key);
    await (await F.hook.withdraw(key, to)).wait();
    const e = await provider.getBalance(to);
    const c = await balanceOf(key.currency1, to);
    assert.ok(e - (p0 + v.idle0) >= -1n && e - (p0 + v.idle0) <= 1n);
    assert.ok(c - (p1 + v.idle1) >= -1n && c - (p1 + v.idle1) <= 1n);
    assert.equal(await provider.getBalance(F.hook.target), 0n);
  });

  it("reference: attacker swap in the SAME block before a keeper reshape cannot pass the guard", async () => {
    const key = await erc20Pool();
    await (await F.hook.configure(key, await F.keeper.getAddress(), 500, 20000)).wait();
    await reshapeAt(key, [{ tickLower: -1200, tickUpper: 1200, weightBps: 10000 }]);
    await increaseTime(600); // keeper reshapes are >= 600 s apart
    const ref0 = await F.hook.referenceOf(key);
    const r = [{ tickLower: -240, tickUpper: 240, weightBps: 10000 }];
    // both txs land in one block: big swap first, then a "compromised keeper" reshape with a wide-open band
    await rpc("evm_setAutomine", [false]);
    const swapTx = await F.swapRouter.connect(F.trader).swap(
      key, { zeroForOne: false, amountSpecified: -(3n * E18), sqrtPriceLimitX96: MAX_SQRT_PRICE - 1n },
      { takeClaims: false, settleUsingBurn: false }, "0x", { gasLimit: 1_000_000 });
    const reshapeTx = await F.hook.connect(F.keeper).reshape(key, r, 0n, MAX_SQRT_PRICE, { gasLimit: 5_000_000 });
    await rpc("evm_mine");
    await rpc("evm_setAutomine", [true]);
    const rs = await provider.getTransactionReceipt(swapTx.hash);
    const rr = await provider.getTransactionReceipt(reshapeTx.hash);
    assert.equal(rs.status, 1);
    assert.equal(rs.blockNumber, rr.blockNumber, "same block");
    assert.equal(rr.status, 0, "reshape reverted");
    const { tick } = await slot0(F.pm, key);
    const ref = await F.hook.referenceOf(key);
    assert.ok(tick > 200, `price pushed far: tick ${tick}`);
    assert.equal(ref.tick, ref0.tick, "reference = pre-swap tick, unmoved by the same-block swap");
    assert.equal(Number(ref.blockNumber), rs.blockNumber);
    // holding the pushed price into the next block does not help: the reference is still the honest tick
    await expectRevert(F.hook.connect(F.keeper).reshape(key, r, 0n, MAX_SQRT_PRICE), "AnchorDrift", errs());
  });

  it("reference: normal keeper reshape after organic swaps in earlier blocks passes", async () => {
    const key = await erc20Pool();
    await (await F.hook.configure(key, await F.keeper.getAddress(), 500, 20000)).wait();
    await reshapeAt(key, [{ tickLower: -240, tickUpper: 240, weightBps: 10000 }], F.keeper);
    for (let i = 0; i < 5; i++) await swap(F.swapRouter, F.trader, key, i % 2 === 0, E18 / 20n);
    await increaseTime(600);
    await reshapeAt(key, [{ tickLower: -240, tickUpper: 240, weightBps: 10000 }], F.keeper);
    const { tick } = await slot0(F.pm, key);
    const ref = await F.hook.referenceOf(key);
    assert.ok(Math.abs(tick - Number(ref.tick)) <= 200);
  });

  it("gas report: reshape with 8 ranges", async () => {
    const key = await erc20Pool({ deposit: 50n * E18 });
    const mk = (shift) =>
      Array.from({ length: 8 }, (_, i) => ({ tickLower: (i - 4) * 300 + shift, tickUpper: (i - 3) * 300 + shift, weightBps: 1250 }));
    // keeper path (all reference rules checked), 8 compliant ranges at tick 0
    await (await F.hook.configure(key, await F.keeper.getAddress(), 500, 20000)).wait();
    const kr = [
      { tickLower: -60, tickUpper: 60, weightBps: 2600 },
      { tickLower: -900, tickUpper: -600, weightBps: 1200 }, { tickLower: -600, tickUpper: -300, weightBps: 1200 },
      { tickLower: -300, tickUpper: -60, weightBps: 1200 },
      { tickLower: 60, tickUpper: 300, weightBps: 950 }, { tickLower: 300, tickUpper: 600, weightBps: 950 },
      { tickLower: 600, tickUpper: 900, weightBps: 950 }, { tickLower: 900, tickUpper: 1200, weightBps: 950 },
    ];
    const sp = (await slot0(F.pm, key)).sqrtPriceX96;
    const checkCost = (await F.hook.connect(F.keeper).reshape.estimateGas(key, kr, sp, sp)) - (await F.hook.reshape.estimateGas(key, kr, sp, sp));
    const keeperFirst = await reshapeAt(key, kr, F.keeper);
    await increaseTime(600);
    const keeperAgain = await reshapeAt(key, kr, F.keeper);
    await increaseTime(60);
    const first = await reshapeAt(key, mk(0));
    await swap(F.swapRouter, F.trader, key, true, E18);
    await increaseTime(60);
    const second = await reshapeAt(key, mk(60));
    await increaseTime(60);
    const keeperTx = await F.hook.setFee.estimateGas(key, 3000);
    const rcSwap = await swap(F.swapRouter, F.trader, key, false, E18);
    const wd = await (await F.hook.withdraw(key, await F.owner.getAddress())).wait();
    const report = {
      "keeper reshape 0 -> 8 ranges (reference rules)": Number(keeperFirst.gasUsed),
      "keeper reshape 8 -> 8 ranges (reference rules)": Number(keeperAgain.gasUsed),
      "keeper reference-rule checks (keeper minus owner, same 8 ranges)": Number(checkCost),
      "owner reshape 8 -> 8 ranges": Number(first.gasUsed),
      "reshape 8 -> 8 ranges (remove 8 + collect fees + add 8)": Number(second.gasUsed),
      "setFee (estimate)": Number(keeperTx),
      "swap through hook pool (router)": Number(rcSwap.gasUsed),
      "withdraw 8 ranges": Number(wd.gasUsed),
    };
    console.log("\n  GAS REPORT\n" + Object.entries(report).map(([k, g]) => `    ${k.padEnd(58)} ${g}`).join("\n"));
    assert.ok(second.gasUsed < 3_000_000n);
  });
});
