// Morph's service worker OFF switch: built as /sw.js when MORPH_SW_OFF=1 (site/build.ts). It has no fetch handler, so
// every request goes straight to the network; it deletes Morph's caches and unregisters itself on every device that
// had the app's service worker. Pages from that build also unregister any service worker instead of registering one.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("morph-")) await caches.delete(k);
    await self.registration.unregister();
  })());
});
