// Who launched a coin (its dev wallet). Shared by /api/creator, /api/build and /api/create-pool.
import { PublicKey } from "@solana/web3.js";
import { HttpError } from "./dlmm.mjs";

const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");

const cache = new Map();
export async function creatorOf(conn, mint) {
  const k = mint.toBase58(); if (cache.has(k)) return cache.get(k);
  const r = await creatorOfUncached(conn, mint); if (r.creator) cache.set(k, r); return r;
}
async function creatorOfUncached(conn, mint) {
  const [curve] = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP);
  const acc = await conn.getAccountInfo(curve);
  // layout: 8 discriminator, 5×u64 reserves/supply, bool complete, then creator pubkey
  if (acc && acc.owner.equals(PUMP) && acc.data.length >= 81) {
    const c = new PublicKey(acc.data.subarray(49, 81));
    if (!c.equals(PublicKey.default)) return { creator: c.toBase58(), source: "pump.fun" };
  }
  // oldest transaction touching the mint (page back at most 5×1000 signatures)
  let before, oldest = null;
  for (let i = 0; i < 5; i++) {
    const sigs = await conn.getSignaturesForAddress(mint, { limit: 1000, before });
    if (!sigs.length) break;
    oldest = sigs[sigs.length - 1].signature; before = oldest;
    if (sigs.length < 1000) break;
    if (i === 4) return { creator: null, source: "too old to trace" };
  }
  if (!oldest) return { creator: null, source: "no history" };
  const tx = await conn.getTransaction(oldest, { maxSupportedTransactionVersion: 0 });
  const key = tx?.transaction.message.staticAccountKeys?.[0] ?? tx?.transaction.message.accountKeys?.[0];
  return { creator: key ? key.toBase58() : null, source: "first transaction" };
}


const SOL = "So11111111111111111111111111111111111111112";
/** Morph liquidity for a coin is the dev's: only the wallet that launched the coin may deploy it. */
export async function requireDev(conn, mintX, mintY, user) {
  const a = mintX.toBase58(), b = mintY.toBase58();
  if (a !== SOL && b !== SOL) return; // not a coin/SOL pool: no single coin to own it
  const coin = new PublicKey(a === SOL ? b : a);
  const { creator } = await creatorOf(conn, coin);
  if (creator && creator !== user.toBase58())
    throw new HttpError(403, `Only this coin's dev wallet (${creator.slice(0, 4)}…${creator.slice(-4)}, the wallet that launched it) can deploy Morph liquidity for it.`);
}
