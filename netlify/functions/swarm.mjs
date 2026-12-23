// GET  /api/swarm?pool=<pool>&owner=<wallet>   the latest swarm report for a pool (agents, capital split, fees, generation)
// POST /api/swarm { report, sig } the keeper publishes its swarm report, signed by the coin's dev wallet.
// A report is only stored when its signature matches the wallet it claims to be from, so nobody can fake one.
import { getStore } from "@netlify/blobs";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { handle, HttpError, loadPool } from "../lib/dlmm.mjs";
import { saveLpRef, TREASURY } from "../lib/referral.mjs";
import { GUARDIAN_PUBKEY } from "../lib/guardian.mjs";
import { notify as telegramNotify } from "../lib/telegram.mjs";
import { planVerified as planHooks, deliver as deliverHooks, isHookBody } from "../lib/webhooks.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export default handle(async (req) => {
  const store = getStore({ name: "swarm" });
  if (req.method === "GET") {
    const q = new URL(req.url).searchParams, pool = q.get("pool") || "", owner = q.get("owner") || "";
    if (!B58.test(pool) || !B58.test(owner)) throw new HttpError(400, "bad pool or owner");
    return (await store.get(`${pool}:${owner}`, { type: "json" }).catch(() => null)) || { none: true };
  }
  if (req.method !== "POST") throw new HttpError(405, "GET or POST");
  const b = await req.json().catch(() => null);
  if (!b || typeof b.report !== "string" || typeof b.sig !== "string" || b.report.length > 60000) throw new HttpError(400, "report and sig required");
  let r; try { r = JSON.parse(b.report); } catch { throw new HttpError(400, "bad report"); }
  if (!B58.test(r.pool || "") || !B58.test(r.owner || "") || isHookBody(r)) throw new HttpError(400, "bad pool or owner");
  // A hosted keeper (run by Morph Guardian from a Turnkey keeper wallet) has no key to sign with here: the guardian signs
  // its report, and it's only taken for a keeper wallet the guardian really runs (listed in the hosted store).
  if (b.hostedBy && b.hostedBy !== GUARDIAN_PUBKEY) throw new HttpError(401, "not Morph Guardian");
  const signer = b.hostedBy ? GUARDIAN_PUBKEY : r.owner;
  // the signature and freshness are checked first, so unsigned requests never cause the hosted list to be read
  const ok = (() => { try { return ed25519.verify(bs58.decode(b.sig), new TextEncoder().encode(b.report), bs58.decode(signer)); } catch { return false; } })();
  if (!ok) throw new HttpError(401, "signature does not match the owner wallet");
  if (!(Math.abs(Date.now() - Number(r.at)) < 10 * 60_000)) throw new HttpError(400, "stale report");
  let devOwner = null; // a hosted keeper's dev wallet (hosted records are keyed owner:pool), for webhooks
  if (b.hostedBy) {
    const { blobs } = await getStore({ name: "hosted" }).list();
    const recs = await Promise.all(blobs.map((x) => getStore({ name: "hosted" }).get(x.key, { type: "json" })));
    const i = recs.findIndex((h) => h && h.keeper === r.owner && h.pool === r.pool);
    if (i < 0) throw new HttpError(401, "not a hosted keeper wallet");
    devOwner = recs[i].owner || String(blobs[i]?.key || "").split(":")[0] || null;
  }
  // stored per pool AND wallet: the dashboard asks for the coin's dev wallet, so another wallet can't overwrite it
  const key = `${r.pool}:${r.owner}`;
  const prev = await store.get(key, { type: "json" }).catch(() => null);
  if (prev && Number(prev.at) > Number(r.at)) return { ok: true, ignored: "older than stored" };
  await store.setJSON(key, r);
  // a community keeper's referrer is saved from its first signed report (see lib/referral.mjs)
  const ref = r.feeSplit?.referrer;
  if (typeof ref === "string" && B58.test(ref) && ref !== r.owner && ref !== TREASURY && !prev?.feeSplit?.referrer) {
    try {
      const { dlmm } = await loadPool(r.pool);
      const SOLM = "So11111111111111111111111111111111111111112", mx = dlmm.tokenX.publicKey.toBase58();
      await saveLpRef(mx === SOLM ? dlmm.tokenY.publicKey.toBase58() : mx, r.owner, ref);
    } catch { /* best effort */ }
  }
  // one snapshot per pool per day (the day's last report), so /stats can show daily and weekly numbers
  try {
    const fees = Number(r.instinct?.feesTotal) || (r.agents || []).reduce((t, a) => t + (Number(a.feesTotal) || 0), 0);
    const t = r.armor?.truth || null;
    const day = new Date(Number(r.at)).toISOString().slice(0, 10);
    await getStore({ name: "swarm-daily" }).setJSON(`day:${day}:${key}`, { at: Number(r.at), pool: r.pool, owner: r.owner, fees,
      lost: Number(r.instinct?.lossTotal) || 0, value: t ? Number(t.valueSol) || 0 : null, hold: t ? Number(t.holdSol) || 0 : null, creatorFees: t ? Number(t.creatorFeesSol) || 0 : null,
      hold5050: t && t.hold5050Sol != null ? Number(t.hold5050Sol) || 0 : null, out: t ? Number(t.outSol) || 0 : null,
      holdBasis: t && typeof t.holdBasis === "string" ? t.holdBasis.slice(0, 8) : null, holdBasisSol: t && t.holdBasisSol != null ? Number(t.holdBasisSol) || 0 : null });
  } catch { /* stats are best-effort */ }
  // webhooks: what changed since the last report, POSTed to the wallet's hooks (3 s at most; never fails the report)
  try {
    const hooks = getStore({ name: "webhooks" });
    const jobs = await planHooks(prev, r, async (o) => (await hooks.get(o, { type: "json" }).catch(() => null)) || [], [r.owner, devOwner]);
    if (jobs.length) await deliverHooks(jobs);
  } catch { /* webhooks are best-effort */ }
  // the Telegram bot: groups that follow this coin (off without TELEGRAM_BOT_TOKEN; never fails the report)
  if (process.env.TELEGRAM_BOT_TOKEN) try {
    const { locksOf } = await import("../lib/telegram-coin.mjs");
    await telegramNotify({ store: getStore({ name: "telegram", consistency: "strong" }), report: r, locksOf });
  } catch (e) { console.error("telegram:", e?.message); }
  return { ok: true };
});

export const config = { path: "/api/swarm" };
