// POST /api/manage { pool, owner, action: "claim" | "close", positions?: string[] }
//   claim: collect the swap fees your positions have earned, into your wallet. The liquidity stays where it is.
//   close: withdraw everything (liquidity + fees) back to your wallet and close the positions (their rent comes back too).
// → unsigned transactions for the owner's wallet to sign, in send order. Nothing is signed here.
// The transactions themselves are built in netlify/lib/manage.mjs.
import { connection, handle, HttpError, loadPool, newAccounts, pubkey } from "../lib/dlmm.mjs";
import { buildManage } from "../lib/manage.mjs";

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const owner = pubkey(b.owner, "wallet");
  const action = b.action;
  if (action !== "claim" && action !== "close") throw new HttpError(400, "action must be claim or close");
  const only = Array.isArray(b.positions) ? b.positions.slice(0, 20).map((p) => pubkey(p, "position").toBase58()) : undefined;
  const { dlmm } = await loadPool(b.pool);
  const conn = await connection();
  const { positions, txs } = await buildManage({ conn, dlmm, owner, action, only });
  return {
    action, newAccounts: await newAccounts(conn, txs), positions: positions.map((p) => p.publicKey.toBase58()),
    txs: txs.map((t) => t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64")),
  };
});

export const config = { path: "/api/manage" };
