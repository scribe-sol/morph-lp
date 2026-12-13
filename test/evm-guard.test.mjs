// The EVM keeper's guard must sign only the keeper's own Morph moves on the real position manager.
import { Interface, Wallet, MaxUint256 } from "ethers";
import { checkTx, NPM_ABI } from "../keeper-evm/guard.mjs";
const I = new Interface(NPM_ABI), E = new Interface(["function approve(address,uint256)", "function transfer(address,uint256)"]);
const me = Wallet.createRandom().address, evil = Wallet.createRandom().address, npm = Wallet.createRandom().address, coin = Wallet.createRandom().address, weth = Wallet.createRandom().address, other = Wallet.createRandom().address;
const ctx = { me, npm, coin, weth, maxValue: 10n ** 18n, maxApprove: 1000n };
const mint = (o = {}) => I.encodeFunctionData("mint", [{ token0: coin, token1: weth, fee: 10000, tickLower: -200, tickUpper: 0, amount0Desired: 0, amount1Desired: 1, amount0Min: 0, amount1Min: 1, recipient: me, deadline: 9e9, ...o }]);
const mc = (...d) => I.encodeFunctionData("multicall", [d]);
const refund = I.encodeFunctionData("refundETH", []);
const collect = (r) => I.encodeFunctionData("collect", [{ tokenId: 1, recipient: r, amount0Max: 2n ** 127n, amount1Max: 2n ** 127n }]);
const dec = I.encodeFunctionData("decreaseLiquidity", [{ tokenId: 1, liquidity: 5, amount0Min: 0, amount1Min: 0, deadline: 9e9 }]);
const unwrap = (r) => I.encodeFunctionData("unwrapWETH9", [0, r]);
const sweep = (t, r) => I.encodeFunctionData("sweepToken", [t, 0, r]);
const create = I.encodeFunctionData("createAndInitializePoolIfNecessary", [coin, weth, 10000, 2n ** 96n]);
const cases = [
  ["deploy (mints + refund)", { to: npm, data: mc(mint(), mint(), refund), value: "1000" }, ctx, true],
  ["remove (decrease, collect, unwrap, sweep)", { to: npm, data: mc(dec, collect("0x0000000000000000000000000000000000000000"), unwrap(me), sweep(coin, me)), value: "0" }, ctx, true],
  ["approve within plan", { to: coin, data: E.encodeFunctionData("approve", [npm, 1000]), value: "0" }, ctx, true],
  ["approve unlimited", { to: coin, data: E.encodeFunctionData("approve", [npm, MaxUint256]), value: "0" }, ctx, false],
  ["approve to another spender", { to: coin, data: E.encodeFunctionData("approve", [evil, 10]), value: "0" }, ctx, false],
  ["coin transfer", { to: coin, data: E.encodeFunctionData("transfer", [evil, 10]), value: "0" }, ctx, false],
  ["mint to someone else", { to: npm, data: mc(mint({ recipient: evil })), value: "1" }, ctx, false],
  ["mint in another pool", { to: npm, data: mc(mint({ token0: other })), value: "1" }, ctx, false],
  ["collect to someone else", { to: npm, data: mc(collect(evil)), value: "0" }, ctx, false],
  ["unwrap to someone else", { to: npm, data: mc(unwrap(evil)), value: "0" }, ctx, false],
  ["sweep to someone else", { to: npm, data: mc(sweep(coin, evil)), value: "0" }, ctx, false],
  ["too much value", { to: npm, data: mc(mint(), refund), value: (2n * 10n ** 18n).toString() }, ctx, false],
  ["fake position manager", { to: evil, data: mc(mint()), value: "1" }, ctx, false],
  ["open pool without createPool", { to: npm, data: create, value: "0" }, ctx, false],
  ["open pool with createPool", { to: npm, data: create, value: "0" }, { ...ctx, allowCreate: true }, true],
];
let fail = 0;
for (const [n, tx, c, want] of cases) { const r = checkTx(tx, c); const ok = r.ok === want; if (!ok) fail++; console.log(ok ? "PASS" : "FAIL", n, r.ok ? "" : `(${r.why})`); }
process.exit(fail ? 1 : 0);
