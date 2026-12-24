// /agent: the chat. The server (netlify/lib/agent.mjs) answers with text and, at most, buttons that open Morph's own
// pages filled in; nothing here makes or signs a transaction. The chat lives in this tab only (sessionStorage).
import { walletButton } from "./wallet";

const $ = (id: string) => document.getElementById(id) as any;
type Btn = { title: string; text: string; href: string; coin: string | null };
type Msg = { role: "user" | "assistant"; content: string; buttons?: Btn[] };
const KEY = "morph_agent_chat";
let chat: Msg[] = [], wallet = "", busy = false, off = "";
try { const s = JSON.parse(sessionStorage.getItem(KEY) || "[]"); if (Array.isArray(s)) chat = s.filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string"); } catch {}
const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify(chat.slice(-40))); } catch {} };

function el(tag: string, cls: string, text = "") { const e = document.createElement(tag); if (cls) e.className = cls; e.textContent = text; return e; }
/** The reply as text: only **bold** is turned into anything, so nothing in it can become a link or a button. */
function words(box: HTMLElement, text: string) { text.split(/\*\*(.+?)\*\*/g).forEach((p, i) => box.append(i % 2 ? el("b", "", p) : p)); }
function card(b: Btn) {
  // the server only sends Morph's own paths; anything else isn't shown
  if (typeof b?.href !== "string" || !/^\/[a-z]/.test(b.href)) return null;
  const c = el("div", "go"), p = el("p", "", b.text);
  if (b.coin) p.append(document.createElement("br"), "Coin: ", el("code", "", b.coin));
  const a = el("a", "btn primary", b.title) as HTMLAnchorElement; a.href = b.href;
  c.append(p, a); return c;
}
function add(m: Msg) {
  const d = el("div", `m ${m.role === "user" ? "you" : "it"}`);
  if (m.role === "user") d.textContent = m.content; else words(d, m.content);
  $("log").append(d);
  for (const b of Array.isArray(m.buttons) ? m.buttons : []) { const c = card(b); if (c) $("log").append(c); }
  return d;
}
const bottom = () => $("log").lastElementChild?.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
function ui() {
  $("send").disabled = busy || !!off; $("t").disabled = !!off;
  $("try").hidden = chat.length > 0 || !!off; $("try").style.display = $("try").hidden ? "none" : ""; $("new").hidden = !chat.length;
}
function grow() { const t = $("t"); t.style.height = "auto"; t.style.height = `${Math.min(160, t.scrollHeight + 3)}px`; }

async function send(text: string) {
  text = text.trim(); if (!text || busy || off) return;
  document.querySelectorAll("#log .err").forEach((e) => e.remove());
  busy = true; const mine: Msg = { role: "user", content: text }; chat.push(mine);
  const bubble = add(mine), wait = el("div", "m it wait", "Looking into it…"); $("log").append(wait); $("t").value = ""; grow(); ui(); bottom();
  let r: Response | null = null, j: any = null;
  try {
    r = await fetch("/api/agent", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: chat.slice(-16).map(({ role, content }) => ({ role, content })), wallet }) });
    j = await r.json();
  } catch {}
  wait.remove(); busy = false;
  if (chat.includes(mine)) { // not cleared by New chat meanwhile
    if (r?.ok && typeof j?.reply === "string") { const m: Msg = { role: "assistant", content: j.reply, buttons: j.buttons }; chat.push(m); add(m); }
    else {
      chat.splice(chat.indexOf(mine), 1);
      if (j?.drop) bubble.textContent = "[removed]"; else { bubble.remove(); if (!$("t").value) { $("t").value = text; grow(); } }
      $("log").append(el("div", "m err", j?.error || "Couldn't reach the agent. Check your connection and try again."));
      if (j?.resting) off = "resting";
    }
    save();
  }
  ui(); bottom(); if (!off && matchMedia("(pointer: fine)").matches) $("t").focus();
}

$("f").addEventListener("submit", (e: Event) => { e.preventDefault(); send($("t").value); });
$("t").addEventListener("input", grow);
$("t").addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send($("t").value); } });
$("try").addEventListener("click", (e: Event) => { const b = (e.target as HTMLElement).closest("button"); if (b) send(b.textContent || ""); });
$("new").addEventListener("click", () => { chat = []; save(); $("log").textContent = ""; ui(); });
walletButton($("conn"), (c) => { wallet = c?.address || ""; });
chat.forEach(add); ui(); if (chat.length) bottom();
fetch("/api/agent").then((r) => r.json()).then((d) => {
  off = !d?.on ? "The agent isn't switched on yet. Check back soon." : d.resting ? "The agent is resting for today. Everything else on Morph works as usual, and it'll be back tomorrow." : "";
  if (off) $("log").append(el("div", "m err", off));
  ui();
}).catch(() => {});
