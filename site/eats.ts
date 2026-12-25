// /eats: every time Morph's launchpad fees bought and burned MORPH. All numbers come from /api/eats, which reads them from chain.
import { feedBox } from "./eats-owner";
declare const __EATS_KEY__: string; // site/build.ts: the owner's private copy of this page, or ""
const $ = (id: string) => document.getElementById(id)! as any, esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const num = (v: number, d: number) => v.toLocaleString("en-US", { maximumFractionDigits: d }), small = (v: number) => (v > 0 && v < 0.0001 ? "under 0.0001" : num(v, 4));
async function load() {
  try {
    const r = await fetch(`/api/eats${__EATS_KEY__ ? `?t=${__EATS_KEY__}` : ""}`), d = await r.json().catch(() => null); if (!r.ok || !d) throw new Error(d?.error || "Couldn't read Solana just now.");
    $("eaten").textContent = `${num(d.eatenSol, 4)} SOL`; $("burned").textContent = `${num(d.burned, 0)} MORPH`; $("pct").textContent = `${small(d.burnedPct)}%`; $("waiting").textContent = `${num(d.waitingSol, 4)} SOL`;
    $("cut").textContent = `${d.cutPct}%`; $("fees").textContent = `${num(d.feesSol, 4)} SOL`;
    $("note").textContent = d.stale ? "Newer fees are still being read from Solana. These numbers can be a little behind." : "";
    $("list").innerHTML = d.eats.length ? d.eats.map((x: any) => `<a class="eat" href="https://solscan.io/tx/${esc(x.sig)}" target="_blank" rel="noopener"><span>${esc(new Date(x.at).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }))}</span><b>${num(x.sol, 4)} SOL in</b><b>${num(x.burned, 0)} MORPH burned</b><span class="go">Solscan</span></a>`).join("") + (d.count > d.eats.length ? `<p class="small mute">The newest ${d.eats.length} of ${d.count}.</p>` : "") : `<p class="mute">Nothing eaten yet.</p>`;
  } catch (e: any) { $("note").textContent = `${e.message} Trying again…`; }
}
load(); setInterval(() => { if (!document.hidden) load(); }, 60_000);
if (__EATS_KEY__) { const box = document.createElement("div"); box.className = "card"; box.id = "owner"; box.innerHTML = "<h3>For Morph's owner</h3>"; document.querySelector("main")!.append(box); feedBox(box, __EATS_KEY__, 0, load); }
