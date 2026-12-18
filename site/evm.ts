// Morph on EVM chains (BNB Chain, Robinhood Chain; Morph Hook beta also on Base). The server builds transactions; the wallet signs them.
import { mergeChains, isAddr, sameAddr, shortAddr, txRequest, toUnits, feeLabel, lockStatus, lockUntilFor, keeperUrl, liveUrl, normalizeHookState, truthCard, addrLink, LOCK_DAYS, fmtNum, plainDecimal, explainHookError, betaLabel, claimTargets, DRIFT_CHOICES, ticksToPct, bandWorstCasePct } from "./evm-hook-lib.mjs";
declare global { interface Window { ethereum?: any } }
const $ = (id: string) => document.getElementById(id) as any;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const RH = { chainId: "0x1237", chainName: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://rpc.mainnet.chain.robinhood.com"] };
const BSC = { chainId: "0x38", chainName: "BNB Smart Chain", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: ["https://bsc-dataseed.bnbchain.org"], blockExplorerUrls: ["https://bscscan.com"] };
const BASE = { chainId: "0x2105", chainName: "Base", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://mainnet.base.org"], blockExplorerUrls: ["https://basescan.org"] };
const ADD: Record<string, any> = { bsc: BSC, robinhood: RH, base: BASE };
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

async function ensureChain(k = chain) {
  const want = ADD[k].chainId;
  const cur = await window.ethereum.request({ method: "eth_chainId" });
  if (cur?.toLowerCase() === want) return;
  try { await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] }); }
  catch (e: any) { if (e?.code === 4902 || /unrecognized|not added/i.test(e?.message || "")) await window.ethereum.request({ method: "wallet_addEthereumChain", params: [ADD[k]] }); else throw e; }
}

async function connect() {
  if (!window.ethereum) { say("pmsg", "No EVM wallet found. Open this page in MetaMask (or any EVM wallet browser).", true); return; }
  const accs = await window.ethereum.request({ method: "eth_requestAccounts" });
  account = accs[0]; $("who").textContent = account.slice(0, 6) + "…" + account.slice(-4); $("connect").textContent = "Connected";
  if ($("coin").value) load();
  hookWho(); if (hookOn() && $("hcoin").value.trim()) hookLoad();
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
  g.fillStyle = "#efe6d8"; g.fillRect(mid - 1, 4, 2, h - 10); g.font = "13px Geist, sans-serif"; g.fillText("price", mid + 6, 16);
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
  hookInit(q);
  $("connect").onclick = connect; $("load").onclick = load; $("deploy").onclick = deploy; $("removeAll").onclick = removeAll; $("refresh").onclick = load;
  ["amtC", "amtN", "width"].forEach((id) => $(id).addEventListener("input", drawShape));
  window.ethereum?.on?.("accountsChanged", (a: string[]) => { account = a[0] || ""; $("who").textContent = account ? account.slice(0, 6) + "…" + account.slice(-4) : ""; hookWho(); if (pool) load(); if (hstate) hookLoad(); });
  if (q.get("coin") && !hookOn()) load();
})();

// ---------------- Morph Hook (beta): Uniswap v4 hook pools ----------------
// Reads /api/evm-hook (chain config, pool state) and asks it for unsigned transactions; the wallet signs each one.
let hchains: Record<string, any> = mergeChains(null), hchain = "base", hstate: any = null, hcfgOk = false, hbusy = false;
const hookOn = () => !$("hookp").hidden;
const hc = () => hchains[hchain];
function setMode(m: "v3" | "hook") {
  $("v3p").hidden = m !== "v3"; $("hookp").hidden = m !== "hook";
  $("mode-v3").setAttribute("aria-selected", String(m === "v3")); $("mode-hook").setAttribute("aria-selected", String(m === "hook"));
  try { const u = new URL(location.href); if (m === "hook") u.searchParams.set("mode", "hook"); else u.searchParams.delete("mode"); history.replaceState(null, "", u.toString()); } catch {}
}
function hookWho() { const t = account ? shortAddr(account) : ""; $("hwho").textContent = t; $("hconnect").textContent = account ? "Connected" : "Connect wallet"; }
function drawHookTabs() {
  $("hchains").innerHTML = Object.entries(hchains).map(([k, c]: any) => `<button data-k="${esc(k)}" class="${k === hchain ? "on" : ""}">${esc(c.name)}${c.deployed ? "" : "<small>not deployed yet</small>"}</button>`).join("");
  $("hchains").querySelectorAll("button").forEach((b: any) => b.onclick = () => { hchain = b.dataset.k; hstate = null; drawHookTabs(); hookReset(); if (hc().deployed && $("hcoin").value.trim()) hookLoad(); });
  document.querySelectorAll(".hnat").forEach((e) => { e.textContent = hc().native; });
  // textContent: raw text, no escaping (the cap appears only when /api/evm-hook returns chains[k].betaCap)
  // the beta status and caps come with a pool read (GET ?chain=&coin=), not the chain list
  $("hcap").textContent = ""; $("hbeta").textContent = "";
}
function hookReset() { $("hstats").hidden = true; $("hsteps").hidden = true; say("hmsg", hc().deployed ? "" : `Morph Hook isn't deployed on ${hc().name} yet. Pick another chain, or check back soon.`, false); }
function hookBody(action: string, extra: any = {}) {
  return { action, chain: hchain, from: account, coin: hstate?.coin?.address || $("hcoin").value.trim(), hook: hc().hook, ...(hstate?.tickSpacing ? { tickSpacing: hstate.tickSpacing } : {}), ...extra };
}
async function hookTxs(action: string, extra: any, msgId: string) {
  const r = await api("/api/evm-hook", hookBody(action, extra));
  const txs = Array.isArray(r) ? r : r.txs || [];
  if (!txs.length) { if (r.note) say(msgId, r.note); return 0; }
  await ensureChain(hchain);
  const want = Number(hc().chainId);
  for (let i = 0; i < txs.length; i++) {
    const t = txs[i], label = t.description || t.label || action;
    if (t.chainId != null && want && Number(t.chainId) !== want) throw new Error(`The server built step ${i + 1} for chain ${t.chainId}, not ${hc().name}. Nothing was sent.`);
    say(msgId, `Step ${i + 1}/${txs.length}: ${label}. Confirm in your wallet…`);
    const hash = await window.ethereum.request({ method: "eth_sendTransaction", params: [txRequest(t, account)] });
    say(msgId, `Step ${i + 1}/${txs.length}: sent, waiting for it to land…`);
    let landed = false;
    for (let k = 0; k < 120; k++) {
      const rc = await window.ethereum.request({ method: "eth_getTransactionReceipt", params: [hash] });
      if (rc) { if (rc.status !== "0x1") throw new Error(`Step ${i + 1} failed on-chain (${hash}). Nothing after it was sent.`); landed = true; break; }
      await new Promise((ok) => setTimeout(ok, 2000));
    }
    if (!landed) throw new Error(`Step ${i + 1} hasn't landed after 4 minutes (${hash}). Check it on the explorer, then press Check pool.`);
  }
  return txs.length;
}
async function hookConnect() {
  if (!window.ethereum) { say("hmsg", "No EVM wallet found. Open this page in MetaMask (or any EVM wallet browser).", true); return; }
  try { const accs = await window.ethereum.request({ method: "eth_requestAccounts" }); account = accs[0] || ""; } catch (e: any) { say("hmsg", e?.message || String(e), true); return; }
  hookWho(); $("who").textContent = account ? shortAddr(account) : ""; $("connect").textContent = account ? "Connected" : "Connect wallet";
  if ($("hcoin").value.trim()) hookLoad();
}
async function hookLoad() {
  const coin = $("hcoin").value.trim();
  if (!hc().deployed) { hookReset(); return; }
  if (!isAddr(coin)) { say("hmsg", "Paste the coin's 0x address.", true); return; }
  if (!hcfgOk) { say("hmsg", "Couldn't reach Morph Hook's server just now. Try again in a minute.", true); return; }
  say("hmsg", "Reading the hook pool…");
  try {
    // &wallet= makes the server say whether this wallet may create pools while the beta is closed (beta.allowed, canCreate)
    const raw = await api(`/api/evm-hook?chain=${encodeURIComponent(hchain)}&coin=${coin}&hook=${hc().hook}${account ? "&wallet=" + account : ""}&t=${Date.now()}`);
    hstate = normalizeHookState(raw); if (!hstate.coin.address) hstate.coin.address = coin;
    say("hmsg", hstate.exists ? "" : (raw.note || "No Morph Hook pool for this coin yet. Create it below.")); hookDraw();
  } catch (e: any) { say("hmsg", e?.message || String(e), true); $("hsteps").hidden = true; $("hstats").hidden = true; }
}
function hookDraw() {
  const s = hstate, c = hc(), now = Date.now() / 1000, nat = s.native.symbol || c.native, sym = s.coin.symbol;
  const mine = !!account && sameAddr(account, s.owner || "");
  const lk = lockStatus(s.lockUntil, now);
  const tc = s.exists ? truthCard(s) : null;
  const link = (a: string) => { const u = addrLink(c.explorer, a); return u ? `<a href="${u}" target="_blank" rel="noopener">${esc(shortAddr(a))}</a>` : esc(shortAddr(a)); };
  const rows: [string, string][] = [["Coin", esc(sym)], ["Pool", s.exists ? "Morph Hook pool" : "Not created yet"]];
  if (s.exists && s.price != null && isFinite(s.price)) rows.push(["Price", `${fmtNum(s.price)} ${esc(nat)}`]);
  else if (!s.exists && s.market?.price > 0) rows.push(["Market price", `${fmtNum(s.market.price)} ${esc(nat)}`]);
  if (s.exists) {
    rows.push(["Fee now", feeLabel(s.fee)], ["Fee bounds", s.minFee != null ? `${feeLabel(s.minFee)} to ${feeLabel(s.maxFee)}` : "—"], ["Owner", s.owner ? link(s.owner) + (mine ? " (you)" : "") : "—"],
      ["Keeper", s.keeper ? link(s.keeper) : "Not set"], ["Lock", esc(lk.text)], ["Deposited", `${fmtNum(s.deposited.native)} ${esc(nat)} + ${fmtNum(s.deposited.coin)} ${esc(sym)}`]);
    if (s.anchor) rows.push(["Anchor band", `±${s.anchor.driftPct.toFixed(2)}%${s.anchor.spotInBand === false ? ` · <span class="warn">price outside: keeper waits for owner approval</span>`
      : s.anchor.budget?.frozen ? ` · <span class="warn">reference paused: owner approval needed</span>` : s.anchor.budget ? ` · budget ${s.anchor.budget.pct}% used` : ""}`]);
    if (s.claims.coin + s.claims.native > 0) rows.push(["Exited, to claim", `${fmtNum(s.claims.native)} ${esc(nat)} + ${fmtNum(s.claims.coin)} ${esc(sym)}`]);
    if (tc) rows.push(["Value now", `${fmtNum(tc.value)} ${esc(nat)}`], ["vs holding", `${tc.vs > 0 ? "+" : tc.vs < 0 ? "−" : ""}${fmtNum(Math.abs(tc.vs))} ${esc(nat)}`]);
    if (s.paused) rows.push(["Status", s.claimReady && !lk.locked && s.idle.coin + s.idle.native > 0 ? "Exited: claim each token below" : "Paused by the owner"]);
  }
  const bl = betaLabel(s.beta?.open ?? null); $("hbeta").textContent = bl ? ` · ${bl}` : ""; if (bl) rows.push(["Beta", esc(bl.replace(/^Beta: /, ""))]);
  // beta caps per side (textContent: symbols come from the chain)
  const cap = s.betaCap; $("hcap").textContent = cap ? ` (at most ${[isFinite(cap.native) ? `${fmtNum(cap.native)} ${nat}` : "", isFinite(cap.coin) ? `${fmtNum(cap.coin)} ${sym}` : ""].filter(Boolean).join(" and ")} per pool)` : "";
  rows.push(["Hook", link(c.hook) + (s.official ? "" : " (not Morph Hook)")]);
  $("hstats").innerHTML = rows.map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join(""); $("hstats").hidden = false;
  $("hsteps").hidden = false; $("hlc").textContent = sym;
  const step = (id: string, done: boolean, enabled: boolean) => { const li = $(id); li.className = done ? "done" : ""; li.querySelectorAll("button,input").forEach((b: any) => { b.disabled = !enabled || hbusy; }); };
  const owner = s.exists && mine;
  // beta allow-list: until the admin opens the beta, only listed wallets can create a pool
  const blocked = !s.exists && !!account && s.beta?.wallet != null && sameAddr(s.beta.wallet, account) && (s.canCreate === false || s.beta.allowed === false);
  step("st-create", s.exists, !s.exists && !blocked);
  if (blocked) say("m-create", "This wallet isn't on the Morph Hook beta allow-list yet, so it can't create a pool. The beta is open to listed wallets only until the admin opens it to everyone. You can still watch pools live.", true);
  else if ($("m-create").textContent.startsWith("This wallet isn't on")) say("m-create", "");
  $("hpricerow").hidden = s.exists || !!(s.market?.price > 0);
  $("hmkt").textContent = !s.exists && s.market?.price > 0 ? `Starting price: ${fmtNum(s.market.price)} ${nat} per ${sym}, from the coin's ${s.market.source || "market"}.` : "";
  step("st-dep", s.deposited.native + s.deposited.coin > 0, owner);
  step("st-lock", lk.locked, owner);
  step("st-keeper", !!s.keeper, owner);
  $("hlockst").textContent = s.exists ? `${lk.text}.` : "Not locked.";
  if (s.keeper && !$("hkeeper").value) $("hkeeper").value = s.keeper;
  const ku = keeperUrl({ chain: hchain, hook: c.hook, coin: s.coin.address, owner: s.owner || account || undefined, keeper: s.keeper || undefined, tickSpacing: s.tickSpacing ?? undefined });
  ($("hdl") as HTMLAnchorElement).href = ku; ($("hlive") as HTMLAnchorElement).href = liveUrl({ chain: hchain, hook: c.hook, coin: s.coin.address, tickSpacing: s.tickSpacing ?? undefined });
  $("hdl").classList.toggle("primary", !!s.keeper);
  // anchor band (owner): the keeper works only while the price is inside it; the owner approves a new price level (ackReference)
  const an = s.anchor;
  $("hanchor").hidden = !(owner && an);
  if (owner && an) {
    $("hanchorband").textContent = `${fmtNum(an.band.priceLow)} to ${fmtNum(an.band.priceHigh)} ${nat} per ${sym}: ±${an.drift} ticks (about ±${an.driftPct.toFixed(2)}%) around ${fmtNum(an.price)} ${nat}.`;
    const out = an.spotInBand === false, bud = an.budget, frozen = !!bud?.frozen;
    $("hanchorst").textContent = out ? `The price (${fmtNum(s.price)} ${nat}) is outside the band: the keeper is paused until you approve the new price level.`
      : frozen ? "Reference paused: it has used its whole budget since your last approval. Compare the pool price with the outside market, then approve."
      : an.spotInBand ? "The price is inside the band: the keeper can work." : "";
    $("hanchorst").className = "small" + (out || frozen ? " warn" : "");
    // budget: how far the reference has moved since the last approval, out of 2 × the band
    $("hbudget").textContent = bud ? `Reference budget used since your last approval: ${bud.used} of ${bud.total} ticks (${bud.pct}%).${bud.warn && !frozen ? " Getting close: compare with the outside market soon." : ""}` : "";
    $("hbudget").className = "small" + (bud?.warn ? " warn" : "");
    $("hack").textContent = frozen && !out ? "Reference paused: compare with the outside market, then approve" : "Approve new price level";
    $("hack").classList.toggle("primary", out || frozen); $("hack").disabled = hbusy;
    const sel = $("hdrift") as HTMLSelectElement, cur = String(an.drift);
    // each choice states its honest worst case between approvals (about 2× the band, only if the keeper key were stolen)
    const opts = DRIFT_CHOICES.map((c) => ({ v: String(c.ticks), t: `±${c.pct}% (${c.ticks} ticks)${c.ticks === an.limits.default ? ", default" : ""} · worst case about ${bandWorstCasePct(c.ticks)}%` }));
    if (!opts.some((o) => o.v === cur)) opts.push({ v: cur, t: `±${ticksToPct(an.drift).toFixed(2)}% (${an.drift} ticks), current · worst case about ${bandWorstCasePct(an.drift)}%` });
    if (sel.options.length !== opts.length || sel.dataset.cur !== cur) {
      sel.textContent = "";
      for (const o of opts.sort((a, b) => Number(a.v) - Number(b.v))) { const e = document.createElement("option"); e.value = o.v; e.textContent = o.t + (o.v === cur && !o.t.includes("current") ? " · current" : ""); sel.appendChild(e); }
      sel.value = cur; sel.dataset.cur = cur;
    }
    $("hsetdrift").disabled = hbusy;
  }
  // taking funds out: only the owner, only once the lock has ended. Exit (all ranges → vault), then claim each token on its own.
  $("hwd").hidden = !owner;
  if (owner) {
    $("hexit").disabled = lk.locked || hbusy || s.claimReady;
    $("hexit").textContent = s.claimReady ? "1. Exit · done" : "1. Exit";
    const box = $("hclaims"); box.textContent = "";
    for (const t of claimTargets(s)) {
      const b = document.createElement("button"); b.className = "btn"; b.dataset.i = String(t.index);
      b.textContent = `${t.index + 2}. Claim ${t.symbol} (${fmtNum(t.idle)})`; // textContent: the symbol comes from the chain
      b.disabled = lk.locked || hbusy || !s.claimReady || !(t.idle > 0);
      b.onclick = () => hookClaim(t.index);
      box.appendChild(b);
    }
    // what each Claim pays: exited funds (PoolManager claims) + what the hook holds idle. textContent: symbols come from the chain.
    const ts = claimTargets(s).filter((x) => x.idle > 0);
    $("hclaimable").textContent = s.claimReady && ts.length ? `Ready to claim: ${ts.map((x) => `${fmtNum(x.idle)} ${x.symbol}`).join(" and ")}${s.claims.coin + s.claims.native > 0 ? " (exited from the ranges, waiting for you)" : ""}.`
      : s.claimReady ? "Nothing left to claim." : "";
    if (lk.locked && !$("m-wd").textContent) say("m-wd", `Exit and claim open when the lock ends, on ${new Date(s.lockUntil * 1000).toISOString().slice(0, 10)}.`);
    else if (!lk.locked && $("m-wd").textContent.startsWith("Exit and claim open")) say("m-wd", "");
  }
  // ownership: the owner names a new owner; that wallet accepts. Accepting clears the keeper.
  const pending = s.pendingOwner, iAmPending = !!account && !!pending && sameAddr(account, pending);
  $("hown").hidden = !(owner || iAmPending);
  $("hownrow").hidden = !owner; $("htransfer").hidden = !owner; $("htransfer").disabled = hbusy;
  $("haccept").hidden = !iAmPending; $("haccept").disabled = hbusy;
  $("hpending").textContent = pending ? `Waiting for ${shortAddr(pending)} to accept. When it does, the keeper is cleared.` : "";
  if (iAmPending) ($("hown") as HTMLDetailsElement).open = true;
  if (s.exists && account && !mine && !iAmPending) say("hmsg", `This pool's owner in the hook is ${shortAddr(s.owner || "")}. Only that wallet can deposit, lock, set the keeper or take funds out. You can still watch it live.`);
  else if (iAmPending) say("hmsg", "This wallet has been named the new owner of this pool. Accept below to take it over (the keeper is cleared; set your own).");
  else if (s.exists && !account) say("hmsg", "Connect the owner's wallet to deposit, lock or set the keeper.");
}
async function hookRun(action: string, extra: any, msgId: string, done: string) {
  if (hbusy) return;
  if (!account) await hookConnect(); if (!account) return;
  hbusy = true; if (hstate) hookDraw();
  try { say(msgId, "Preparing…"); const n = await hookTxs(action, extra, msgId); if (n) say(msgId, done); }
  catch (e: any) { say(msgId, e?.code === 4001 ? "Cancelled in the wallet. Nothing was sent." : hookErr(e, action), true); }
  finally { hbusy = false; await hookLoad(); }
}
/** Wallet and server errors in plain words; the hook's custom errors by name or selector. */
function hookErr(e: any, action: string): string {
  const m = String(e?.message || e || "");
  if (/^action must be /i.test(m)) return `Morph's server can't build the "${action}" step yet (it's being updated for the new hook). Nothing was sent.`;
  return explainHookError(e);
}
async function hookCreate() {
  const extra: any = {};
  if ($("hprice").value.trim()) { let pr = ""; try { pr = plainDecimal($("hprice").value); } catch {} if (!(Number(pr) > 0)) { say("m-create", "Starting price must be a plain number above 0.", true); return; } extra.price = pr; }
  await hookRun("create", extra, "m-create", "Pool created. You own it in the hook. Next: deposit.");
}
async function hookDeposit() {
  if (!hstate) return;
  let n: string, cAmt: string;
  try { n = plainDecimal($("hamtN").value); cAmt = plainDecimal($("hamtC").value); toUnits(n, hstate.native.decimals); toUnits(cAmt, hstate.coin.decimals); }
  catch (e: any) { say("m-dep", e.message, true); return; }
  if (n === "0" && cAmt === "0") { say("m-dep", `Enter an amount of ${hstate.native.symbol}, ${hstate.coin.symbol}, or both.`, true); return; }
  // the server adds an exact approve for the coin first when the allowance is short
  await hookRun("deposit", { ...(cAmt !== "0" ? { amountCoin: cAmt } : {}), ...(n !== "0" ? { amountQuote: n } : {}) }, "m-dep", "Deposited. It waits in the vault until the keeper's next reshape puts it into ranges.");
  if (!$("m-dep").classList.contains("err")) $("hamtN").value = $("hamtC").value = "";
}
async function hookLock(days: number) {
  if (!hstate) return;
  const { until, extends: ext } = lockUntilFor(days, Date.now() / 1000, hstate.lockUntil);
  if (!ext) { say("m-lock", `Already locked past ${days} days from now. A lock can only be made longer.`, true); return; }
  if (!confirm(`Lock this pool's liquidity until ${new Date(until * 1000).toISOString().slice(0, 10)}? Nobody, you included, can withdraw before then. This can't be undone.`)) return;
  await hookRun("extendLock", { until }, "m-lock", `Locked until ${new Date(until * 1000).toISOString().slice(0, 10)}.`);
}
async function hookSetKeeper() {
  if (!hstate) return;
  const k = $("hkeeper").value.trim();
  if (!isAddr(k)) { say("m-keeper", "Paste the keeper wallet's 0x address.", true); return; }
  if (sameAddr(k, account)) { say("m-keeper", "Tip: a separate keeper wallet is safer than your owner wallet (its key sits on the computer running the keeper). Using it anyway.", false); }
  await hookRun("configure", { keeper: k, minFee: hstate.minFee ?? 500, maxFee: hstate.maxFee ?? 20000 }, "m-keeper", "Keeper set. Next: download the keeper and start it.");
}
async function hookExit() {
  if (!hstate) return;
  if (!confirm("Exit: pull all of this pool's ranges back into the vault and pause the keeper? Then claim each token to your wallet.")) return;
  await hookRun("exit", {}, "m-wd", "Exited: everything is back in the vault. Now claim each token.");
}
async function hookClaim(i: number) {
  if (!hstate) return;
  const t = claimTargets(hstate)[i]; if (!t) return;
  await hookRun("claim", { currency: t.which, to: account }, "m-wd", `Claimed ${t.symbol} to your wallet.`);
}
async function hookAck() {
  if (!hstate?.anchor) return;
  const lvl = hstate.reference?.price ?? hstate.price; // ackReference sets the anchor to the hook's reference price, not the spot price
  if (!confirm(`Approve ${fmtNum(lvl)} ${hstate.native.symbol} per ${hstate.coin.symbol} (the hook's reference price) as the new price level? Check the coin's price on other markets first: the keeper's band moves here.`)) return;
  await hookRun("ackReference", {}, "m-anchor", "New price level approved. The keeper can work again inside the new band.");
}
async function hookSetDrift() {
  if (!hstate?.anchor) return;
  const drift = Number(($("hdrift") as HTMLSelectElement).value);
  if (!(drift >= hstate.anchor.limits.min && drift <= hstate.anchor.limits.max)) { say("m-anchor", `The band must be ${hstate.anchor.limits.min} to ${hstate.anchor.limits.max} ticks.`, true); return; }
  if (drift === hstate.anchor.drift) { say("m-anchor", "That's already the band width."); return; }
  await hookRun("setMaxAnchorDrift", { drift }, "m-anchor", `Band set to ±${drift} ticks (about ±${ticksToPct(drift).toFixed(2)}%). Worst case between approvals: about ${bandWorstCasePct(drift)}% of the vault, only if the keeper key were stolen.`);
}
async function hookTransfer() {
  if (!hstate) return;
  const to = $("hnewowner").value.trim();
  if (!isAddr(to)) { say("m-own", "Paste the new owner's 0x address.", true); return; }
  if (sameAddr(to, account)) { say("m-own", "That's already the owner.", true); return; }
  if (!confirm(`Name ${to} as this pool's new owner? It takes over once that wallet accepts, and the keeper is cleared then.`)) return;
  await hookRun("transferOwnership", { newOwner: to }, "m-own", "New owner named. Ownership moves (and the keeper is cleared) when that wallet accepts on this page.");
}
async function hookAccept() {
  if (!hstate) return;
  await hookRun("acceptOwnership", {}, "m-own", "You own this pool now. The keeper was cleared: set your own keeper above.");
}
async function hookConfig() {
  try { const r = await api("/api/evm-hook"); hchains = mergeChains(r.chains || r); hcfgOk = true; }
  catch { hchains = mergeChains(null); hcfgOk = false; }
  if (!hchains[hchain]) hchain = Object.keys(hchains)[0];
  if (!hc().deployed) { const d = Object.keys(hchains).find((k) => hchains[k].deployed); if (d) hchain = d; }
  drawHookTabs();
  if (!hcfgOk) say("hmsg", "Morph Hook's server isn't answering yet, so chains show as not deployed. Try again later.", true);
  else hookReset();
}
function hookInit(q: URLSearchParams) {
  $("mode-v3").onclick = () => setMode("v3");
  $("mode-hook").onclick = () => setMode("hook");
  $("hconnect").onclick = hookConnect; $("hload").onclick = hookLoad; $("hcreate").onclick = hookCreate; $("hdeposit").onclick = hookDeposit;
  $("hsetkeeper").onclick = hookSetKeeper; $("hexit").onclick = hookExit; $("htransfer").onclick = hookTransfer; $("hack").onclick = hookAck; $("hsetdrift").onclick = hookSetDrift; $("haccept").onclick = hookAccept;
  document.querySelectorAll<HTMLButtonElement>("#st-lock .lockbtns button").forEach((b) => { const d = Number(b.dataset.days); if (LOCK_DAYS.includes(d)) b.onclick = () => hookLock(d); });
  const wantHook = q.get("mode") === "hook" || location.hash === "#hook" || !!q.get("hook");
  if (wantHook) setMode("hook");
  if (q.get("coin")) $("hcoin").value = q.get("coin");
  hookConfig().then(() => {
    const qc = q.get("chain"); if (qc && hchains[qc]) { hchain = qc; drawHookTabs(); hookReset(); }
    if (wantHook && $("hcoin").value.trim() && hc().deployed) hookLoad();
  });
}
export {};
