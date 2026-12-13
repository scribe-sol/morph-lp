// One-click keeper: paste a coin address, download a ready-to-run keeper folder for it.
// The folder holds the keeper program, settings filled in for this coin, and an empty dev-key.txt.
// The dev's private key is only ever typed into that file on their own PC; this page never sees it.
const $ = (id: string) => document.getElementById(id)! as any;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const log = (html: string, cls = "") => { $("log").insertAdjacentHTML("beforeend", `<div class="${cls}">${html}</div>`); };
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

const BAT = `@echo off\r
title Morph Keeper\r
cd /d "%~dp0"\r
where node >nul 2>nul\r
if errorlevel 1 (\r
  echo Morph Keeper needs Node.js, a free program. Installing it now...\r
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements\r
  echo.\r
  echo Done. Close this window and double-click "Start Morph Keeper" again.\r
  pause\r
  exit /b\r
)\r
node --no-deprecation morph-keeper.mjs\r
echo.\r
echo Morph Keeper stopped.\r
pause\r
`;
const SH = `#!/bin/sh
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "Morph Keeper needs Node.js 20 or newer: https://nodejs.org"; exit 1; }
node --no-deprecation morph-keeper.mjs
`;
const readmeLP = (sym: string, wallet: string, split: any) => `MORPH KEEPER (community LP) - re-morphs YOUR ${sym} Morph liquidity 24/7 from your own computer

SETUP (one time)
1. In your wallet app, open the wallet you added Morph liquidity with (${short(wallet)}) and export its private key.
2. Open dev-key.txt in this folder, replace the line with the key, save, close. (The file name is the same for
   everyone; it holds YOUR wallet's key.)
3. Windows: double-click "Start Morph Keeper". (The first time it may install Node.js; then run it again.)
   Mac/Linux: run ./start-morph-keeper.sh in a terminal (needs Node.js 20+).

WHAT IT DOES
- Every minute it checks your positions. When price drifts far enough it re-morphs: pulls your liquidity,
  claims your LP fees, and rebuilds the shape around the new price.
- Your own Swarm (Scalper, Flank, Backstop) and Jarvis evolve your shape every hour from the fees each part earns.

FEE SPLIT (in settings.json, "feeSplit")
- Each re-morph claims your LP fees and splits them:
  ${Math.round(split.pool * 100)}% back into your shape, ${Math.round(split.owner * 100)}% stays in your wallet, ${Math.round(split.treasury * 100)}% to the Morph treasury${split.treasuryWallet ? ` (${split.treasuryWallet})` : " (not set yet, so that share stays with you)"}.
- The treasury adds liquidity to the main Morph pool. Small treasury amounts wait until they add up to 0.002 SOL.
- The keeper only signs a treasury transfer to that exact address and for at most what it owes.

RISK
- LP can lose money compared with just holding when the price moves a lot. Fees don't always make up for it.
- Only add what you can afford to lose. Not financial advice.

SAFETY
- Your private key never leaves this computer. Morph builds the transactions; this program signs them here.
- It only signs transactions paid by your own wallet, and refuses any other key.
- Max 24 re-morphs per day (change in settings.json).
- Anyone with dev-key.txt controls your wallet. Never share it, upload it, or send it to anyone.
`;
const readme = (sym: string, dev: string) => `MORPH KEEPER - re-morphs your ${sym} Morph liquidity 24/7 from your own computer

SETUP (one time)
1. In your wallet app, open your dev wallet (${short(dev)}) and export its private key.
2. Open dev-key.txt in this folder, replace the line with the key, save, close.
3. Windows: double-click "Start Morph Keeper". (The first time it may install Node.js; then run it again.)
   Mac/Linux: run ./start-morph-keeper.sh in a terminal (needs Node.js 20+).

THAT IS IT
- Leave the window open. Every minute it checks your pool. When price drifts far enough it re-morphs:
  pulls the liquidity, claims fees, and rebuilds the shape around the new price.
- The Swarm (Scalper, Flank, Backstop) evolves the shape every hour from the fees each part earns.
- Your computer has to stay on and awake.
- Everything it does is written to keeper-log.txt.
- To stop: close the window.

SAFETY
- Your private key never leaves this computer. Morph builds the transactions; this program signs them here.
- It only signs transactions paid by your own dev wallet, and refuses any other key.
- Max 24 re-morphs per day (change in settings.json).
- Optional extras are off until you turn them on in settings.json: the market maker, the Backstop's
  own 2% pool, and Last Stand (burns coin from your wallet during slow declines).
- Anyone with dev-key.txt controls your dev wallet. Never share it, upload it, or send it to anyone.
`;

// --- minimal ZIP writer (stored, no compression) ---
const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (u: Uint8Array) => { let c = 0xffffffff; for (let i = 0; i < u.length; i++) c = crcTable[(c ^ u[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(files: { name: string; data: Uint8Array }[]): Blob {
  const enc = new TextEncoder(), parts: BlobPart[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint32(14, crc, true); h.setUint32(18, size, true); h.setUint32(22, size, true); h.setUint16(26, name.length, true);
    parts.push(h.buffer as ArrayBuffer, name, f.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint32(16, crc, true); c.setUint32(20, size, true); c.setUint32(24, size, true); c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    const cu = new Uint8Array(46 + name.length); cu.set(new Uint8Array(c.buffer)); cu.set(name, 46); central.push(cu);
    offset += 30 + name.length + size;
  }
  const cdSize = central.reduce((t, c) => t + c.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
  return new Blob([...parts, ...central, e.buffer as ArrayBuffer], { type: "application/zip" });
}

let setup: any = null;

async function lookup(e?: Event) {
  e?.preventDefault();
  $("log").innerHTML = ""; $("dl").hidden = true; setup = null;
  const mint = $("mint").value.trim(), owner = $("owner").value.trim();
  if (!mint) return log("Paste your coin's address.", "err");
  log(owner ? "Looking up the coin and your Morph liquidity in its pool…" : "Looking up the coin, its dev wallet and its Morph pool…");
  try {
    const r = await fetch(`/api/keeper-setup?mint=${encodeURIComponent(mint)}${owner ? `&owner=${encodeURIComponent(owner)}` : ""}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "lookup failed");
    $("log").innerHTML = "";
    if (j.community) log(`Community LP keeper for your wallet <code>${esc(short(j.wallet))}</code>. Fee split: 50% back into your shape, 45% to you, 5% to the Morph treasury.`);
    else log(`Dev wallet: <code>${esc(short(j.devWallet))}</code> (the wallet that launched the coin).`);
    if (!j.ready) { log(esc(j.next), "err"); log(`<a href="/app?pool=${esc(j.mint)}">Open it in the Morph app</a> to deploy Morph liquidity first.`); return; }
    const p = j.pools[0];
    log(`Morph pool: <code>${esc(short(j.pool))}</code> · ${p.positions} positions · ${p.sol} SOL.`, "ok");
    setup = j;
    $("dl").hidden = false;
  } catch (err: any) { log(esc(err?.message ?? err), "err"); }
}

async function download() {
  if (!setup) return;
  const btn = $("dl"); btn.disabled = true;
  try {
    log("Building your keeper folder…");
    const prog = await fetch("/keeper/morph-keeper.mjs");
    if (!prog.ok) throw new Error("couldn't load the keeper program");
    const sym = ($("sym").value.trim() || "coin").toUpperCase();
    const lp = !!setup.community;
    const split = { pool: 0.5, owner: 0.45, treasury: 0.05, treasuryWallet: setup.treasury || null };
    const settings: any = lp ? {
      site: "https://morphliquidity.fun", pool: setup.pool, coin: setup.mint, devWallet: setup.wallet,
      checkEverySeconds: 60, trigger: 0.6, maxReMorphsPerDay: 24, slippagePct: 1,
      creatorFeesToPool: false, topUpAtSol: 0,
      swarm: { enabled: true, generationMinutes: 60 }, feeSplit: split,
      marketMaker: { enabled: false }, backstopPool: { enabled: false }, lastStand: { enabled: false },
    } : {
      site: "https://morphliquidity.fun", pool: setup.pool, coin: setup.mint, devWallet: setup.devWallet,
      checkEverySeconds: 60, trigger: 0.6, maxReMorphsPerDay: 24, slippagePct: 1,
      creatorFeesToPool: true, topUpAtSol: 0.05,
      swarm: { enabled: true, generationMinutes: 60 },
      marketMaker: { enabled: false }, backstopPool: { enabled: false }, lastStand: { enabled: false },
    };
    const enc = new TextEncoder();
    const dir = `MorphKeeper-${sym}/`;
    const blob = zip([
      { name: dir + "morph-keeper.mjs", data: new Uint8Array(await prog.arrayBuffer()) },
      { name: dir + "settings.json", data: enc.encode(JSON.stringify(settings, null, 2)) },
      { name: dir + "dev-key.txt", data: enc.encode(`PASTE YOUR ${lp ? "" : "DEV "}WALLET PRIVATE KEY HERE (replace this whole line)\n`) },
      { name: dir + "Start Morph Keeper.bat", data: enc.encode(BAT) },
      { name: dir + "start-morph-keeper.sh", data: enc.encode(SH) },
      { name: dir + "README.txt", data: enc.encode(lp ? readmeLP(sym, setup.wallet, split) : readme(sym, setup.devWallet)) },
    ]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = `MorphKeeper-${sym}.zip`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    log(`Downloaded <b>MorphKeeper-${esc(sym)}.zip</b>. Unzip it, paste your ${lp ? "" : "dev "}wallet's key into dev-key.txt, then start it.`, "ok");
  } catch (err: any) { log(esc(err?.message ?? err), "err"); }
  finally { btn.disabled = false; }
}

{
  $("f").addEventListener("submit", lookup);
  $("dl").addEventListener("click", download);
  const qs = new URLSearchParams(location.search), q = qs.get("mint");
  if (qs.get("owner")) $("owner").value = qs.get("owner");
  if (q) { $("mint").value = q; lookup(); }
}
