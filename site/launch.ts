import { connectWallet, b64ToBytes, signEachInOrder, relayOne, freshenTx, siteBlockhash } from "./wallet";
// Launch flow (pump.fun or Raydium LaunchLab): metadata + unsigned tx(s) from our server,
// signatures from the new mint key and the user's wallet.
declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id)! as any;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const log = (html: string, cls = "") => { $("log").insertAdjacentHTML("beforeend", `<div class="${cls}">${html}</div>`); };
let wallet: any = null;
let imageData = "";
const venue = (): "pump" | "launchlab" | "stonkfun" => { const v = (document.querySelector('input[name="venue"]:checked') as any)?.value; return v === "launchlab" || v === "stonkfun" ? v : "pump"; };
const VENUE = { pump: { label: "pump.fun", api: "/api/pump-create", page: (m: string) => `https://pump.fun/coin/${m}` }, launchlab: { label: "Raydium LaunchLab", api: "/api/launchlab-create", page: (m: string) => `https://raydium.io/launchpad/token/?mint=${m}` }, stonkfun: { label: "StonkFun", api: "/api/launchlab-create", page: (m: string) => `https://solscan.io/token/${m}` } } as const;

async function connect() {
  const c = await connectWallet();
  if (!c) return null;
  wallet = c.provider;
  $("wallet").textContent = `${c.address.slice(0, 4)}…${c.address.slice(-4)}`;
  return wallet;
}


async function launch(e: Event) {
  e.preventDefault();
  $("log").innerHTML = "";
  const name = $("name").value.trim(), symbol = $("symbol").value.trim();
  if (!name || !symbol) return log("Add a name and a ticker.", "err");
  if (!imageData) return log("Choose an image for the coin.", "err");
  if (!wallet && !(await connect())) return;
  const devBuy = Number($("devbuy").value) || 0;
  const v = VENUE[venue()];
  const ok = confirm(`Launch ${name} ($${symbol.toUpperCase()}) on ${v.label}${devBuy > 0 ? ` with a first buy of ${devBuy} SOL` : ""}? Your wallet will ask you to approve it.`);
  if (!ok) return;
  const btn = $("go"); btn.disabled = true;
  try {
    const mintKp = solanaWeb3.Keypair.generate();
    log("Saving the image and details…");
    const r = await fetch(v.api, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        publicKey: wallet.publicKey.toString(), mint: mintKp.publicKey.toBase58(),
        name, symbol, description: $("desc").value, twitter: $("twitter").value, telegram: $("telegram").value,
        website: $("website").value, image: imageData, devBuySol: devBuy,
        platform: venue() === "stonkfun" ? "stonkfun" : undefined, quote: venue() === "stonkfun" ? $("quote").value : undefined,
      }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "could not build the launch");
    const txs = (j.txs || [j.tx]).map((t: string) => solanaWeb3.VersionedTransaction.deserialize(b64ToBytes(t)));
    log("Waiting for your wallet…");
    if (!txs.length) throw new Error("the server sent no transactions to sign");
    // The wallet signs first (Phantom flags transactions that arrive already signed), then the new coin's key.
    // One approval per transaction, each after the one before has confirmed: a later one (a first buy) spends what the
    // create makes, and signed together the wallet couldn't test-run it ("This dApp could be malicious").
    const owner = wallet.publicKey.toString();
    const sigs = await signEachInOrder({
      provider: wallet, txs, keys: [mintKp], owner,
      freshen: (t: any) => freshenTx(t, siteBlockhash),
      send: (t: any) => { log("Sending…"); return relayOne(t); },
      onStep: (i: number) => { if (txs.length > 1) log(`Approve ${i + 1} of ${txs.length} in your wallet…`); },
    }).catch((e: any) => {
      if (e?.sigs?.length) log(`Your coin was created: <code>${esc(j.mint)}</code> (<a href="${v.page(esc(j.mint))}" target="_blank" rel="noopener">see it on ${v.label}</a>). Don't press Launch again: that would make a second coin.`, "ok");
      throw Object.assign(new Error(e?.sigs?.length ? `${e?.message ?? e} (${e.sigs.length} of ${txs.length} went through)` : String(e?.message ?? e)), { code: e?.code });
    });
    const lastSig = sigs[sigs.length - 1] || "";
    const mint = esc(j.mint);
    log(`Launched. <a href="${v.page(mint)}" target="_blank" rel="noopener">See it on ${v.label}</a> · <a href="https://solscan.io/tx/${esc(lastSig)}" target="_blank" rel="noopener">transaction</a>`, "ok");
    log(`Coin address: <code>${mint}</code>. Once it has some trading history, <a href="/app?pool=${mint}">open it in Morph</a> to evolve a Meteora pool shape for it.`);
  } catch (err: any) {
    log(esc(err?.message ?? err), "err");
  } finally { btn.disabled = false; }
}

{
  $("wallet").addEventListener("click", connect);
  $("f").addEventListener("submit", launch);
  const sync = () => { const v = VENUE[venue()]; $("go").textContent = `Launch on ${v.label}`; $("venuenote").textContent = venue() === "launchlab" ? "Built with Raydium's own SDK. The coin trades on a SOL curve, then graduates into a Raydium pool with creator fees paid in SOL." : venue() === "stonkfun" ? "Launched on StonkFun's platform, which runs on Raydium LaunchLab. The coin trades on a SOL curve and graduates into a Raydium pool. Pairing with tokenized stocks like SPYx is coming next." : "Built through PumpPortal. The coin trades on pump.fun's curve, then moves to PumpSwap."; $("quoterow").hidden = venue() !== "stonkfun"; };
  document.querySelectorAll('input[name="venue"]').forEach((el) => el.addEventListener("change", sync));
  const q = new URLSearchParams(location.search).get("venue"); if (q === "launchlab") ($("v-ll") as any).checked = true; if (q === "stonkfun") ($("v-sf") as any).checked = true;
  sync();
  $("img").addEventListener("change", () => {
    const f: File | undefined = $("img").files[0];
    if (!f) return;
    if (f.size > 4_000_000) { $("imgnote").textContent = "That image is over 4 MB. Choose a smaller one."; imageData = ""; return; }
    const rd = new FileReader();
    rd.onload = () => { imageData = String(rd.result); $("preview").src = imageData; $("imgnote").textContent = f.name; };
    rd.readAsDataURL(f);
  });
}
