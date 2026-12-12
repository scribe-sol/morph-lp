// TEMPORARY read-only self-test: finds real LPs in a pool, builds a Morph rebalance for one,
// and simulates its transactions without signatures. Nothing is signed or sent. Delete after testing.
import { PublicKey } from "@solana/web3.js";
import { connection, handle, loadPool, LBCLMM_PROGRAM_IDS } from "../lib/dlmm.mjs";
import { buildRebalance } from "../lib/rebalance.mjs";

export default handle(async (req) => {
  const u = new URL(req.url);
  const poolAddr = u.searchParams.get("pool");
  const conn = await connection();
  const { dlmm } = await loadPool(poolAddr);
  let owners = u.searchParams.get("owner") ? [u.searchParams.get("owner")] : null;
  if (!owners) {
    const accs = await conn.getProgramAccounts(new PublicKey(LBCLMM_PROGRAM_IDS["mainnet-beta"]), {
      dataSlice: { offset: 40, length: 32 },
      filters: [{ dataSize: 8120 }, { memcmp: { offset: 8, bytes: poolAddr } }],
    });
    owners = [...new Set(accs.map((a) => new PublicKey(a.account.data).toBase58()))].slice(0, 30);
  }
  const legs = [
    { fromOffset: -10, toOffset: -1, xValueShare: 0, yValueShare: 0.5 },
    { fromOffset: 0, toOffset: 10, xValueShare: 0.5, yValueShare: 0 },
  ];
  const tried = [];
  for (const o of owners) {
    const owner = new PublicKey(o);
    let r;
    try { r = await buildRebalance({ conn, dlmm, owner, legs, slippagePct: 1 }); }
    catch (e) { tried.push([o, String(e?.message ?? e).slice(0, 120)]); continue; }
    if (r.kinds.filter((k) => k === "withdraw").length > 3) { tried.push([o, "too many positions, skip"]); continue; }
    const sims = [];
    for (let i = 0; i < r.txs.length; i++) {
      const tx = r.txs[i];
      const s = await conn.simulateTransaction(tx).catch((e) => ({ value: { err: String(e?.message ?? e) } }));
      sims.push({ kind: r.kinds[i], err: s.value.err, size: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length, log: (s.value.logs || []).filter((l) => /Error|error|failed|Instruction:/.test(l)).slice(-6) });
    }
    return { owner: o, owners: owners.length, before: r.before, swap: r.swap, opened: r.opened, sims, tried };
  }
  return { owners: owners.length, tried };
});

export const config = { path: "/api/selftest" };
