// Shared fixture: in-process Hardhat EDR chain (Cancun), the real v4-core PoolManager + test routers, and
// MorphHook deployed through the deterministic CREATE2 deployer at a mined, flag-valid address.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { CREATE2_DEPLOYER, initCode, initCodeHash, mineSalt, hasExactFlags } from "../scripts/hookminer.mjs";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root); // hardhat finds hardhat.config.cjs from cwd
const hre = require("hardhat");

export const provider = new ethers.BrowserProvider(hre.network.provider, undefined, { polling: false, cacheTimeout: -1 });
export const rpc = (m, p = []) => hre.network.provider.request({ method: m, params: p });

export const art = (name) => JSON.parse(fs.readFileSync(path.join(root, "build", name + ".json"), "utf8"));

export const Q96 = 1n << 96n;
export const DYNAMIC_FEE_FLAG = 0x800000;
export const MIN_SQRT_PRICE = 4295128739n;
export const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;
export const MAX_UINT = ethers.MaxUint256;
/** float approximation of sqrt(1.0001^tick) * 2^96, fine for swap price limits */
export const sqrtAt = (t) => BigInt(Math.floor(Math.sqrt(Math.pow(1.0001, t)) * 2 ** 96));
export const floorTo = (t, s) => Math.floor(t / s) * s;
export const E18 = 10n ** 18n;
// runtime code of the deterministic deployment proxy (Arachnid), present at 0x4e59... on most chains
const DETERMINISTIC_DEPLOYER_CODE =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

export async function deploy(name, args, signer) {
  const a = art(name);
  const f = new ethers.ContractFactory(a.abi, a.bytecode, signer);
  const c = await f.deploy(...args);
  await c.waitForDeployment();
  return c;
}

export async function increaseTime(sec) {
  await rpc("evm_increaseTime", [Number(sec)]);
  await rpc("evm_mine");
}
export async function now() {
  return (await provider.getBlock("latest")).timestamp;
}
export const snapshot = () => rpc("evm_snapshot");
export const revertTo = (id) => rpc("evm_revert", [id]);

/** Asserts that `p` reverts; if errorName is given, checks the decoded custom error name (any of `ifaces`). */
export async function expectRevert(p, errorName, ifaces = []) {
  try {
    const tx = await p;
    if (tx && tx.wait) await tx.wait();
  } catch (e) {
    if (!errorName) return e;
    const data = e?.data ?? e?.info?.error?.data ?? e?.error?.data;
    const names = [e?.revert?.name];
    for (const i of ifaces) {
      try {
        names.push(i.parseError(typeof data === "string" ? data : data?.data)?.name);
      } catch {}
    }
    assert.ok(names.includes(errorName), `expected ${errorName}, got ${names.filter(Boolean).join(",") || e.shortMessage || e.message}`);
    return e;
  }
  assert.fail(`expected revert ${errorName ?? ""}`);
}

export function sortTokens(a, b) {
  return BigInt(a.target) < BigInt(b.target) ? [a, b] : [b, a];
}

export function poolKey(c0, c1, hook, { fee = DYNAMIC_FEE_FLAG, tickSpacing = 60 } = {}) {
  return { currency0: c0, currency1: c1, fee, tickSpacing, hooks: hook };
}

export const HOOK_CFG = { defaultFee: 2500, betaCap0: 100n * E18, betaCap1: 10n ** 30n };

export async function setup() {
  const signers = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => provider.getSigner(i)));
  const [owner, keeper, stranger, trader, lp] = signers;
  await rpc("hardhat_setCode", [CREATE2_DEPLOYER, DETERMINISTIC_DEPLOYER_CODE]);

  const pm = await deploy("PoolManager", [await stranger.getAddress()], stranger);
  const swapRouter = await deploy("PoolSwapTest", [pm.target], stranger);
  const lpRouter = await deploy("PoolModifyLiquidityTest", [pm.target], stranger);

  // CREATE2 deploy of the hook at a flag-valid address, exactly as the owner would on a real chain
  const hookArt = art("MorphHook");
  const admin = signers[5];
  const cfg = { poolManager: pm.target, admin: await admin.getAddress(), ...HOOK_CFG };
  const codeHash = initCodeHash(hookArt.bytecode, cfg);
  const { salt, address } = mineSalt({ initCodeHash: codeHash });
  assert.ok(hasExactFlags(address));
  await (await owner.sendTransaction({ to: CREATE2_DEPLOYER, data: ethers.concat([salt, initCode(hookArt.bytecode, cfg)]) })).wait();
  assert.notEqual(await provider.getCode(address), "0x", "hook deployed");
  const hook = new ethers.Contract(address, hookArt.abi, owner);
  // capped beta: allow-list the wallets that register pools in the tests
  for (const s of [owner, stranger]) await (await hook.connect(admin).setAllowedInitializer(await s.getAddress(), true)).wait();

  const tokens = [];
  for (const sym of ["AAA", "BBB", "CCC"]) tokens.push(await deploy("TestERC20", [sym, sym, 0], stranger));
  const fot = await deploy("TestERC20", ["FOT", "FOT", 100], stranger); // 1% fee on transfer
  const noRet = await deploy("NoReturnERC20", [], stranger);
  const blockable = await deploy("BlockableERC20", [], stranger);
  for (const t of [...tokens, fot, noRet, blockable]) {
    for (const s of [owner, trader, lp]) {
      await (await t.connect(stranger).mint(await s.getAddress(), 10n ** 30n)).wait();
      for (const spender of [hook.target, swapRouter.target, lpRouter.target]) {
        await (await t.connect(s).approve(spender, MAX_UINT)).wait();
      }
    }
  }
  return { signers, admin, owner, keeper, stranger, trader, lp, pm, swapRouter, lpRouter, hook, tokens, fot, noRet, blockable, salt, codeHash };
}

export async function swap(router, signer, key, zeroForOne, amountIn) {
  const value = zeroForOne && key.currency0 === ethers.ZeroAddress ? amountIn : 0n;
  const tx = await router.connect(signer).swap(
    key,
    { zeroForOne, amountSpecified: -amountIn, sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE + 1n : MAX_SQRT_PRICE - 1n },
    { takeClaims: false, settleUsingBurn: false },
    "0x",
    { value },
  );
  return tx.wait();
}

export async function balanceOf(currency, who) {
  if (currency === ethers.ZeroAddress) return provider.getBalance(who);
  const t = new ethers.Contract(currency, ["function balanceOf(address) view returns (uint256)"], provider);
  return t.balanceOf(who);
}

export async function slot0(pm, key) {
  // StateLibrary layout: pools mapping at slot 6; slot0 = first word of Pool.State
  const id = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(["address", "address", "uint24", "int24", "address"], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]),
  );
  const slot = ethers.keccak256(ethers.concat([id, ethers.zeroPadValue("0x06", 32)]));
  const word = BigInt(await pm["extsload(bytes32)"](slot));
  const sqrtPriceX96 = word & ((1n << 160n) - 1n);
  let tick = (word >> 160n) & 0xffffffn;
  if (tick >= 1n << 23n) tick -= 1n << 24n;
  const lpFee = Number((word >> 208n) & 0xffffffn);
  return { id, sqrtPriceX96, tick: Number(tick), lpFee };
}

export function vaultObj(r) {
  const k = ["owner", "keeper", "fee", "minFee", "maxFee", "lockUntil", "paused", "idle0", "idle1", "deposited0", "deposited1", "feesEarned0", "feesEarned1", "lastReshape", "lastFeeChange"];
  return Object.fromEntries(k.map((n, i) => [n, r[i]]));
}

export function parseEvents(receipt, iface) {
  const out = [];
  for (const log of receipt.logs) {
    try {
      const p = iface.parseLog(log);
      if (p) out.push(p);
    } catch {}
  }
  return out;
}

export { ethers, hre, assert };

/** Everything a keeper reads before a reshape (keeperBounds), as plain numbers. */
export async function keeperView(hook, key) {
  const b = await hook.keeperBounds(key);
  return { ref: Number(b.ref), tick: Number(b.tick), d: Number(b.d), near: b.near, bidEdge: Number(b.bidEdge), askEdge: Number(b.askEdge), covered: b.spotCovered };
}

/** INTERFACE.md "recommended honest shape": contiguous, no gaps around the price, edge pieces narrow (<= 8 spacings).
 *  Honest policy: send it in every allowed 10-minute window (near or away), never "wait while covered". */
export function honestShape(b, m) {
  if (b.near) {
    const L = floorTo(Math.min(b.tick, b.ref), m);
    const U = floorTo(Math.max(b.tick, b.ref), m) + m;
    return [
      { tickLower: L, tickUpper: U, weightBps: 4000 },
      { tickLower: L - 6 * m, tickUpper: L, weightBps: 1500 },
      { tickLower: L - 20 * m, tickUpper: L - 6 * m, weightBps: 1500 },
      { tickLower: U, tickUpper: U + 6 * m, weightBps: 1500 },
      { tickLower: U + 6 * m, tickUpper: U + 20 * m, weightBps: 1500 },
    ];
  }
  return [
    { tickLower: b.bidEdge - 6 * m, tickUpper: b.bidEdge, weightBps: 2500 },
    { tickLower: b.bidEdge - 20 * m, tickUpper: b.bidEdge - 6 * m, weightBps: 2500 },
    { tickLower: b.askEdge, tickUpper: b.askEdge + 6 * m, weightBps: 2500 },
    { tickLower: b.askEdge + 6 * m, tickUpper: b.askEdge + 20 * m, weightBps: 2500 },
  ];
}

/** random shape that passes the keeper rules (malicious keeper picks any of them) */
export function randomShape(b, s, rnd) {
  const rs = [];
  let coreW = 0;
  if (b.near) {
    coreW = 2500 + rnd(4000);
    const L = floorTo(Math.min(b.tick, b.ref), s) - s * rnd(2);
    const U = floorTo(Math.max(b.tick, b.ref), s) + s * (1 + rnd(2));
    rs.push({ tickLower: L, tickUpper: U, w: coreW });
    for (let i = 0; i < 1 + rnd(2); i++) { const u = L - s * rnd(5); rs.push({ tickLower: u - s * (1 + rnd(60)), tickUpper: u, w: 0 }); }
    for (let i = 0; i < 1 + rnd(2); i++) { const l = U + s * rnd(5); rs.push({ tickLower: l, tickUpper: l + s * (1 + rnd(60)), w: 0 }); }
  } else {
    rs.push({ tickLower: b.bidEdge - s * (1 + rnd(8)), tickUpper: b.bidEdge, w: 1500 + rnd(2000) });
    rs.push({ tickLower: b.askEdge, tickUpper: b.askEdge + s * (1 + rnd(8)), w: 1500 + rnd(2000) });
    coreW = rs[0].w + rs[1].w;
    for (let i = 0; i < rnd(3); i++) { const u = b.bidEdge - s * (1 + rnd(40)); rs.push({ tickLower: u - s * (1 + rnd(60)), tickUpper: u, w: 0 }); }
    for (let i = 0; i < rnd(3); i++) { const l = b.askEdge + s * (1 + rnd(40)); rs.push({ tickLower: l, tickUpper: l + s * (1 + rnd(60)), w: 0 }); }
  }
  const rest = rs.filter((r) => r.w === 0);
  let left = 10000 - coreW;
  if (!rest.length) rs[0].w += left;
  rest.forEach((r, i) => { r.w = i === rest.length - 1 ? left : 1 + rnd(Math.max(1, left - (rest.length - 1 - i))); left -= r.w; });
  return rs.map((r) => ({ tickLower: r.tickLower, tickUpper: r.tickUpper, weightBps: r.w }));
}
