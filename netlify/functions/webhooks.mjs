// Webhooks: a wallet asks to be told (an https POST) when its Swarm does something.
// POST   /api/webhooks { body, sig }  add or replace a hook. body = JSON string
//                                     { kind: "morph-webhook-add", owner, url, events: [...], pool?, at },
//                                     sig = base58 ed25519 signature of that exact string by the owner wallet.
// DELETE /api/webhooks { body, sig }  remove one. body = JSON string { kind: "morph-webhook-remove", owner, url, at }, signed the same way.
// Each signed body is taken once: at must be within 10 minutes and later than the owner's last accepted request.
// GET    /api/webhooks?owner=<wallet> the wallet's hooks, with each url cut down to its host.
// Events: generation, death, rollback, sleep, wake, out-of-range, genome-copied (sent from /api/swarm, see lib/webhooks.mjs).
import { getStore } from "@netlify/blobs";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { handle, HttpError } from "../lib/dlmm.mjs";
import { parseHookBody, upsertHook, maskUrl, publicAddress, acceptAt, lastKey, EVENTS, MAX_HOOKS } from "../lib/webhooks.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, DELETE, OPTIONS", "access-control-allow-headers": "content-type" };

const verify = (body, sig, owner) => { try { return ed25519.verify(bs58.decode(sig), new TextEncoder().encode(body), bs58.decode(owner)); } catch { return false; } };

const api = handle(async (req) => {
  const store = getStore({ name: "webhooks" });
  if (req.method === "GET") {
    const owner = new URL(req.url).searchParams.get("owner") || "";
    if (!B58.test(owner)) throw new HttpError(400, "bad owner");
    const hooks = (await store.get(owner, { type: "json" }).catch(() => null)) || [];
    return { owner, hooks: hooks.map((h) => ({ url: maskUrl(h.url), events: h.events, pool: h.pool || null, at: h.at })), max: MAX_HOOKS, events: EVENTS };
  }
  if (req.method !== "POST" && req.method !== "DELETE") throw new HttpError(405, "GET, POST or DELETE");
  const b = await req.json().catch(() => null);
  if (!b || typeof b.body !== "string" || typeof b.sig !== "string") throw new HttpError(400, "body (the signed JSON string) and sig required");
  const op = req.method === "POST" ? "add" : "remove";
  const p = parseHookBody(b.body, op);
  if (!p.ok) throw new HttpError(400, p.why);
  if (!verify(b.body, b.sig, p.owner)) throw new HttpError(401, "signature does not match the owner wallet");
  // replay: a signed body is used once (its at must be later than the last request taken for this wallet)
  const last = await store.get(lastKey(p.owner), { type: "json" }).catch(() => null);
  const fresh = acceptAt(last?.at, p.at);
  if (!fresh.ok) throw new HttpError(409, fresh.why);
  const cur = (await store.get(p.owner, { type: "json" }).catch(() => null)) || [];
  if (op === "remove") {
    await store.setJSON(lastKey(p.owner), { at: p.at });
    const hooks = cur.filter((h) => h.url !== p.url);
    if (hooks.length === cur.length) return { ok: true, removed: 0, count: hooks.length };
    await store.setJSON(p.owner, hooks);
    return { ok: true, removed: 1, count: hooks.length };
  }
  if (!(await publicAddress(p.url))) throw new HttpError(400, "the url's host must resolve to a public address");
  const up = upsertHook(cur, p);
  if (!up.ok) throw new HttpError(400, up.why);
  await store.setJSON(lastKey(p.owner), { at: p.at });
  await store.setJSON(p.owner, up.hooks);
  return { ok: true, count: up.hooks.length, hook: { url: maskUrl(p.url), events: p.events, pool: p.pool } };
});

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const r = await api(req);
  for (const [k, v] of Object.entries(CORS)) r.headers.set(k, v);
  return r;
};

export const config = { path: "/api/webhooks" };
