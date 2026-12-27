// Scheduled (every 10 minutes; no URL): judges the Beat the Hive matches whose 24 hours are over. The only writer of the board.
import { loadData } from "./see-it.mjs";
import { beatStore, openIds } from "./beat.mjs";
import { addResult, judge } from "../lib/beat.mjs";
import { dayKey } from "../lib/agent.mjs";

export async function tick({ store = beatStore(), load = loadData, now = Date.now(), budgetMs = 18_000 } = {}) {
  const t0 = Date.now();
  const ids = await openIds(store), ends = await Promise.all(ids.map(async (id) => ({ id, ...(await store.get(`open/${id}`, { type: "json" })) })));
  const due = ends.filter((x) => now / 1000 >= x.end + 300 && !(now - (x.tried || 0) < 30 * 60e3)).sort((a, b) => (a.tried || 0) - (b.tried || 0) || a.end - b.end);
  let done = 0;
  for (const x of due) {
    if (Date.now() - t0 > budgetMs) break; // the rest next time (matches on one coin share one reading, see-it.mjs keeps it)
    await store.setJSON(`open/${x.id}`, { end: x.end, tried: now }); // its turn is used up before anything can hang
    const m = await store.get(`m/${x.id}`, { type: "json" }); if (!m) { await store.delete(`open/${x.id}`); continue; }
    const data = m.result || m.void ? null : await load({ coin: m.coin, pool: m.poolId, days: Math.min(7, Math.ceil((now / 1000 - m.start) / 86400) + 1) }).catch(() => null);
    const f = m.result || m.void ? m : judge(m, data, now); if (!f) continue;
    await store.setJSON(`m/${x.id}`, f); // kept first: if the next step fails, the next run counts it from here
    await store.setJSON("board", addResult(await store.get("board", { type: "json" }), f));
    await store.delete(`open/${x.id}`); done++;
  }
  const old = dayKey(now - 2 * 864e5); // visitors' daily hashes go after two days
  for (const b of (await store.list({ prefix: "day:" })).blobs) if (b.key < old) await store.delete(b.key);
  return { due: due.length, done };
}
export default async () => { try { console.log("beat:", JSON.stringify(await tick())); } catch (e) { console.log("beat:", String(e?.message ?? e).slice(0, 200)); } };

export const config = { schedule: "*/10 * * * *" };
