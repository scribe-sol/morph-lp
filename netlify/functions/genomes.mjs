// Copy-Swarm (roadmap phase 4, Species): every live Swarm's Shape Genome, ranked. Public, read-only, any origin.
// GET /api/genomes                         → { genomes: [entry...] (best first, at most 100), at }
// GET /api/genomes?id=<pool>:<owner>       → { genome, entry } (entry.verified: could it rank), or 404 { none: true }
// GET /api/genomes?library=1&turnover=&hourlyVolPct=&binStep=&exclude=<id>
//   (with setup: { mix, solBelow, volShape }, the rest of that keeper's setup, for "Copy this setup": lib/copysetup.mjs)
//                                          → { genomes: [{ id, name, genome, score, similarity }] } (the keeper's library)
// The board is built from the signed keeper reports in the "swarm" store and cached for 10 minutes in "genomes"/"board".
// Only verified lineages (a registered Morph coin, or a hosted keeper) are ranked, listed in the library or counted as
// copies; any genome can still be read by ?id= (entry.verified says which), so a keeper can seed from it.
import { getStore } from "@netlify/blobs";
import { handle, HttpError, json } from "../lib/dlmm.mjs";
import { listCoins } from "../lib/registry.mjs";
import { buildBoard, countCopies, rankBoard, libraryFor, entryFromReport, validId, traitsFromQuery, loadVerified, isVerifiedLineage, BOARD_CAP, STALE_MS } from "../lib/genomes.mjs";

import { setupFrom } from "../lib/copysetup.mjs";

const CACHE_MS = 10 * 60_000;
const MAX_LIVE = 500; // newest live reports put on the board

/** Read every key, a few at a time (the board is rebuilt at most once per 10 minutes). */
async function readAll(store, keys, batch = 100) {
  const out = [];
  for (let i = 0; i < keys.length; i += batch)
    out.push(...(await Promise.all(keys.slice(i, i + batch).map((k) => store.get(k, { type: "json" }).catch(() => null)))));
  return out.filter(Boolean);
}
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "content-type" };

/** The settings Morph's servers run this keeper wallet with, or null (a downloaded keeper, or unreadable). */
async function hostedSettings(id) {
  try {
    const hs = getStore({ name: "hosted" }), [pool, keeper] = id.split(":");
    const keys = (await hs.list()).blobs.map((b) => b.key).filter((k) => k.endsWith(`:${pool}`)); // keyed owner:pool
    const recs = await Promise.all(keys.map((k) => hs.get(k, { type: "json" }).catch(() => null)));
    return recs.find((r) => r?.keeper === keeper)?.settings || null;
  } catch { return null; }
}

export async function board(now) {
  const cache = getStore({ name: "genomes" });
  const hit = await cache.get("board", { type: "json" }).catch(() => null);
  if (hit && Array.isArray(hit.entries) && now - Number(hit.at) < CACHE_MS) return hit;
  const swarm = getStore({ name: "swarm" }), daily = getStore({ name: "swarm-daily" });
  const { blobs } = await swarm.list();
  // every report (stale ones still count as copies); the board takes the newest MAX_LIVE live ones, whatever their key order
  const reports = await readAll(swarm, blobs.map((b) => b.key));
  const live = reports.filter((r) => now - Number(r.at) <= STALE_MS).sort((a, b) => Number(b.at) - Number(a.at)).slice(0, MAX_LIVE);
  // daily snapshot keys are enough to know when each lineage was first seen: no need to read them
  const snaps = await daily.list().then((x) => x.blobs.map((b) => b.key)).catch(() => []);
  const mints = new Map();
  for (const c of await listCoins().catch(() => [])) if (c?.pool && c?.owner && c?.mint) mints.set(`${c.pool}:${c.owner}`, c.mint);
  const verified = await loadVerified().catch(() => new Set());
  const entries = rankBoard(buildBoard(live, snaps, now, { mints, verified }));
  const out = { at: now, entries, copies: Object.fromEntries(countCopies(reports, verified)) };
  await cache.setJSON("board", out).catch(() => {});
  return out;
}

const api = handle(async (req) => {
  if (req.method !== "GET") throw new HttpError(405, "GET only");
  const q = new URL(req.url).searchParams, now = Date.now();
  if (q.has("id")) {
    const id = validId(q.get("id"));
    if (!id) throw new HttpError(400, "id must be <pool>:<owner>");
    const b = await board(now);
    const [r, settings] = await Promise.all([getStore({ name: "swarm" }).get(id, { type: "json" }).catch(() => null), hostedSettings(id)]);
    let entry = b.entries.find((e) => e.id === id) || null;
    if (entry) entry = { ...entry, verified: true };
    else {
      // not on the board (its Swarm stopped, it was just published, or it isn't verified): read its report directly so
      // a keeper can still seed from it. Its numbers are only the keeper's own; verified says whether it could rank.
      entry = entryFromReport(r, { now, copies: Number(b.copies?.[id]) || 0 });
      if (entry) entry = { ...entry, onBoard: false, verified: await isVerifiedLineage(entry.pool, entry.owner).catch(() => false) };
    }
    if (!entry) return { __status: 404, none: true };
    return { genome: entry.genome, entry, setup: setupFrom(r, settings) };
  }
  const b = await board(now);
  if (q.get("library")) {
    const exclude = validId(q.get("exclude") || "");
    const lib = libraryFor(b.entries, traitsFromQuery(q), exclude, 30);
    return { genomes: lib.map((e) => ({ id: e.id, name: e.name, genome: e.genome, score: e.score, similarity: e.similarity })), at: b.at };
  }
  return { genomes: b.entries.slice(0, BOARD_CAP), at: b.at };
});

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  let r = await api(req);
  // handle() always answers 200 for a returned object; a missing genome is a 404 with { none: true }
  if (r.status === 200) {
    const body = await r.clone().json().catch(() => null);
    if (body?.__status === 404) r = json({ none: true }, 404);
    else r.headers.set("cache-control", "public, max-age=60");
  }
  for (const [k, v] of Object.entries(CORS)) r.headers.set(k, v);
  return r;
};

export const config = { path: "/api/genomes" };
