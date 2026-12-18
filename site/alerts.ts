// App alerts (Phase 9): the browser side. While Morph is open (a tab or the installed app), checks the watched wallet
// every couple of minutes with the same read-only APIs the pages use, and shows a notification for what changed
// (site/alerts-core.mjs decides what that is). There is no server push in this version: closed means no alerts.
// Only a public wallet address is used. No keys, no signing, nothing is sent anywhere but Morph's own read APIs.
import { diffAlerts, normalizePrefs, poolsFromMine, eventsFromGuardian, hostedFromApi, truthFromReport, isWallet, plain, POLL_MS, POLL_HIDDEN_MS } from "./alerts-core.mjs";

export const PREFS_KEY = "morph_alerts";
const STATE_KEY = "morph_alerts_state";
const LOCK_KEY = "morph_alerts_lock";
export const CHANGED_EVENT = "morph-alerts-changed";
export const CHECKED_EVENT = "morph-alerts-checked";
const MAX_KEEPER_WALLETS = 3, MAX_TRUTH = 6;

const read = (k: string) => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } };
const write = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage off or full */ } };
export const loadPrefs = () => normalizePrefs(read(PREFS_KEY));
export const savePrefs = (p: any) => { write(PREFS_KEY, normalizePrefs(p)); window.dispatchEvent(new Event(CHANGED_EVENT)); };
export const lastSummary = (): any => read(STATE_KEY)?.summary || null;
/** Forget what was seen, so the next check starts fresh (used when the wallet changes or alerts are turned back on). */
export const resetState = () => { try { localStorage.removeItem(STATE_KEY); } catch {} };

export const notifySupport = () => typeof window !== "undefined" && "Notification" in window;
export const permission = (): NotificationPermission | "unsupported" => (notifySupport() ? Notification.permission : "unsupported");

/** Shows one notification, through the service worker when there is one (Android needs that), else directly. */
export async function notify(a: { title: string; body: string; tag: string; url: string }) {
  if (permission() !== "granted") return false;
  const opts: any = { body: a.body, tag: a.tag, icon: "/icon-192.png", badge: "/icon-192.png", data: { url: a.url } };
  try {
    const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
    if (reg?.showNotification) { await reg.showNotification(a.title, opts); return true; }
  } catch { /* fall back below */ }
  // never navigate this tab from a click (it could be in the middle of a wallet approval): focus it, or open the page in a new tab
  try {
    const n = new Notification(a.title, opts);
    n.onclick = () => {
      n.close(); window.focus();
      try { const u = new URL(a.url, location.origin); if (u.origin === location.origin && u.pathname !== location.pathname) window.open(u.href, "_blank", "noopener"); } catch { /* just focus */ }
    };
    return true;
  } catch { return false; }
}

async function getJson(url: string) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 20_000);
  try { const r = await fetch(url, { signal: ctl.signal, cache: "no-store" }); return r.ok ? await r.json() : null; } catch { return null; } finally { clearTimeout(t); }
}

/** Reads everything the alerts look at for this wallet. A part that can't be read comes back null (it then changes nothing). */
async function snapshot(wallet: string, prefs: { range: boolean; guardian: boolean; truth: boolean }) {
  const w = encodeURIComponent(wallet);
  // only what the chosen alerts need: the wallet's own positions always (for the status line), the rest per alert type
  const needHosted = prefs.range || prefs.guardian || prefs.truth;
  const [mineR, guardR, hostR] = await Promise.all([getJson(`/api/mine?owner=${w}`), prefs.guardian ? getJson(`/api/guardian?owner=${w}`) : null, needHosted ? getJson(`/api/hosted?owner=${w}`) : null]);
  const hosted = hostedFromApi(hostR);
  // "Run it here" keepers hold the liquidity in their own keeper wallet, so those wallets' pools are watched too
  const keepers = (hosted || []).filter((h) => h.keeper && ["ready", "running", "withdrawing"].includes(h.status)).slice(0, MAX_KEEPER_WALLETS);
  const kMine = prefs.range ? await Promise.all(keepers.map((h) => getJson(`/api/mine?owner=${encodeURIComponent(h.keeper!)}`))) : keepers.map(() => null);
  const own = poolsFromMine(mineR, wallet);
  const kPools = keepers.map((h, i) => (poolsFromMine(kMine[i], h.keeper!) || []).filter((p) => p.pool === h.pool));
  const pools = own ? [...own, ...kPools.flat()] : null;
  const pairs: Record<string, string> = {}; const coins: Record<string, string> = {};
  for (const r of [mineR, ...kMine]) for (const p of r?.pools || []) { const x = plain(p?.symX), y = plain(p?.symY); if (x && y) pairs[p.pool] = `${x}/${y}`; if (isWallet(p?.coin)) coins[p.pool] = p.coin; }
  // Truth Cards: pools the wallet's own keeper reports for, and each hosted keeper's pool
  const targets = !prefs.truth ? [] : [
    ...(own || []).filter((p) => p.keeper).map((p) => ({ pool: p.pool, owner: wallet })),
    ...keepers.map((h) => ({ pool: h.pool, owner: h.keeper! })),
  ].slice(0, MAX_TRUTH);
  const reports = await Promise.all(targets.map((t) => getJson(`/api/swarm?pool=${encodeURIComponent(t.pool)}&owner=${encodeURIComponent(t.owner)}`)));
  const truth = targets.map((t, i) => {
    const h = reports[i] ? truthFromReport(reports[i]) : null;
    return { key: `${t.owner}:${t.pool}`, pool: t.pool, owner: t.owner === wallet ? "" : t.owner, coin: coins[t.pool] || "", pair: pairs[t.pool] || `${t.pool.slice(0, 4)}…`, pct: h ? h.pct : NaN, vsSol: h?.vsSol ?? null };
  });
  const ok: Record<string, boolean> = { mine: !!own };
  if (prefs.guardian) ok.guardian = !!guardR;
  if (needHosted) ok.hosted = !!hosted;
  return { wallet, pools, guardianEvents: prefs.guardian ? eventsFromGuardian(guardR) : null, hosted: prefs.guardian ? hosted : null, truth: prefs.truth ? truth : null, pairs, ok };
}

/** One check: read, diff, notify, remember. Returns the summary shown in the settings panel. */
export async function checkNow() {
  const prefs = loadPrefs();
  if (!prefs.on || !isWallet(prefs.wallet)) return null;
  const snap = await snapshot(prefs.wallet, prefs);
  const prev = read(STATE_KEY);
  const now = Date.now();
  const { alerts, state } = diffAlerts(prev, snap, prefs, now);
  const out = (snap.pools || []).filter((p: any) => !p.inRange);
  state.lastCheck = now;
  state.summary = { at: now, wallet: prefs.wallet, pools: snap.pools ? snap.pools.length : null, out: out.map((p: any) => p.pair).slice(0, 6),
    errors: Object.entries(snap.ok).filter(([, v]) => !v).map(([k]) => k), sent: alerts.length };
  write(STATE_KEY, state);
  for (const a of alerts) await notify(a);
  window.dispatchEvent(new Event(CHECKED_EVENT));
  return state.summary;
}

// ---- the poller (started once per page, from menu.ts) ----
// Several open tabs share one schedule: the last check time and a short lock live in localStorage, so only one tab
// checks at a time and the others skip. The notification tag also stops the same alert from showing twice.
const me = Math.random().toString(36).slice(2);
let busy = false;
async function tick(force = false) {
  if (busy) return;
  const prefs = loadPrefs();
  if (!prefs.on || !isWallet(prefs.wallet) || permission() !== "granted") return;
  const now = Date.now();
  const st = read(STATE_KEY);
  const every = typeof document !== "undefined" && document.hidden ? POLL_HIDDEN_MS : POLL_MS;
  if (!force && st?.wallet === prefs.wallet && now - (Number(st?.lastCheck) || 0) < every) return;
  const lock = read(LOCK_KEY);
  if (lock && lock.id !== me && now - Number(lock.at) < 60_000) return;
  write(LOCK_KEY, { id: me, at: now });
  busy = true;
  try { await checkNow(); } finally { busy = false; if (read(LOCK_KEY)?.id === me) { try { localStorage.removeItem(LOCK_KEY); } catch {} } }
}
let started = false;
export function startAlerts() {
  if (started || typeof window === "undefined") return;
  started = true;
  setInterval(() => void tick(), 30_000);
  window.addEventListener(CHANGED_EVENT, () => void tick(true));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void tick(); });
  setTimeout(() => void tick(), 4_000); // after the page has settled
}
