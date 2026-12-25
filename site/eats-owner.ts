// "Feed MORPH", for the owner only: on the private launch page's owner box, and on his private copy of /eats (site/build.ts).
// The numbers and the transaction come from netlify/functions/eats.mjs, which checks the wallet and the budget again.
import { $, approve, askAt, esc, press, say } from "./owner";
const num = (v: number, d = 6) => v.toLocaleString("en-US", { maximumFractionDigits: d });
export function feedBox(at: HTMLElement, key: string, n = 0, fed: () => void = () => {}) {
  const ask = askAt("/api/eats", key);
  at.insertAdjacentHTML("beforeend", `<h4 style="margin:22px 0 4px">${n ? `${n}. ` : ""}Feed MORPH</h4>
  <p class="small">Buys MORPH in the main pool with a cut of Morph's launchpad fees and burns it, in one transaction: both happen, or neither. It never spends more than the cut that is left. It uses the wrapped SOL the fees came in; if some of that was turned back into ordinary SOL, it wraps exactly the missing part, and shows you how much first. Connect the treasury wallet.</p>
  <label for="e-sol">SOL to spend (leave empty for all that's waiting)</label><input id="e-sol" type="number" min="0" step="any" inputmode="decimal" autocomplete="off">
  <div class="btn-row" style="margin-top:12px"><button class="btn" type="button" id="e-look">Look at the numbers</button><button class="btn primary" type="button" id="e-feed" disabled>Feed MORPH</button></div>
  <div class="small" id="e-info" style="overflow-wrap:anywhere"></div><p class="small" id="e-msg" role="status" style="overflow-wrap:anywhere"></p>`);
  let plan: any = null; // the one on screen, and the only one Feed MORPH works on
  const off = () => { plan = null; $("e-feed").disabled = true; };
  $("e-sol").addEventListener("input", off);
  press("e-look", "e-msg", async (c) => {
    off(); say("e-info", ""); say("e-msg", "Reading the fees and the pool from Solana…");
    const typed = $("e-sol").value.trim(), lamports = typed === "" ? undefined : String(Math.floor(Number(typed) * 1e9 + 1e-3));
    let j: any;
    for (let i = 0; i < 200; i++) { j = await ask({ action: "quote", publicKey: c.address, lamports }); if (!j.reading) break; say("e-msg", `Reading the wallet's history from Solana: ${num(j.read)} transactions so far. This can take a while the first time…`); }
    if (j.reading) throw new Error("There is more history to read. What was read is kept: press Look at the numbers again.");
    const row = (k: string, v: string) => `<div class="line" style="display:flex;justify-content:space-between;gap:12px;margin-top:6px"><span class="mute">${k}</span><b style="text-align:right">${esc(v)}</b></div>`;
    say("e-info", row("Launchpad fees so far", `${num(j.feesSol)} SOL`) + row("The cut for MORPH", `${j.cutPct}%`) + row("Not spent yet", `${num(j.leftSol)} SOL`) + (j.quote ? row("This buy spends", `${num(j.quote.inSol)} SOL`) + row("From the wrapped fees", `${num(j.wrappedSol)} SOL`) + row("From your ordinary SOL", `${num(j.ownSol)} SOL`) + (j.rentSol > 0 ? row("Rent for a new token account, also ordinary SOL", `about ${num(j.rentSol)} SOL`) : "") + row("Expected", `${num(j.quote.outCoin, 0)} MORPH`) + row("Burned for sure", `${num(j.burn, 0)} MORPH`) + row("Moves the price", `${j.quote.priceImpactPct}%`) : ""));
    if (typed !== $("e-sol").value.trim()) say("e-msg", "The amount changed. Look at the numbers again.", "err");
    else if (!j.quote) say("e-msg", esc(j.why));
    else { plan = j; $("e-feed").disabled = false; say("e-msg", "It usually buys up to about 1% more than it burns. The extra stays in this wallet."); }
    $("e-look").disabled = false;
  });
  press("e-feed", "e-msg", async (c) => {
    const p = plan; if (!p) throw new Error("Look at the numbers first."); off();
    say("e-msg", "Building it and testing it…");
    const j = await ask({ action: "build", publicKey: c.address, lamports: p.lamports, minOutCoin: p.quote.minOutCoin, wrapLamports: p.wrapLamports });
    say("e-msg", `Approve it in your wallet within a minute: ${esc(num(j.quote.inSol))} SOL for MORPH (${esc(num(j.wrappedSol))} from the wrapped fees, ${esc(num(j.ownSol))} from your ordinary SOL${j.rentSol > 0 ? `, and about ${esc(num(j.rentSol))} SOL rent for a new account` : ""}), ${esc(num(j.burn, 0))} MORPH burned…`);
    await approve(c, j.tx, "e-look", "e-msg", async (sig) => {
      const link = `<a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">transaction</a>`;
      say("e-msg", `It went through (${link}). Recording it…`);
      let r: any = null; // (it's a moment old)
      for (let i = 0; i < 6 && !r; i++) { if (i) await new Promise((ok) => setTimeout(ok, 2500)); r = await ask({ action: "record", publicKey: c.address, sig }).catch(() => null); }
      say("e-msg", r ? `Fed. It's on the page: ${link}.` : `It went through (${link}), but it isn't recorded yet. The next look at the numbers finds it by itself.`, r ? "ok" : "err"); fed();
    }, false); // (the server's own blockhash: that is how it knows when this buy can't happen any more)
  });
}
