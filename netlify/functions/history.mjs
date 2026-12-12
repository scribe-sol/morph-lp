// GET /api/history?pool=<lbPair>&owner=<wallet>
// Every transaction the owner (dev wallet) made on this pool, newest first, labeled:
//   pool    – created the Meteora pool
//   deploy  – opened Morph positions (first add)
//   remorph – pulled liquidity and redeployed it around the new price
//   remove  – pulled liquidity without redeploying
//   swap    – swapped through the pool (e.g. a re-morph's balancing swap)
// Plus the owner's SOL change per transaction, so deposits can be traced.
import { connection, handle, HttpError, pubkey } from "../lib/dlmm.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function label(logs) {
  const has = (s) => logs.some((l) => l.includes("Instruction: " + s));
  const add = has("AddLiquidity");
  const rem = has("RemoveLiquidity") || has("RemoveAllLiquidity") || has("ClosePosition");
  if (has("InitializeLbPair")) return "pool";
  if (has("RebalanceLiquidity") || (add && rem)) return "remorph";
  if (add) return "deploy";
  if (rem) return "remove";
  if (has("Swap")) return "swap";
  return "other";
}

export default handle(async (req) => {
  const q = new URL(req.url).searchParams;
  const pool = q.get("pool") || "", owner = q.get("owner") || "";
  if (!B58.test(pool) || !B58.test(owner)) throw new HttpError(400, "bad pool or owner");
  const conn = await connection();
  const sigs = await conn.getSignaturesForAddress(pubkey(owner, "wallet"), { limit: 60 });
  const ok = sigs.filter((s) => !s.err);
  const txs = await conn.getParsedTransactions(ok.map((s) => s.signature), { maxSupportedTransactionVersion: 0 });
  const rows = [];
  txs.forEach((tx, i) => {
    if (!tx) return;
    const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
    if (!keys.includes(pool)) return;
    const oi = keys.indexOf(owner);
    const solDelta = oi >= 0 ? (tx.meta.postBalances[oi] - tx.meta.preBalances[oi]) / 1e9 : 0;
    rows.push({ sig: ok[i].signature, time: tx.blockTime, kind: label(tx.meta.logMessages || []), solDelta });
  });
  // A re-morph sent as several transactions within ~2 minutes (pull, swap, redeploy) counts once.
  const asc = [...rows].reverse();
  let remorphs = 0, deployed = false, lastPull = -1e12;
  for (const r of asc) {
    if (r.kind === "remorph") { remorphs++; deployed = true; continue; }
    if (r.kind === "remove") { lastPull = r.time; continue; }
    if (r.kind === "deploy") {
      if (deployed && r.time - lastPull < 120) { remorphs++; r.kind = "remorph"; }
      deployed = true;
    }
  }
  return { remorphs, rows };
});

export const config = { path: "/api/history" };
