// POST /api/morph-trade { mint, side: "buy" | "sell", amount, slippage (%), publicKey?, minOut? } → { out, minOut, feeSol, tx? }
//   amount: SOL for a buy, coins for a sell. Without publicKey it's a quote only. tx is unsigned: the wallet signs and sends it.
//   minOut: the least the buyer was shown; the transaction never accepts less.
// POST /api/morph-trade { mint, side: "claim", publicKey } → { tx, sol }: the creator's own trading fees
// POST /api/morph-trade { mint, side: "lockpool", publicKey } → { tx }: opens the coin's empty lock pool, when the launch's own try failed
import { ComputeBudgetProgram } from "@solana/web3.js";
import { connection, handle, HttpError, livePriority, pubkey, withPriority } from "../lib/dlmm.mjs";
import { buildClaim, buildLockPool, buildTrade, padMode, quoteTrade, readCoin } from "../lib/morphpad.mjs";
import { calm } from "../lib/calm.mjs";
import { mustShow } from "../lib/hidden.mjs";
import { LOCK_POOL } from "../lib/morphterms.mjs";
import { records } from "../lib/morphmints.mjs";
import { PublicKey } from "@solana/web3.js";

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null), mode = padMode(b?.t);
  if (!mode) throw new HttpError(404, "Not found.");
  calm(req, "trade", 60);
  const mint = pubkey(b.mint, "coin").toBase58(), side = b.side; mustShow(mint);
  const conn = await connection(), coin = await readCoin(conn, await records(mint), mode);
  if (!coin) throw new HttpError(404, "Not a Morph Liquidity coin.");
  const owner = b.publicKey ? pubkey(b.publicKey, "wallet") : null;
  const ship = async (tx, more) => {
    tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }));
    withPriority(tx, await livePriority(conn, [coin.pool]));
    tx.feePayer = owner; tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
    return { ...more, tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64") };
  };
  if (side === "claim") {
    if (!owner || owner.toBase58() !== coin.creator) throw new HttpError(403, "Only the wallet that launched the coin can claim its fees.");
    const sol = coin.creatorFeesSol;
    if (!(sol > 0)) throw new HttpError(409, "No fees to claim yet.");
    return ship(await buildClaim(coin, owner), { sol });
  }
  if (side === "lockpool") {
    if (!owner) throw new HttpError(400, "invalid wallet");
    if (coin.lock !== "missing") throw new HttpError(409, coin.lock === "low" ? "This coin doesn't need a lock pool: it gets no Evolving Lock." : coin.lock === "ready" ? "This coin's lock pool is open already." : "This coin's lock pool was opened the wrong way round. That can't be undone.");
    return ship(await buildLockPool(conn, { payer: owner, mint: new PublicKey(mint), priceSol: LOCK_POOL.startPrice(coin.terms) }), { costSol: LOCK_POOL.rentSol });
  }
  const amount = Number(b.amount), slippageBps = Math.round((Number(b.slippage) || 3) * 100);
  if (!["buy", "sell"].includes(side) || !(amount > 0) || !Number.isFinite(amount) || amount > (side === "buy" ? 1000 : 1e9)) throw new HttpError(400, "Type an amount.");
  if (slippageBps < 10 || slippageBps > 5000) throw new HttpError(400, "Slippage must be from 0.1% to 50%.");
  if (coin.stage !== "curve") throw new HttpError(409, coin.stage === "graduated" ? "This coin graduated. Trade it on Jupiter." : "This coin is graduating. Trading opens again in its new pool in a moment.");
  const trade = { side, amount, slippageBps };
  if (!owner) { const { out, minOut, feeSol } = await quoteTrade(conn, coin, trade); return { out, minOut, feeSol }; }
  const seenMin = Number(b.minOut ?? 0);
  if (!(seenMin >= 0 && seenMin <= 1e9)) throw new HttpError(400, "Type an amount.");
  const { tx, q } = await buildTrade(conn, coin, { ...trade, owner, seenMin });
  return ship(tx, { out: q.out, minOut: q.minOut, feeSol: q.feeSol });
});
export const config = { path: "/api/morph-trade", rateLimit: { windowSize: 60, windowLimit: 90, aggregateBy: ["ip", "domain"] } };
