// Site navigation shared by every page (built to /menu.js).
// Every page's header has the logo, the page's own button and a .menu-btn. This script:
//  - on wide screens adds the main links to the header and turns .menu-btn into a "More" dropdown;
//  - on phones turns .menu-btn into a hamburger that opens a sheet with the main links, then "More pages".
// Styles live in styles.css (.mnav, #morph-drawer).
// It also registers the service worker, adds "Install app" when the browser offers an install (Phase 9), and runs the
// app alerts poller (site/alerts.ts) on every page, which does nothing unless alerts were turned on at /me#alerts.
import { setupPwa, installMode, promptInstall, INSTALL_EVENT } from "./pwa";
import { startAlerts } from "./alerts";
declare const __PERPS_OPEN__: boolean; // the same for /perps
declare const __EATS_OPEN__: boolean; // and /eats
declare const __PAD_OPEN__: boolean; // site/build.ts: whether our own launchpad is open
setupPwa();
startAlerts();

type Item = [href: string, name: string, sub: string];
const ICONS: Record<string, string> = {
  "/discover": `<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>`,
  "/app": `<path d="M12 3.5c3.5 4.2 6 7.4 6 10.5a6 6 0 0 1-12 0c0-3.1 2.5-6.3 6-10.5z"/><path d="M12 11v6M9 14h6"/>`,
  "/live": `<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>`,
  "/docs": `<path d="M5 4.5h9.5a3 3 0 0 1 3 3V20H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h9.5"/>`,
};
const MAIN: Item[] = [
  ["/discover", "Discover", "Find a coin to add liquidity to"],
  ["/app", "Add liquidity", "Put SOL or the coin to work"],
  ["/live", "Live", "The main pool, right now"],
  ["/docs", "Docs", "How everything works"],
];
const MORE: [string, Item[]][] = [
  ["Your coin", [
    ["/agent", "Morph agent", "Say what you want, it helps you set it up"],
    ["/big", "Big coins", "Bitcoin, Ethereum and more, on a calm setting"],
    ["/one", "One Deposit", "SOL in once, spread over up to three big coins"],
    ["/launch", "Launch a coin", "pump.fun, Raydium LaunchLab and more"],
    ...(__PAD_OPEN__ ? [["/pad", "Morph launchpad", "Coins launched on Morph Liquidity"] as Item] : []),
    ...(__PERPS_OPEN__ ? [["/perps", "Paper perps", "Go long or short with pretend SOL"] as Item] : []),
    ["/me", "My positions", "Claim, rebalance, close, PNL card"],
    ["/rescue", "Rescue", "Find and fix out-of-range liquidity"],
    ["/me#alerts", "App alerts", "Out of range, Guardian pulls, Truth Card"],
    ["/telegram", "Telegram bot", "Pool updates in your coin's group"],
    ["/run", "Run it here", "The keeper on our server, no download"],
    ["/keeper", "Download the keeper", "Run Morph on your own computer"],
    ["/bond", "Liquidity Bond", "Lock liquidity until a date you choose"],
  ]],
  ["Watch it work", [
    ["/live#swarm", "The Swarm", "Agents, Jarvis, memory"],
    ["/replay", "Replays", "Every re-morph, rebuilt from chain"],
    ["/coins", "Coins on Morph", "Every coin running Morph"],
    ["/genomes", "Genomes", "Copy a Swarm that works"],
    ["/hive", "Hive Mind", "What every pool taught the rest"],
    ["/beat", "Beat the Hive", "Your shape against Morph's, free"],
    ["/arena", "Arena", "Keepers ranked, seasons, badges"],
    ["/stats", "Stats and proof", "Totals, weekly, signed reports"],
  ]],
  ["Other", [
    ...(__EATS_OPEN__ ? [["/eats", "MORPH Eats", "Launchpad fees that bought and burned MORPH"] as Item] : []),
    ["/refer", "Refer and earn", "Share a link, earn from LP fees"],
    ["/terminals", "For trading terminals", "Add a Morph LP button to your app"],
    ["/evm", "EVM chains", "BNB Chain and Robinhood Chain"],
  ]],
];

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as any)[c]);
const svg = (inner: string) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const WIDE = matchMedia("(min-width: 1000px)");

function here(href: string) {
  const [p, h] = href.split("#");
  const path = location.pathname.replace(/\.html$/, "").replace(/\/$/, "") || "/";
  if ((p || "/") !== path) return false;
  return h ? location.hash === `#${h}` : !(p === "/live" && location.hash === "#swarm");
}
const cur = (href: string) => (here(href) ? ' aria-current="page"' : "");

function build() {
  if (document.getElementById("morph-drawer")) return;
  const nav = document.querySelector(".top nav") as HTMLElement | null;

  // The header's "Start" button goes to /app; call it what it does.
  nav?.querySelectorAll<HTMLAnchorElement>('a.btn[href="/app"]').forEach((a) => { if (a.textContent?.trim() === "Start") a.textContent = "Add liquidity"; });

  // Main links in the header (wide screens). Skip any the header already shows as a button.
  if (nav && !nav.querySelector(".mnav")) {
    const shown = new Set([...nav.querySelectorAll<HTMLAnchorElement>("a.btn[href]")].map((a) => a.getAttribute("href")));
    const ul = document.createElement("ul");
    ul.className = "mnav";
    ul.setAttribute("aria-label", "Main");
    ul.innerHTML = MAIN.filter(([h]) => !shown.has(h)).map(([h, n]) => `<li><a href="${h}"${cur(h)}>${esc(n)}</a></li>`).join("");
    nav.firstElementChild?.after(ul);
  }

  // The menu button: hamburger + "Menu" on phones, "More" + chevron on wide screens.
  const btns = [...document.querySelectorAll<HTMLButtonElement>(".menu-btn")];
  for (const b of btns) {
    b.innerHTML = `<i class="mb-burger" aria-hidden="true"></i><span class="mb-narrow">Menu</span><span class="mb-wide">More</span>${svg(`<path d="M6 9l6 6 6-6"/>`).replace("<svg", '<svg class="mb-chev"')}`;
    b.setAttribute("aria-haspopup", "true");
  }
  const label = () => btns.forEach((b) => b.setAttribute("aria-label", WIDE.matches ? "More pages" : "Open menu"));
  label();

  const moreHasCurrent = MORE.some(([, items]) => items.some(([h]) => here(h)));
  const scrim = document.createElement("div"); scrim.id = "morph-scrim";
  const d = document.createElement("nav");
  d.id = "morph-drawer"; d.setAttribute("aria-label", "Site menu"); d.inert = true;
  d.innerHTML =
    `<div class="dh"><a href="/" aria-label="Morph home"><img src="/logo-light.png" alt="Morph" width="83" height="38"></a><button class="dx" type="button" aria-label="Close menu">${svg(`<path d="M6 6l12 12M18 6L6 18"/>`)}</button></div>`
    + `<ul class="dmain">` + MAIN.map(([h, n, s]) => `<li><a class="it big" href="${h}"${cur(h)}><span class="ic">${svg(ICONS[h])}</span><span><b>${esc(n)}</b><small>${esc(s)}</small></span></a></li>`).join("") + `</ul>`
    + `<button class="dmore-t" type="button" aria-expanded="${moreHasCurrent}" aria-controls="morph-more">More pages${svg(`<path d="M6 9l6 6 6-6"/>`)}</button>`
    + `<div class="dmore${moreHasCurrent ? " open" : ""}" id="morph-more">` + MORE.map(([g, items]) => `<p class="dg">${esc(g)}</p><ul>` + items.map(([h, n, s]) => `<li><a class="it" href="${h}"${cur(h)}><b>${esc(n)}</b><small>${esc(s)}</small></a></li>`).join("") + `</ul>`).join("") + `</div>`
    + `<div class="dapp" hidden><button class="it" type="button" id="morph-install"><b>Install app</b><small>Morph on your home screen or dock</small></button>`
    + `<p class="dios" id="morph-ios" hidden>On iPhone or iPad: tap Share, then <b>Add to Home Screen</b>.</p></div>`
    + `<div class="df"><a href="https://x.com/morphliquidity" target="_blank" rel="noopener">Morph on X</a><a href="https://github.com/scribe-sol/morph-lp" target="_blank" rel="noopener">Code on GitHub</a></div>`;
  document.body.append(scrim, d);

  // "Install app": shown only when the browser offers an install, or as a Share hint on iPhone and iPad
  const app = d.querySelector(".dapp") as HTMLElement, inst = d.querySelector("#morph-install") as HTMLButtonElement, ios = d.querySelector("#morph-ios") as HTMLElement;
  const showInstall = () => { const m = installMode(); app.hidden = !m; inst.querySelector("small")!.textContent = m === "ios" ? "Add Morph to your Home Screen" : "Morph on your home screen or dock"; if (!m) ios.hidden = true; };
  showInstall();
  window.addEventListener(INSTALL_EVENT, showInstall);
  inst.addEventListener("click", async () => {
    if (installMode() === "ios") { ios.hidden = !ios.hidden; return; }
    await promptInstall(); showInstall();
  });

  const isOpen = () => document.body.classList.contains("menu-open");
  let last: HTMLElement | null = null;
  const place = () => {
    if (!WIDE.matches) { d.style.top = d.style.right = ""; return; }
    const b = btns.find((x) => x.offsetParent) || btns[0];
    if (!b) return;
    const r = b.getBoundingClientRect();
    d.style.top = `${r.bottom + window.scrollY + 8}px`;
    d.style.right = `${Math.max(12, document.documentElement.clientWidth - r.right)}px`;
  };
  const links = () => [...d.querySelectorAll<HTMLElement>("a,button")].filter((el) => el.offsetParent !== null);
  const open = () => {
    last = document.activeElement as HTMLElement;
    place();
    document.body.classList.add("menu-open");
    d.inert = false;
    btns.forEach((b) => b.setAttribute("aria-expanded", "true"));
    const first = (d.querySelector("a.it[aria-current]") as HTMLElement | null);
    (first && first.offsetParent ? first : links().find((el) => el.matches("a.it")))?.focus({ preventScroll: true });
  };
  const close = (restore = true) => {
    if (!isOpen()) return;
    document.body.classList.remove("menu-open");
    d.inert = true;
    btns.forEach((b) => b.setAttribute("aria-expanded", "false"));
    if (restore) last?.focus?.();
  };

  document.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest(".menu-btn")) { isOpen() ? close() : open(); return; }
    if (t === scrim || t.closest(".dx")) { close(); return; }
    const mt = t.closest(".dmore-t");
    if (mt) { const o = mt.getAttribute("aria-expanded") !== "true"; mt.setAttribute("aria-expanded", String(o)); d.querySelector(".dmore")!.classList.toggle("open", o); return; }
    // same-page hash links (e.g. Live -> The Swarm) don't reload, so close the menu and let the page react
    const a = t.closest("#morph-drawer a.it") as HTMLAnchorElement | null;
    if (a) { const u = new URL(a.href); if (u.pathname === location.pathname && u.hash) { close(false); setTimeout(() => window.dispatchEvent(new HashChangeEvent("hashchange")), 0); } return; }
    if (isOpen() && WIDE.matches && !t.closest("#morph-drawer")) close(false);
  });
  document.addEventListener("keydown", (e) => {
    if (!isOpen()) return;
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key === "Tab") {
      const els = links(); if (!els.length) return;
      const f = els[0], l = els[els.length - 1];
      // wide dropdown: tabbing off either end closes it and returns to the More button
      if (WIDE.matches) { if ((e.shiftKey && document.activeElement === f) || (!e.shiftKey && document.activeElement === l)) { e.preventDefault(); close(); } return; }
      // phone sheet: keep focus inside
      if (e.shiftKey && document.activeElement === f) { e.preventDefault(); l.focus(); }
      else if (!e.shiftKey && document.activeElement === l) { e.preventDefault(); f.focus(); }
    }
  });
  // the wide dropdown closes when focus leaves it
  d.addEventListener("focusout", (e) => {
    const to = e.relatedTarget as HTMLElement | null;
    if (WIDE.matches && isOpen() && to && !d.contains(to) && !to.closest(".menu-btn")) close(false);
  });
  WIDE.addEventListener("change", () => { close(false); label(); });
  window.addEventListener("resize", () => { if (isOpen()) place(); });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build); else build();
