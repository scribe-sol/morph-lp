// Install Morph as an app (Phase 9): registers the service worker (site/sw.js) and keeps track of whether the browser
// offers an install. Used by menu.ts, which shows an "Install app" entry only when an install is possible
// (the browser fired beforeinstallprompt), or a Share → Add to Home Screen hint on iPhone and iPad.

// set by site/build.ts (esbuild define): true when built with MORPH_SW_OFF=1, the service worker kill switch
declare const __SW_OFF__: boolean;
let deferred: any = null;
let installed = false;
export const INSTALL_EVENT = "morph-install-changed";
const changed = () => window.dispatchEvent(new Event(INSTALL_EVENT));

export const isStandalone = () =>
  (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches) || (navigator as any).standalone === true;
/** iPhone / iPad Safari, which has no install prompt: the user adds Morph from the Share menu. */
export const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** "prompt": the browser can install it now; "ios": show the Share → Add to Home Screen hint; "": nothing to show. */
export function installMode(): "prompt" | "ios" | "" {
  if (installed || isStandalone()) return "";
  if (deferred) return "prompt";
  return isIos() ? "ios" : "";
}
export async function promptInstall() {
  const d = deferred; if (!d) return false;
  deferred = null;
  try { d.prompt(); const c = await d.userChoice; installed = c?.outcome === "accepted"; } catch { /* dismissed */ }
  changed();
  return installed;
}

export function setupPwa() {
  if (typeof window === "undefined") return;
  window.addEventListener("beforeinstallprompt", (e: Event) => { e.preventDefault(); deferred = e; changed(); });
  window.addEventListener("appinstalled", () => { installed = true; deferred = null; changed(); });
  const local = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  if ("serviceWorker" in navigator && __SW_OFF__) {
    // kill switch: take every service worker for this site off (sw-off.js also unregisters itself when it updates)
    navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister())).catch(() => {});
    return;
  }
  if ("serviceWorker" in navigator && (location.protocol === "https:" || local)) {
    const reg = () => navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => { /* the site works without it */ });
    if (document.readyState === "complete") reg(); else window.addEventListener("load", reg, { once: true });
  }
}
