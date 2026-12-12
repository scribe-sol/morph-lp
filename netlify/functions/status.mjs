// GET /api/status?sig=<signature> → { state: "pending" | "confirmed" | "failed", err? }
import { connection, handle, HttpError } from "../lib/dlmm.mjs";

export default handle(async (req) => {
  const sig = new URL(req.url).searchParams.get("sig") || "";
  if (!/^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(sig)) throw new HttpError(400, "bad signature");
  const conn = await connection();
  const s = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
  if (!s) return { state: "pending" };
  if (s.err) return { state: "failed", err: s.err };
  return { state: s.confirmationStatus === "processed" ? "pending" : "confirmed" };
});

export const config = { path: "/api/status" };
