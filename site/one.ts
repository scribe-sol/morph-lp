// /one: One Deposit (netlify/lib/onedeposit.mjs has the rule, functions/onedeposit.mjs the records). The record says where
// this wallet is, so closing the page between two steps loses nothing: Start signs a message, the keeper wallet gets made,
// then one deposit goes to the keeper wallet in the record and nowhere else. "Take everything out" shows whenever there may
// be anything to take out, also when the record can't be read.
import { walletButton, flow, toast, canWalletSend, walletSendOne, walletMoved } from "./wallet";
import { hostedErrorText, isRejection, parseAmount, retryWarning, sendDeposit } from "./hosted-flow.mjs";
import { offer, oneHtml, splitText, todayText, HAS_SOL } from "./one-view.mjs";
import { bs58enc } from "./wallet-core.mjs";
import { oneMessage, SIGN_WINDOW_MS } from "../netlify/lib/onedeposit.mjs";
declare const solanaWeb3: any;

const $ = (id: string) => document.getElementById(id)! as any, esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`), API = "/api/onedeposit";
const SOL = "So11111111111111111111111111111111111111112";
let wallet: { provider: any; address: string } | null = null, info: any = null, mine: any = null, holds: number | null = null, timer = 0;
let doing = ""; // what the page is busy with, in words
let next: { owner: string; sol: number; at: number } | null = null; // Start was pressed here: ask for the deposit once the keeper wallet is there
// A deposit from this browser, for ten minutes: a balance read a few seconds behind, or Morph's next look, may not show it yet.
type Sent = { sol: number; total: number; before: number; at: number };
let sent: (Sent & { keeper: string }) | null = null;
const sentTo = (keeper?: string): Sent | null => { let s: any = sent?.keeper === keeper ? sent : null; if (!s) try { s = JSON.parse(localStorage.getItem(`morph_one_sent:${keeper}`) || "null"); } catch { /* no storage */ } return s && Date.now() - s.at < 600_000 ? s : null; };
const setSent = (keeper: string, s: Sent | null) => { sent = s && { ...s, keeper }; try { if (s) localStorage.setItem(`morph_one_sent:${keeper}`, JSON.stringify(s)); else localStorage.removeItem(`morph_one_sent:${keeper}`); } catch { /* no storage: this page still knows */ } };

const read = async (u: string) => { const r = await fetch(u).catch(() => null), j = await r?.json().catch(() => null); if (!r?.ok || !j) throw new Error(j?.error || "Morph's site didn't answer. Try again in a minute."); return j; };
const solOf = (owner: string): Promise<number | null> => read(`/api/balance?owner=${owner}&mint=${SOL}`).then((j) => (typeof j.sol === "number" ? j.sol : null)).catch(() => null);
// the amount typed at Start, for coming back later (only a prefill: nothing is sent without the wallet)
const amtKey = () => `morph_one_sol:${wallet?.address}`;
const keep = (v: string) => { try { localStorage.setItem(amtKey(), v); } catch { /* no storage: typed again */ } }, kept = () => { try { return localStorage.getItem(amtKey()); } catch { return null; } };

const walletBtn = walletButton($("conn"), (c) => {
  if (c?.address !== wallet?.address) { mine = c ? undefined : null; holds = null; next = null; sent = null; }
  if (c?.address !== wallet?.address) { $("state").textContent = "Loading…"; $("state").hidden = false; $("view").innerHTML = ""; $("form").hidden = $("why").hidden = $("out").hidden = true; }
  wallet = c; if (c) { const v = kept(); if (v) $("amt").value = v; }
  refresh();
});

let offered: ReturnType<typeof offer>;
function draw() {
  const one = mine?.one, s = one?.keeper ? sentTo(one.keeper) : null, o = (offered = offer({ info, mine, holds: s && one.status === "ready" ? Math.max(holds ?? 0, s.total) : holds })), waiting = s && one.status === "running" && !(Number(one.view?.putIn) > s.before);
  $("state").textContent = doing || (waiting ? `Your ${s!.sol} SOL arrived. It counts below within a few minutes.` : o.text); $("state").hidden = !$("state").textContent;
  $("view").innerHTML = oneHtml(one);
  $("form").hidden = !o.form; $("go").disabled = !!o.off || !!doing; $("amt").disabled = !!doing;
  $("amt-l").textContent = o.form === "more" ? `Add more SOL (${o.lo} to ${o.hi})` : `How much SOL (${o.lo} to ${o.hi})`;
  $("go").textContent = o.form === "deposit" ? "Put in SOL" : o.form === "more" ? "Add SOL" : !wallet && !o.off ? "Connect wallet" : "Start";
  $("why").textContent = o.form ? o.off || (wallet && o.form !== "start" ? "It goes to your own keeper wallet. Your wallet asks you once." : "") : ""; $("why").hidden = !$("why").textContent;
  $("out").hidden = !o.out; $("out").textContent = o.out || ""; $("out").disabled = !!doing;
  split();
  $("today").textContent = o.form === "start" || o.form === "deposit" ? todayText(info) : "";
}
/** The line under the amount, as it's typed: how much of it works. */
const split = () => { const { value, error } = parseAmount($("amt").value, { maxDecimals: 9 }), one = mine?.one, t = offered && !error ? splitText(offered, value, { used: one?.status === "ready" ? holds ?? 0 : 0, view: one?.view }) : ""; $("split").textContent = t; $("split").hidden = !t; };
/** Reads where things are, and goes on with a Start pressed here once the keeper wallet is there. */
async function refresh() {
  clearTimeout(timer);
  const me = wallet?.address, [i, m] = await Promise.all([read(API).catch(() => null), me ? read(`${API}?owner=${me}`).catch(() => undefined) : null]);
  if (wallet?.address !== me) return; // the wallet switched accounts meanwhile: its own refresh shows it
  if (i) info = i; if (m !== undefined) mine = m; // (a missed read keeps what was last read)
  const one = m?.one; holds = one?.keeper && ["ready", "withdrawn"].includes(one.status) ? await solOf(one.keeper) : null;
  if (wallet?.address !== me) return;
  draw();
  if (next && (next.owner !== me || Date.now() - next.at > SIGN_WINDOW_MS || ["failed", "withdrawing", "withdrawn"].includes(one?.status))) next = null;
  // only into an empty wallet: anything else waits for a press, with a warning
  if (next && !doing && one?.status === "ready" && one.keeper && !offered.off) { const { sol } = next; next = null; if (holds !== null && holds <= HAS_SOL && !sentTo(one.keeper)) deposit(sol); }
  clearTimeout(timer); timer = window.setTimeout(refresh, !me ? 60_000 : m === undefined || one?.status === "creating" ? 5000 : 30_000);
}
/** One thing at a time: what's said while it runs, what went wrong after. */
const run = (what: string, fn: () => Promise<void>) => flow(async () => {
  if (doing) return; doing = what; draw();
  try { await fn(); } catch (e: any) { toast(`${esc(e?.deposit ? hostedErrorText(e) : isRejection(e) ? "Cancelled in your wallet. Nothing changed." : e?.message ?? e)}${e?.sig ? ` <a href="https://solscan.io/tx/${esc(e.sig)}" target="_blank" rel="noopener">View</a>` : ""}`, "err"); }
  finally { doing = ""; draw(); refresh(); }
})();
/** The owner's wallet signs a request (a message: free, moves nothing) and it goes to the site. */
async function ask(action: "start" | "withdraw", pools?: any[]) {
  const { provider, address: owner } = wallet!, at = Math.max(Date.now(), (mine?.one?.lastAt || 0) + 1); // (newer than the last one, also when that came from a device whose clock runs ahead)
  if (walletMoved(provider, owner)) throw new Error("Your wallet is on another account than the one shown at the top. Nothing was sent.");
  if (!provider.signMessage) throw new Error("This wallet can't sign messages. Open this page with Phantom or Solflare.");
  const s = await provider.signMessage(new TextEncoder().encode(oneMessage(action, { owner, at, pools } as any)), "utf8"), sig = bs58enc(Uint8Array.from(s?.signature ?? s));
  if (mine?.one?.keeper) setSent(mine.one.keeper, null);
  const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, owner, at, sig, ...(pools ? { pools } : {}) }) }).catch(() => null), j = await r?.json().catch(() => null);
  if (!r?.ok || !j) throw new Error(j?.error || "The answer from Morph's site got lost, so it may or may not have gone through. No SOL was sent. This page looks again now.");
  mine = { ...mine, one: j.one };
}
const amount = () => { const { value, error } = parseAmount($("amt").value, { maxDecimals: 9 }), { lo, hi } = offered; if (error || value < lo || value > hi) { toast(esc(error || `Set ${lo} to ${hi} SOL.`), "err"); return 0; } return value; };
const short = async (sol: number) => { const has = await solOf(wallet!.address); if (has !== null && has < sol + 0.001) throw new Error(`Your wallet has ${Math.floor(has * 1e4) / 1e4} SOL. That's not enough for ${sol} SOL and the network fee.`); };

const start = (sol: number) => run("Sign the message in your wallet. It's free and moves nothing.", async () => {
  await short(sol);
  info = await read(API); if (!info.pools.length) throw new Error("The coins are being worked out. Nothing was sent. Look again in a few minutes.");
  keep(String(sol)); await ask("start", info.pools);
  next = { owner: wallet!.address, sol, at: Date.now() };
});
/** SOL from the owner to the keeper wallet in their record, read again right before; sendDeposit checks the transaction is exactly that. */
const deposit = (sol: number) => run("Approve the deposit in your wallet.", async () => {
  const owner = wallet!.address, m = await read(`${API}?owner=${owner}`), one = m.one; mine = m;
  if (!one?.keeper || !["ready", "running"].includes(one.status)) throw new Error("Your keeper wallet isn't ready for SOL. Nothing was sent.");
  await short(sol);
  const s = sentTo(one.keeper), read1 = await solOf(one.keeper), has = s && one.status === "ready" ? Math.max(read1 ?? 0, s.total) : read1, before = Number(one.view?.putIn) || 0;
  const warn = one.status === "ready" ? retryWarning(one.keeper, { state: has === null ? "unknown" : has > HAS_SOL ? "wallet" : "empty", sol: has, token: 0, positions: 0 } as any)
    : s && before <= s.before ? `Your last ${s.sol} SOL isn't counted yet. This sends ${sol} SOL more on top.` : retryWarning(one.keeper, { state: "empty", sol: 0, token: 0, positions: 0 } as any);
  if (warn && !confirm(`${warn}\n\nSend ${sol} SOL now?`)) return;
  const sig = await sendDeposit({ provider: wallet!.provider, owner, pool: "", sol, Transaction: solanaWeb3.Transaction, canWalletSend, walletSendOne, expect: { keeper: one.keeper, exact: true },
    fetchFn: ((u: string, init: any) => fetch(u.startsWith("/api/hosted?deposit=") ? `${API}?owner=${owner}&deposit=${new URLSearchParams(u.split("?")[1]).get("sol")}` : u, init)) as any });
  setSent(one.keeper, { sol, total: (has ?? 0) + sol, before, at: Date.now() });
  toast(`Your SOL is in. <a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">View</a>`);
});

$("go").addEventListener("click", async () => {
  if (doing) return;
  if (!wallet) { await walletBtn.connect(); return; }
  const sol = amount(); if (!sol || offered.off) return;
  if (offered.form === "start") await start(sol); else if (offered.form) await deposit(sol);
});
$("amt").addEventListener("input", split);
$("out").addEventListener("click", async () => {
  if (doing || !wallet || !confirm("Stop and take everything out?\n\nYou get your SOL back, plus any coins the walls are holding. Your wallet signs a message (free).")) return;
  next = null;
  await run("Sign the message in your wallet. It's free.", async () => { await ask("withdraw"); toast("On its way. Everything comes back to your wallet in a few minutes."); });
});
refresh();
