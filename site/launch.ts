// pump.fun launch flow: metadata + unsigned tx from our server, signatures from the mint key and the user's wallet.
declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id)! as any;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const log = (html: string, cls = "") => { $("log").insertAdjacentHTML("beforeend", `<div class="${cls}">${html}</div>`); };
let wallet: any = null;
let imageData = "";

function provider() {
  const w = window as any;
  return w.phantom?.solana ?? w.solflare ?? w.backpack ?? w.solana ?? null;
}

async function connect() {
  const p = provider();
  if (!p) {
    const here = encodeURIComponent(location.href), ref = encodeURIComponent(location.origin);
    log(`No Solana wallet found. On desktop, install Phantom or Solflare. On a phone, <a href="https://phantom.app/ul/browse/${here}?ref=${ref}">open this page inside Phantom</a>.`, "err");
    return null;
  }
  try {
    const r = await p.connect();
    wallet = p;
    const pk = (r?.publicKey ?? p.publicKey).toString();
    $("wallet").textContent = `${pk.slice(0, 4)}…${pk.slice(-4)}`;
    return p;
  } catch { return null; }
}

const bytesToB64 = (u: Uint8Array) => { let s = ""; for (const x of u) s += String.fromCharCode(x); return btoa(s); };
const b64ToBytes = (b: string) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));

async function launch(e: Event) {
  e.preventDefault();
  $("log").innerHTML = "";
  const name = $("name").value.trim(), symbol = $("symbol").value.trim();
  if (!name || !symbol) return log("Add a name and a ticker.", "err");
  if (!imageData) return log("Choose an image for the coin.", "err");
  if (!wallet && !(await connect())) return;
  const devBuy = Number($("devbuy").value) || 0;
  const ok = confirm(`Launch ${name} ($${symbol.toUpperCase()}) on pump.fun${devBuy > 0 ? ` with a first buy of ${devBuy} SOL` : ""}? Your wallet will ask you to approve it.`);
  if (!ok) return;
  const btn = $("go"); btn.disabled = true;
  try {
    const mintKp = solanaWeb3.Keypair.generate();
    log("Uploading the image and details to pump.fun…");
    const r = await fetch("/api/pump-create", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        publicKey: wallet.publicKey.toString(), mint: mintKp.publicKey.toBase58(),
        name, symbol, description: $("desc").value, twitter: $("twitter").value, telegram: $("telegram").value,
        website: $("website").value, image: imageData, devBuySol: devBuy,
      }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "could not build the launch");
    const tx = solanaWeb3.VersionedTransaction.deserialize(b64ToBytes(j.tx));
    tx.sign([mintKp]);
    log("Waiting for your wallet…");
    const signed = await wallet.signTransaction(tx);
    log("Sending…");
    const s = await fetch("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txs: [bytesToB64(signed.serialize())] }) });
    const sent = await s.json();
    if (!s.ok) throw new Error(sent.error || "send failed");
    const res = sent.results[0];
    if (!res.ok) throw new Error(typeof res.err === "string" ? res.err : JSON.stringify(res.err));
    const mint = esc(j.mint);
    log(`Launched. <a href="https://pump.fun/coin/${mint}" target="_blank" rel="noopener">See it on pump.fun</a> · <a href="https://solscan.io/tx/${esc(res.sig)}" target="_blank" rel="noopener">transaction</a>`, "ok");
    log(`Coin address: <code>${mint}</code>. Once it has some trading history, <a href="/app?pool=${mint}">open it in Morph</a> to evolve a Meteora pool shape for it.`);
  } catch (err: any) {
    log(esc(err?.message ?? err), "err");
  } finally { btn.disabled = false; }
}

{
  $("wallet").addEventListener("click", connect);
  $("f").addEventListener("submit", launch);
  $("img").addEventListener("change", () => {
    const f: File | undefined = $("img").files[0];
    if (!f) return;
    if (f.size > 4_000_000) { $("imgnote").textContent = "That image is over 4 MB. Choose a smaller one."; imageData = ""; return; }
    const rd = new FileReader();
    rd.onload = () => { imageData = String(rd.result); $("preview").src = imageData; $("imgnote").textContent = f.name; };
    rd.readAsDataURL(f);
  });
}
