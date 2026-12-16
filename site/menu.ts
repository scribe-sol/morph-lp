// Slide-out menu shared by every page. The header keeps the logo, the page's main button and a Menu button;
// everything else lives in this drawer, grouped so it stays easy to find as the site grows.
const GROUPS: [string, [string, string, string][]][] = [
  ["Use Morph", [
    ["/app", "Start", "Deploy Morph liquidity for a coin"],
    ["/launch", "Launch a coin", "pump.fun, Raydium LaunchLab and more"],
    ["/me", "My positions", "Claim, rebalance, close, PNL card"],
    ["/keeper", "Run it 24/7", "Set up the keeper"],
    ["/run", "Run it here", "The keeper on our server, no download"],
    ["/bond", "Liquidity Bond", "Lock liquidity until a date you choose"],
  ]],
  ["Watch it work", [
    ["/live", "Live dashboard", "The main pool, read from Solana"],
    ["/live#swarm", "The Swarm", "Agents, Jarvis, memory"],
    ["/replay", "Replays", "Every re-morph, rebuilt from chain"],
    ["/coins", "Coins on Morph", "Every coin running Morph"],
    ["/genomes", "Genomes", "Copy a Swarm that works"],
    ["/stats", "Stats and proof", "Totals, weekly, signed reports"],
    ["/metrics", "Metrics", "Morph vs holding 50/50, live and tested"],
  ]],
  ["More", [
    ["/refer", "Refer and earn", "Share a link, earn from LP fees"],
    ["/evm", "EVM chains", "BNB Chain and Robinhood Chain"],
    ["/docs", "Docs", "How everything works"],
  ]],
];

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as any)[c]);

function here(href: string) {
  const [p, h] = href.split("#");
  const path = location.pathname.replace(/\.html$/, "").replace(/\/$/, "") || "/";
  if ((p || "/") !== path) return false;
  return h ? location.hash === `#${h}` : !(p === "/live" && location.hash === "#swarm");
}

function build() {
  if (document.getElementById("morph-drawer")) return;
  const st = document.createElement("style");
  st.textContent = `
.menu-btn{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:999px;padding:0 14px;min-height:40px;font:500 15px Geist,sans-serif;cursor:pointer}
.menu-btn:hover{border-color:var(--acc)}
.menu-btn i{display:block;width:16px;height:2px;background:currentColor;position:relative;border-radius:2px}
.menu-btn i::before,.menu-btn i::after{content:"";position:absolute;left:0;width:16px;height:2px;background:currentColor;border-radius:2px}
.menu-btn i::before{top:-5px}.menu-btn i::after{top:5px}
#morph-scrim{position:fixed;inset:0;background:#0005;opacity:0;pointer-events:none;transition:opacity .2s;z-index:90}
#morph-drawer{position:fixed;top:0;right:0;height:100%;width:min(340px,88vw);background:var(--bg);border-left:1px solid var(--line);z-index:91;transform:translateX(105%);transition:transform .22s ease;display:flex;flex-direction:column;overflow-y:auto;overscroll-behavior:contain}
body.menu-open #morph-scrim{opacity:1;pointer-events:auto}
body.menu-open #morph-drawer{transform:none;box-shadow:-12px 0 40px #0002}
body.menu-open{overflow:hidden}
#morph-drawer .dh{display:flex;align-items:center;justify-content:space-between;padding:16px 18px;border-bottom:1px solid var(--line)}
#morph-drawer .dh img{height:38px;width:auto}
#morph-drawer .dx{border:0;background:none;font-size:30px;line-height:1;cursor:pointer;color:var(--mute);padding:4px 8px}
#morph-drawer h4{margin:18px 18px 6px;font:600 12px Geist,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:var(--mute)}
#morph-drawer a.it{display:block;padding:10px 18px;text-decoration:none;color:var(--ink);border-left:3px solid transparent}
#morph-drawer a.it b{display:block;font:500 16px Geist,sans-serif}
#morph-drawer a.it small{display:block;color:var(--mute);font-size:13px;margin-top:1px}
#morph-drawer a.it:hover{background:var(--card)}
#morph-drawer a.it[aria-current]{border-left-color:var(--acc);background:var(--card)}
#morph-drawer a.it[aria-current] b{color:var(--acc)}
#morph-drawer .df{margin-top:auto;padding:16px 18px;border-top:1px solid var(--line);display:flex;gap:16px;font-size:14px}
@media (prefers-reduced-motion:reduce){#morph-drawer,#morph-scrim{transition:none}}`;
  document.head.append(st);
  const scrim = document.createElement("div"); scrim.id = "morph-scrim";
  const d = document.createElement("aside");
  d.id = "morph-drawer"; d.setAttribute("aria-label", "Menu"); d.setAttribute("aria-hidden", "true"); d.inert = true;
  d.innerHTML = `<div class="dh"><a href="/" aria-label="Morph home"><img src="/logo.png" alt="Morph"></a><button class="dx" aria-label="Close menu">×</button></div>`
    + GROUPS.map(([g, items]) => `<h4>${esc(g)}</h4>` + items.map(([href, name, sub]) => `<a class="it" href="${href}"${here(href) ? ' aria-current="page"' : ""}><b>${esc(name)}</b><small>${esc(sub)}</small></a>`).join("")).join("")
    + `<div class="df"><a href="https://x.com/morphliquidity" target="_blank" rel="noopener">X</a><a href="https://github.com/scribe-sol/morph-lp" target="_blank" rel="noopener">GitHub</a></div>`;
  document.body.append(scrim, d);

  let last: HTMLElement | null = null;
  const open = () => { last = document.activeElement as HTMLElement; document.body.classList.add("menu-open"); d.inert = false; d.setAttribute("aria-hidden", "false"); document.querySelectorAll(".menu-btn").forEach((b) => b.setAttribute("aria-expanded", "true")); (d.querySelector("a.it[aria-current]") as HTMLElement || d.querySelector("a.it") as HTMLElement)?.focus(); };
  const close = () => { document.body.classList.remove("menu-open"); d.inert = true; d.setAttribute("aria-hidden", "true"); document.querySelectorAll(".menu-btn").forEach((b) => b.setAttribute("aria-expanded", "false")); last?.focus?.(); };
  document.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest(".menu-btn")) { document.body.classList.contains("menu-open") ? close() : open(); return; }
    if (t === scrim || t.closest(".dx")) { close(); return; }
    // same-page hash links (e.g. Live → The Swarm) don't reload, so close the drawer and let the page react
    const a = t.closest("#morph-drawer a.it") as HTMLAnchorElement | null;
    if (a) { const u = new URL(a.href); if (u.pathname === location.pathname && u.hash) { close(); setTimeout(() => window.dispatchEvent(new HashChangeEvent("hashchange")), 0); } }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && document.body.classList.contains("menu-open")) close(); });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build); else build();
