// The "App alerts" settings on /me (#alerts): pick a wallet to watch, choose which alerts, turn them on, send a test.
// The checking itself runs from menu.js on every page (site/alerts.ts); this only edits the settings it reads.
import { loadPrefs, savePrefs, resetState, lastSummary, notify, permission, notifySupport, CHECKED_EVENT } from "./alerts";
import { isWallet, TRUTH_STEPS, POLL_MS, POLL_HIDDEN_MS } from "./alerts-core.mjs";
import { isIos, isStandalone } from "./pwa";

const esc = (s: any) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as any)[c]);
const short = (a: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "");
const ago = (t: number) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };

export function mountAlertsPanel(root: HTMLElement, pageWallet: () => string) {
  root.innerHTML = `<summary><b>App alerts</b><span class="al-pill" id="al-pill">Off</span><span class="mute small al-sum">Out of range, Guardian pulls, Truth Card moves</span></summary>
  <div class="al-body">
    <div class="notice notice-info">Alerts only work while Morph is open, in a browser tab or as the installed app. There is no server push yet, so if you close it, the alerts stop. Morph checks about every ${Math.round(POLL_MS / 60000)} minutes (every ${Math.round(POLL_HIDDEN_MS / 60000)} in the background). On phones, it only checks while Morph is on screen.</div>
    <label class="al-lbl" for="al-wallet">Wallet to watch (public address only)</label>
    <div class="linkrow"><input id="al-wallet" placeholder="Solana wallet address" autocomplete="off" spellcheck="false"><button class="btn" id="al-use" type="button">Use this page's wallet</button></div>
    <fieldset class="al-set"><legend>Tell me when</legend>
      <label><input type="checkbox" id="al-range"><span>A position goes out of range</span></label>
      <label><input type="checkbox" id="al-guard"><span>Morph Guardian pulls liquidity, or a hosted keeper withdraws</span></label>
      <label><input type="checkbox" id="al-truth"><span>A Truth Card's result vs holding moves a lot</span></label>
      <div class="al-pts"><label for="al-pts">How much counts as a lot</label>
        <select id="al-pts">${TRUTH_STEPS.map((n) => `<option value="${n}">${n} percentage point${n === 1 ? "" : "s"} or more</option>`).join("")}</select></div>
    </fieldset>
    <div class="al-act"><button class="btn primary" id="al-on" type="button">Turn on alerts</button><button class="btn" id="al-test" type="button">Send a test alert</button><button class="btn" id="al-off" type="button" hidden>Turn off</button></div>
    <p class="al-status" id="al-status" role="status"></p>
    <p class="mute small" id="al-ios" hidden>On iPhone and iPad, notifications only work in the installed app: tap Share, then Add to Home Screen, then open Morph from your Home Screen.</p>
    <p class="mute small">Read-only: Morph only uses the public address to read your positions, Guardian events and Truth Cards (Truth Cards come from pools a keeper runs). No keys and no signing. These settings stay in this browser.</p>
  </div>`;
  const $ = (id: string) => root.querySelector(`#${id}`) as any;
  let note = ""; // a one-off message from the last button press

  const form = () => ({ wallet: String($("al-wallet").value || "").trim(), range: $("al-range").checked, guardian: $("al-guard").checked, truth: $("al-truth").checked, truthPts: Number($("al-pts").value) });
  const fill = () => {
    const p = loadPrefs();
    let saved = ""; try { saved = localStorage.getItem("morph_wallet") || ""; } catch {}
    $("al-wallet").value = p.wallet || pageWallet() || saved || "";
    $("al-range").checked = p.range; $("al-guard").checked = p.guardian; $("al-truth").checked = p.truth; $("al-pts").value = String(p.truthPts);
  };
  const render = () => {
    const p = loadPrefs(), perm = permission();
    const on = p.on && perm === "granted";
    $("al-pill").textContent = on ? `On · ${short(p.wallet)}` : p.on ? "Paused" : "Off";
    $("al-pill").classList.toggle("on", on);
    $("al-on").hidden = on; $("al-off").hidden = !p.on;
    $("al-ios").hidden = !(isIos() && !isStandalone());
    const bits: string[] = [];
    if (note) bits.push(note);
    if (perm === "unsupported") bits.push("This browser can't show notifications.");
    else if (perm === "denied") bits.push("Notifications are blocked for this site. Allow them in your browser's site settings, then turn alerts on again.");
    else if (p.on && perm !== "granted") bits.push("Paused: notifications aren't allowed yet. Press Turn on alerts to allow them.");
    if (on) {
      const s = lastSummary();
      if (s && s.wallet === p.wallet) {
        const what = s.pools == null ? "couldn't read the positions" : `${s.pools} pool${s.pools === 1 ? "" : "s"} watched${s.out?.length ? `, out of range now: ${s.out.map(esc).join(", ")}` : ", all in range"}`;
        bits.push(`Watching ${esc(short(p.wallet))}. Last check ${ago(s.at)}: ${what}.${s.errors?.length ? ` Couldn't read ${s.errors.map(esc).join(", ")} this time; it tries again next check.` : ""}`);
      } else bits.push(`Watching ${esc(short(p.wallet))}. The first check runs in a few seconds; it only notes where things stand, then alerts on changes after that.`);
    }
    $("al-status").innerHTML = bits.join(" ");
  };
  const ask = async () => {
    if (!notifySupport()) return "unsupported";
    if (Notification.permission === "default") { try { await Notification.requestPermission(); } catch { /* old Safari takes a callback */ } }
    return Notification.permission;
  };

  $("al-use").addEventListener("click", () => { const w = pageWallet(); if (w) { $("al-wallet").value = w; onChange(); } else { note = "Show or connect a wallet above first, or paste an address."; render(); } });
  $("al-on").addEventListener("click", async () => {
    const f = form();
    note = "";
    if (!isWallet(f.wallet)) { note = "That doesn't look like a Solana wallet address."; render(); return; }
    const perm = await ask();
    if (perm !== "granted") { render(); return; }
    resetState(); // start fresh: the first check only notes where things stand
    savePrefs({ ...f, on: true });
    note = "Alerts are on."; render();
  });
  $("al-off").addEventListener("click", () => { note = "Alerts are off."; savePrefs({ ...loadPrefs(), on: false }); render(); });
  $("al-test").addEventListener("click", async () => {
    note = "";
    const perm = await ask();
    if (perm !== "granted") { render(); return; }
    const ok = await notify({ title: "Morph alerts work", body: "This is a test. Real alerts look like this and open the page they're about.", tag: "morph-test", url: "/me#alerts" });
    note = ok ? "Test alert sent. If you don't see it, check your system's notification settings for this browser." : "The browser didn't show the test alert.";
    render();
  });
  // a settings change while alerts are on takes effect right away (a new wallet starts fresh)
  const onChange = () => {
    const p = loadPrefs(), f = form();
    if (!p.on) return;
    if (!isWallet(f.wallet)) { note = "That doesn't look like a Solana wallet address. Still watching the last one."; render(); return; }
    // a new wallet, or an alert type switched back on, starts from a fresh first look (nothing old is replayed)
    if (f.wallet !== p.wallet || (f.range && !p.range) || (f.guardian && !p.guardian) || (f.truth && !p.truth)) resetState();
    note = ""; savePrefs({ ...f, on: true }); render();
  };
  for (const id of ["al-range", "al-guard", "al-truth", "al-pts", "al-wallet"]) $(id).addEventListener("change", onChange);

  const openIfAsked = () => { if (location.hash === "#alerts") { (root as HTMLDetailsElement).open = true; root.scrollIntoView({ block: "start" }); } };
  window.addEventListener("hashchange", openIfAsked);
  window.addEventListener(CHECKED_EVENT, () => { note = ""; render(); });
  setInterval(render, 30_000);
  fill(); render(); openIfAsked();
}
