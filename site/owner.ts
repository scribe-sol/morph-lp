// What the owner's private pages share (site/pad-owner.ts, site/eats-owner.ts): one button, one transaction, one approval, and an
// honest word when a confirmation is slow.
import { connectWallet, flow, b64ToBytes, signEachInOrder, relayOne, freshenTx, siteBlockhash, waitConfirmed } from "./wallet";
declare const solanaWeb3: any;
export const $ = (id: string) => document.getElementById(id)! as any;
export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const askAt = (url: string, key: string) => async (b: any) => { const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, t: key }) }), j = await r.json().catch(() => null); if (!r.ok || !j) throw new Error(j?.error || "The server didn't answer. Nothing was sent."); return j; };
export const say = (id: string, html: string, cls = "") => { $(id).innerHTML = html; $(id).className = `small ${cls}`; };
export const why = (e: any) => esc(e?.code === 4001 ? "Cancelled in your wallet. Nothing was sent." : e?.message ?? e);
/** One approval, then done(signature) once it's confirmed. fresh: false keeps the blockhash the server chose. A slow confirmation isn't a failure: it's said with the signature, and can be looked up again. */
export async function approve(c: any, tx: string, id: string, msg: string, done: (sig: string) => Promise<void> | void, fresh = true) {
  const settle = async (wait: () => Promise<any>): Promise<void> => {
    let sig = "";
    try { sig = String(await wait()); } catch (e: any) {
      if (!e?.pending) throw e;
      say(msg, `Still confirming. It was sent and may well have gone through, so don't send it again: <a href="https://solscan.io/tx/${esc(e.sig)}" target="_blank" rel="noopener">${esc(e.sig)}</a><br><button class="btn soft" type="button" data-again style="margin-top:8px">Check again</button>`);
      $(msg).querySelector("[data-again]").addEventListener("click", () => {
        say(msg, "Checking…");
        settle(() => waitConfirmed(e.sig, 20_000)).catch((x) => { say(msg, why(x), "err"); $(id).disabled = false; });
      });
      return;
    }
    await done(sig);
  };
  await settle(() => signEachInOrder({ provider: c.provider, txs: [solanaWeb3.Transaction.from(b64ToBytes(tx))], owner: c.address, ...(fresh ? { freshen: (t: any) => freshenTx(t, siteBlockhash) } : {}), send: relayOne }));
}
/** One button's work: connected, off while it runs, and anything that goes wrong is said under it. */
export const press = (id: string, msg: string, fn: (c: any) => Promise<void>) => $(id).addEventListener("click", flow(async () => {
  const c = await connectWallet(); if (!c) return;
  $(id).disabled = true;
  try { await fn(c); } catch (e) { say(msg, why(e), "err"); $(id).disabled = false; }
}));
