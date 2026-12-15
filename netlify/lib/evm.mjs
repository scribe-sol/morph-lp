// Morph on EVM chains: Uniswap v3-style concentrated liquidity (Uniswap v3, PancakeSwap v3).
// A Morph shape is a set of contiguous segments ("bins" = one tick spacing each). On EVM each
// segment becomes one position NFT on the DEX's NonfungiblePositionManager. Nothing here signs:
// the server reads the chain and builds transactions; the user's own wallet signs and sends them.
import { keccak_256 } from "@noble/hashes/sha3";
import { HttpError } from "./dlmm.mjs";

export const CHAINS = {
  bsc: {
    id: 56, name: "BNB Chain", native: "BNB", explorer: "https://bscscan.com",
    rpcs: [process.env.BSC_RPC_URL, "https://bsc-dataseed.bnbchain.org", "https://bsc-dataseed1.defibit.io"].filter(Boolean),
    dexes: {
      // v2Factory: where Four.meme coins land after graduating (full-range PancakeSwap v2 pairs); Morph opens a v3 pool next to it
      pancake: { name: "PancakeSwap v3", npm: "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364", fees: [100, 500, 2500, 10000], v2Factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73" },
      uniswap: { name: "Uniswap v3", npm: "0x7b8A01B39D58278b5DE7e48c8449c9f4F5170613", fees: [100, 500, 3000, 10000] },
    },
  },
  robinhood: {
    id: 4663, name: "Robinhood Chain", native: "ETH", explorer: process.env.ROBINHOOD_EXPLORER || "",
    rpcs: [process.env.ROBINHOOD_RPC_URL, "https://rpc.mainnet.chain.robinhood.com"].filter(Boolean),
    dexes: {
      uniswap: { name: "Uniswap v3", npm: "0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3", fees: [100, 500, 3000, 10000] },
    },
  },
};

export function chainOf(key) {
  const c = CHAINS[key]; if (!c) throw new HttpError(400, `unknown chain (use ${Object.keys(CHAINS).join(" or ")})`);
  return c;
}
export function dexOf(chain, key) {
  const d = chain.dexes[key || Object.keys(chain.dexes)[0]]; if (!d) throw new HttpError(400, `unknown dex on ${chain.name}`);
  return d;
}

// ---------- JSON-RPC ----------
let rr = 0;
export async function rpc(chain, method, params) {
  let last;
  for (let i = 0; i < chain.rpcs.length; i++) {
    const url = chain.rpcs[(rr + i) % chain.rpcs.length];
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j = await r.json();
      if (j.error) { const e = new Error(j.error.message || "rpc error"); e.data = j.error.data; throw e; }
      return j.result;
    } catch (e) { last = e; if (/revert|execution/i.test(e.message)) throw e; }
  }
  rr++; throw new HttpError(502, `${chain.name} RPC: ${last?.message ?? "unreachable"}`);
}
export const call = (chain, to, data, from) => rpc(chain, "eth_call", [{ to, data, ...(from ? { from } : {}) }, "latest"]);

// ---------- ABI (just what Morph needs; static types + bytes[] for multicall) ----------
const hex = (b) => Buffer.from(b).toString("hex");
export const selector = (sig) => hex(keccak_256(new TextEncoder().encode(sig))).slice(0, 8);
const word = (v) => {
  let n = BigInt(v); if (n < 0n) n = (1n << 256n) + n;
  return n.toString(16).padStart(64, "0");
};
const addrWord = (a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
export const ADDR = /^0x[0-9a-fA-F]{40}$/;
export function enc(sig, ...args) {
  // every argument is static: addresses, ints, bools, or flat tuples (arrays) of those
  const flat = args.flat(Infinity);
  return "0x" + selector(sig) + flat.map((a) => (typeof a === "string" && ADDR.test(a) ? addrWord(a) : word(a))).join("");
}
export function encMulticall(datas) {
  const items = datas.map((d) => d.replace(/^0x/, ""));
  let head = word(32) + word(items.length), offs = [], body = "", off = items.length * 32;
  for (const it of items) {
    offs.push(word(off));
    const len = it.length / 2, padded = it.padEnd(Math.ceil(len / 32) * 64, "0");
    body += word(len) + padded; off += 32 + padded.length / 2;
  }
  return "0x" + selector("multicall(bytes[])") + head + offs.join("") + body;
}
export function words(data) {
  const h = (data || "0x").replace(/^0x/, ""); const out = [];
  for (let i = 0; i + 64 <= h.length; i += 64) out.push(BigInt("0x" + h.slice(i, i + 64)));
  return out;
}
const signed = (w, bits) => { const m = 1n << BigInt(bits); const v = w & (m - 1n); return v >= m >> 1n ? v - m : v; };
const asAddr = (w) => "0x" + w.toString(16).padStart(40, "0").slice(-40);
function decodeString(data) {
  const h = (data || "").replace(/^0x/, "");
  if (h.length === 64) return Buffer.from(h, "hex").toString("utf8").replace(/\0+$/, ""); // bytes32 symbols
  try { const len = Number(BigInt("0x" + h.slice(64, 128))); return Buffer.from(h.slice(128, 128 + len * 2), "hex").toString("utf8"); } catch { return ""; }
}

// ---------- tokens, pools, positions ----------
export async function token(chain, address) {
  const [s, d] = await Promise.all([call(chain, address, enc("symbol()")).catch(() => "0x"), call(chain, address, enc("decimals()"))]);
  // a token's symbol() is whatever its creator wrote: keep letters, digits and a few marks only
  const sym = decodeString(s).replace(/[^\p{L}\p{N}$._ -]/gu, "").trim().slice(0, 16);
  return { address, symbol: sym || address.slice(0, 6), decimals: Number(words(d)[0] ?? 18n) };
}

export async function npmInfo(chain, dex) {
  const [f, w] = await Promise.all([call(chain, dex.npm, enc("factory()")), call(chain, dex.npm, enc("WETH9()"))]);
  const factory = asAddr(words(f)[0]), weth = asAddr(words(w)[0]);
  if (/^0x0+$/.test(factory)) throw new HttpError(502, `${dex.name} position manager not found on ${chain.name}`);
  return { factory, weth };
}

/** Find the coin's pool against the wrapped native token, picking the fee tier with the most liquidity. */
export async function findPool(chain, dex, coin) {
  const { factory, weth } = await npmInfo(chain, dex);
  const found = [];
  await Promise.all(dex.fees.map(async (fee) => {
    const p = asAddr(words(await call(chain, factory, enc("getPool(address,address,uint24)", coin, weth, fee)))[0]);
    if (/^0x0+$/.test(p)) return;
    const l = words(await call(chain, p, enc("liquidity()")))[0] ?? 0n;
    found.push({ pool: p, fee, liquidity: l });
  }));
  found.sort((a, b) => (b.liquidity > a.liquidity ? 1 : -1));
  return { pools: found, weth };
}

export async function poolState(chain, address) {
  const [t0, t1, fee, ts, s0, liq] = await Promise.all(["token0()", "token1()", "fee()", "tickSpacing()", "slot0()", "liquidity()"].map((s) => call(chain, address, enc(s))));
  const slot = words(s0);
  return { address, token0: asAddr(words(t0)[0]), token1: asAddr(words(t1)[0]), fee: Number(words(fee)[0]), tickSpacing: Number(signed(words(ts)[0], 24)),
    sqrtPriceX96: slot[0], tick: Number(signed(slot[1], 24)), liquidity: words(liq)[0] };
}

// v3 math (floats are fine for display and planning; on-chain mints use the integer amounts we pass)
const Q96 = 2 ** 96;
export const sqrtAtTick = (t) => Math.pow(1.0001, t / 2);
export function amountsOf(liquidity, tickLower, tickUpper, tick, sqrtPriceX96) {
  const L = Number(liquidity), sa = sqrtAtTick(tickLower), sb = sqrtAtTick(tickUpper);
  const sp = Math.min(Math.max(Number(sqrtPriceX96) / Q96, sa), sb);
  void tick;
  return { amount0: L * (sb - sp) / (sp * sb), amount1: L * (sp - sa) };
}

export async function positionsOf(chain, dex, owner, pool) {
  const n = Number(words(await call(chain, dex.npm, enc("balanceOf(address)", owner)))[0] ?? 0n);
  const ids = await Promise.all(Array.from({ length: Math.min(n, 60) }, (_, i) => call(chain, dex.npm, enc("tokenOfOwnerByIndex(address,uint256)", owner, i)).then((d) => words(d)[0])));
  const out = [];
  await Promise.all(ids.map(async (id) => {
    const w = words(await call(chain, dex.npm, enc("positions(uint256)", id)));
    const p = { tokenId: id.toString(), token0: asAddr(w[2]), token1: asAddr(w[3]), fee: Number(w[4]), tickLower: Number(signed(w[5], 24)), tickUpper: Number(signed(w[6], 24)), liquidity: w[7], owed0: w[10], owed1: w[11] };
    if (pool && (p.token0.toLowerCase() !== pool.token0.toLowerCase() || p.token1.toLowerCase() !== pool.token1.toLowerCase() || p.fee !== pool.fee)) return;
    if (p.liquidity === 0n && p.owed0 === 0n && p.owed1 === 0n) return;
    // uncollected fees: what collect() would pay right now, simulated as the owner
    let fee0 = p.owed0, fee1 = p.owed1;
    try {
      const max = (1n << 128n) - 1n;
      const r = words(await call(chain, dex.npm, enc("collect((uint256,address,uint128,uint128))", [id, owner, max, max]), owner));
      fee0 = r[0]; fee1 = r[1];
    } catch { /* keep tokensOwed */ }
    out.push({ ...p, fee0, fee1 });
  }));
  return out.sort((a, b) => a.tickLower - b.tickLower);
}

export const MAX_TICK = 887272;
/**
 * Morph segments on EVM. Offsets count tick-spacing intervals in the coin's price direction;
 * interval 0 holds the current price and is never used, so every mint is single-sided:
 * segments at +1 and up hold only the coin, segments at -1 and below hold only the native token.
 * If price runs into a range before the transaction lands, the mint's minimum amount makes it
 * revert instead of filling at a worse price.
 */
export function rangeOf(seg, pool, coinIs0) {
  const ts = pool.tickSpacing, base = Math.floor(pool.tick / ts) * ts;
  const { from, to } = seg;
  if (!(Number.isInteger(from) && Number.isInteger(to) && to >= from) || (from <= 0 && to >= 0)) throw new HttpError(400, "each segment must sit fully above (+1..) or below (..-1) price");
  let lo, hi;
  if (coinIs0) { lo = base + from * ts; hi = base + (to + 1) * ts; }   // coin price rises with tick
  else { lo = base - to * ts; hi = base + (1 - from) * ts; }            // coin price rises as tick falls
  if (lo < -MAX_TICK || hi > MAX_TICK) throw new HttpError(400, "segment runs past the price limits");
  const coinSide = from > 0; // holds the coin (else the native token)
  return { tickLower: lo, tickUpper: hi, coinSide, uses0: coinSide === coinIs0 };
}

/** The coin's v2 pair price (native per coin), if the DEX has a v2 factory and the pair exists. */
export async function v2Price(chain, dex, coin, weth) {
  if (!dex.v2Factory) return null;
  const pair = asAddr(words(await call(chain, dex.v2Factory, enc("getPair(address,address)", coin, weth)))[0]);
  if (/^0x0+$/.test(pair)) return null;
  const [r, t0] = await Promise.all([call(chain, pair, enc("getReserves()")), call(chain, pair, enc("token0()"))]);
  const [r0, r1] = words(r), coinIs0 = asAddr(words(t0)[0]).toLowerCase() === coin.toLowerCase();
  const [cT, nT] = await Promise.all([token(chain, coin), token(chain, weth)]);
  const rc = Number(coinIs0 ? r0 : r1) / 10 ** cT.decimals, rn = Number(coinIs0 ? r1 : r0) / 10 ** nT.decimals;
  return rc > 0 ? { pair, price: rn / rc, reserveCoin: rc, reserveNative: rn } : null;
}

/** sqrtPriceX96 for a pool of (coin, weth) at `price` native per coin. */
export function sqrtX96For(price, coinIs0, decCoin, decNative) {
  const raw = coinIs0 ? price * 10 ** (decNative - decCoin) : (1 / price) * 10 ** (decCoin - decNative); // token1 per token0, raw units
  const s = Math.sqrt(raw) * 2 ** 96;
  if (!isFinite(s) || s <= 0) throw new HttpError(400, "price out of range");
  return BigInt(Math.floor(s));
}

export const deadline = () => Math.floor(Date.now() / 1000) + 20 * 60;
const MAXU128 = (1n << 128n) - 1n;
export const SIG = {
  mint: "mint((address,address,uint24,int24,int24,uint256,uint256,uint256,uint256,address,uint256))",
  decrease: "decreaseLiquidity((uint256,uint128,uint256,uint256,uint256))",
  collect: "collect((uint256,address,uint128,uint128))",
  burn: "burn(uint256)",
  refund: "refundETH()",
  unwrap: "unwrapWETH9(uint256,address)",
  sweep: "sweepToken(address,uint256,address)",
  create: "createAndInitializePoolIfNecessary(address,address,uint24,uint160)",
};
export { MAXU128 };
