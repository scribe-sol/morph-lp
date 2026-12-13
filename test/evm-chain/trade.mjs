// trade.mjs buy|sell <amount> [times]: the trader swaps through the pool (moves price, pays fees)
import { createRequire } from "node:module"; import { readFileSync } from "node:fs";
const require = createRequire(import.meta.url); const { ethers } = require("ethers");
const C = JSON.parse(readFileSync(new URL("./chain.json", import.meta.url)));
const provider = new ethers.JsonRpcProvider(C.rpc, undefined, { staticNetwork: true });
const hd = ethers.HDNodeWallet.fromPhrase("test test test test test test test test test test test junk", undefined, "m/44'/60'/0'/0");
const t = new ethers.NonceManager(new ethers.Wallet(hd.deriveChild(2).privateKey, provider));
const R = new ethers.Contract(C.router, ["function exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160)) payable returns (uint256)"], t);
const coin = new ethers.Contract(C.coin, ["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], t);
const [side, amt, times = "1"] = process.argv.slice(2);
if (side === "sell") await (await coin.approve(C.router, ethers.MaxUint256)).wait();
for (let i = 0; i < Number(times); i++) {
  const dl = Math.floor(Date.now() / 1000) + 600;
  if (side === "buy") await (await R.exactInputSingle([C.weth, C.coin, 10000, await t.getAddress(), dl, ethers.parseEther(amt), 0, 0], { value: ethers.parseEther(amt), gasLimit: 1_000_000 })).wait();
  else await (await R.exactInputSingle([C.coin, C.weth, 10000, await t.getAddress(), dl, ethers.parseUnits(amt, 18), 0, 0], { gasLimit: 1_000_000 })).wait();
}
const P = new ethers.Contract(C.pool, ["function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)"], provider);
console.log(side, amt, "x", times, "tick now", Number((await P.slot0())[1]));
