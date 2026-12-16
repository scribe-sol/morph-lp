// Third review regressions: outsider walking the reference through empty gaps (honest keeper), compromised keeper
// "gap game", holding the price inside vault liquidity (bounded by the owner anchor), d-edge, claims, edges, and a
// randomized 8-hour adversary run. Vault value is measured at the fair price 1.0 (tick 0).
import { describe, it, before, beforeEach, afterEach } from "node:test";
import {
  setup, provider, ethers, assert, increaseTime, snapshot, revertTo, sortTokens, poolKey,
  balanceOf, slot0, vaultObj, Q96, E18, MIN_SQRT_PRICE, MAX_SQRT_PRICE, sqrtAt, floorTo, rpc, expectRevert,
  keeperView, honestShape, randomShape,
} from "./helpers.mjs";

let F, snap;
const ZERO = ethers.ZeroAddress;
const vault = async (key) => vaultObj(await F.hook.vaultOf(key));
const errs = () => [F.hook.interface, F.pm.interface];
const bounds = (key) => keeperView(F.hook, key);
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
async function moveTo(signer, key, target) {
  const { tick } = await slot0(F.pm, key);
  if (tick === target) return;
  await swapLim(signer, key, target < tick, 10n ** 24n, sqrtAt(target + 0.5));
}
const reshapeOpen = async (key, rs, s) => (await F.hook.connect(s).reshape(key, rs, MIN_SQRT_PRICE, MAX_SQRT_PRICE)).wait();
const tryReshape = (key, rs, s) => reshapeOpen(key, rs, s).then(() => "ok", (e) => errName(e));
async function pool({ dep = 10n * E18, tickSpacing = 60, a = F.tokens[0], b = F.tokens[1], minFee = 500 } = {}) {
  const [x, y] = sortTokens(a, b);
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
const honest = async (key, m) => tryReshape(key, honestShape(await bounds(key), m), F.keeper);

describe("third review regressions", () => {
  before(async () => { F = await setup(); });
  beforeEach(async () => { snap = await snapshot(); });
  afterEach(async () => { await revertTo(snap); });

  for (const m of [10, 60, 200]) {
    it(`B. outsider pushes into every gap for 8 h vs the honest keeper (spacing ${m}): no loss, keeper never stuck`, async () => {
      const key = await pool({ tickSpacing: m });
      const T = F.lp;
      const t0 = await tval(key, T), v0 = await vaultValue(key);
      assert.equal(await honest(key, m), "ok");
      const results = {};
      for (let i = 0; i < 8 * 6; i++) {
        // outsider: push to just below the lowest ask above the price (free only if there is a gap)
        const b = await bounds(key);
        const rs = (await F.hook.rangesOf(key))[0];
        const asks = rs.filter((r) => Number(r.tickLower) > b.tick).map((r) => Number(r.tickLower));
        if (asks.length && Math.min(...asks) - 1 > b.tick) await swapLim(T, key, false, 10n ** 24n, sqrtAt(Math.min(...asks) - 0.5));
        await increaseTime(600);
        const r = await honest(key, m);
        results[r] = (results[r] ?? 0) + 1;
      }
      await moveTo(T, key, 0); // outsider sells into the honest bids down to fair
      const t1 = await tval(key, T), v1 = await vaultValue(key);
      const b = await bounds(key);
      console.log(`    spacing ${m}: outsider ${fmt(t1 - t0)}, vault ${fmt(v0)} -> ${fmt(v1)}, ref ${b.ref}, keeper ${JSON.stringify(results)}`);
      assert.ok(v1 + 1000n >= v0, "vault keeps its value at fair");
      assert.ok(t1 <= t0, "outsider does not profit");
      assert.ok((results.ok ?? 0) >= 40, "honest keeper keeps working");
    });
  }

  it("A. compromised keeper gap game: gap core rejected; parking far needs edges; walking an empty gap moves nothing", async () => {
    const key = await pool();
    const K = F.keeper, T = F.trader, m = 60;
    const v0 = await vaultValue(key), t0 = await tval(key, T);
    // reviewer's step: one-sided "core" 4 spacings away leaving a ±240 gap -> no straddle holds the price
    assert.equal(await tryReshape(key, [{ tickLower: -300, tickUpper: -240, weightBps: 5000 }, { tickLower: 240, tickUpper: 300, weightBps: 5000 }], K), "CoreTooThin");
    // most hostile near shape: minimum narrow straddle, the rest far away
    await reshapeOpen(key, [{ tickLower: -60, tickUpper: 60, weightBps: 2000 }, { tickLower: -19800, tickUpper: -18000, weightBps: 4000 }, { tickLower: 18000, tickUpper: 19980, weightBps: 4000 }], K);
    await moveTo(T, key, 199); // through the straddle, then free
    await increaseTime(601);
    let b = await bounds(key);
    assert.equal(b.covered, false);
    assert.ok(Math.abs(b.ref) <= 1, `reference did not follow an empty-gap price: ${b.ref}`);
    // away from the reference: parking everything far is rejected, edges are required
    assert.equal(await tryReshape(key, [{ tickLower: -19800, tickUpper: -18000, weightBps: 5000 }, { tickLower: 18000, tickUpper: 19980, weightBps: 5000 }], K), "EdgeGap");
    await reshapeOpen(key, [
      { tickLower: b.bidEdge - m, tickUpper: b.bidEdge, weightBps: 1000 }, { tickLower: -19800, tickUpper: -18000, weightBps: 4000 },
      { tickLower: b.askEdge, tickUpper: b.askEdge + m, weightBps: 1000 }, { tickLower: 18000, tickUpper: 19980, weightBps: 4000 },
    ], K);
    await moveTo(T, key, 5000); // must buy through the edge ask, then empty
    await increaseTime(8 * 3600);
    b = await bounds(key);
    assert.ok(Math.abs(b.ref) <= 1, `8 h in an empty area moved nothing: ${b.ref}`);
    assert.equal(await tryReshape(key, honestShape(b, m), K), "AnchorDrift"); // keeper waits; nothing to gain
    await moveTo(T, key, 0);
    const v1 = await vaultValue(key), t1 = await tval(key, T);
    console.log(`    gap game: vault ${fmt(v0)} -> ${fmt(v1)}, attacker ${fmt(t1 - t0)}`);
    assert.ok(v1 >= v0 && t1 <= t0);
  });

  it("A2. keeper's thin wide ranges do not count as coverage: holding the price there 8 h moves nothing, no loss", async () => {
    const key = await pool();
    const K = F.keeper, T = F.trader, m = 60;
    await (await F.hook.setMaxAnchorDrift(key, 300)).wait();
    // wide (thin) keeper ranges: liquidity everywhere, but only dense narrow keeper ranges count for the reference
    await reshapeOpen(key, [{ tickLower: -120, tickUpper: 120, weightBps: 2000 }, { tickLower: -3000, tickUpper: -120, weightBps: 4000 }, { tickLower: 120, tickUpper: 3000, weightBps: 4000 }], K);
    const v0 = await vaultValue(key), t0 = await tval(key, T);
    await moveTo(T, key, 900); // buy through vault asks, then hold for 8 h
    await increaseTime(8 * 3600);
    let b = await bounds(key);
    assert.equal(b.covered, false);
    assert.ok(Math.abs(b.ref) <= 1, `reference ${b.ref}`);
    // malicious keeper: come back near the reference and put everything into bids just under it
    await moveTo(T, key, b.ref);
    await increaseTime(601);
    b = await bounds(key);
    const L = floorTo(Math.min(b.tick, b.ref), m);
    const r = await tryReshape(key, [{ tickLower: L, tickUpper: L + m, weightBps: 2000 }, { tickLower: L - m, tickUpper: L, weightBps: 8000 }], K);
    await moveTo(T, key, 0);
    const v1 = await vaultValue(key), t1 = await tval(key, T);
    console.log(`    hold-inside walk: reshape ${r}, vault ${fmt(v0)} -> ${fmt(v1)} (${(Number((v1 - v0) * 10000n / v0) / 100).toFixed(2)}%), attacker ${fmt(t1 - t0)}`);
    assert.ok(v1 >= v0 && t1 <= t0, "no loss");
    // and the owner's ack is what it takes to go further
    await expectRevert(F.hook.connect(K).ackReference(key), "NotOwner", errs());
  });

  it("anchor: keeper waits past the band (AnchorDrift); owner ack moves it; drift bounds", async () => {
    const key = await pool();
    const m = 60;
    // owner's own ranges all count as coverage (owner money, owner choice)
    await reshapeOpen(key, [{ tickLower: -120, tickUpper: 120, weightBps: 2000 }, { tickLower: -6000, tickUpper: -120, weightBps: 4000 }, { tickLower: 120, tickUpper: 6000, weightBps: 4000 }], F.owner);
    await increaseTime(600);
    const a0 = await F.hook.anchorOf(key);
    assert.equal(Number(a0.anchorTick), 0);
    assert.equal(Number(a0.maxAnchorDrift), 300);
    await moveTo(F.trader, key, 500); // genuine move through vault liquidity
    await increaseTime(3 * 3600);
    let b = await bounds(key);
    assert.equal(b.ref, 300);
    assert.equal(await tryReshape(key, honestShape(b, m), F.keeper), "AnchorDrift");
    await (await F.hook.ackReference(key)).wait();
    assert.equal(Number((await F.hook.anchorOf(key)).anchorTick), 300);
    await increaseTime(3600);
    b = await bounds(key);
    assert.equal(b.ref, 500);
    assert.equal(await honest(key, m), "ok");
    await expectRevert(F.hook.setMaxAnchorDrift(key, 59), "BadDrift", errs());
    await expectRevert(F.hook.setMaxAnchorDrift(key, 2001), "BadDrift", errs());
    await (await F.hook.setMaxAnchorDrift(key, 60)).wait();
    assert.ok(Math.abs((await bounds(key)).ref - 300) <= 60, "reference re-clamped to the narrower band");
  });

  it("C. d edge: straddle with tick = ref + d is not profitable (minFee 100 / 500, spacing 1 / 10 / 60)", async () => {
    for (const [minFee, ts, other] of [[100, 1, 1], [500, 10, 2], [500, 60, 1]]) {
      const [x, y] = sortTokens(F.tokens[0], F.tokens[other]);
      const key = poolKey(x.target, y.target, F.hook.target, { tickSpacing: ts });
      await (await F.pm.connect(F.owner).initialize(key, Q96)).wait();
      await (await F.hook.deposit(key, 10n * E18, 10n * E18)).wait();
      await (await F.hook.configure(key, await F.keeper.getAddress(), minFee, 20000)).wait();
      for (let f = 2500; f > minFee;) { f = Math.max(minFee, Math.ceil(f / 2)); await (await F.hook.setFee(key, f)).wait(); await increaseTime(300); }
      const T = F.trader;
      const { d } = await bounds(key);
      await reshapeOpen(key, [{ tickLower: -20 * ts, tickUpper: 20 * ts, weightBps: 10000 }], F.owner);
      await increaseTime(601);
      const t0 = await tval(key, T), v0 = await vaultValue(key);
      await swapLim(T, key, false, 10n ** 24n, sqrtAt(d + 0.9));
      const b = await bounds(key);
      const r = await tryReshape(key, [{ tickLower: floorTo(Math.min(b.ref, b.tick), ts), tickUpper: floorTo(Math.max(b.tick, b.ref), ts) + ts, weightBps: 10000 }], F.keeper);
      await swapLim(T, key, true, 10n ** 24n, sqrtAt(0.1));
      console.log(`    minFee ${minFee} ts ${ts} d ${d}: reshape ${r}; attacker ${fmt((await tval(key, T)) - t0)}; vault ${fmt((await vaultValue(key)) - v0)}`);
      assert.ok((await tval(key, T)) <= t0);
    }
  });

  it("D. claims: ERC6909 balance == claimsOf; blocked token claimed from PoolManager; fold back; withdraw", async () => {
    const key = await pool({ a: F.blockable, b: F.tokens[0], dep: 5n * E18 });
    await reshapeOpen(key, [{ tickLower: -600, tickUpper: 600, weightBps: 10000 }], F.owner);
    await swapLim(F.trader, key, true, E18 / 10n, sqrtAt(-100));
    await (await F.blockable.setBlocked(F.hook.target, true)).wait();
    await (await F.hook.exit(key)).wait();
    const [c0, c1] = await F.hook.claimsOf(key);
    const bal = (c) => F.pm.balanceOf(F.hook.target, BigInt(c));
    assert.equal(await bal(key.currency0), c0);
    assert.equal(await bal(key.currency1), c1);
    const blocked = F.blockable.target, good = key.currency0 === blocked ? key.currency1 : key.currency0;
    const to = ethers.Wallet.createRandom().address;
    await (await F.hook.claim(key, good, to)).wait();
    assert.ok((await balanceOf(good, to)) > 4n * E18);
    await (await F.hook.claim(key, blocked, to)).wait();
    assert.ok((await balanceOf(blocked, to)) > 4n * E18);
    await (await F.blockable.setBlocked(F.hook.target, false)).wait();
  });

  it("E. reference edges: 30 days quiet then push; same-block push + keeper reshape", async () => {
    const key = await pool();
    await reshapeOpen(key, [{ tickLower: -120, tickUpper: 120, weightBps: 10000 }], F.owner);
    await increaseTime(30 * 86400);
    await swapLim(F.trader, key, false, 10n ** 24n, sqrtAt(190.5));
    await increaseTime(12);
    assert.ok((await bounds(key)).ref <= 2);
    await increaseTime(600);
    await rpc("evm_setAutomine", [false]);
    const s = await F.swapRouter.connect(F.trader).swap(key, { zeroForOne: true, amountSpecified: -(10n ** 24n), sqrtPriceLimitX96: sqrtAt(-150) }, { takeClaims: false, settleUsingBurn: false }, "0x", { gasLimit: 2_000_000 });
    const r = await F.hook.connect(F.keeper).reshape(key, [{ tickLower: -600, tickUpper: -300, weightBps: 10000 }], MIN_SQRT_PRICE, MAX_SQRT_PRICE, { gasLimit: 5_000_000 });
    await rpc("evm_mine");
    await rpc("evm_setAutomine", [true]);
    assert.equal((await provider.getTransactionReceipt(s.hash)).status, 1);
    assert.equal((await provider.getTransactionReceipt(r.hash)).status, 0, "bid above the price/reference after a same-block push");
  });

  it("randomized 8 h: outsider walker vs honest keeper, and malicious keeper + attacker; vault never loses at fair", async () => {
    for (const [mode, ts, seed0, pair] of [["outsider", 60, 5, [0, 1]], ["outsider", 10, 9, [0, 2]], ["malicious", 60, 13, [1, 2]], ["malicious", 200, 17, [0, 1]]]) {
      const [x, y] = sortTokens(F.tokens[pair[0]], F.tokens[pair[1]]);
      const key = poolKey(x.target, y.target, F.hook.target, { tickSpacing: ts });
      await (await F.pm.connect(F.owner).initialize(key, Q96)).wait();
      await (await F.hook.deposit(key, 10n * E18, 10n * E18)).wait();
      await (await F.hook.configure(key, await F.keeper.getAddress(), 500, 20000)).wait();
      let seed = seed0;
      const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
      await reshapeOpen(key, honestShape(await bounds(key), ts), F.keeper);
      const A = F.trader;
      const t0 = await tval(key, A);
      let prev = await vaultValue(key);
      const v0 = prev;
      let elapsed = 0, ok = 0, worst = 0n;
      while (elapsed < 8 * 3600) {
        const wait = 60 + rnd(900);
        elapsed += wait;
        const b = await bounds(key);
        // attacker: push somewhere (into gaps when there are any, or through liquidity), maybe hold it
        const rs = (await F.hook.rangesOf(key))[0];
        const asks = rs.filter((r) => Number(r.tickLower) > b.tick).map((r) => Number(r.tickLower));
        const bids = rs.filter((r) => Number(r.tickUpper) <= b.tick).map((r) => Number(r.tickUpper));
        const k = rnd(4);
        if (k === 0 && asks.length) await moveTo(A, key, Math.min(...asks) - 1);
        else if (k === 1 && bids.length) await moveTo(A, key, Math.max(...bids));
        else if (k === 2) await moveTo(A, key, b.ref + (rnd(2) ? 1 : -1) * (1 + rnd(400)));
        await increaseTime(wait);
        // keeper
        const nb = await bounds(key);
        const shape = mode === "outsider" ? honestShape(nb, ts) : randomShape(nb, ts, rnd);
        if ((await tryReshape(key, shape, F.keeper)) === "ok") ok++;
        // malicious mode: attacker trades right after the reshape, then back to fair
        if (mode === "malicious") await moveTo(A, key, nb.ref + (rnd(2) ? 1 : -1) * rnd(nb.d + 1));
        await moveTo(A, key, 0);
        const now = await vaultValue(key);
        if (prev - now > worst) worst = prev - now;
        prev = now;
      }
      const t1 = await tval(key, A);
      console.log(`    ${mode} spacing ${ts}: ${ok} keeper reshapes in 8 h, vault ${fmt(v0)} -> ${fmt(prev)}, attacker ${fmt(t1 - t0)}, worst step ${worst} wei`);
      assert.ok(prev + 1000n >= v0, "vault keeps its value at fair over 8 h");
      assert.ok(t1 <= t0, "attacker does not profit");
      assert.ok(ok >= 5, "keeper not stuck");
    }
  });
});

