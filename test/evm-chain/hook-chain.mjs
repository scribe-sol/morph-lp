// Morph Hook keeper on a local Cancun chain (Hardhat EDR, in-process) with the real Uniswap v4 PoolManager and the
// real MorphHook from evm-hook/ (package A's fixture: compiled with solc-js, hook deployed at a mined CREATE2 address).
//
//   cd evm-hook && npm i && npm run compile      # once: builds evm-hook/build/*.json + artifacts/MorphHook.json
//   node test/evm-chain/hook-chain.mjs           # from the repo root
//
// What it checks: a coin/ETH pool is created with the hook + dynamic fee, the owner deposits and sets the keeper,
// one keeper cycle reshapes the vault into the Swarm's ranges and sets the fee (every keeper tx is a guarded
// reshape/setFee to the hook), swaps pay fees, the next drift is held by the cost gate while fees don't cover the
// gas, and once they do the keeper reshapes again and the fees are compounded. Local test chain only.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ethers as E, Interface, ZeroAddress, getAddress } from "ethers";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
if (!existsSync(join(ROOT, "evm-hook/build/MorphHook.json"))) { console.log("SKIP: run `npm i && npm run compile` in evm-hook/ first"); process.exit(0); }
const H = await import(join(ROOT, "evm-hook/test/helpers.mjs")); // chdirs into evm-hook for hardhat
const { hookKeeper, poolIdOf, DYNAMIC_FEE_FLAG, ANCHOR_ALERT, checkKeeperRanges } = await import(join(ROOT, "keeper-evm/hook.mjs"));
const { checkHookTx, HOOK_SELECTORS } = await import(join(ROOT, "keeper-evm/guard.mjs"));

const F = await H.setup();
const provider = new E.BrowserProvider(H.hre.network.provider, 31337, { polling: false, cacheTimeout: -1 });
// the keeper signs with its own key, exactly like the downloaded keeper (hardhat's public test mnemonic, account 1)
const keeperKey = E.HDNodeWallet.fromPhrase("test test test test test test test test test test test junk", undefined, "m/44'/60'/0'/0/1").privateKey;
const wallet = new E.Wallet(keeperKey, provider);
assert.equal(wallet.address, await F.keeper.getAddress());

const coin = F.tokens[0], E18 = 10n ** 18n;
const key = { currency0: ZeroAddress, currency1: getAddress(coin.target), fee: DYNAMIC_FEE_FLAG, tickSpacing: 60, hooks: getAddress(F.hook.target) };
// price: 1,000,000 coins per ETH (currency1 per currency0) → sqrtPriceX96 = 1000 × 2^96
await (await F.pm.connect(F.owner).initialize(key, 1000n * H.Q96)).wait();
// someone else's normal liquidity next to the hook (permissionless)
const lpParams = { tickLower: 138000 - 6000, tickUpper: 138000 + 6000, liquidityDelta: 10n ** 20n, salt: E.ZeroHash };
await (await F.lpRouter.connect(F.lp)["modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)"](key, lpParams, "0x", { value: 50n * E18 })).wait();
// the owner deposits 10 ETH + 10M coins and makes the keeper wallet its keeper (fee bounds 0.05% to 2%)
await (await F.hook.connect(F.owner).deposit(key, 10n * E18, 10_000_000n * E18, { value: 10n * E18 })).wait();
await (await F.hook.connect(F.owner).configure(key, wallet.address, 500, 20000)).wait();

// the keeper has watched the price for an hour (volatile: ±3% per 5 min) before this run
const t0 = (await provider.getBlock("latest")).timestamp * 1000;
let state = { prices: Array.from({ length: 13 }, (_, i) => ({ at: t0 - (12 - i) * 5 * 60_000 - 1000, price: 1e6 * (i % 2 ? 1.03 : 1) })) };
const logs = [];
let reportOut = null;
const cfg = { chain: "local", mode: "hook", hook: key.hooks, pool: key, binPct: 0.1, trigger: 0.015, remorph: { minMinutes: 0, payback: 1.5 } };
const k = await hookKeeper({ cfg, provider, wallet, chain: { id: 31337, name: "Local test chain", native: "ETH", explorer: "" },
  say: (m) => { logs.push(m); console.log("   keeper:", m); }, loadState: () => state, saveState: (s) => { state = JSON.parse(JSON.stringify(s, (_, v) => (typeof v === "bigint" ? v.toString() : v))); }, writeReport: (r) => { reportOut = r; } });
assert.equal(k.poolId, poolIdOf(key));
const vault = async () => H.vaultObj(await F.hook.vaultOf(key));

// ---- cycle 1: first deploy + fee
console.log("cycle 1");
const c1 = await k.cycle();
assert.equal(c1.reshape?.done, true, "first reshape"); assert.equal(c1.reshape.reason, "first-deploy");
assert.equal(c1.fee, 5000, "fee doubled toward the volatile target");
let v = await vault();
assert.equal(Number(v.fee), 5000); assert.equal((await H.slot0(F.pm, key)).lpFee, 5000, "fee is live in the pool");
const [rs, liq] = await F.hook.rangesOf(key);
assert.ok(rs.length >= 1 && rs.length <= 8); assert.equal(rs.reduce((t, r) => t + Number(r.weightBps), 0), 10000);
assert.ok(liq.every((l) => l > 0n) || liq.some((l) => l > 0n), "liquidity placed");
console.log(`   ${rs.length} ranges, liquidity ${liq.map(String).join(", ")}, idle ${E.formatEther(v.idle0)} ETH + ${E.formatEther(v.idle1)} coin`);

// guard: everything the keeper wallet sent is a reshape/setFee to the hook with no value; anything else is refused
async function keeperTxs() {
  const out = [], n = await provider.getBlockNumber();
  for (let b = 1; b <= n; b++) { const blk = await provider.getBlock(b, true); for (const tx of blk.prefetchedTransactions) if (tx.from === wallet.address) out.push(tx); }
  return out;
}
for (const tx of await keeperTxs()) {
  assert.equal(getAddress(tx.to), key.hooks); assert.equal(tx.value, 0n);
  assert.ok([HOOK_SELECTORS.reshape, HOOK_SELECTORS.setFee].includes(tx.data.slice(0, 10)));
}
const A = new Interface(F.hook.interface.fragments);
const g = { mode: "hook", hook: key.hooks, key, chainId: 31337 };
for (const [name, args] of [["withdraw", [key, wallet.address]], ["deposit", [key, 1n, 1n]], ["configure", [key, wallet.address, 100, 50000]], ["transferOwnership", [key, wallet.address]], ["extendLock", [key, 1n]], ["pause", [key]], ["exit", [key]], ["claim", [key, ZeroAddress, wallet.address]], ["acceptOwnership", [key]], ["unpause", [key]], ["setAllowedInitializer", [wallet.address, true]], ["openBeta", []]])
  assert.equal(checkHookTx({ to: key.hooks, value: 0n, chainId: 31337, data: A.encodeFunctionData(name, args) }, g).ok, false, `guard refuses ${name}`);
assert.equal(checkHookTx({ to: key.hooks, value: 0n, chainId: 31337, data: A.encodeFunctionData("setFee", [key, 3000]) }, g).ok, true, "artifact's setFee is allowed");
// and the hook itself refuses the keeper anything but its two calls
await H.expectRevert(F.hook.connect(F.keeper).withdraw(key, wallet.address));
await H.expectRevert(F.hook.connect(F.keeper).exit(key));

const bounds = async () => { const b = await F.hook.keeperBounds(key), a = await F.hook.anchorOf(key);
  return { ref: Number(b[0]), tick: Number(b[1]), d: Number(b[2]), near: b[3], bidEdge: Number(b[4]), askEdge: Number(b[5]), covered: b[6], anchor: Number(a[0]), drift: Number(a[1]), used: Number(a[2]), budget: Number(a[3]) }; };
// the Swarm evolves to a new split (what a generation does), so the keeper wants a new shape
const nudgeSwarm = () => { const g = k.state().swarm; g.weights = g.weights.scalper >= 0.45 ? { scalper: 0.4, flank: 0.35, backstop: 0.25 } : { scalper: 0.45, flank: 0.33, backstop: 0.22 }; k.state().swarmPending = true; };
const show = (b) => `tick ${b.tick}, reference ${b.ref}, near ${b.near}, covered ${b.covered}, anchor ${b.anchor} ± ${b.drift}, budget ${b.used}/${b.budget}`;

// ---- small swap: a reshape is due, but the fees since the last one don't cover the gas yet
await H.increaseTime(700); // keeper reshapes are at least 10 min apart
await H.swap(F.swapRouter, F.trader, key, false, 100_000n * E18); // sell coins: ~0.1 ETH of volume
await H.increaseTime(600); // the price sits in the vault's straddle, so the reference catches up (1 tick / 10 s)
console.log(`cycle 2 (after a small swap: ${show(await bounds())})`);
nudgeSwarm(); // the Swarm wants a new shape: that reshape has to pay for itself too
const c2 = await k.cycle();
console.log(`   fees since last reshape ${c2.feesSince.toFixed(6)} ETH`);
assert.ok(c2.reshape?.blocked, `the cost gate holds a reshape that doesn't pay for itself: ${JSON.stringify(c2.reshape)}`); assert.match(c2.reshape.blocked, /cover its cost/);
const sent2 = (await keeperTxs()).length;

// ---- real volume: swaps back and forth pay the vault fees; the price ends a little higher and the reference follows
for (let i = 0; i < 12; i++) { await H.swap(F.swapRouter, F.trader, key, true, 3n * E18); await H.swap(F.swapRouter, F.trader, key, false, 3_000_000n * E18); }
await H.swap(F.swapRouter, F.trader, key, false, 100_000n * E18);
await H.increaseTime(3600);
const before = await vault();
console.log(`cycle 3 (after ~72 ETH of volume: ${show(await bounds())})`);
const c3 = await k.cycle();
console.log(`   fees since last reshape ${c3.feesSince.toFixed(6)} ETH`);
assert.equal(c3.reshape?.done, true, `reshape after fees cover gas: ${JSON.stringify(c3.reshape)}`);
v = await vault();
assert.ok(v.feesEarned0 > before.feesEarned0 && v.feesEarned1 > before.feesEarned1, "fees compounded into the vault");
assert.ok((await keeperTxs()).length > sent2);

// ---- the price runs out of the vault's ranges and past the owner's anchor band → owner alert, wait, no failure
const reshapes = async () => (await keeperTxs()).filter((t) => t.data.startsWith(HOOK_SELECTORS.reshape)).length;
const [rs3] = await F.hook.rangesOf(key), top = Math.max(...rs3.map((r) => Number(r.tickUpper)));
await H.increaseTime(700);
// one swap with a price limit: it stops exactly 120 ticks past the vault's top edge
const sqrtAt = (t) => BigInt(Math.floor(Math.sqrt(1.0001 ** t) * 2 ** 96));
await (await F.swapRouter.connect(F.trader).swap(key, { zeroForOne: false, amountSpecified: -(50_000_000n * E18), sqrtPriceLimitX96: sqrtAt(top + 120) }, { takeClaims: false, settleUsingBurn: false }, "0x")).wait();
let b = await bounds();
console.log(`cycle 4 (price pushed past the vault's top edge ${top}: ${show(b)})`);
assert.ok(!b.covered && Math.abs(b.tick - b.anchor) > b.drift, "outside the anchor band and the vault's ranges");
const sent4 = await reshapes();
const c4 = await k.cycle();
assert.equal(c4.reshape?.waiting, "AnchorDrift", JSON.stringify(c4.reshape));
assert.ok(logs.some((l) => l.startsWith(ANCHOR_ALERT))); assert.equal(reportOut.anchor.alert, ANCHOR_ALERT);
assert.equal(state.remorph.fails, 0, "waiting is not a failure"); assert.equal(state.remorph.failHoldUntil, null);
assert.equal(await reshapes(), sent4, "no reshape sent (a fee change may still go out)");

// ---- the owner checks the market, widens the band and acks the new level; away from the reference and outside the
// vault's ranges, the keeper places bids ending exactly at the hook's bid edge and asks starting at its ask edge
await (await F.hook.connect(F.owner).setMaxAnchorDrift(key, 2000)).wait();
await (await F.hook.connect(F.owner).ackReference(key)).wait();
b = await bounds();
console.log(`cycle 5 (owner acked: ${show(b)})`);
assert.ok(!b.near && !b.covered && Math.abs(b.tick - b.anchor) <= b.drift);
const c5 = await k.cycle();
assert.equal(c5.reshape?.done, true, JSON.stringify(c5.reshape));
{
  const [r5] = await F.hook.rangesOf(key), bb = await bounds();
  assert.ok(!r5.some((x) => Number(x.tickLower) <= bb.tick && bb.tick < Number(x.tickUpper)), "nothing on the price while away from the reference");
  assert.ok(r5.some((x) => Number(x.tickUpper) === b.bidEdge) && r5.some((x) => Number(x.tickLower) === b.askEdge), "exactly at the hook's edges");
  assert.ok(r5.every((x) => Number(x.tickUpper) <= b.bidEdge || Number(x.tickLower) >= b.askEdge));
}

// ---- trades bring the price back into the vault's liquidity, still away from the reference: the keeper does NOT sit
// on stale ranges (round-4 security policy) — it reshapes to the new edges in the next allowed 10-minute window
await H.increaseTime(700);
for (let i = 0; i < 60 && !(await bounds()).covered; i++) await H.swap(F.swapRouter, F.trader, key, false, 50_000n * E18);
b = await bounds();
console.log(`cycle 6 (price back in the vault's liquidity: ${show(b)})`);
assert.equal(b.near, false);
const c6 = await k.cycle();
assert.equal(c6.reshape?.done, true, JSON.stringify(c6.reshape)); assert.equal(c6.reshape.reason, "away");
{
  const [r6] = await F.hook.rangesOf(key), bb = b;
  assert.ok(r6.some((x) => Number(x.tickUpper) === bb.bidEdge) && r6.some((x) => Number(x.tickLower) === bb.askEdge), "the new edges");
  assert.ok(r6.filter((x) => Number(x.tickUpper) === bb.bidEdge || Number(x.tickLower) === bb.askEdge).every((x) => Number(x.tickUpper) - Number(x.tickLower) <= 8 * key.tickSpacing), "dense edges");
}

// ---- some volume in the vault's dense edge ranges lets the reference catch up; once near, the next reshape puts a
// narrow straddle back on the price
for (let i = 0; i < 4; i++) { await H.swap(F.swapRouter, F.trader, key, false, 100_000n * E18); await H.swap(F.swapRouter, F.trader, key, true, E18 / 10n); }
for (let i = 0; i < 12 && !(b = await bounds()).near; i++) {
  await H.increaseTime(700);
  const c = await k.cycle(); // away: a reshape every window, each time to the edges the hook asks for
  assert.ok(c.reshape?.done || c.reshape?.same || c.reshape?.waiting, JSON.stringify(c.reshape));
  await H.swap(F.swapRouter, F.trader, key, (await bounds()).tick > (await bounds()).ref, E18 / 50n); // a trade toward the reference
}
b = await bounds();
console.log(`cycle 7 (the reference caught up: ${show(b)})`);
assert.equal(b.near, true);
const onPrice = async () => { const [r] = await F.hook.rangesOf(key), t = (await bounds()).tick; return r.some((x) => Number(x.tickLower) <= t && t < Number(x.tickUpper)); };
if (!(await onPrice())) { // the loop's last window may already have recentred it; otherwise the next window does
  await H.increaseTime(700);
  const c7 = await k.cycle();
  assert.ok(c7.reshape?.done, JSON.stringify(c7.reshape));
}
{
  const [r7] = await F.hook.rangesOf(key), bb = await bounds();
  const on = r7.filter((x) => Number(x.tickLower) <= bb.tick && bb.tick < Number(x.tickUpper));
  assert.equal(on.length, 1); assert.ok(Number(on[0].tickUpper) - Number(on[0].tickLower) <= 8 * key.tickSpacing, "narrow straddle");
  for (let i = 1; i < r7.length; i++) assert.equal(Number(r7[i].tickLower), Number(r7[i - 1].tickUpper), "no gaps");
}
for (const tx of await keeperTxs()) assert.equal(getAddress(tx.to), key.hooks);

// ---- the report for /live
assert.equal(reportOut.mode, "hook"); assert.equal(reportOut.poolId, poolIdOf(key));
assert.ok(reportOut.truthCard.valueNow > 0 && reportOut.truthCard.feesEarned > 0 && reportOut.truthCard.holdValue > 0);
assert.ok(reportOut.reshapes.length >= 5); assert.ok(reportOut.ranges.length >= 1);
console.log(`Truth Card: value now ${reportOut.truthCard.valueNow} ETH, holding deposits ${reportOut.truthCard.holdValue} ETH (${reportOut.truthCard.vsHoldPct}%), fees earned ${reportOut.truthCard.feesEarned} ETH, fee ${reportOut.feePct}`);
console.log("hook-chain: PASS");
process.exit(0);
