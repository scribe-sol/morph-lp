// What the EVM keeper is allowed to sign. Morph's site builds the transactions; before signing, the keeper decodes
// every one here and refuses anything that isn't exactly:
//   - an ERC-20 approve of the coin to the DEX's position manager, for at most what the shape needs, or
//   - a call (or multicall) to the DEX's own position manager made only of: mint (pool tokens, recipient = you),
//     decreaseLiquidity, collect (to you or held by the manager), burn, refundETH, unwrapWETH9 (to you) and
//     sweepToken (to you), sending at most the native amount the keeper planned.
// The position manager and chain come from the keeper's own table, never from the site.
// Hook mode (settings "mode": "hook") has its own, narrower allow-list: checkHookTx at the bottom of this file.
import { Interface, getAddress, ZeroAddress } from "ethers";

export const NPM_ABI = [
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline) params) payable returns (uint256,uint128,uint256,uint256)",
  "function decreaseLiquidity((uint256 tokenId,uint128 liquidity,uint256 amount0Min,uint256 amount1Min,uint256 deadline) params) payable returns (uint256,uint256)",
  "function collect((uint256 tokenId,address recipient,uint128 amount0Max,uint128 amount1Max) params) payable returns (uint256,uint256)",
  "function burn(uint256 tokenId) payable",
  "function refundETH() payable",
  "function unwrapWETH9(uint256 amountMinimum,address recipient) payable",
  "function sweepToken(address token,uint256 amountMinimum,address recipient) payable",
  "function createAndInitializePoolIfNecessary(address token0,address token1,uint24 fee,uint160 sqrtPriceX96) payable returns (address pool)",
];
const npmI = new Interface(NPM_ABI);
const erc20I = new Interface(["function approve(address spender,uint256 amount) returns (bool)"]);

const same = (a, b) => { try { return getAddress(a) === getAddress(b); } catch { return false; } };

/**
 * @param tx    { to, data, value }  as built by the site
 * @param ctx   { me, npm, coin, weth, maxValue (bigint wei), maxApprove (bigint) }
 * @returns { ok: true, kind } or { ok: false, why }
 */
export function checkTx(tx, ctx) {
  if (ctx?.mode === "hook") return checkHookTx(tx, ctx);
  const value = BigInt(tx.value || 0);
  if (same(tx.to, ctx.coin)) {
    let d; try { d = erc20I.parseTransaction({ data: tx.data }); } catch { return { ok: false, why: "unknown call to the coin" }; }
    if (d?.name !== "approve") return { ok: false, why: `coin call ${d?.name || "(unknown)"} is not allowed` };
    if (!same(d.args.spender, ctx.npm)) return { ok: false, why: "approve is not to the DEX position manager" };
    if (d.args.amount > (ctx.maxApprove ?? 0n)) return { ok: false, why: "approve is bigger than the shape needs" };
    if (value !== 0n) return { ok: false, why: "approve sends value" };
    return { ok: true, kind: "approve" };
  }
  if (!same(tx.to, ctx.npm)) return { ok: false, why: `transaction goes to ${tx.to}, not the DEX position manager` };
  if (value > (ctx.maxValue ?? 0n)) return { ok: false, why: "sends more native than planned" };
  let top; try { top = npmI.parseTransaction({ data: tx.data, value }); } catch { return { ok: false, why: "can't decode the position-manager call" }; }
  const inner = top.name === "multicall" ? top.args.data.map((d) => { try { return npmI.parseTransaction({ data: d }); } catch { return null; } }) : [top];
  const kinds = new Set();
  for (const c of inner) {
    if (!c) return { ok: false, why: "undecodable call inside multicall" };
    const a = c.args.length ? c.args[0] : null;
    switch (c.name) {
      case "mint": {
        const toks = [a.token0, a.token1];
        if (!toks.some((t) => same(t, ctx.coin)) || !toks.some((t) => same(t, ctx.weth))) return { ok: false, why: "mint is not in the coin / wrapped-native pool" };
        if (!same(a.recipient, ctx.me)) return { ok: false, why: "minted position would not be yours" };
        kinds.add("mint"); break;
      }
      case "collect":
        if (!same(a.recipient, ctx.me) && !same(a.recipient, ZeroAddress)) return { ok: false, why: "fees would be collected to someone else" };
        kinds.add("collect"); break;
      case "unwrapWETH9": if (!same(c.args[1], ctx.me)) return { ok: false, why: "unwrap pays someone else" }; kinds.add("unwrap"); break;
      case "sweepToken": if (!same(c.args[2], ctx.me)) return { ok: false, why: "sweep pays someone else" }; if (!same(c.args[0], ctx.coin) && !same(c.args[0], ctx.weth)) return { ok: false, why: "sweeps an unknown token" }; kinds.add("sweep"); break;
      case "createAndInitializePoolIfNecessary": {
        const toks = [c.args[0], c.args[1]];
        if (!toks.some((t) => same(t, ctx.coin)) || !toks.some((t) => same(t, ctx.weth))) return { ok: false, why: "pool to open is not coin / wrapped native" };
        if (!ctx.allowCreate) return { ok: false, why: "opening a pool is off (settings createPool)" };
        kinds.add("create"); break;
      }
      case "decreaseLiquidity": kinds.add("decrease"); break;
      case "burn": kinds.add("burn"); break;
      case "refundETH": kinds.add("refund"); break;
      default: return { ok: false, why: `position-manager call ${c.name} is not allowed` };
    }
  }
  return { ok: true, kind: kinds.has("create") ? "create" : kinds.has("mint") ? "deploy" : "remove" };
}

// ---- Morph Hook mode (Uniswap v4) ----
// In hook mode the keeper signs ONLY two calls, both to the Morph Hook address from its own settings, with no value,
// on the chain it is set up for: reshape (move the vault's liquidity into new ranges inside the hook; funds never
// leave the hook) and setFee (the pool's dynamic swap fee, inside the bounds the owner set). Both must name exactly
// the configured pool. Deposits, withdraw, exit, claim, approvals, configure, pause/unpause, ownership (incl.
// acceptOwnership) and the beta admin calls (setAllowedInitializer, openBeta): never; those stay with the owner / admin.
const KEY = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
export const HOOK_KEEPER_ABI = [
  `function reshape(${KEY} key,(int24 tickLower,int24 tickUpper,uint16 weightBps)[] ranges,uint160 minSqrtPriceX96,uint160 maxSqrtPriceX96)`,
  `function setFee(${KEY} key,uint24 fee)`,
];
const hookI = new Interface(HOOK_KEEPER_ABI);
export const HOOK_SELECTORS = { reshape: hookI.getFunction("reshape").selector, setFee: hookI.getFunction("setFee").selector };
const sameKey = (a, b) => same(a.currency0, b.currency0) && same(a.currency1, b.currency1) && same(a.hooks, b.hooks)
  && Number(a.fee) === Number(b.fee) && Number(a.tickSpacing) === Number(b.tickSpacing);

/**
 * @param tx   { to, data, value, chainId }  as built by the keeper itself (hook.mjs)
 * @param ctx  { mode: "hook", hook, chainId, key: PoolKey, maxRanges = 8, maxBand = 1.0202 }
 */
export function checkHookTx(tx, ctx) {
  if (!ctx?.hook || !ctx.key) return { ok: false, why: "hook mode is not set up (hook address and pool missing)" };
  if (!same(tx.to, ctx.hook)) return { ok: false, why: `transaction goes to ${tx.to}, not the Morph Hook` };
  let value; try { value = BigInt(tx.value || 0); } catch { return { ok: false, why: "bad value" }; }
  if (value !== 0n) return { ok: false, why: "hook calls never send value" };
  if (tx.chainId == null || Number(tx.chainId) !== Number(ctx.chainId)) return { ok: false, why: `transaction is for chain ${tx.chainId}, not ${ctx.chainId}` };
  const sel = String(tx.data || "").slice(0, 10).toLowerCase();
  if (sel !== HOOK_SELECTORS.reshape && sel !== HOOK_SELECTORS.setFee) return { ok: false, why: `hook call ${sel} is not reshape or setFee` };
  let d; try { d = hookI.parseTransaction({ data: tx.data }); } catch { return { ok: false, why: "can't decode the hook call" }; }
  if (!d) return { ok: false, why: "can't decode the hook call" };
  // the exact calldata must re-encode the same way (no trailing bytes smuggled in)
  if (hookI.encodeFunctionData(d.fragment, d.args).toLowerCase() !== String(tx.data).toLowerCase()) return { ok: false, why: "hook call has extra bytes" };
  if (!sameKey(d.args.key, ctx.key)) return { ok: false, why: "hook call is for a different pool" };
  if (d.name === "setFee") return { ok: true, kind: "setFee" };
  const r = d.args.ranges, max = ctx.maxRanges ?? 8;
  if (!r.length || r.length > max) return { ok: false, why: `reshape has ${r.length} ranges (1 to ${max} allowed)` };
  const ts = Number(ctx.key.tickSpacing);
  let sum = 0;
  for (const x of r) {
    const lo = Number(x.tickLower), hi = Number(x.tickUpper);
    if (!(lo < hi) || lo % ts !== 0 || hi % ts !== 0) return { ok: false, why: "reshape range is not aligned to the tick spacing" };
    sum += Number(x.weightBps);
  }
  if (sum !== 10000) return { ok: false, why: `reshape weights add up to ${sum}, not 10000` };
  const lo = d.args.minSqrtPriceX96, hi = d.args.maxSqrtPriceX96;
  // the price band is the sandwich guard: it has to be there and stay tight
  if (!(lo > 0n) || !(hi > lo)) return { ok: false, why: "reshape has no price band" };
  const band = ctx.maxBand ?? 1.0202;
  if (Number((hi * 1_000_000n) / lo) / 1e6 > band) return { ok: false, why: "reshape price band is too wide" };
  return { ok: true, kind: "reshape" };
}
