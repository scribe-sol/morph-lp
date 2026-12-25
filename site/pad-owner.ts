// The owner's two steps on the private test page (site/build.ts adds this script there and nowhere else): the lookup table,
// and an upgrade of the graduation program. The server builds both and checks the wallet (netlify/functions/morph-owner.mjs).
import { connectWallet, flow, b64ToBytes, signEachInOrder, relayOne, freshenTx, siteBlockhash, waitConfirmed } from "./wallet";
declare const solanaWeb3: any;
declare const __PAD_TEST__: { key: string };
const $ = (id: string) => document.getElementById(id)! as any;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
document.querySelector("main > section")!.insertAdjacentHTML("beforeend", `<div class="card" id="owner" style="margin-top:20px"><h3>For Morph's owner</h3>
  <p class="small mute">Each button makes one transaction, and your wallet asks you once. Nobody else can use them.</p>
  <h4 style="margin:18px 0 4px">1. Make the lookup table</h4>
  <p class="small">Puts a short list of Morph's fixed addresses on Solana and freezes it, so nobody can change it. With it, a launch and its first buy fit in one approval. It costs about 0.004 SOL, once. It moves nothing else.</p>
  <button class="btn" type="button" id="o-table">Make the lookup table</button><p class="small" id="o-tablemsg" role="status" style="overflow-wrap:anywhere"></p><div class="small" id="o-tableinfo" style="overflow-wrap:anywhere"></div>
  <h4 style="margin:22px 0 4px">2. Upgrade the graduation program</h4>
  <p class="small">Replaces the graduation program's code with a new version that is already waiting on Solana in a "buffer". The upgrade itself moves no coins, and locks already made stay as they are. It costs a fraction of a cent, and the SOL held in the buffer comes back to your wallet.</p>
  <label for="o-buffer">Buffer address (leave empty to use the one set on the site)</label><input id="o-buffer" type="text" autocomplete="off" spellcheck="false">
  <div class="btn-row" style="margin-top:12px"><button class="btn" type="button" id="o-check">Check it</button><button class="btn primary" type="button" id="o-upgrade" disabled>Upgrade</button></div>
  <div class="small" id="o-info" style="overflow-wrap:anywhere"></div><p class="small" id="o-upmsg" role="status" style="overflow-wrap:anywhere"></p></div>`);
const say = (id: string, html: string, cls = "") => { $(id).innerHTML = html; $(id).className = `small ${cls}`; };
const why = (e: any) => esc(e?.code === 4001 ? "Cancelled in your wallet. Nothing was sent." : e?.message ?? e);
const ask = async (b: any) => { const r = await fetch("/api/morph-owner", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, t: __PAD_TEST__.key }) }), j = await r.json().catch(() => null); if (!r.ok || !j) throw new Error(j?.error || "The server didn't answer. Nothing was sent."); return j; };
/** One approval, then done() once it's confirmed. A slow confirmation isn't a failure: it's said with the signature, and can be looked up again. */
async function approve(c: any, tx: string, id: string, msg: string, done: () => Promise<void> | void) {
  const settle = async (wait: () => Promise<unknown>): Promise<void> => {
    try { await wait(); } catch (e: any) {
      if (!e?.pending) throw e;
      say(msg, `Still confirming. It was sent and may well have gone through, so don't send it again: <a href="https://solscan.io/tx/${esc(e.sig)}" target="_blank" rel="noopener">${esc(e.sig)}</a><br><button class="btn soft" type="button" data-again style="margin-top:8px">Check again</button>`);
      $(msg).querySelector("[data-again]").addEventListener("click", () => {
        say(msg, "Checking…");
        settle(() => waitConfirmed(e.sig, 20_000)).catch((x) => { say(msg, why(x), "err"); $(id).disabled = false; });
      });
      return;
    }
    await done();
  };
  await settle(() => signEachInOrder({ provider: c.provider, txs: [solanaWeb3.Transaction.from(b64ToBytes(tx))], owner: c.address, freshen: (t: any) => freshenTx(t, siteBlockhash), send: relayOne }));
}
/** One button's work: connected, off while it runs, and anything that goes wrong is said under it. */
const press = (id: string, msg: string, fn: (c: any) => Promise<void>) => $(id).addEventListener("click", flow(async () => {
  const c = await connectWallet(); if (!c) return;
  $(id).disabled = true;
  try { await fn(c); } catch (e) { say(msg, why(e), "err"); $(id).disabled = false; }
}));

press("o-table", "o-tablemsg", async (c) => {
  say("o-tablemsg", "Getting it ready…");
  const j = await ask({ action: "table", publicKey: c.address });
  const where = `The table's address is <code>${esc(j.table)}</code>.`;
  say("o-tablemsg", `It costs about ${j.costSol.toFixed(4)} SOL. ${where} Approve it in your wallet…`);
  await approve(c, j.tx, "o-table", "o-tablemsg", () => showTable(c, j.table, where));
});
/** The new table, read back from Solana: frozen, and holding exactly the addresses it should. */
async function showTable(c: any, table: string, where: string) {
  say("o-tablemsg", `It's made. ${where} Reading it back…`);
  let t: any = null;
  for (let i = 0; i < 5 && !t?.found; i++) { if (i) await new Promise((ok) => setTimeout(ok, 1500)); t = await ask({ action: "readtable", publicKey: c.address, table }).catch(() => null); } // (it's a moment old)
  if (!t?.found) {
    say("o-tablemsg", `It's made, but it couldn't be read back yet. ${where} Don't use it, and don't make another, until this check passes.<br><button class="btn soft" type="button" data-again style="margin-top:8px">Check again</button>`);
    $("o-tablemsg").querySelector("[data-again]").addEventListener("click", () => showTable(c, table, where)); return;
  }
  const mark = (ok: boolean, t: string) => `<div class="${ok ? "ok" : "err"}">${ok ? "✓" : "✗"} ${esc(t)}</div>`, n = t.addresses.length;
  $("o-tableinfo").innerHTML = mark(t.frozen, t.frozen ? "Frozen: nobody can change it" : "Not frozen: it could still be changed") + mark(!t.missing.length, t.missing.length ? `Missing: ${t.missing.join(", ")}` : `Complete: all ${n - t.extra.length} addresses are in it`) + mark(!t.extra.length, t.extra.length ? `Doesn't belong: ${t.extra.join(", ")}` : "Nothing else is in it")
    + `<details class="more"><summary>The ${n} addresses</summary><ol style="padding-left:22px">${t.addresses.map((x: string) => `<li><code>${esc(x)}</code></li>`).join("")}</ol></details>`;
  say("o-tablemsg", t.ok ? `Done, and it checks out. ${where} Send it to Claude: it goes in the site's code as LOOKUP_TABLE.` : `It's made, but it isn't right. ${where} Don't use it. Tell Claude what is marked below.`, t.ok ? "ok" : "err");
}
let good = ""; // the buffer that passed the check, and the only one Upgrade works on
$("o-buffer").addEventListener("input", () => { good = ""; $("o-upgrade").disabled = true; });
press("o-check", "o-upmsg", async (c) => {
  good = ""; $("o-upgrade").disabled = true; say("o-info", ""); say("o-upmsg", "Reading it from Solana…");
  const typed = $("o-buffer").value.trim(), j = await ask({ action: "buffer", publicKey: c.address, buffer: typed });
  const row = (k: string, v: string) => `<div style="margin-top:8px"><span class="mute">${k}</span><br>${esc(v)}</div>`;
  say("o-info", row("Program", j.program) + row("Buffer", j.buffer) + row("Size", `${j.size.toLocaleString("en-US")} bytes`) + row("Who controls the buffer", j.authority || "nobody") + row("Its sha256", j.sha256) + row("Expected sha256", j.expected || "not set") + row("Comes back to you", `about ${j.refundSol.toFixed(3)} SOL`));
  if (typed !== $("o-buffer").value.trim()) say("o-upmsg", "The address changed. Check it again.", "err");
  else if (j.why) say("o-upmsg", `${esc(j.why)} It can't be used.`, "err");
  else { good = j.buffer; $("o-upgrade").disabled = false; say("o-upmsg", "Everything matches. You can upgrade.", "ok"); }
  $("o-check").disabled = false;
});
press("o-upgrade", "o-upmsg", async (c) => {
  say("o-upmsg", "Getting it ready…");
  const j = await ask({ action: "upgrade", publicKey: c.address, buffer: good }); // (the server checks it all again)
  say("o-upmsg", "Approve it in your wallet…");
  await approve(c, j.tx, "o-upgrade", "o-upmsg", () => { good = ""; say("o-upmsg", "Done. The graduation program is upgraded.", "ok"); });
});
