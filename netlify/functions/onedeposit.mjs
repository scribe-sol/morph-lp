// One Deposit (roadmap phase 21): the site's side. Stores the owner's signed requests and Morph Guardian's updates; never
// touches funds or keys. The rule and the messages: lib/onedeposit.mjs. One record per owner wallet.
//
// GET  /api/onedeposit                     { open, coins, pools (what a start signs now), min, max, guardian (ready) }
// GET  /api/onedeposit?owner=              { one: this wallet's record or null, open: open for this wallet, full }
// GET  /api/onedeposit?owner=&deposit=<sol>  an unsigned transfer, SOL from the owner to the keeper wallet in their record
// GET  /api/onedeposit?guardian=1          the records with something to do or finished in the last day, each with its signed request (what Morph Guardian works from; nothing secret in it)
// POST { action: "start" | "withdraw", owner, at, sig, pools? }   signed by the owner's wallet (Morph Guardian checks it again)
// POST { update, gsig }                    signed by the guardian key
// Env: MORPH_ONE_OPEN=1 opens it to all, else MORPH_ONE_TESTERS (wallets, commas); MORPH_ONE_MAX: how many run at once.
// A withdraw looks at none of these: it is always taken.
import { getStore } from "@netlify/blobs";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { connection, handle, HttpError, pubkey, withPriority } from "../lib/dlmm.mjs";
import { GUARDIAN_PUBKEY } from "../lib/guardian.mjs";
import { READY_HOLDS_MS, takesPlace, toUnits, versionAtLeast } from "../lib/hosted.mjs";
import { BIG } from "../lib/bigcoins.mjs";
import { SOL } from "../lib/seeit.mjs";
import { TOKEN, TOKEN22 } from "../lib/token22.mjs";
import { cleanPools, MAX_POOLS, MAX_SOL, MIN_SOL, SLOTS, ONE_ACTIONS, ONE_GUARDIAN, ONE_STATUSES, oneMessage, oneUpdateMessage, SIGN_WINDOW_MS } from "../lib/onedeposit.mjs";
import { list } from "./bigcoins.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, DEV = "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX", VIEW_MAX = 4096, BEAT_MS = 10 * 60_000;
const ONE_CLOSED = "One Deposit is being tested with a few wallets first. It opens soon.", ONE_NOT_YET = "Morph's server isn't ready for One Deposit right now. Nothing was sent. Try again later.";
const ONE_FULL = "Every One Deposit place is taken right now. Nothing was sent. Try again later.";
const verify = (msg, sig, pub) => { try { return ed25519.verify(bs58.decode(sig), new TextEncoder().encode(msg), bs58.decode(pub)); } catch { return false; } };
const records = () => getStore({ name: "onedeposit", consistency: "strong" });
const openTo = (owner) => process.env.MORPH_ONE_OPEN === "1" || (process.env.MORPH_ONE_TESTERS || DEV).split(",").some((x) => x.trim() === owner);
/** Morph Guardian is running, knows One Deposit, and its self-test for this policy passed (its last signed heartbeat). */
const guardianReady = async () => { const b = await getStore({ name: "guardian", consistency: "strong" }).get("beat", { type: "json" }).catch(() => null); return b?.one === true && versionAtLeast(b.version, ONE_GUARDIAN) && Date.now() - b.at < BEAT_MS; };
/** The pools a start signs: each coin's best pool, then the second ones, as many as fit. null under SLOTS coins: a keeper wallet keeps its list for good. */
export const poolList = (coins) => coins.filter((c) => c.pool && c.pools?.length).length < SLOTS ? null : cleanPools([0, 1].flatMap((i) => coins.filter((c) => c.pool && c.pools?.[i]).map((c) => ({ pool: c.pools[i], mint: c.mint }))).slice(0, MAX_POOLS));
const market = async () => { const { coins } = list(await getStore({ name: "bigcoins", consistency: "strong" }).get("cards", { type: "json" })); return { coins, pools: poolList(coins) }; };

// Which records are live: one small entry per owner in a store of its own, so the list below reads those only and finished records can
// pile up without slowing it. A finished one stays live for a day (an update and a new request may cross) and is always found by its owner.
const marks = () => getStore({ name: "onedeposit-live", consistency: "strong" }), DAY = 86400e3;
const idle = (r) => !r || (["withdrawn", "failed"].includes(r.status) && !r.request), over = (r) => !!r && idle(r) && Date.now() - r.updatedAt > DAY;
/** The live records. An entry that is over is dropped, and put back if a request came in at that very moment. */
async function live() {
  const st = records(), m = marks(), read = (k) => st.get(k, { type: "json" }), { blobs } = await m.list();
  return (await Promise.all(blobs.map(async ({ key }) => { const r = await read(key); if (!over(r)) return r; await m.delete(key); const again = await read(key); if (over(again)) return null; await m.set(key, "1"); return again; }))).filter(Boolean);
}
/** Whether a record takes a place: every start does for 2 hours, however it ended (each can make a wallet at Turnkey); after that as hosted
 * keepers do: one that was made but never funded, or was emptied, has given its place back. */
const placed = (r) => !!r && (Date.now() - r.startedAt < READY_HOLDS_MS || takesPlace({ ...r, updatedAt: r.startedAt }));
const places = () => { const v = String(process.env.MORPH_ONE_MAX ?? "").trim(); return /^\d+$/.test(v) ? Number(v) : 20; };
async function isFull(owner) {
  const rs = (await live()).filter((r) => r.owner !== owner), late = rs.filter((r) => r.status === "ready" && r.keeper && !placed(r)); let n = rs.filter(placed).length;
  // (a late one that was paid into counts from then on, also before Morph Guardian has seen it; unread: it counts)
  for (let i = 0; i < late.length && n < places(); i += 100) { const part = late.slice(i, i + 100); n += await connection().then((c) => c.getMultipleAccountsInfo(part.map((r) => new PublicKey(r.keeper)))).then((l) => l.filter((x) => x?.lamports > 0.05e9).length, () => part.length); }
  return n >= places();
}
/** Read, change, write; again if someone else wrote in between, so an update never wipes out a withdraw asked for just now. fn: the record → the new one, or null (leave it). */
async function change(owner, fn) {
  const st = records();
  for (let i = 0; i < 5; i++) {
    const got = await st.getWithMetadata(owner, { type: "json" }), cur = got?.data ?? null, next = await fn(cur), mark = async () => { if (idle(cur) || !idle(next)) await marks().set(owner, "1"); }; if (!next) return cur;
    await mark(); if ((await st.setJSON(owner, next, got ? { onlyIfMatch: got.etag } : { onlyIfNew: true }))?.modified === false) continue;
    await mark(); return next; // (before and after: live() may be dropping the old entry right now; and with every write of a live record, so a lost entry comes back)
  }
  throw new HttpError(503, "Lots going on right now. Nothing was changed. Try again.");
}
/** Whether a keeper wallet still holds SOL (more than a withdraw leaves), wrapped SOL or a big coin. Throws when it can't be read. */
async function holdsFunds(keeper) {
  const conn = await connection(), w = new PublicKey(keeper), ours = new Set([SOL, ...BIG.map((c) => c.mint)]);
  if ((await conn.getBalance(w)) > 5000) return true;
  const t = await Promise.all([TOKEN, TOKEN22].map((p) => conn.getParsedTokenAccountsByOwner(w, { programId: new PublicKey(p) })));
  return t.flatMap((x) => x.value).some((a) => { const i = a.account.data.parsed?.info; return ours.has(i?.mint) && Number(i.tokenAmount?.amount) > 0; });
}
// what anyone may see (the Turnkey sub-organization id is kept off every answer, as hosted.mjs does); old: earlier keeper wallets, emptied before they were replaced
const pub = (r) => r && ({ owner: r.owner, status: r.status, keeper: r.keeper || null, pools: r.pools, note: r.note || "", view: r.view || null, createdAt: r.createdAt, updatedAt: r.updatedAt, guardianAt: r.guardianAt || 0, request: r.request || null, lastAt: r.lastAt || 0, old: (r.old || []).map((o) => o.keeper) });

export default handle(async (req) => {
  const q = new URL(req.url).searchParams;
  if (req.method === "GET") {
    if (q.get("guardian")) return { keepers: (await live()).map((r) => ({ ...pub(r), signed: r.signed })), caps: { total: places() } };
    if (!q.get("owner")) { const [m, guardian] = await Promise.all([market(), guardianReady()]); return { open: process.env.MORPH_ONE_OPEN === "1", coins: m.coins, pools: m.pools || [], min: MIN_SOL, max: MAX_SOL, guardian }; }
    const o = pubkey(q.get("owner"), "wallet"), owner = o.toBase58(), rec = await records().get(owner, { type: "json" });
    if (q.get("deposit") === null) return { one: pub(rec), open: openTo(owner), full: placed(rec) ? false : await isFull(owner).catch(() => false) };
    // the deposit: only to the keeper wallet in this owner's record, only while it takes money
    if (!rec?.keeper || !["ready", "running"].includes(rec.status)) throw new HttpError(409, "Your keeper wallet isn't ready for SOL. Nothing was sent.");
    if (!openTo(owner)) throw new HttpError(403, ONE_CLOSED);
    if (!(await guardianReady())) throw new HttpError(409, ONE_NOT_YET);
    if (rec.status === "ready" && !placed(rec) && (await isFull(owner))) throw new HttpError(429, ONE_FULL);
    const lamports = toUnits(q.get("deposit"), 9); if (!(lamports > 0n) || lamports > BigInt(MAX_SOL * 1e9)) throw new HttpError(400, `Set how much SOL: ${MIN_SOL} to ${MAX_SOL}.`);
    // (what's in: the wallet's SOL before anything runs; then what Morph Guardian counted, plus what came in since its last look; under 0.05 is dust or rounding)
    const conn = await connection(), k = new PublicKey(rec.keeper), bal = await conn.getBalance(k), v = rec.view, putIn = Math.round((Number(v?.putIn) || 0) * 1e9), more = putIn ? bal - (v.free ?? bal / 1e9) * 1e9 : bal, has = putIn + (more > 0.05e9 ? Math.round(more) : 0), total = has + Number(lamports);
    if (total < MIN_SOL * 1e9) throw new HttpError(400, `One Deposit starts at ${MIN_SOL} SOL.`);
    if (total > MAX_SOL * 1e9) throw new HttpError(400, `The most is ${MAX_SOL} SOL in all while this is in beta, and ${Math.ceil(has / 1e7) / 100} SOL is in or on its way already.`);
    const tx = withPriority(new Transaction().add(SystemProgram.transfer({ fromPubkey: o, toPubkey: k, lamports })), 200_000);
    tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash; tx.feePayer = o;
    return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), keeper: rec.keeper };
  }
  if (req.method !== "POST") throw new HttpError(405, "GET or POST");
  const b = await req.json().catch(() => null), now = Date.now(); if (!b) throw new HttpError(400, "bad request");

  // ---- an update from Morph Guardian ----
  if (b.update) {
    const up = b.update, at = Number(up.at);
    if (!B58.test(up.owner || "") || !ONE_STATUSES.includes(up.status) || (up.keeper && !B58.test(up.keeper))) throw new HttpError(400, "bad update");
    if (!verify(oneUpdateMessage(up), String(b.gsig || ""), GUARDIAN_PUBKEY)) throw new HttpError(401, "not signed by Morph Guardian");
    if (!(Math.abs(now - at) < SIGN_WINDOW_MS)) throw new HttpError(400, "stale update");
    await change(up.owner, (cur) => {
      if (!cur) throw new HttpError(404, "no such One Deposit");
      if (at <= (cur.guardianAt || 0)) throw new HttpError(409, "older than the last update"); // (a signed update can't be replayed)
      // the newest request stays open until it is answered: an update written before it came in changes no status, and a withdraw is
      // only answered by its end. (A start can be answered "withdrawn": refused, nothing was made or started, the note says why)
      const open = cur.request && !(at >= cur.askedAt && (cur.request.action === "start" ? up.status !== "creating" : ["withdrawn", "failed"].includes(up.status)));
      // no new keeper wallet was made and it reports about the old one: that record comes back, the newest signed request stays
      const old = !cur.keeper && up.keeper && up.keeper === cur.old?.at(-1)?.keeper ? cur.old.at(-1) : null;
      if ((up.keeper && cur.keeper && up.keeper !== cur.keeper) || (!old && cur.old?.some((o) => o.keeper === up.keeper)) || (old && open && cur.request.action === "start")) throw new HttpError(409, "keeper wallet can't change");
      const base = old ? { ...cur, ...old, signed: cur.signed, askedAt: cur.askedAt, lastAt: cur.lastAt, startedAt: cur.startedAt, outs: cur.outs, old: cur.old.slice(0, -1) } : cur, view = up.view ?? null;
      return { ...base, status: open ? cur.status : up.status, request: open ? cur.request : null, keeper: base.keeper || up.keeper || null, subOrgId: base.subOrgId || (/^[0-9a-f-]{36}$/.test(up.subOrgId || "") ? up.subOrgId : null),
        note: String(up.note || "").slice(0, 200), view: view && Buffer.byteLength(JSON.stringify(view)) <= VIEW_MAX ? view : base.view, guardianAt: at, updatedAt: now }; // (a view that's too big is left out, never the status)
    });
    return { ok: true };
  }

  // ---- a request from the owner ----
  const { action, owner, sig } = b, at = Number(b.at), start = action === "start", pools = start ? cleanPools(b.pools) : null;
  if (!ONE_ACTIONS.includes(action) || !B58.test(owner || "") || (start && !pools)) throw new HttpError(400, "bad request");
  if (!(Math.abs(now - at) < SIGN_WINDOW_MS)) throw new HttpError(400, "That request is too old. Try again.");
  if (!verify(oneMessage(action, { owner, at, pools }), String(sig || ""), owner)) throw new HttpError(401, "The signature doesn't match your wallet.");
  // askedAt: when it came in, by this clock; lastAt: the newest time ever signed, so an older start can't undo a withdraw
  const asked = (cur) => ({ signed: { action, owner, at, sig, ...(start ? { pools } : {}) }, request: { action, at }, askedAt: now, lastAt: Math.max(at, cur?.lastAt || 0), updatedAt: now });
  if (!start) {
    // outs: the withdraws taken in the last minutes. They can be read on the Guardian's list, and the same one sent again must not stop a newer start
    const one = await change(owner, (cur) => {
      if (!cur) throw new HttpError(404, "There is no One Deposit for this wallet."); const outs = (cur.outs || []).filter((x) => now - x < SIGN_WINDOW_MS);
      return outs.includes(at) ? null : { ...cur, status: "withdrawing", ...asked(cur), outs: [...outs, at] };
    });
    return { ok: true, one: pub(one) };
  }
  if (!openTo(owner)) throw new HttpError(403, ONE_CLOSED);
  if (!(await guardianReady())) throw new HttpError(409, ONE_NOT_YET);
  const today = (await market()).pools || [];
  if (!pools.every((p) => today.some((t) => t.pool === p.pool && t.mint === p.mint))) throw new HttpError(409, "The list of pools just changed. Nothing was sent. Press Start again.");
  if (await isFull(owner)) throw new HttpError(429, ONE_FULL);
  if ((await (await connection()).getBalance(new PublicKey(owner))) < MIN_SOL * 1e9) throw new HttpError(400, `Your wallet needs at least ${MIN_SOL} SOL to start.`);
  const one = await change(owner, async (cur) => {
    if (at <= (cur?.lastAt || 0)) throw new HttpError(409, "A newer request is already in. Nothing was changed.");
    const late = cur && now - cur.askedAt > SIGN_WINDOW_MS; // nobody answered while the request was good: it may be asked again
    if (["ready", "running"].includes(cur?.status) || (cur?.status === "creating" && !late)) return null; // it's there already
    if (cur?.status === "withdrawing" && (cur.keeper || !late)) throw new HttpError(409, "Your SOL is still on its way back. Start again once it's in your wallet.");
    const same = !!cur?.keeper && JSON.stringify(cur.pools) === JSON.stringify(pools);
    // other pools need a new keeper wallet (they're fixed in its policy): only once the old one is empty, and the old record is kept
    if (cur?.keeper && !same && (await holdsFunds(cur.keeper))) throw new HttpError(409, "Your last keeper wallet still holds something. Take everything out first, then start again.");
    const { old = [], ...was } = cur || {};
    return { owner, status: "creating", keeper: same ? cur.keeper : null, subOrgId: same ? cur.subOrgId : null, pools, note: "", view: null, createdAt: same ? cur.createdAt : now, guardianAt: cur?.guardianAt || 0, old: cur?.keeper && !same ? [...old, was] : old, startedAt: now, outs: cur?.outs || [], ...asked(cur) };
  });
  return { ok: true, one: pub(one) };
});

export const config = { path: "/api/onedeposit" };
