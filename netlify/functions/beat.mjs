// Beat the Hive (netlify/lib/beat.mjs has the rules).
// GET  /api/beat            → the board, the line-up, the open matches and the latest results
// GET  /api/beat?m=<id>     → one match, with the score so far while it runs
// POST /api/beat { coin, kind, width, name } → makes a match (locks both shapes) → { match }
// The Hive's pick is in no answer before the match starts. Public market data only. No wallet, no money, no keys.
// A visitor's address is kept only as a hash that changes every day, and beat-tick.mjs deletes a day's hashes after two days.
import { randomBytes } from "node:crypto";
import { getStore } from "@netlify/blobs";
import { handle, handleCached, HttpError } from "../lib/dlmm.mjs";
import { calm, ipOf, netOf } from "../lib/calm.mjs";
import { changeDay, dayKey, personOf } from "../lib/agent.mjs";
import { loadData } from "./see-it.mjs";
import { KINDS, emptyBoard, isId, line, newMatch, parseEntry, score, shown, topPlayers, toPct } from "../lib/beat.mjs";

export const MAX_OPEN = 1000, PER_DAY = 5, PER_NET = 20, TRIES = 25;
export const beatStore = () => getStore({ name: "beat", consistency: "strong" });
export const openIds = async (store) => (await store.list({ prefix: "open/" })).blobs.map((b) => b.key.slice(5)).filter(isId);
const show = (m, now) => { const l = { ...line(m), made: m.made, youPct: toPct(m.you.R, m.pool), hivePct: toPct(m.hive.R, m.pool) }; if (l.hive.by) l.hive = { ...l.hive, by: shown(l.hive.by) }; if (now / 1000 < m.start) { delete l.hive; delete l.hivePct; } return l; };

export async function make(body, req, { store = beatStore(), load = loadData, now = Date.now() } = {}) {
  if (!["same-origin", null].includes(req.headers.get("sec-fetch-site"))) throw new HttpError(403, "Start the match on morphliquidity.fun.");
  const e = parseEntry(body); if (e.error) throw new HttpError(400, e.error);
  calm(req, "beat", 6);
  let key = await store.get("salt"); if (!key) { await store.set("salt", randomBytes(24).toString("hex"), { onlyIfNew: true }); key = await store.get("salt"); } // random, never sent anywhere; the first one saved is everybody's
  const day = dayKey(now), ip = ipOf(req), who = personOf(ip, day, key), net = ip.includes(":") ? personOf(netOf(ip).split(":").slice(0, 3).join(":") + "::", day, key) : who;
  // one record per person, so a rush of people doesn't queue for the same one
  const count = (fn) => changeDay(store, `${day}/${who}`, (d) => { const p = (d.p ||= { n: 0, tries: 0, coins: [] });
    if (p.n >= PER_DAY) throw new HttpError(429, `That's ${PER_DAY} matches today. Come back tomorrow.`);
    if (p.coins.includes(e.coin)) throw new HttpError(429, "You already have a match on this coin today. Pick another coin."); fn(p); return d; });
  await count((p) => { if (++p.tries > TRIES) throw new HttpError(429, "That's a lot of tries for one day. Come back tomorrow."); });
  const open = await openIds(store);
  if (open.length >= MAX_OPEN) throw new HttpError(429, "Every seat is taken right now. Try again in an hour.");
  const [data, board] = await Promise.all([load({ coin: e.coin, pool: null, days: 7 }), store.get("board", { type: "json" })]);
  const m = newMatch(e, data, board?.champs || [], now, now.toString(36) + randomBytes(6).toString("hex")); if (m.error) throw new HttpError(400, m.error);
  if (ip.includes(":")) await changeDay(store, `${day}/net-${net}`, (d) => { if ((d.n = (d.n || 0) + 1) > PER_NET) throw new HttpError(429, "Too many matches from your network today. Come back tomorrow."); return d; });
  await count((p) => { p.n++; p.coins.push(e.coin); });
  await store.setJSON(`open/${m.id}`, { end: m.end }); await store.setJSON(`m/${m.id}`, m); // the seat first: a seat without a match is cleaned up, a match without a seat would never be judged
  return { match: show(m, now) };
}

export async function one(id, { store = beatStore(), load = loadData, now = Date.now() } = {}) {
  if (!isId(id)) throw new HttpError(400, "bad match link");
  const m = await store.get(`m/${id}`, { type: "json" }); if (!m) throw new HttpError(404, "No such match.");
  const out = show(m, now); if (m.result || m.void || now / 1000 < m.start + 3600 || now / 1000 >= m.end) return { match: out };
  const d = await load({ coin: m.coin, pool: m.poolId, days: 3 }).catch(() => null); // only a peek: beat-tick.mjs decides
  return { match: { ...out, soFar: d && !d.failedRequests && d.facts.pool === m.poolId ? score(m, d.candles) : null } };
}

export async function all({ store = beatStore(), now = Date.now(), hidden } = {}) {
  const [b, ids] = await Promise.all([store.get("board", { type: "json" }), openIds(store)]), x = b || emptyBoard();
  const open = (await Promise.all(ids.sort().reverse().slice(0, 12).map((id) => store.get(`m/${id}`, { type: "json" })))).filter(Boolean).map((m) => show(m, now));
  return { totals: { you: x.you, hive: x.hive, draw: x.draw }, players: topPlayers(x), champs: x.champs.slice(0, 12).map((c) => ({ name: shown(c.name, c.id), kind: KINDS[c.kind], symbol: c.symbol })), recent: x.recent.slice(0, 12).map((m) => ({ ...m, name: shown(m.name, m.id, hidden), hive: { ...m.hive, ...(m.hive.by ? { by: shown(m.hive.by, "", hidden) } : {}) } })), open, openCount: ids.length };
}

const list = handleCached(30, () => all()), match = handleCached(120, (req) => one(new URL(req.url).searchParams.get("m"))), post = handle(async (req) => make(await req.json().catch(() => ({})), req));
export default async (req) => {
  if (req.method === "POST") return post(req);
  const m = new URL(req.url).searchParams.get("m"), r = await (m ? match(req) : list(req));
  if (r.status === 200) r.headers.set("netlify-vary", "query=m");
  return r;
};

export const config = { path: "/api/beat" };
