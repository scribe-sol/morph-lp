// Kill switch: build with MORPH_SW_OFF=1 and site/build.ts ships site/sw-off.js here instead (unregisters, clears caches).
// Morph's service worker (Phase 9: install Morph as an app). Kept small on purpose:
//  - /api/* and anything that isn't a plain same-origin GET is never touched or cached (always the network).
//  - Pages (HTML) are network-first: the newest page when online, the last copy only when offline.
//  - Images and versioned bundles (?v=, added by site/build.ts) are cache-first; other scripts and styles are
//    network-first. Every deploy changes BUILD below (site/build.ts writes it), which starts a fresh cache.
//  - Downloads and data (/keeper/, /guardian/, /sdk/, /metrics/, /policy/) are left to the network.
//  - Notification clicks focus the page the alert points to if it's open, else open it in a new window.
const BUILD = "__MORPH_BUILD__";
const CACHE = `morph-${BUILD}`;
const PASS_PREFIXES = ["/api/", "/.netlify/", "/keeper/", "/guardian/", "/sdk/", "/metrics/", "/policy/"];
const IMAGE = /\.(png|jpe?g|webp|svg|ico|gif|woff2?)$/i;
const ASSET = /\.(js|css|webmanifest)$/i;

/** What to do with a request: "pass" (don't touch it), "network-first" or "cache-first". */
function routeFor(url, request) {
  const u = typeof url === "string" ? new URL(url) : url;
  if (request.method !== "GET") return "pass";
  if (u.origin !== self.location.origin) return "pass";
  if (PASS_PREFIXES.some((p) => u.pathname.startsWith(p))) return "pass";
  if (u.pathname === "/sw.js") return "pass";
  if (request.mode === "navigate" || /\.html$/i.test(u.pathname) || !/\.[a-z0-9]+$/i.test(u.pathname)) return "network-first";
  if (IMAGE.test(u.pathname)) return "cache-first";
  if (ASSET.test(u.pathname)) return u.searchParams.has("v") ? "cache-first" : "network-first";
  return "pass";
}

// Pages are stored by path alone (no ?query), so /app?ca=… and /app share one offline copy.
const pageKey = (u) => new URL(u.pathname, u.origin).href;
const cacheable = (r) => r && r.ok && r.status === 200 && r.type === "basic";

async function networkFirst(request, url) {
  const cache = await caches.open(CACHE);
  const isPage = request.mode === "navigate" || !/\.(js|css|webmanifest)$/i.test(url.pathname);
  const key = isPage ? pageKey(url) : request;
  try {
    const r = await fetch(request);
    if (cacheable(r)) cache.put(key, r.clone()).catch(() => {});
    return r;
  } catch (e) {
    const hit = await cache.match(key);
    if (hit) return hit;
    if (request.mode === "navigate") return new Response(OFFLINE, { status: 503, headers: { "content-type": "text/html; charset=utf-8" } });
    throw e;
  }
}
async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const r = await fetch(request);
  if (cacheable(r)) cache.put(request, r.clone()).catch(() => {});
  return r;
}

const OFFLINE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline · Morph</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0a0f;color:#f5ede0;font:17px/1.6 system-ui,sans-serif;text-align:center;padding:24px}p{color:#a59dac}</style></head>
<body><div><h1>You're offline</h1><p>Morph needs a connection to read pools and positions. It will load again once you're back online.</p></div></body></html>`;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("morph-") && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  const how = routeFor(url, e.request);
  if (how === "pass") return;
  e.respondWith(how === "cache-first" ? cacheFirst(e.request) : networkFirst(e.request, url));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const raw = e.notification.data && e.notification.data.url;
  // only ever open a page on this site
  let to = "/me";
  try { const u = new URL(raw || "/me", self.location.origin); if (u.origin === self.location.origin) to = u.pathname + u.search + u.hash; } catch { /* keep /me */ }
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const same = all.find((c) => new URL(c.url).pathname === new URL(to, self.location.origin).pathname);
    if (same) { await same.focus(); return; }
    // never navigate a window that's already open (it could be in the middle of a wallet approval): open a new one
    await self.clients.openWindow(to);
  })());
});
