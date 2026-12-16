// Uniswap v4 on the EVM chains Morph Hook serves: Base, BNB Chain and Robinhood Chain.
// Addresses only, plus the public RPCs to read them. Nothing here signs or holds keys.
//
// Every v4 address below was copied from Uniswap's official deployments page
//   https://developers.uniswap.org/docs/protocols/v4/deployments (was docs.uniswap.org/contracts/v4/deployments)
// and cross-checked, address by address, against Uniswap's own SDK packages on npm (checked 2026-12-16):
//   @uniswap/sdk-core 7.22.0          CHAIN_TO_ADDRESSES_MAP (v4PoolManagerAddress, v4PositionManagerAddress, v4StateView, v4QuoterAddress)
//   @uniswap/universal-router-sdk 5.17.0  CHAIN_CONFIGS (Universal Router per version, wrapped native token)
//   @uniswap/permit2-sdk 1.4.1        permit2Address(chainId) (the same canonical Permit2 on all three chains)
// The deployments page warns that addresses differ between chains: never copy one chain's address to another.
//
// pools.trade (Uniswap Labs' launchpad on Robinhood Chain, https://blog.uniswap.org/pools-trade-a-new-way-to-launch-on-robinhood-chain):
// the blog says each launch ends in "a standard Uniswap pool, with a 0.25% LP fee that autocompounds" into locked
// liquidity; it does not name a hook or tick spacing. Bitquery's pools.trade API notes (third-party, not Uniswap;
// https://docs.bitquery.io/docs/blockchain/robinhood/pools-trade-api/) describe those pools as plain v4 pools: native
// ETH as currency0, static fee 2500 (0.25%), tickSpacing 25 (current path) or 60 (original path), hooks = address(0).
// So a pools.trade pool has NO hook, and a v4 pool's hook can never be added later (it is part of the PoolKey): Morph Hook
// opens a second pool for the same coin (same ETH/coin pair, dynamic fee flag, hook = Morph Hook) next to the
// pools.trade one. We read the pools.trade pool (MARKET_KEYS below) only to take the coin's starting price from it.

import { CHAINS as V3_CHAINS } from "./evm.mjs";

const env = (k) => (typeof process !== "undefined" && process.env?.[k]) || null;

export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const NATIVE = "0x0000000000000000000000000000000000000000";

export const V4_CHAINS = {
  base: {
    id: 8453, name: "Base", native: "ETH", explorer: "https://basescan.org",
    rpcs: [env("BASE_RPC_URL"), "https://mainnet.base.org"].filter(Boolean),
    // Base: official deployments page, "Base: 8453"; same values in @uniswap/sdk-core BASE_ADDRESSES
    poolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b",
    positionManager: "0x7C5f5A4bBd8fD63184577525326123B519429bDc",
    stateView: "0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71",
    quoter: "0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47",
    universalRouter: "0x6fF5693b99212Da76ad316178A184AB56D299b43", // v2.0 (the page also lists 2.1.1 0xfdf682f5…, 2.1.2 0xd6145b2D…)
    permit2: PERMIT2,
    wrappedNative: "0x4200000000000000000000000000000000000006", // WETH, universal-router-sdk CHAIN_CONFIGS[8453].weth
    // Base has no Morph v3 config in evm.mjs yet: Uniswap v3 + v2 here (sdk-core BASE_ADDRESSES / V2_FACTORY_ADDRESSES),
    // used only to read a coin's existing price for a new hook pool.
    dexes: { uniswap: { name: "Uniswap v3", npm: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1", fees: [100, 500, 3000, 10000], v2Factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6" } },
    logRange: 10_000, logChunks: 5,
    hook: env("MORPH_HOOK_BASE"), hookFromBlock: Number(env("MORPH_HOOK_BASE_FROM_BLOCK")) || 0, // Morph Hook: null until deployed
  },
  bsc: {
    ...pick(V3_CHAINS.bsc),
    // BNB Chain: official deployments page, "BNB Smart Chain: 56"; same values in @uniswap/sdk-core BNB_ADDRESSES
    poolManager: "0x28e2Ea090877bF75740558f6BFB36A5ffeE9e9dF",
    positionManager: "0x7A4a5c919aE2541AeD11041A1AEeE68f1287f95b",
    stateView: "0xd13Dd3D6E93f276FAfc9Db9E6BB47C1180aeE0c4",
    quoter: "0x95C086d7fE28AdD842ee220fef225a777474d781",
    universalRouter: "0x1906c1d672b88cD1B9aC7593301cA990F94Eae07", // v2.0 (also 2.1.1 0x8b844f88…, 2.1.2 0xDc264714…)
    permit2: PERMIT2,
    wrappedNative: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", // WBNB
    logRange: 5_000, logChunks: 4, // BNB's public RPCs cap eth_getLogs ranges tightly
    hook: env("MORPH_HOOK_BSC"), hookFromBlock: Number(env("MORPH_HOOK_BSC_FROM_BLOCK")) || 0,
  },
  robinhood: {
    ...pick(V3_CHAINS.robinhood),
    // Robinhood Chain (4663): official deployments page, "Robinhood Chain: 4663"; same values in @uniswap/sdk-core ROBINHOOD_ADDRESSES
    poolManager: "0x8366a39CC670B4001A1121B8F6A443A643e40951",
    positionManager: "0x58daec3116aae6D93017bAAea7749052E8a04fA7",
    stateView: "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b",
    quoter: "0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94",
    universalRouter: "0x8876789976dEcBfCbBbe364623C63652db8C0904", // v2.1.1 (also 2.1.2 0x204FAca1…)
    permit2: PERMIT2,
    wrappedNative: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", // WETH, universal-router-sdk CHAIN_CONFIGS[4663].weth
    logRange: 50_000, logChunks: 4, // Arbitrum Orbit: fast blocks
    hook: env("MORPH_HOOK_ROBINHOOD"), hookFromBlock: Number(env("MORPH_HOOK_ROBINHOOD_FROM_BLOCK")) || 0,
  },
};

function pick(c) {
  return { id: c.id, name: c.name, native: c.native, explorer: c.explorer, rpcs: c.rpcs, dexes: c.dexes };
}

// Hookless v4 pools (native/coin) a coin may already trade in; read only for a starting price. pools.trade uses
// (2500, 25) now and (2500, 60) on its first path; the rest are Uniswap's usual fee/tick-spacing pairs.
export const MARKET_KEYS = [[2500, 25], [2500, 60], [3000, 60], [10000, 200], [500, 10]];

/** Tick spacings a Morph Hook pool may use. 60 is the default: fine enough for 8 Swarm ranges near price, and the
 *  original pools.trade spacing; 200 suits very volatile coins (fewer, wider ranges); 10 calm, deep pairs. */
export const HOOK_TICK_SPACINGS = [10, 60, 200];
export const DEFAULT_TICK_SPACING = 60;
