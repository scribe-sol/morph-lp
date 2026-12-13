// GET /api/evm/pool?chain=bsc|robinhood&dex=pancake|uniswap&coin=0x…[&owner=0x…]
// Finds the coin's concentrated-liquidity pool against the chain's wrapped native token and
// returns its live state, plus the owner's positions in it (with uncollected fees).
import { handleCached, HttpError } from "../lib/dlmm.mjs";
import { CHAINS, chainOf, dexOf, findPool, poolState, positionsOf, token, amountsOf, v2Price, ADDR } from "../lib/evm.mjs";

export default handleCached(10, async (req) => {
  const q = new URL(req.url).searchParams;
  if (!q.get("chain")) return { chains: Object.fromEntries(Object.entries(CHAINS).map(([k, c]) => [k, { id: c.id, name: c.name, native: c.native, explorer: c.explorer, dexes: Object.fromEntries(Object.entries(c.dexes).map(([d, x]) => [d, { name: x.name, npm: x.npm }])) }])) };
  const chain = chainOf(q.get("chain")), dexKey = q.get("dex") || Object.keys(chain.dexes)[0], dex = dexOf(chain, dexKey);
  const coin = q.get("coin") || "", owner = q.get("owner") || "";
  if (!ADDR.test(coin)) throw new HttpError(400, "coin must be a 0x token address");
  if (owner && !ADDR.test(owner)) throw new HttpError(400, "bad owner address");
  const { pools, weth } = await findPool(chain, dex, coin);
  const [coinT, nativeT] = await Promise.all([token(chain, coin), token(chain, weth)]);
  const v2 = await v2Price(chain, dex, coin, weth).catch(() => null); // e.g. a graduated Four.meme coin's PancakeSwap v2 pair
  if (!pools.length) return { chain: q.get("chain"), chainId: chain.id, dex: dexKey, coin: coinT, native: { ...nativeT, symbol: chain.native, wrapped: weth }, pool: null, v2, canCreate: !!v2,
    note: `no ${dex.name} pool for this coin against ${nativeT.symbol} yet${v2 ? ` (it has a v2 pair: Morph can open a v3 pool at the v2 price)` : ""}` };
  const st = await poolState(chain, (q.get("pool") && pools.find((p) => p.pool.toLowerCase() === q.get("pool").toLowerCase())?.pool) || pools[0].pool);
  const coinIs0 = st.token0.toLowerCase() === coin.toLowerCase();
  const dC = coinT.decimals, dN = nativeT.decimals;
  // price of 1 coin in native: 1.0001^tick is token1 per token0 in raw units
  const raw = (Number(st.sqrtPriceX96) / 2 ** 96) ** 2;
  const price = coinIs0 ? raw * 10 ** (dC - dN) : (1 / raw) * 10 ** (dC - dN);
  let positions = [];
  if (owner) {
    positions = (await positionsOf(chain, dex, owner, st)).map((p) => {
      const a = amountsOf(p.liquidity, p.tickLower, p.tickUpper, st.tick, st.sqrtPriceX96);
      const coinAmt = (coinIs0 ? a.amount0 : a.amount1) / 10 ** dC, nativeAmt = (coinIs0 ? a.amount1 : a.amount0) / 10 ** dN;
      const fC = Number(coinIs0 ? p.fee0 : p.fee1) / 10 ** dC, fN = Number(coinIs0 ? p.fee1 : p.fee0) / 10 ** dN;
      return { tokenId: p.tokenId, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity.toString(), inRange: st.tick >= p.tickLower && st.tick < p.tickUpper,
        coin: coinAmt, native: nativeAmt, feesCoin: fC, feesNative: fN };
    });
  }
  return {
    chain: q.get("chain"), chainId: chain.id, dex: dexKey, dexName: dex.name, npm: dex.npm,
    coin: coinT, native: { ...nativeT, symbol: chain.native, wrapped: weth },
    pool: { address: st.address, fee: st.fee, feePct: st.fee / 10000, tickSpacing: st.tickSpacing, tick: st.tick, coinIs0, price, liquidity: st.liquidity.toString() },
    otherPools: pools.map((p) => ({ address: p.pool, fee: p.fee })), v2,
    positions,
  };
});

export const config = { path: "/api/evm/pool" };
