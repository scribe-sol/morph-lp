// POST /api/evm/build
//  deploy: { chain, dex, coin, owner, action:"deploy", segments:[{from,to,amount}], slippagePct }
//          amount is a decimal string: coin units for segments above price, native units below.
//  create: { chain, dex, coin, owner, action:"create", fee? } opens a v3 pool at the coin's v2-pair price (e.g. a graduated
//          Four.meme coin), when no v3 pool exists at that fee yet.
//  remove: { chain, dex, coin, owner, action:"remove", tokenIds:[…] (empty = all Morph positions in the pool) }
// Returns unsigned transactions [{to,data,value,label}] for the owner's wallet to sign and send.
// The server never holds keys and never sends anything.
import { handle, HttpError } from "../lib/dlmm.mjs";
import { chainOf, dexOf, findPool, poolState, positionsOf, token, call, enc, encMulticall, words, rangeOf, amountsOf, deadline, SIG, MAXU128, ADDR, v2Price, sqrtX96For } from "../lib/evm.mjs";

const units = (s, d) => {
  const t = String(s ?? "").trim(); if (!/^\d+(\.\d+)?$/.test(t)) throw new HttpError(400, `bad amount "${s}"`);
  const [i, f = ""] = t.split("."); return BigInt(i) * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d) || "0");
};
const hexv = (n) => "0x" + n.toString(16);

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json();
  const chain = chainOf(b.chain), dex = dexOf(chain, b.dex);
  for (const k of ["coin", "owner"]) if (!ADDR.test(b[k] || "")) throw new HttpError(400, `${k} must be a 0x address`);
  const { pools, weth } = await findPool(chain, dex, b.coin);
  if (b.action === "create") {
    const fee = Number(b.fee) || 10000;
    if (!dex.fees.includes(fee)) throw new HttpError(400, `fee must be one of ${dex.fees.join(", ")}`);
    if (pools.some((p) => p.fee === fee)) throw new HttpError(400, "a v3 pool already exists at that fee");
    const v2 = await v2Price(chain, dex, b.coin, weth);
    if (!v2) throw new HttpError(400, "no v2 pair to take the starting price from");
    const [cT, nT] = await Promise.all([token(chain, b.coin), token(chain, weth)]);
    const coinIs0 = b.coin.toLowerCase() < weth.toLowerCase();
    const [t0, t1] = coinIs0 ? [b.coin, weth] : [weth, b.coin];
    const sq = sqrtX96For(v2.price, coinIs0, cT.decimals, nT.decimals);
    return { chainId: chain.id, txs: [{ to: dex.npm, data: enc(SIG.create, t0, t1, fee, sq), value: "0x0", label: `Open a ${fee / 10000}% ${dex.name} pool at the v2 price` }], price: v2.price, v2 };
  }
  if (!pools.length) throw new HttpError(400, `no ${dex.name} pool for this coin yet`);
  const st = await poolState(chain, (b.pool && pools.find((p) => p.pool.toLowerCase() === String(b.pool).toLowerCase())?.pool) || pools[0].pool);
  const coinIs0 = st.token0.toLowerCase() === b.coin.toLowerCase();
  const coinT = await token(chain, b.coin);
  const txs = [];

  if (b.action === "deploy") {
    const segs = Array.isArray(b.segments) ? b.segments : [];
    if (!segs.length || segs.length > 12) throw new HttpError(400, "1–12 segments");
    const slip = Math.min(5, Math.max(0.5, Number(b.slippagePct) || 1)) / 100;
    let coinTotal = 0n, nativeTotal = 0n; const calls = [];
    for (const s of segs) {
      const r = rangeOf(s, st, coinIs0);
      const amt = units(s.amount, r.coinSide ? coinT.decimals : 18);
      if (amt === 0n) continue;
      if (r.coinSide) coinTotal += amt; else nativeTotal += amt;
      const min = amt - (amt * BigInt(Math.round(slip * 10000))) / 10000n;
      const a0 = r.uses0 ? amt : 0n, a1 = r.uses0 ? 0n : amt, m0 = r.uses0 ? min : 0n, m1 = r.uses0 ? 0n : min;
      calls.push(enc(SIG.mint, [st.token0, st.token1, st.fee, r.tickLower, r.tickUpper, a0, a1, m0, m1, b.owner, deadline()]));
    }
    if (!calls.length) throw new HttpError(400, "all amounts are zero");
    if (coinTotal > 0n) {
      const [allow, bal] = await Promise.all([call(chain, b.coin, enc("allowance(address,address)", b.owner, dex.npm)), call(chain, b.coin, enc("balanceOf(address)", b.owner))]);
      if ((words(bal)[0] ?? 0n) < coinTotal) throw new HttpError(400, `wallet holds less ${coinT.symbol} than the shape needs`);
      if ((words(allow)[0] ?? 0n) < coinTotal) txs.push({ to: b.coin, data: enc("approve(address,uint256)", dex.npm, coinTotal), value: "0x0", label: `Allow ${dex.name} to use ${coinT.symbol} for this shape` });
    }
    if (nativeTotal > 0n) calls.push(enc(SIG.refund));
    txs.push({ to: dex.npm, data: calls.length === 1 ? calls[0] : encMulticall(calls), value: hexv(nativeTotal), label: `Deploy Morph shape (${segs.length} positions)` });
    return { chainId: chain.id, txs, coinTotal: coinTotal.toString(), nativeTotal: nativeTotal.toString(), pool: st.address };
  }

  if (b.action === "remove") {
    const mine = await positionsOf(chain, dex, b.owner, st);
    const want = Array.isArray(b.tokenIds) && b.tokenIds.length ? new Set(b.tokenIds.map(String)) : null;
    const sel = mine.filter((p) => !want || want.has(p.tokenId));
    if (!sel.length) throw new HttpError(400, "no positions to remove");
    const calls = []; let exp0 = 0n, exp1 = 0n;
    for (const p of sel) {
      const a = amountsOf(p.liquidity, p.tickLower, p.tickUpper, st.tick, st.sqrtPriceX96);
      const m0 = BigInt(Math.floor(a.amount0 * 0.97)), m1 = BigInt(Math.floor(a.amount1 * 0.97));
      exp0 += m0 + p.fee0; exp1 += m1 + p.fee1;
      if (p.liquidity > 0n) calls.push(enc(SIG.decrease, [BigInt(p.tokenId), p.liquidity, m0, m1, deadline()]));
      calls.push(enc(SIG.collect, [BigInt(p.tokenId), "0x0000000000000000000000000000000000000000", MAXU128, MAXU128]));
    }
    // everything lands in the position manager, then: native token unwrapped to the owner, coin swept to the owner
    calls.push(enc(SIG.unwrap, 0n, b.owner));
    calls.push(enc(SIG.sweep, b.coin, 0n, b.owner));
    void weth; void exp0; void exp1;
    txs.push({ to: dex.npm, data: encMulticall(calls), value: "0x0", label: `Remove ${sel.length} Morph position${sel.length > 1 ? "s" : ""} and collect fees` });
    return { chainId: chain.id, txs, positions: sel.map((p) => p.tokenId), pool: st.address };
  }
  throw new HttpError(400, 'action must be "deploy" or "remove"');
});

export const config = { path: "/api/evm/build" };
