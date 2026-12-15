// POST /api/send { txs: base64[] } — relays wallet-signed transactions.
// Each request must finish within Netlify's time limit, so we send, wait a few seconds for
// confirmation, and otherwise return { pending: true } with the signature for the browser to poll.
import { connection, handle, HttpError } from "../lib/dlmm.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// web3.js puts the real cause on the line after "Simulation failed." — keep it, in plain words.
function reason(msg, why) {
  const m = String(msg);
  const detail = (m.match(/Message:\s*([^\n]+)/)?.[1] ?? m.split("\n").find((l) => l.trim() && !/^Simulation failed/i.test(l.trim())) ?? m.split("\n")[0]).trim();
  if (/blockhash not found|block height exceeded/i.test(m)) return "the approval took too long and the transaction expired";
  if (/insufficient (funds|lamports)|0x1\b/i.test(m + why)) return "not enough SOL in the wallet for fees and rent";
  if (/0x1900|lighthouse/i.test(m + why)) return "the wallet's safety check saw balances change between transactions";
  return `${detail.replace(/^Transaction simulation failed:\s*/i, "")}${why ? ` (${why})` : ""}`.slice(0, 300);
}

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const body = await req.json().catch(() => null);
  const txs = Array.isArray(body?.txs) ? body.txs : [];
  if (!txs.length || txs.length > 24) throw new HttpError(400, "1–24 signed transactions required");
  const conn = await connection();
  const results = [];
  for (const b64 of txs) {
    if (typeof b64 !== "string" || b64.length > 3000) throw new HttpError(400, "bad transaction");
    let sig = null;
    try {
      // preflight simulation catches most failures here, with a readable reason
      sig = await conn.sendRawTransaction(Buffer.from(b64, "base64"), { skipPreflight: false, maxRetries: 5 });
    } catch (e) {
      const logs = e?.logs ?? e?.transactionLogs;
      const why = Array.isArray(logs) ? logs.filter((l) => /Error|error|insufficient|failed/.test(l)).slice(-2).join(" | ") : "";
      results.push({ sig: null, ok: false, err: reason(e?.message ?? String(e), why), expired: /blockhash not found|block height exceeded/i.test(e?.message ?? "") });
      break;
    }
    let st = null;
    for (let i = 0; i < 12 && !st; i++) {
      await sleep(500);
      const r = await conn.getSignatureStatuses([sig]).catch(() => null);
      const s = r?.value?.[0];
      if (s && (s.err || s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) st = s;
    }
    if (!st) { results.push({ sig, ok: true, pending: true }); continue; }
    results.push({ sig, ok: !st.err, err: st.err ?? null });
    if (st.err) break;
  }
  return { results };
});

export const config = { path: "/api/send" };
