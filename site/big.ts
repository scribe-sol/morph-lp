// /big: big coins on the calm setting. Everything shown comes from /api/bigcoins (netlify/lib/bigcoins.mjs).
const $ = (id: string) => document.getElementById(id)! as any, esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (v: number) => (v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${Math.round(v / 1e3)}K`), CALL: Record<string, string> = { ahead: "Ahead of holding SOL", level: "About level", behind: "Behind holding SOL" };
const card = (c: any) => {
  const head = `<h2>${esc(c.name)} <small>${esc(c.symbol)}${c.by ? ` · issued via ${esc(c.by)}` : ""}</small></h2>`;
  if (!c.pool) return `<div class="card">${head}<p class="small mute" style="margin:0">${c.pool === null ? "No pool fits the calm wall right now." : "Being worked out. Look again later."}</p></div>`;
  const q = `coin=${esc(c.mint)}&mint=${esc(c.mint)}&pool=${esc(c.pool)}&calm=${Number(c.bins)}&mix=sol&wall=1`;
  return `<div class="card">${head}<dl><dt>A normal day moves</dt><dd>${esc(c.swingPct)}%</dd><dt>Wall</dt><dd>${esc(c.deepPct)}% deep</dd><dt>In the pool</dt><dd>${usd(Number(c.tvlUsd))}</dd><dt>Traded in 24 hours</dt><dd>${usd(Number(c.volUsd))}</dd><dt>Last ${esc(Math.round((c.replay?.days ?? 21) / 7))} weeks</dt><dd>${esc(CALL[c.replay?.call] ?? "Too little data")}</dd></dl>
    <a class="btn primary" href="/run?${q}">Start with SOL</a></div>`;
};
(async () => {
  try {
    const r = await fetch("/api/bigcoins"), j = await r.json(); if (!r.ok) throw new Error(j.error);
    $("list").innerHTML = [...j.coins].sort((a: any, b: any) => Number(!!b.pool) - Number(!!a.pool)).map(card).join(""); $("note").textContent = "";
  } catch { $("note").textContent = "Couldn't load the coins. Try again in a minute."; }
})();
