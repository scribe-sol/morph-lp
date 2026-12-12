// POST /api/send { txs: base64[] }  — relays wallet-signed transactions and confirms them.
import { connection, handle, HttpError } from "../lib/dlmm.mjs";

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const body = await req.json().catch(() => null);
  const txs = Array.isArray(body?.txs) ? body.txs : [];
  if (!txs.length || txs.length > 24) throw new HttpError(400, "1–24 signed transactions required");
  const conn = await connection();
  const results = [];
  for (const b64 of txs) {
    if (typeof b64 !== "string" || b64.length > 3000) throw new HttpError(400, "bad transaction");
    try {
      const sig = await conn.sendRawTransaction(Buffer.from(b64, "base64"), { skipPreflight: false, maxRetries: 3 });
      const conf = await conn.confirmTransaction(sig, "confirmed");
      results.push({ sig, ok: !conf.value.err, err: conf.value.err ?? null });
    } catch (e) {
      results.push({ sig: null, ok: false, err: e?.message ?? String(e) });
      break; // later legs depend on balances; stop at the first failure
    }
  }
  return { results };
});

export const config = { path: "/api/send" };
