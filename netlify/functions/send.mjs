// POST /api/send { txs: base64[] } — relays wallet-signed transactions. { landed: [sig] } — notes one the wallet sent itself.
// Each request must finish within Netlify's time limit, so we send, wait a few seconds for
// confirmation, and otherwise return { pending: true } with the signature for the browser to poll.
import { VersionedTransaction } from "@solana/web3.js";
import { getStore } from "@netlify/blobs";
import { connection, handle, HttpError } from "../lib/dlmm.mjs";
import { BUILT_STORE } from "../lib/registry.mjs";

// After a transaction confirms with no error, its fee payer really signed it: remember the accounts it touched, so the
// stats (netlify/lib/shapepnl.mjs) count that wallet's Morph pool only once it really sent something. Best effort.
export const SENT_STORE = "sent";
async function markKeys(keys) {
  const store = getStore({ name: SENT_STORE }), payer = keys[0];
  const prev = await store.get(payer, { type: "json" }).catch(() => null);
  const had = new Set(Array.isArray(prev?.keys) ? prev.keys : []);
  if (keys.slice(1).every((k) => had.has(k))) return;
  const all = [...new Set([...keys.slice(1), ...had])].slice(0, 300);
  await store.setJSON(payer, { at: Date.now(), keys: all });
}
async function markSent(b64s) {
  const by = new Map();
  for (const b of b64s) {
    try {
      const keys = VersionedTransaction.deserialize(Buffer.from(b, "base64")).message.staticAccountKeys.map((k) => k.toBase58());
      by.set(keys[0], [...new Set([...(by.get(keys[0]) || [keys[0]]), ...keys.slice(1)])]);
    } catch { /* not a transaction we can read: nothing to remember */ }
  }
  await Promise.all([...by.values()].map(markKeys));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One RPC node behind a load balancer can lag the one /api/blockhash asked by a slot or two, and its preflight then says
// "Blockhash not found" for a hash a moment old. Preflight refused it, so nothing went out: the same signed bytes are
// sent once more after a short pause (same signature, so it can't land twice); a really expired one fails again.
export async function sendRaw(conn, raw, wait = sleep) {
  const go = () => conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 5 });
  try { return await go(); }
  catch (e) {
    if (!/blockhash not found/i.test(e?.message ?? "")) throw e;
    await wait(1_500);
    return go();
  }
}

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
  // { landed: [sig] }: a transaction the wallet sent itself (Phantom's signAndSendTransaction). Read from the chain: it
  // counts only if it confirmed with no error, its fee payer is the wallet, and it opens a position address a Morph build
  // just picked for that wallet (netlify/lib/registry.mjs rememberBuild), so the browser's word, or a wallet's own old
  // transaction, counts for nothing. The site sends one signature per call.
  if (Array.isArray(body?.landed)) {
    const sig = body.landed[0];
    if (typeof sig !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) throw new HttpError(400, "landed: a transaction signature");
    const conn = await connection();
    let t;
    await Promise.race([(async () => {
      const tx = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1 });
      if (!tx?.meta || tx.meta.err != null) return;
      const keys = tx.transaction.message.staticAccountKeys.map((k) => k.toBase58());
      const built = (await getStore({ name: BUILT_STORE }).get(keys[0], { type: "json" }).catch(() => null)) || {};
      // only a transaction from after the build (a position address can match one the wallet opened and closed before)
      const pools = [...new Set(keys.slice(1).map((k) => { const b = built[k]; return b?.pool && tx.blockTime && tx.blockTime * 1000 >= b.at - 120_000 ? b.pool : null; }).filter(Boolean))];
      if (pools.length) await markKeys([keys[0], ...pools]);
    })().catch(() => {}), new Promise((r) => { t = setTimeout(r, 1_500); })]);
    clearTimeout(t);
    return { ok: true };
  }
  const txs = Array.isArray(body?.txs) ? body.txs : [];
  if (!txs.length || txs.length > 24) throw new HttpError(400, "1–24 signed transactions required");
  const conn = await connection();
  const results = [];
  for (const b64 of txs) {
    if (typeof b64 !== "string" || b64.length > 3000) throw new HttpError(400, "bad transaction");
    let sig = null;
    try {
      // preflight simulation catches most failures here, with a readable reason
      sig = await sendRaw(conn, Buffer.from(b64, "base64"));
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
  const sent = txs.filter((_, i) => results[i]?.ok && !results[i].pending);
  if (sent.length) { let t; await Promise.race([markSent(sent).catch(() => {}), new Promise((r) => { t = setTimeout(r, 1_500); })]); clearTimeout(t); }
  return { results };
});

export const config = { path: "/api/send" };
