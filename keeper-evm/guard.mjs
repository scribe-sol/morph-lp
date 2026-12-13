// What the EVM keeper is allowed to sign. Morph's site builds the transactions; before signing, the keeper decodes
// every one here and refuses anything that isn't exactly:
//   - an ERC-20 approve of the coin to the DEX's position manager, for at most what the shape needs, or
//   - a call (or multicall) to the DEX's own position manager made only of: mint (pool tokens, recipient = you),
//     decreaseLiquidity, collect (to you or held by the manager), burn, refundETH, unwrapWETH9 (to you) and
//     sweepToken (to you), sending at most the native amount the keeper planned.
// The position manager and chain come from the keeper's own table, never from the site.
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
