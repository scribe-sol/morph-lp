// GET /api/creator-fees?creator=<wallet> → { claimable } (SOL waiting in the creator's pump.fun vaults)
// POST /api/creator-fees { owner } → { claimable, tx }: the unsigned claim, every fee to that same wallet (/app "Creator fees")
import { Transaction } from "@solana/web3.js";
import { connection, handle, handleCached, HttpError, pubkey, snapCompute, withPriority } from "../lib/dlmm.mjs";
import { creatorFeeBalance, creatorFeeClaimIxs } from "../lib/creatorfees.mjs";

const claim = handle(async (req) => {
  const owner = pubkey((await req.json().catch(() => ({})))?.owner, "owner");
  const conn = await connection();
  const claimable = await creatorFeeBalance(conn, owner);
  if (!(claimable >= 0.001)) throw new HttpError(400, "no creator fees are waiting for this wallet");
  const ixs = await creatorFeeClaimIxs(conn, owner);
  if (!ixs.length) throw new HttpError(400, "no creator fees are waiting for this wallet");
  const tx = new Transaction().add(...ixs);
  withPriority(tx, 50_000);
  tx.feePayer = owner;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  snapCompute(tx);
  return { claimable, tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64") };
});

const balance = handleCached(15, async (req) => {
  const creator = pubkey(new URL(req.url).searchParams.get("creator"), "creator");
  const conn = await connection();
  return { claimable: await creatorFeeBalance(conn, creator) };
});

export default (req) => (req.method === "POST" ? claim(req) : balance(req));

export const config = { path: "/api/creator-fees" };
