// Morph on EVM chains (BNB Chain, Robinhood Chain). The server builds transactions; the wallet signs them.
declare global { interface Window { ethereum?: any } }
const $ = (id: string) => document.getElementById(id) as any;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const RH = { chainId: "0x1237", chainName: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://rpc.mainnet.chain.robinhood.com"] };
const BSC = { chainId: "0x38", chainName: "BNB Smart Chain", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: ["https://bsc-dataseed.bnbchain.org"], blockExplorerUrls: ["https://bscscan.com"] };
const ADD: Record<string, any> = { bsc: BSC, robinhood: RH };
let chains: any = {}, chain = "bsc", account = "", pool: any = null;
const fmt = (v: number) => {
  if (!isFinite(v)) return "—"; if (v === 0) return "0";
  const a = Math.abs(v); if (a >= 1e6) return (v / 1e6).toFixed(2) + "M"; if (a >= 1000) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (a >= 0.001) return v.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return v.toFixed(Math.min(20, 2 - Math.floor(Math.log10(a))));
};
const say = (id: string, t: string, err = false) => { const e = $(id); e.textContent = t; e.className = "msg" + (err ? " err" : ""); };
async function api(path: string, body?: any) {
  const r = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function drawTabs() {
  $("chains").innerHTML = Object.entries(chains).map(([k, c]: any) => `<button data-k="${k}" class="${k === chain ? "on" : ""}">${c.name}</button>`).join("");
  $("chains").querySelectorAll("button").forEach((b: any) => b.onclick = () => { chain = b.dataset.k; pool = null; drawTabs(); $("shapecard").hidden = $("poscard").hidden = $("pstats").hidden = true; say("pmsg", ""); });
  const d = chains[chain].dexes; $("dex").innerHTML = Object.entries(d).map(([k, x]: any) => `<option value="${k}">${x.name}</option>`).join("");
  $("ln").textContent = `${chains[chain].native} below price`;
}

async function ensureChain() {
  const want = ADD[chain].chainId;
  const cur = await window.ethereum.request({ method: "eth_chainId" });
  if (cur?.toLowerCase() === want) return;
  try { await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] }); }
  catch (e: any) { if (e?.code === 4902 || /unrecognized|not added/i.test(e?.message || "")) await window.ethereum.request({ method: "wallet_addEthereumChain", params: [ADD[chain]] }); else throw e; }
}

async function connect() {
  if (!window.ethereum) { say("pmsg", "No EVM wallet found. Open this page in MetaMask (or any EVM wallet browser).", true); return; }
  const accs = await window.ethereum.request({ method: "eth_requestAccounts" });
  account = accs[0]; $("who").textContent = account.slice(0, 6) + "…" + account.slice(-4); $("connect").textContent = "Connected";
  if ($("coin").value) load();
}

async function load() {
  const coin = $("coin").value.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(coin)) { say("pmsg", "Paste the coin's 0x address.", true); return; }
  say("pmsg", "Reading the pool…");
  try {
    pool = await api(`/api/evm/pool?chain=${chain}&dex=${$("dex").value}&coin=${coin}${account ? "&owner=" + account : ""}&t=${Date.now()}`);
    if (!pool.pool) { say("pmsg", pool.note); $("pstats").hidden = true; return; }
    const p = pool.pool;
    $("pstats").innerHTML = [["Coin", esc(pool.coin.symbol)], ["Price", `${fmt(p.price)} ${esc(pool.native.symbol)}`], ["Fee tier", p.feePct + "%"], ["Tick spacing", p.tickSpacing], ["Pool", `<a href="${chains[chain].explorer ? chains[chain].explorer + "/address/" + p.address : "#"}" target="_blank" rel="noopener">${p.address.slice(0, 8)}…</a>`]]
      .map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join("");
    $("pstats").hidden = false; say("pmsg", ""); $("lc").textContent = `${pool.coin.symbol} above price`;
    $("shapecard").hidden = false; drawShape(); drawPositions();
  } catch (e: any) { say("pmsg", e.message, true); }
}

// Morph base shape on EVM: 3 bands each side, thickest at price (50% / 30% / 20%)
function segments() {
  const W = Math.max(3, Math.min(400, Math.round(Number($("width").value) || 30)));
  const cuts = [0, Math.max(1, Math.round(W * 0.2)), Math.max(2, Math.round(W * 0.5)), W];
  const wts = [0.5, 0.3, 0.2], out: any[] = [];
  const C = Number($("amtC").value) || 0, N = Number($("amtN").value) || 0;
  for (let i = 0; i < 3; i++) {
    const from = cuts[i] + 1, to = cuts[i + 1]; if (to < from) continue;
    if (C > 0) out.push({ from, to, amount: (C * wts[i]).toFixed(pool?.coin?.decimals > 8 ? 8 : pool?.coin?.decimals ?? 6).replace(/\.?0+$/, "") || "0", side: "coin" });
    if (N > 0) out.push({ from: -to, to: -from, amount: (N * wts[i]).toFixed(9).replace(/\.?0+$/, "") || "0", side: "native" });
  }
  return out.filter((s) => Number(s.amount) > 0);
}

function drawShape() {
  const cv = $("shape"), g = cv.getContext("2d"), w = cv.width, h = cv.height; g.clearRect(0, 0, w, h);
  const W = Math.max(3, Number($("width").value) || 30), mid = w / 2, px = (w / 2 - 20) / W;
  const segs = segments(); const dens = segs.map((s) => Number(s.amount) / (s.to - s.from + 1));
  const maxBy = (side: string) => Math.max(1e-30, ...segs.map((s, i) => (s.side === side ? dens[i] : 0)));
  segs.forEach((s, i) => {
    const hh = (dens[i] / maxBy(s.side)) * (h - 30);
    g.fillStyle = s.side === "coin" ? "#7c3aed" : "#c4b5fd";
    g.fillRect(mid + (s.from - 0.5) * px, h - 10 - hh, (s.to - s.from + 1) * px - 2, hh);
  });
  g.fillStyle = "#111"; g.fillRect(mid - 1, 4, 2, h - 10); g.font = "13px Geist, sans-serif"; g.fillText("price", mid + 6, 16);
}

async function sendAll(txs: any[], msgId: string) {
  await ensureChain();
  for (let i = 0; i < txs.length; i++) {
    const t = txs[i]; say(msgId, `Step ${i + 1}/${txs.length}: ${t.label}. Confirm in your wallet…`);
    const hash = await window.ethereum.request({ method: "eth_sendTransaction", params: [{ from: account, to: t.to, data: t.data, value: t.value }] });
    say(msgId, `Step ${i + 1}/${txs.length}: sent, waiting for it to land…`);
    for (let k = 0; k < 90; k++) {
      const r = await window.ethereum.request({ method: "eth_getTransactionReceipt", params: [hash] });
      if (r) { if (r.status !== "0x1") throw new Error(`Step ${i + 1} failed on-chain (${hash})`); break; }
      await new Promise((ok) => setTimeout(ok, 2000));
    }
  }
}

async function deploy() {
  if (!account) await connect(); if (!account || !pool?.pool) return;
  const segs = segments(); if (!segs.length) { say("dmsg", "Enter an amount of coin, native token, or both.", true); return; }
  try {
    say("dmsg", "Preparing transactions…");
    const r = await api("/api/evm/build", { chain, dex: pool.dex, coin: pool.coin.address, pool: pool.pool.address, owner: account, action: "deploy", segments: segs, slippagePct: Number($("slip").value) || 1 });
    await sendAll(r.txs, "dmsg"); say("dmsg", "Morph shape deployed."); load();
  } catch (e: any) { say("dmsg", e?.message || String(e), true); }
}

function drawPositions() {
  const ps = pool?.positions || []; $("poscard").hidden = !account;
  if (!account) return;
  $("pos").innerHTML = ps.length ? `<table><tr><th>#</th><th>Range</th><th>${esc(pool.coin.symbol)}</th><th>${esc(pool.native.symbol)}</th><th>Fees earned</th></tr>${ps.map((p: any) =>
    `<tr><td>${p.tokenId}</td><td class="${p.inRange ? "in" : ""}">${p.tickLower} → ${p.tickUpper}${p.inRange ? " · in range" : ""}</td><td>${fmt(p.coin)}</td><td>${fmt(p.native)}</td><td>${fmt(p.feesCoin)} ${esc(pool.coin.symbol)} + ${fmt(p.feesNative)} ${esc(pool.native.symbol)}</td></tr>`).join("")}</table>` : `<p class="mute">No positions in this pool yet.</p>`;
}

async function removeAll() {
  if (!account || !pool?.pool) return;
  try {
    say("rmsg", "Preparing…");
    const r = await api("/api/evm/build", { chain, dex: pool.dex, coin: pool.coin.address, pool: pool.pool.address, owner: account, action: "remove", tokenIds: [] });
    await sendAll(r.txs, "rmsg"); say("rmsg", "Removed and collected."); load();
  } catch (e: any) { say("rmsg", e?.message || String(e), true); }
}

(async () => {
  const q = new URLSearchParams(location.search);
  try { chains = (await api("/api/evm/pool")).chains; } catch { chains = { bsc: { name: "BNB Chain", native: "BNB", dexes: { pancake: { name: "PancakeSwap v3" }, uniswap: { name: "Uniswap v3" } } }, robinhood: { name: "Robinhood Chain", native: "ETH", dexes: { uniswap: { name: "Uniswap v3" } } } }; }
  if (q.get("chain") && chains[q.get("chain")!]) chain = q.get("chain")!;
  drawTabs(); if (q.get("coin")) $("coin").value = q.get("coin");
  $("connect").onclick = connect; $("load").onclick = load; $("deploy").onclick = deploy; $("removeAll").onclick = removeAll; $("refresh").onclick = load;
  ["amtC", "amtN", "width"].forEach((id) => $(id).addEventListener("input", drawShape));
  window.ethereum?.on?.("accountsChanged", (a: string[]) => { account = a[0] || ""; $("who").textContent = account ? account.slice(0, 6) + "…" + account.slice(-4) : ""; if (pool) load(); });
  if (q.get("coin")) load();
})();
export {};
