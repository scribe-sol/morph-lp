// /hive: what the Hive has learned. All numbers come from /api/hive.
const $ = (id: string) => document.getElementById(id)! as any, num = (v: number) => v.toLocaleString("en-US");
const ago = (t: number) => { const m = Math.max(0, Math.round((Date.now() - t) / 60_000)); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
async function load() {
  try {
    const r = await fetch("/api/hive"), d = await r.json().catch(() => null); if (!r.ok || !d?.scores) throw new Error(d?.error || "Couldn't reach the Hive just now.");
    $("coins").textContent = num(d.coins); $("pools").textContent = num(d.pools); $("days").textContent = num(d.days); $("at").textContent = d.at ? ago(d.at) : "–"; $("note").textContent = "";
    const top = Math.max(0.01, ...d.scores.map((s: number) => Math.abs(s)));
    $("bars").innerHTML = d.scores.map((s: number, i: number) => { const w = Math.min(48, (48 * Math.abs(s)) / top); return `<span>${Number(d.mults[i])}× a day's swing</span><div class="t" role="img" aria-label="${s >= 0 ? "better" : "worse"} than average"><i class="${s >= 0 ? "up" : ""}" style="${s >= 0 ? "left:50%" : "right:50%"};width:${w}%"></i></div>`; }).join("");
  } catch (e: any) { $("note").textContent = `${e.message} Trying again…`; }
}
load(); setInterval(() => { if (!document.hidden) load(); }, 60_000);
