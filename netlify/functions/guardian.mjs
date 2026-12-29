// Morph Guardian API.
// GET  /api/guardian?owner=<wallet>&positions=<a,b,c>  status for the /me page: is the guardian online, which of these
//        positions have it as their operator (read from the chain), this wallet's rule and what the guardian did for it.
// GET  /api/guardian?settings=1&owners=<a,b>           these wallets' rules (read by the guardian server).
// POST { beat, sig }                                  the guardian's report, signed by the guardian key.
// POST { action: "rule", owner, drop, window, at, sig } a wallet changes its rule (a signed message, no transaction).
// POST { action: "op", owner, positions, on }          unsigned transactions that make the guardian the operator of
//        these positions (on) or hand it back to the owner (off). The owner signs them in their wallet.
// POST { action: "unwrap", owner }                     an unsigned transaction that turns the wrapped SOL a guardian pull
//        left in the wallet back into plain SOL (closes the wallet's wrapped-SOL account).
import { getStore } from "@netlify/blobs";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createCloseAccountInstruction } from "@solana/spl-token";
import { connection, handle, HttpError, loadPool, pubkey, withPriority } from "../lib/dlmm.mjs";
import { GUARDIAN_PUBKEY, OP_OFFSET, OWNER_OFFSET, cleanSettings, settingsMessage } from "../lib/guardian.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAIN_POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG";
const ONLINE_MS = 3 * 60_000;
const WSOL = "So11111111111111111111111111111111111111112";
const verify = (sig, text, key) => { try { return ed25519.verify(bs58.decode(sig), new TextEncoder().encode(text), bs58.decode(key)); } catch { return false; } };

// owner and operator of each position account, straight from the chain
async function readPositions(conn, keys) {
  const infos = await conn.getMultipleAccountsInfo(keys.map((k) => new PublicKey(k)));
  return infos.map((a, i) => a && a.data.length >= OP_OFFSET + 32
    ? { position: keys[i], owner: new PublicKey(a.data.subarray(OWNER_OFFSET, OWNER_OFFSET + 32)).toBase58(), operator: new PublicKey(a.data.subarray(OP_OFFSET, OP_OFFSET + 32)).toBase58() }
    : { position: keys[i], owner: null, operator: null });
}

export default handle(async (req) => {
  const store = getStore({ name: "guardian" });
  if (req.method === "GET") {
    const q = new URL(req.url).searchParams;
    if (q.get("settings")) {
      const all = (await store.get("settings", { type: "json" }).catch(() => null)) || {};
      const want = (q.get("owners") || "").split(",").filter((o) => B58.test(o)).slice(0, 500);
      return { settings: Object.fromEntries(want.filter((o) => all[o]).map((o) => [o, all[o]])) };
    }
    if (!GUARDIAN_PUBKEY) return { configured: false };
    const owner = q.get("owner") || "";
    if (!B58.test(owner)) throw new HttpError(400, "bad owner");
    const list = (q.get("positions") || "").split(",").filter((p) => B58.test(p)).slice(0, 60);
    const beat = await store.get("beat", { type: "json" }).catch(() => null);
    const settings = (await store.get("settings", { type: "json" }).catch(() => null)) || {};
    const events = (await store.get(`ev:${owner}`, { type: "json" }).catch(() => null)) || [];
    let guarded = [];
    if (list.length) {
      const conn = await connection();
      guarded = (await readPositions(conn, list)).filter((p) => p.owner === owner && p.operator === GUARDIAN_PUBKEY).map((p) => p.position);
    }
    return {
      configured: true,
      guardian: { pubkey: GUARDIAN_PUBKEY, lastBeat: beat?.at || null, online: !!beat && Date.now() - beat.at < ONLINE_MS, lowBalance: !!beat && beat.balanceSol < 0.01, version: beat?.version || null },
      guarded, rule: settings[owner] && !settings[owner].auto ? { drop: settings[owner].drop, window: settings[owner].window } : { auto: true }, ruleSet: !!settings[owner], events: events.slice(-20).reverse(),
    };
  }
  if (req.method !== "POST") throw new HttpError(405, "GET or POST");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");

  // ---- the guardian's report ----
  if (typeof b.beat === "string") {
    if (!GUARDIAN_PUBKEY) throw new HttpError(503, "guardian not set up");
    if (b.beat.length > 200_000 || typeof b.sig !== "string" || !verify(b.sig, b.beat, GUARDIAN_PUBKEY)) throw new HttpError(401, "not signed by the guardian");
    let r; try { r = JSON.parse(b.beat); } catch { throw new HttpError(400, "bad report"); }
    if (!(Math.abs(Date.now() - Number(r.at)) < 10 * 60_000)) throw new HttpError(400, "stale report");
    // features: the hosted-keeper options whose Turnkey self-test passed on the guardian (Phase 8: "sniper", "dlmmPro")
    const features = (Array.isArray(r.features) ? r.features : []).filter((f) => f === "sniper" || f === "dlmmPro");
    await store.setJSON("beat", { at: Number(r.at), version: String(r.version || ""), balanceSol: Number(r.balanceSol) || 0, watching: Number(r.watching) || 0, ...(features.length ? { features } : {}), ...(r.one === true ? { one: true } : {}) }); // (one: One Deposit's own self-test passed, functions/onedeposit.mjs)
    // what it did, kept per wallet (last 50), so each owner sees their own on /me
    for (const e of (Array.isArray(r.events) ? r.events : []).slice(0, 50)) {
      if (!e || !B58.test(e.owner || "") || !B58.test(e.position || "") || !Array.isArray(e.sigs)) continue;
      const key = `ev:${e.owner}`;
      const prev = (await store.get(key, { type: "json" }).catch(() => null)) || [];
      if (prev.some((x) => x.id === e.id)) continue;
      prev.push({ id: String(e.id).slice(0, 80), at: Number(e.at), kind: String(e.kind).slice(0, 20), position: e.position, pool: String(e.pool || ""),
        pair: String(e.pair || "").slice(0, 40), dropPct: Number(e.dropPct) || 0, minutes: Number(e.minutes) || 0, ok: !!e.ok,
        sigs: e.sigs.filter((s) => typeof s === "string" && s.length < 100).slice(0, 6), note: String(e.note || "").slice(0, 200) });
      await store.setJSON(key, prev.slice(-50));
    }
    return { ok: true };
  }

  // ---- a wallet sets its rule ----
  if (b.action === "rule") {
    const owner = pubkey(b.owner, "wallet").toBase58();
    const s = cleanSettings(b);
    const at = Number(b.at);
    if (!(Math.abs(Date.now() - at) < 10 * 60_000)) throw new HttpError(400, "the signed message is too old, try again");
    if (typeof b.sig !== "string" || !verify(b.sig, settingsMessage(owner, s, at), owner)) throw new HttpError(401, "signature doesn't match this wallet");
    const all = (await store.get("settings", { type: "json" }).catch(() => null)) || {};
    all[owner] = { ...s, at };
    await store.setJSON("settings", all);
    return { ok: true, rule: s };
  }

  // ---- turn the guardian on or off for positions ----
  if (b.action === "op") {
    if (!GUARDIAN_PUBKEY) throw new HttpError(503, "guardian not set up yet");
    const owner = pubkey(b.owner, "wallet");
    const keys = (Array.isArray(b.positions) ? b.positions : []).slice(0, 40).map((p) => pubkey(p, "position").toBase58());
    if (!keys.length) throw new HttpError(400, "no positions");
    const conn = await connection();
    const target = b.on ? GUARDIAN_PUBKEY : owner.toBase58();
    const found = await readPositions(conn, keys);
    const todo = found.filter((p) => p.owner === owner.toBase58() && p.operator !== target).map((p) => p.position);
    if (found.some((p) => p.owner && p.owner !== owner.toBase58())) throw new HttpError(400, "some of these positions belong to another wallet");
    if (!todo.length) return { txs: [], positions: [], already: true };
    const { dlmm } = await loadPool(MAIN_POOL); // only for the program: the instruction names no pool
    const op = new PublicKey(target);
    const ixs = [];
    for (const k of todo) ixs.push(await dlmm.program.methods.updatePositionOperator(op).accountsPartial({ position: new PublicKey(k), owner }).instruction());
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const txs = [];
    for (let i = 0; i < ixs.length; i += 8) {
      const part = ixs.slice(i, i + 8);
      const t = withPriority(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 * part.length + 20_000 }), ...part), 200_000);
      t.feePayer = owner; t.recentBlockhash = blockhash; t.lastValidBlockHeight = lastValidBlockHeight;
      txs.push(t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"));
    }
    return { txs, positions: todo, operator: target };
  }
  if (b.action === "unwrap") {
    const owner = pubkey(b.owner, "wallet");
    const conn = await connection();
    const ata = getAssociatedTokenAddressSync(new PublicKey(WSOL), owner, true);
    const bal = await conn.getTokenAccountBalance(ata).catch(() => null);
    if (!bal) throw new HttpError(404, "no wrapped SOL in this wallet");
    const t = withPriority(new Transaction().add(createCloseAccountInstruction(ata, owner, owner)), 200_000);
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    t.feePayer = owner; t.recentBlockhash = blockhash; t.lastValidBlockHeight = lastValidBlockHeight;
    return { sol: Number(bal.value.uiAmount) || 0, txs: [t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64")] };
  }
  throw new HttpError(400, "unknown request");
});

export const config = { path: "/api/guardian" };
