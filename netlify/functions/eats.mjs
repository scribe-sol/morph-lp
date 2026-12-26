// MORPH Eats (netlify/lib/eats.mjs). Closed until MORPH_EATS_OPEN=1; before that only for the owner's private page (?t=).
// GET  /api/eats → { cutPct, burnPct, decimals, feesSol, waitingSol, eatenSol, burned, burnedPct, count, eats: [{ sig, at, sol, burned }], stale }
// POST /api/eats { t, publicKey, action: "quote", lamports? } → what a buy would be, or { reading, read } while the history isn't read yet: ask again
// POST /api/eats { t, publicKey, action: "build", lamports, minOutCoin, wrapLamports } → the same, and { tx }: unsigned, for the treasury alone
// POST /api/eats { t, publicKey, action: "record", sig } → { eat, added }: read from chain first
import { getStore } from "@netlify/blobs";
import { PublicKey } from "@solana/web3.js";
import { cleanErrorText } from "../lib/errtext.mjs";
import { calm } from "../lib/calm.mjs";
import { connection, handle, handleCached, HttpError } from "../lib/dlmm.mjs";
import { budget, EATS, EATS_OPEN, isOwnerPage, planEat, record, saved, sync } from "../lib/eats.mjs";

/** Our own words go to the page. Anything else (an RPC's, a library's) goes to the log, and the page gets a plain line. */
const plainly = (fn) => async (req) => { try { return await fn(req); } catch (e) { if (e instanceof HttpError) throw e; console.error("eats:", cleanErrorText(e?.message ?? e, 500)); throw new HttpError(502, "Solana couldn't be read just now. Try again in a minute."); } };
const solana = () => connection().catch((e) => { throw new Error(e?.message); }); // (so that this one gets the plain line too)
const store = () => getStore({ name: "eats", consistency: "strong" });
let last = null; // { at, p }: one reading a minute per instance, whoever asks
async function totals() {
  const conn = await solana(), st = store();
  let doc, stale = true;
  try { const s = await sync(conn, st); doc = s.doc; stale = !s.complete; } catch (e) { doc = await saved(st); if (!doc) throw e; }
  const supply = (await conn.getTokenSupply(new PublicKey(EATS.mint))).value, all = (k) => doc.eats.reduce((n, x) => n + BigInt(x[k]), 0n), burned = all("burned"), whole = (raw) => Number(raw) / 10 ** supply.decimals;
  return { cutPct: EATS.cutBps / 100, burnPct: EATS.burnBps / 100, feesSol: Number(doc.fees) / 1e9, waitingSol: Number(budget(doc)) / 1e9, eatenSol: Number(all("sol")) / 1e9, burned: whole(burned), burnedPct: Number(burned) ? (100 * Number(burned)) / Number(BigInt(supply.amount) + burned) : 0,
    count: doc.eats.length, eats: doc.eats.slice(-200).reverse().map((x) => ({ sig: x.sig, at: x.at, sol: Number(x.sol) / 1e9, burned: whole(x.burned) })), stale };
}
const get = handleCached(60, plainly(async (req) => {
  calm(req, "eats", 30);
  if (!last || Date.now() - last.at > 60e3) { const p = totals(); last = { at: Date.now(), p }; p.catch(() => { if (last?.p === p) last = null; }); }
  return last.p;
}));
const post = handle(plainly(async (req) => {
  const b = await req.json().catch(() => null);
  if (!isOwnerPage(b?.t)) throw new HttpError(404, "Not found.");
  calm(req, "eats-owner", 120); // (a long history is read over many looks in a row)
  if (b.publicKey !== EATS.treasury) throw new HttpError(403, "Only Morph's treasury wallet can do this. Connect that one.");
  const { action } = b;
  if (!["quote", "build", "record"].includes(action)) throw new HttpError(400, "unknown action");
  if (action === "record" && (typeof b.sig !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(b.sig))) throw new HttpError(400, "That isn't a transaction signature.");
  if (b.lamports != null && !/^[1-9]\d{0,17}$/.test(String(b.lamports))) throw new HttpError(400, "Type an amount in SOL.");
  if (b.wrapLamports != null && !/^\d{1,18}$/.test(String(b.wrapLamports))) throw new HttpError(400, "Look at the numbers first.");
  if (action === "build" && !(b.lamports && Number(b.minOutCoin) > 0)) throw new HttpError(400, "Look at the numbers first.");
  const conn = await solana(), st = store();
  if (action === "record") { const r = await record(conn, st, b.sig); last = null; return r; }
  return planEat(conn, st, { lamports: b.lamports == null ? null : BigInt(b.lamports), minOutSeen: b.minOutCoin, wrapSeen: BigInt(b.wrapLamports ?? 0), build: action === "build" });
}));
export default async (req) => {
  if (req.method === "POST") return post(req);
  if (!EATS_OPEN && !isOwnerPage(new URL(req.url).searchParams.get("t"))) return handle(async () => { throw new HttpError(404, "Not found."); })(req);
  const r = await get(req);
  if (r.headers.has("netlify-vary")) r.headers.set("netlify-vary", "query=t");
  return r;
};
export const config = { path: "/api/eats" };
