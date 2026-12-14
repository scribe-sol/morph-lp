// Who launched a coin (its dev wallet). Shared by /api/creator, /api/build and /api/create-pool.
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { HttpError } from "./dlmm.mjs";

const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");

/** pump.fun coins: price straight from the bonding curve (works seconds after launch). */
export async function pumpCurve(conn, mint) {
  const [curve] = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP);
  const acc = await conn.getAccountInfo(curve);
  if (!acc || !acc.owner.equals(PUMP) || acc.data.length < 49) return null;
  const d = acc.data;
  const vTok = Number(d.readBigUInt64LE(8)), vSol = Number(d.readBigUInt64LE(16));
  const complete = d[48] === 1;
  const creator = d.length >= 81 ? new PublicKey(d.subarray(49, 81)).toBase58() : null;
  // pump.fun coins have 6 decimals; SOL has 9
  const priceSol = vTok > 0 ? (vSol / 1e9) / (vTok / 1e6) : 0;
  return { priceSol, complete, creator };
}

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
    if (!c.equals(PublicKey.default)) {
      // With pump.fun creator-fee sharing on, the curve's creator field points at a fee-sharing config account
      // owned by the Pump Fees program, not at the dev's wallet. Then the dev is whoever launched the coin:
      // the signer of its first transaction (what Solscan shows as the creator).
      const info = await conn.getAccountInfo(c).catch(() => null);
      const isProgramAccount = info && !info.owner.equals(SystemProgram.programId);
      if (!isProgramAccount) return { creator: c.toBase58(), source: "pump.fun" };
      const first = await firstSigner(conn, mint);
      if (first.creator) return { ...first, source: "pump.fun (fee sharing on: launch transaction)", feeSharing: c.toBase58() };
    }
  }
  return firstSigner(conn, mint);
}

/** The fee payer of the oldest transaction touching the mint (page back at most 5×1000 signatures). */
async function firstSigner(conn, mint) {
  let before, oldest = null;
  for (let i = 0; i < 5; i++) {
    const sigs = await conn.getSignaturesForAddress(mint, { limit: 1000, before });
    if (!sigs.length) break;
    oldest = sigs[sigs.length - 1].signature; before = oldest;
    if (sigs.length < 1000) break;
    if (i === 4) return { creator: null, source: "too old to trace" };
  }
  if (!oldest) return { creator: null, source: "no history" };
  // asked straight from the RPC (jsonParsed), so every transaction version works, including v1 that the SDK can't read yet
  const r = await fetch(conn.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [oldest, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }] }) });
  const j = await r.json().catch(() => null);
  const keys = j?.result?.transaction?.message?.accountKeys || [];
  const payer = keys.find((k) => k?.signer)?.pubkey ?? keys[0]?.pubkey ?? (typeof keys[0] === "string" ? keys[0] : null);
  return { creator: payer || null, source: "first transaction" };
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
