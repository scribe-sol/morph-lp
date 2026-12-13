// Local test chain for the Morph EVM keeper: ganache + real Uniswap v3 contracts from npm.
// Deploys WETH9, UniswapV3Factory, NonfungiblePositionManager, SwapRouter and a test coin, creates a 1% coin/WETH
// pool, seeds it with other people's liquidity, and writes the addresses to chain.json. Leaves the node running.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const ganache = require("ganache");
const { ethers } = require("ethers");
const art = (p) => require(p);
const WETH9 = art("@uniswap/v2-periphery/build/WETH9.json");
const ERC20 = art("@uniswap/v2-periphery/build/ERC20.json");
const FACTORY = art("@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const NPM = art("@uniswap/v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json");
const ROUTER = art("@uniswap/v3-periphery/artifacts/contracts/SwapRouter.sol/SwapRouter.json");

const MNEMONIC = "test test test test test test test test test test test junk";
const server = ganache.server({ wallet: { mnemonic: MNEMONIC, totalAccounts: 6, defaultBalance: 1000 }, chain: { chainId: 31337, allowUnlimitedContractSize: true, hardfork: "london" }, logging: { quiet: true }, miner: { blockGasLimit: 60_000_000 } });
await new Promise((r, j) => server.listen(8545, (e) => (e ? j(e) : r())));
const provider = new ethers.JsonRpcProvider("http://127.0.0.1:8545", undefined, { staticNetwork: true });
const hd = ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, "m/44'/60'/0'/0");
const W = (i) => new ethers.NonceManager(new ethers.Wallet(hd.deriveChild(i).privateKey, provider));
const deployer = W(0), lp = W(1), trader = W(2);
const keeperKey = hd.deriveChild(3).privateKey;   // the keeper's wallet (account 3)
const keeperAddr = new ethers.Wallet(keeperKey).address;

const deploy = async (a, ...args) => { const f = new ethers.ContractFactory(a.abi, a.bytecode.object || a.bytecode, deployer); const c = await f.deploy(...args); await c.waitForDeployment(); return c; };
const weth = await deploy(WETH9);
const coin = await deploy(ERC20, ethers.parseUnits("1000000000", 18)); // 1B test coins to the deployer
const factory = await deploy(FACTORY);
const npm = await deploy(NPM, await factory.getAddress(), await weth.getAddress(), "0x0000000000000000000000000000000000000001");
const router = await deploy(ROUTER, await factory.getAddress(), await weth.getAddress());
const A = { weth: await weth.getAddress(), coin: await coin.getAddress(), factory: await factory.getAddress(), npm: await npm.getAddress(), router: await router.getAddress() };

// 1% pool, price 0.000001 WETH per coin
const [t0, t1] = A.coin.toLowerCase() < A.weth.toLowerCase() ? [A.coin, A.weth] : [A.weth, A.coin];
const coinIs0 = t0 === A.coin;
const price = 1e-6; // WETH per coin; raw price token1/token0 (both 18 decimals)
const raw = coinIs0 ? price : 1 / price;
const sqrtX96 = BigInt(Math.floor(Math.sqrt(raw) * 2 ** 96));
await (await npm.connect(deployer).createAndInitializePoolIfNecessary(t0, t1, 10000, sqrtX96)).wait();
A.pool = await factory.getPool(A.coin, A.weth, 10000);

// coins for the LP, the trader and the keeper
for (const [who, amt] of [[await lp.getAddress(), "200000000"], [await trader.getAddress(), "200000000"], [keeperAddr, "50000000"]])
  await (await coin.connect(deployer).transfer(who, ethers.parseUnits(amt, 18))).wait();

// someone else's wide liquidity, so swaps have depth: 100 ETH + 100M coins around price
const npmLp = npm.connect(lp), coinLp = coin.connect(lp);
await (await coinLp.approve(A.npm, ethers.MaxUint256)).wait();
const pool = new ethers.Contract(A.pool, ["function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)", "function tickSpacing() view returns (int24)"], provider);
const [, tick] = await pool.slot0(); const ts = Number(await pool.tickSpacing());
const lo = Math.floor((Number(tick) - 60 * ts) / ts) * ts, hi = Math.floor((Number(tick) + 60 * ts) / ts) * ts;
const ethAmt = ethers.parseEther("100"), coinAmt = ethers.parseUnits("100000000", 18);
await (await npmLp.mint({ token0: t0, token1: t1, fee: 10000, tickLower: lo, tickUpper: hi,
  amount0Desired: coinIs0 ? coinAmt : ethAmt, amount1Desired: coinIs0 ? ethAmt : coinAmt, amount0Min: 0, amount1Min: 0,
  recipient: await lp.getAddress(), deadline: Math.floor(Date.now() / 1000) + 3600 }, { value: ethAmt })).wait();

writeFileSync(new URL("./chain.json", import.meta.url), JSON.stringify({ ...A, coinIs0, tick: Number(tick), tickSpacing: ts, keeper: keeperAddr, keeperKey, rpc: "http://127.0.0.1:8545", chainId: 31337 }, null, 2));
console.log("chain up", JSON.stringify({ ...A, tick: Number(tick), ts, keeper: keeperAddr }));
