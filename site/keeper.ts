import { getRef } from "./ref";
import { HOLDER_TEXT, HOLDER_CUT } from "../netlify/lib/holder.mjs";
import { genomePicker, genomeSetting, routerCheckbox, GenomeChoice } from "./genome-ui";
import { hookSettings, mergeChains, normalizeHookState, isAddr, shortAddr as shortHex, liveUrl } from "./evm-hook-lib.mjs";
// the SOL-only wall (beta): only on / off is chosen here; the settings it writes are fixed in netlify/lib/solwall.mjs
import { solWallPolicy, SOL_WALL_LABEL, SOL_WALL_WHAT, SOL_WALL_TRADEOFF, SOL_WALL_NEEDS_SOL } from "../netlify/lib/solwall.mjs";
// Run it on Morph's servers (a hosted keeper, the same steps as /app and /run) next to Download my keeper
import { walletButton, flow, toast, canWalletSend, walletSendOne, walletMoved, fromWalletText } from "./wallet";
import { hostedPlan, hostedDeposit, startOptions, signHosted, listKeepers, keeperFor, waitForKeeper, sendDeposit, parseAmount, keeperFunds, retryWarning,
  hostedErrorText, hostedDisclosure, hostedFull, statusView, STATUS_TEXT, HOSTED_MIN_SOL, OWNER_MIN_SOL, TX_FEE_SOL } from "./hosted-flow.mjs";
import { HOSTED_LABEL, DOWNLOAD_LABEL, hostedHelp, downloadHelp, hostedAsks, wireHelp } from "./run-choice.mjs";
declare const solanaWeb3: any;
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
node --no-deprecation PROGRAM\r
echo.\r
echo Morph Keeper stopped.\r
pause\r
`;
const SH = `#!/bin/sh
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "Morph Keeper needs Node.js 20 or newer: https://nodejs.org"; exit 1; }
node --no-deprecation PROGRAM
`;
const run = (t: string, prog: string) => t.replace("PROGRAM", prog);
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
- If a wallet referred you (feeSplit.referrer), 2 of the treasury's 5 points go to that wallet instead. You pay the same either way.
- Holder rate: if this wallet holds ${HOLDER_TEXT.min} Morph or more, Morph's cut is ${HOLDER_TEXT.holder} instead of ${HOLDER_TEXT.normal}
  (a referrer keeps its 2 points; the treasury takes the rest of the cut). The keeper checks the wallet at most every
  6 hours and starts the holder rate once two checks at least 6 hours apart both see it. The rest stays in your wallet.
- The keeper only signs a treasury transfer to that exact address and for at most what it owes.

ARMOR (in settings.json, "armor")
- Range Rescue: if price leaves the shape after the daily re-morph limit is used up, it rebuilds anyway, up to 6 times a day.
- Auto-compound: once LP fees waiting pass "compoundAtSol" and nothing has re-morphed for "compoundEveryHours",
  it claims them and puts them back into the shape.
- Truth Card: your liquidity's value against simply holding what went in, on your dashboard (Armor tab).
- Telegram alerts (optional): put a bot token and chat id in "armor.telegram". The token stays on this computer.

PHASE 2
- Instinct ("swarm.netFitness"): agents are scored on fees minus what price moves took from their positions.
- Fee Ladder ("feeLadder"): with the Backstop's own pool on, more liquidity sits in the 2% pool when the market is
  wild and less when it's calm. It moves at most once an hour, at most half of a pool per move.
- Launch Armor ("launchArmor"): for a pool's first 6 hours, a wider shape easing back to normal, 3 minutes between
  price re-morphs (out of range still rebuilds straight away), 3% slippage and no market-maker top-ups.
- JIT Watch: reads the pool's recent transactions and counts wallets that add liquidity right before swaps and pull
  it out seconds later. Shown on the dashboard; nothing to set.

SPECIES (phase 4)
- "genome": the Shape Genome the Swarm starts from (a Copy-Swarm id "<pool>:<owner>", or a genome object from a file).
  Only set if you picked one on the keeper page. The Swarm keeps evolving it on your own pool.
- "inherit": when Jarvis retires an agent, the newborn takes its width from the best genome of a similar coin. On by default.
- "router": the Multi-pool Router moves liquidity between this coin's pools, toward where its volume trades. Off unless you
  ticked it ("router": { "enabled": true }).

SITE ENGINE ("shape": { "engine": "site" }, off unless you ticked it on the keeper page)
- Instead of the Swarm, the keeper runs the website's shape search itself on this pool's own 5-minute candles
  from Meteora (up to 7 days): it learns on the first 70% and judges on the last 30%, and keeps whichever did
  best there, the evolved shape or a plain Meteora Spot / Curve / Bid-Ask shape.
- Each re-morph is charged what your re-morphs really cost in network fees, so it doesn't pick a shape that
  re-morphs more than it earns. It re-morphs at the shape's own point and searches again before a re-morph that
  price forces, at most every 12 hours ("shape.refreshHours"). The Swarm, quiet/sleep shapes and the Backstop are off.

DEPOSIT AND POLICY (in settings.json)
- "mix": what went into the pool: "sol" (SOL only, the default), "token" (coin only) or "both". The keeper deploys
  exactly that and never swaps. "deposit" records what you put in (SOL, coins, price), so the Truth Card compares
  your liquidity with holding that same mix.
- "coinCap": the most of the position that may sit in your coin (0 to 1). 0 by default, so coin exposure is opt-in.
- "policy": the Evolution 2 rules, evolved in the backtest (/metrics). "mode": "lp" for liquidity on someone else's coin.
  Exits are off ("allowExit": false): it stays in the pool. Set "allowExit": true only if you want it to pull out in a dump.
- "policy.solBelow" (the SOL-only wall, beta; off unless you ticked it): only SOL goes in, as a wall below price that
  buys dips. Your wallet's coin is never put above price. Coin the wall buys ("reoffer": true) goes back on offer above
  price only when price is at or above what it paid. "chaseBins" / "chasePct" (10 and 5): how far price must climb
  above the wall before following it up is forced. Trade-off: fewer fees, a bigger bet on the coin, and once the
  wall's SOL is spent a long dump runs through it. To turn it on or off later, set "solBelow" in "policy" to true or
  false and restart the keeper; turned on, it switches over once at its next round (the coin in the pool comes out
  and stays in your wallet, the SOL goes back in as the wall).
- "marketMaker": off unless you turned it on; then it adds coin from your wallet above price.

RISK
- LP can lose money compared with just holding when the price moves a lot. Fees don't always make up for it.
- Only add what you can afford to lose. Not financial advice.

SAFETY
- Your private key never leaves this computer. Morph builds the transactions; this program signs them here.
- It only signs transactions paid by your own wallet, and refuses any other key.
- Max 24 re-morphs per day (set on the keeper page before you download; also in settings.json).
- Anyone with dev-key.txt controls your wallet. Never share it, upload it, or send it to anyone.
`;
const NET: Record<string, { name: string; dex: string; dexName: string; native: string }> = {
  robinhood: { name: "Robinhood Chain", dex: "uniswap", dexName: "Uniswap v3", native: "ETH" },
  bsc: { name: "BNB Chain", dex: "pancake", dexName: "PancakeSwap v3", native: "BNB" },
  base: { name: "Base", dex: "", dexName: "Uniswap v4 (Morph Hook only)", native: "ETH" }, // hook mode only: no v3 keeper on Base
};
const readmeEVM = (sym: string, net: string, wallet: string, create: boolean) => { const n = NET[net]; return `MORPH EVM KEEPER - keeps your ${sym} Morph liquidity evolving 24/7 on ${n.name} (${n.dexName}), from your own computer

SETUP (one time)
1. In your wallet app (MetaMask, Rabby...), open the wallet ${wallet.slice(0, 6)}...${wallet.slice(-4)} and export its private key.
2. Open evm-key.txt in this folder, replace the line with the key, save, close.
3. Keep some ${n.native} in that wallet for gas (the keeper leaves "gasReserve" untouched), plus the budget in settings.json.
4. Windows: double-click "Start Morph Keeper". (The first time it may install Node.js; then run it again.)
   Mac/Linux: run ./start-morph-keeper.sh in a terminal (needs Node.js 20+).

WHAT IT DOES
- First run: puts your budget ("budget" in settings.json) into the coin's ${n.dexName} pool as the Swarm's shape:
  your ${n.native} in ranges below price, your coins in ranges above. Each agent (Scalper, Flank, Backstop) gets its share.
- Every minute it checks the pool. When price drifts 60% of the way to the shape's edge, or the Swarm evolves,
  it pulls the positions (collecting the fees) and rebuilds the shape around the new price.
- Every hour the Swarm evolves from the fees each agent earned, and Jarvis retires agents and lineages that keep failing.
${create ? `- This coin has no ${n.dexName} pool yet, only a v2 pair (like a graduated Four.meme coin). "createPool" is on, so the
  keeper opens a 1% v3 pool at the v2 price, after checking the v2 price holds steady.
` : ""}- It never adds liquidity while the v3 price is more than 2% off the coin's v2 price ("maxV2Deviation").
- After a big pump the rebuilt shape may hold only ${n.native} (below price): it buys back on dips. Swapping back to coin
  is not in this version.
- Everything it does is written to keeper-log.txt. To stop: close the window.

SAFETY
- Your private key never leaves this computer. Morph builds the transactions; this program checks every one and signs here.
- It only signs: approving the coin to the ${n.dexName} position manager (for at most what the shape needs), and calls to
  that position manager that mint positions to YOUR wallet, remove YOUR positions, and pay everything back to YOU.
  The position manager's address is built into the keeper; the site cannot change it.
- Max 24 re-morphs per day (set on the keeper page before you download; also in settings.json).
- LP can lose money compared with just holding when price moves a lot. Not financial advice.
- Anyone with evm-key.txt controls your wallet. Never share it, upload it, or send it to anyone.
`; };
// Morph Hook (beta) keeper: the keeper wallet only calls reshape / setFee on the hook, for this one pool (text from keeper-evm hook mode)
const readmeHook = (sym: string, net: string, wallet: string, hook: string) => { const n = NET[net] || { name: net, native: "ETH" }; const w = wallet ? `${wallet.slice(0, 6)}...${wallet.slice(-4)}` : "the address you set as keeper on /evm"; return `MORPH HOOK KEEPER (BETA) - keeps your ${sym} Morph Hook vault evolving 24/7 on ${n.name} (Uniswap v4), from your own computer

SETUP (one time)
1. Pick the wallet that will be the keeper (${w}). A fresh wallet is best: it never holds the vault's funds.
2. On morphliquidity.fun/evm, with the vault OWNER wallet, set this wallet as the vault's keeper (Set keeper).
3. Export the keeper wallet's private key, open evm-key.txt in this folder, replace the line with the key, save, close.
4. Keep a little ${n.native} in the keeper wallet for gas. It needs nothing else.
5. Windows: double-click "Start Morph Keeper". Mac/Linux: run ./start-morph-keeper.sh (needs Node.js 20+).

WHAT IT DOES
- The vault's funds stay inside the Morph Hook contract (${hook}). The keeper never holds them and can't withdraw them.
- Every minute it reads the pool price and the vault. It reshapes the vault's liquidity into the Swarm's shape
  (up to 8 ranges: Scalper on price, Flank and Backstop on each side), only when price has drifted, the Swarm evolved,
  or new funds were deposited. Each reshape collects the fees and puts them back to work (compounding).
- Every reshape has to pay for itself: it waits until the fees earned since the last one cover 1.5x its gas
  (measured from the keeper's own receipts), at most 8 a day ("remorph" in settings.json).
  One exception, for safety: while the pool price is away from the hook's slow reference price, it reshapes in
  every allowed 10-minute window even if the fees don't cover the gas yet (stale ranges there can be exploited).
- It sets the pool's swap fee from how much the price moves: lower in calm hours, higher in volatile ones, inside the
  bounds the owner set (default 0.05% to 2%), at most double or half per change, at most once every 5 minutes.
  ("dynamicFee": { "enabled": false } in settings.json turns this off; then it only reshapes.)
- Everything is written to keeper-log.txt; report.json holds the Truth Card (value now vs holding what went in).
  The pool's public page (morphliquidity.fun/live, linked from /evm) reads the same numbers straight from the chain.

WHAT IT SIGNS (HOOK MODE)
- Your private key never leaves this computer. The keeper builds and checks every transaction itself and signs here.
- It only signs two calls, both to the Morph Hook address in settings.json ("hook"), with no ${n.native} attached, on ${n.name}
  only, for this one pool ("pool"): reshape (with a 0.5% price band, so a sandwich can't move the price first) and setFee.
  Deposits, withdrawals, approvals, the lock and ownership stay with the owner's wallet.
- The owner can pause the vault or replace the keeper at any time. Withdrawals open after the lock the owner chose.
- If the keeper stops, nothing is lost: the liquidity stays in its last ranges and the fee where it was.

BETA
- Morph Hook is a capped beta: AI-reviewed, not externally audited. LP can lose money compared with holding. Not financial advice.
- Anyone with evm-key.txt controls the keeper wallet. Never share it, upload it, or send it to anyone.
`; };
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

DEPOSIT AND POLICY (in settings.json)
- "mix": what went into the pool: "sol" (SOL only, the default), "token" (coin only) or "both". The keeper deploys
  exactly that and never swaps. "deposit" records what you put in (SOL, coins, price), so the Truth Card compares
  your liquidity with holding that same mix.
- "coinCap": the most of the position that may sit in your coin (0 to 1). 0 by default, so coin exposure is opt-in.
- "policy": the Evolution 2 rules, evolved in the backtest (/metrics). "mode": "coin" for your own coin: it only changes
  the shape's width and how often it re-morphs; it never pulls your liquidity out and never sells your coin.
- "policy.solBelow" (the SOL-only wall, beta; off unless you ticked it): only SOL goes in, as a wall below price that
  buys dips. Your wallet's coin is never put above price. Coin the wall buys ("reoffer": true) goes back on offer above
  price only when price is at or above what it paid. "chaseBins" / "chasePct" (10 and 5): how far price must climb
  above the wall before following it up is forced. Trade-off: fewer fees, a bigger bet on the coin, and once the
  wall's SOL is spent a long dump runs through it. To turn it on or off later, set "solBelow" in "policy" to true or
  false and restart the keeper; turned on, it switches over once at its next round (the coin in the pool comes out
  and stays in your wallet, the SOL goes back in as the wall).
- "marketMaker": off unless you turned it on; then it adds coin from your wallet above price.

ARMOR (in settings.json, "armor")
- Range Rescue: if price leaves the shape after the daily re-morph limit is used up, it rebuilds anyway, up to 6 times a day.
- Auto-compound: once LP fees waiting pass "compoundAtSol" and nothing has re-morphed for "compoundEveryHours",
  it claims them and puts them back into the shape.
- Truth Card: the liquidity's value against simply holding what went in, on the coin's dashboard (Armor tab).
- Telegram alerts (optional): put a bot token and chat id in "armor.telegram". The token stays on this computer.

PHASE 2
- Instinct ("swarm.netFitness"): agents are scored on fees minus what price moves took from their positions.
- Fee Ladder ("feeLadder"): with the Backstop's own pool on, more liquidity sits in the 2% pool when the market is
  wild and less when it's calm. It moves at most once an hour, at most half of a pool per move.
- Launch Armor ("launchArmor"): for a pool's first 6 hours, a wider shape easing back to normal, 3 minutes between
  price re-morphs (out of range still rebuilds straight away), 3% slippage and no market-maker top-ups.
- JIT Watch: reads the pool's recent transactions and counts wallets that add liquidity right before swaps and pull
  it out seconds later. Shown on the dashboard; nothing to set.

SPECIES (phase 4)
- "genome": the Shape Genome the Swarm starts from (a Copy-Swarm id "<pool>:<owner>", or a genome object from a file).
  Only set if you picked one on the keeper page. The Swarm keeps evolving it on your own pool.
- "inherit": when Jarvis retires an agent, the newborn takes its width from the best genome of a similar coin. On by default.
- "router": the Multi-pool Router moves liquidity between this coin's pools, toward where its volume trades. Off unless you
  ticked it ("router": { "enabled": true }).

SITE ENGINE ("shape": { "engine": "site" }, off unless you ticked it on the keeper page)
- Instead of the Swarm, the keeper runs the website's shape search itself on this pool's own 5-minute candles
  from Meteora (up to 7 days): it learns on the first 70% and judges on the last 30%, and keeps whichever did
  best there, the evolved shape or a plain Meteora Spot / Curve / Bid-Ask shape.
- Each re-morph is charged what your re-morphs really cost in network fees, so it doesn't pick a shape that
  re-morphs more than it earns. It re-morphs at the shape's own point and searches again before a re-morph that
  price forces, at most every 12 hours ("shape.refreshHours"). The Swarm, quiet/sleep shapes and the Backstop are off.

SAFETY
- Your private key never leaves this computer. Morph builds the transactions; this program signs them here.
- It only signs transactions paid by your own dev wallet, and refuses any other key.
- Max 24 re-morphs per day (set on the keeper page before you download; also in settings.json).
- Optional extras are off unless you turned them on on the keeper page (or in settings.json): the market maker, the Backstop's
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

// ---- Deposit choice (from /app: &mix=<sol|token|both>&dep=<sol>,<coin>,<price>,<at>) and the Evolution 2 policy ----
type Mix = "sol" | "token" | "both";
const MIXES: Mix[] = ["sol", "token", "both"];
const MIX_NAME: Record<Mix, string> = { sol: "SOL only", token: "Tokens only", both: "SOL + Tokens" };
const QS = new URLSearchParams(location.search);
const urlMix: Mix = (MIXES as string[]).includes(QS.get("mix") || "") ? (QS.get("mix") as Mix) : "sol";
/** What the user put in at deploy, from &dep (price = SOL per coin); null when the link didn't carry it. */
const urlDeposit = (() => {
  const p = (QS.get("dep") || "").split(",").map((x) => Number(x));
  if (p.length < 3 || !p.slice(0, 4).every((x) => Number.isFinite(x) && x >= 0)) return null;
  const r = (x: number) => Number(x.toPrecision(12));
  return { sol: r(p[0]), coin: r(p[1]), price: r(p[2]), at: Math.round(p[3] || 0) || null };
})();
const kMix = (): Mix => { const v = (document.getElementById("ks-mix") as HTMLSelectElement | null)?.value as Mix; return (MIXES as string[]).includes(v) ? v : urlMix; };
// the dev's own coin pool runs "coin" mode (never exits, never sells coin); a community LP on someone else's coin, "lp"
const policyMode = () => (setup?.community ? "lp" : "coin") as "lp" | "coin";
/** settings.policy: the evolved genes shipped with the site (site/policy/<mode>.json), exits always off by default. */
async function kPolicy() {
  const mode = policyMode();
  let file: any = null;
  try { const r = await fetch(`/policy/${mode}.json`); if (r.ok) file = await r.json(); } catch {}
  const genes = file?.genes && typeof file.genes === "object" ? file.genes : undefined;
  // SOL-only wall (beta): off adds nothing, so settings.json is exactly what it was before this choice existed
  return { mode, ...(genes ? { genes } : {}), source: (genes && file?.source) || "default", allowExit: false, ...solWallPolicy(kc("ks-solwall", false)) };
}
/** settings.json keys for the deposit choice: mix, coinCap 0 (coin exposure is opt-in), deposit when the link had it. */
function kMixSettings() {
  const mix = kMix();
  return { mix, coinCap: 0, ...(urlDeposit ? { deposit: urlDeposit } : {}) };
}


// ---- Keeper settings: chosen on this page, written into settings.json for you ----
type KF = { id: string; label: string; def: number | boolean; min?: number; max?: number; step?: number; unit?: string; help?: string };
const num = (f: KF) => `<div class="ksf"><label for="${f.id}">${f.label}${f.unit ? ` <span class="mute">(${f.unit})</span>` : ""}</label><input id="${f.id}" type="number" inputmode="decimal" value="${f.def}" min="${f.min ?? ""}" max="${f.max ?? ""}" step="${f.step ?? "any"}">${f.help ? `<small>${f.help}</small>` : ""}</div>`;
const chk = (f: KF) => `<label class="kck"><input id="${f.id}" type="checkbox"${f.def ? " checked" : ""}> <span>${f.label}${f.help ? `<small>${f.help}</small>` : ""}</span></label>`;
const extra = (id: string, title: string, help: string, fields: KF[], warn = "") =>
  `<div class="kx">${chk({ id, label: title, def: false, help })}<div class="kxf" data-for="${id}" hidden>${fields.map(num).join("")}${warn ? `<p class="small warn">${warn}</p>` : ""}</div></div>`;
function renderKS() {
  if (!setup) return;
  const evm = !!setup.evm, lp = !evm && !!setup.community;
  let h = `<div class="ksg">${num({ id: "ks-trigger", label: "Re-morph when price is this far to the edge", def: 60, min: 30, max: 90, step: 5, unit: "%", help: "Lower re-morphs more often. Higher waits longer." })}
    ${num({ id: "ks-maxday", label: "Max re-morphs per day", def: 24, min: 1, max: 48, step: 1 })}
    ${num({ id: "ks-gen", label: "Swarm evolves every", def: 60, min: 15, max: 240, step: 5, unit: "minutes" })}
    ${num({ id: "ks-slip", label: "Slippage", def: 1, min: 0.5, max: 5, step: 0.5, unit: "%" })}</div>
    ${chk({ id: "ks-jarvis", label: "Jarvis", def: true, help: "Retires agents that keep failing and rolls back bad changes." })}
    ${chk({ id: "ks-net", label: "Instinct: score agents net of price moves", def: true, help: "Agents are judged on fees minus what price moves took from their positions, not raw fees." })}`;
  if (evm) {
    h += `<div class="ksg">${num({ id: "ks-gas", label: "Leave this much for gas", def: setup.hook ? 0.002 : 0.01, min: 0.001, max: 1, step: 0.001, unit: NET[setup.net]?.native || setup.native || "ETH" })}`;
    if (setup.create) h += num({ id: "ks-dev", label: "Don't add liquidity if v3 and v2 prices differ by more than", def: 2, min: 0.5, max: 2, step: 0.5, unit: "%" });
    h += `</div>`;
    if (setup.create) h += chk({ id: "ks-create", label: "Open a v3 pool at the v2 price", def: true, help: "Only after the v2 price holds steady." });
    if (setup.hook) h += chk({ id: "ks-fee", label: "Evolve the fee", def: true, help: "Higher fee in volatile hours, lower in calm ones, always within the bounds the owner set on the hook. Off: the keeper only reshapes." });
  } else {
    h = `<div class="ksg"><div class="ksf"><label for="ks-mix">What's in your liquidity</label><select id="ks-mix">${MIXES.map((m) => `<option value="${m}"${m === urlMix ? " selected" : ""}>${MIX_NAME[m]}</option>`).join("")}</select>
      <small>${QS.get("mix") ? "From the app. " : ""}The keeper re-deploys exactly this and never swaps.</small></div></div>` + h;
    h += chk({ id: "ks-engine", label: "Website engine instead of the Swarm", def: new URLSearchParams(location.search).get("engine") === "site",
      help: "The keeper runs the website's shape search itself, on your pool's own candles from Meteora. It keeps whichever shape scored best on the part of the history it didn't learn from (the evolved shape or a plain Meteora shape), re-morphs at that shape's own point, and searches again before a re-morph that price forces, at most every 12 hours. The Swarm, its quiet and sleep shapes and the Backstop are off in this mode." });
    if (lp) h += `<div class="ksg">${num({ id: "ks-back", label: "Share of your LP fees put back into your shape", def: 50, min: 0, max: 95, step: 5, unit: "%", help: "The rest goes to your wallet. 5% always goes to the Morph treasury." })}
      ${num({ id: "ks-budget", label: "Wallet budget: extra SOL the keeper may ever add from your wallet", def: 0, min: 0, max: 1000, step: 0.1, unit: "SOL", help: "Re-morphs only put back what they took out of your position, plus fees. At 0 the keeper never adds new SOL from your wallet. Above 0 it may move spare wallet SOL into your shape, up to this total, ever." })}</div>`;
    else h += `${chk({ id: "ks-cfees", label: "Put creator fees into the pool", def: true })}<div class="ksg">${num({ id: "ks-topup", label: "…once this much is waiting", def: 0.05, min: 0.01, max: 5, step: 0.01, unit: "SOL" })}${num({ id: "ks-cfpct", label: "…this % of them", def: 100, min: 1, max: 100, step: 1, unit: "%", help: "The rest stays in your wallet." })}</div>`;
    h += `<h4>Armor</h4>`;
    h += chk({ id: "ks-rescue", label: "Range Rescue", def: true, help: "If price leaves the shape after the daily re-morph limit is used up, rebuild anyway (up to 6 times a day)." });
    h += chk({ id: "ks-comp", label: "Auto-compound LP fees", def: true, help: "Claims LP fees and puts them back into the shape once they're worth it." });
    h += `<div class="ksg">${num({ id: "ks-comp-at", label: "…once fees waiting reach", def: 0.03, min: 0.005, max: 5, step: 0.005, unit: "SOL" })}${num({ id: "ks-comp-h", label: "…and nothing re-morphed for", def: 3, min: 0.5, max: 48, step: 0.5, unit: "hours" })}</div>`;
    h += `<div class="ksg"><div class="ksf"><label for="ks-tg-token">Telegram alerts: bot token <span class="mute">(optional)</span></label><input id="ks-tg-token" type="text" autocomplete="off" spellcheck="false" placeholder="123456:ABC…"><small>Make a bot with @BotFather. The token only goes into settings.json on your computer.</small></div>
      <div class="ksf"><label for="ks-tg-chat">Telegram chat id</label><input id="ks-tg-chat" type="text" autocomplete="off" spellcheck="false" placeholder="your chat id"><small>Message your bot once, then get the id from @userinfobot.</small></div></div>`;
    h += chk({ id: "ks-launch", label: "Launch Armor", def: true, help: "For a pool's first 6 hours: a wider shape easing back to normal, 3 minutes between price re-morphs, 3% slippage, no market-maker top-ups." });
    h += chk({ id: "ks-ladder", label: "Fee Ladder", def: true, help: "With the Backstop's own pool on: more liquidity in the 2% pool when the market is wild, less when it's calm. Moves at most once an hour." });
    h += `<h4>Extras <span class="mute">(off unless you turn them on)</span></h4>`;
    h += extra("ks-mm", "Market maker", "Adds coin from your wallet above price, so the coin side keeps up with the SOL side.", [
      { id: "ks-mm-share", label: "Max share of your wallet's coin per top-up", def: 25, min: 1, max: 25, step: 1, unit: "%" },
      { id: "ks-mm-gap", label: "Min time between top-ups", def: 15, min: 15, max: 1440, step: 5, unit: "minutes" },
      { id: "ks-mm-day", label: "Max coins per day", def: 5000000, min: 0, step: 100000 },
      { id: "ks-mm-total", label: "Max coins in total", def: 10000000, min: 0, step: 100000 }]);
    h += extra("ks-bp", "Backstop's own pool", "A second pool at a higher fee for the Backstop agent. Creating a pool costs a small SOL fee.", [
      { id: "ks-bp-fee", label: "Pool fee", def: 2, min: 1, max: 5, step: 0.5, unit: "%" }]);
    if (!lp) h += extra("ks-ls", "Last Stand", "Burns coin from your wallet during slow declines, sized by the creator fees earned.", [
      { id: "ks-ls-drop", label: "Wakes after the price drops", def: 15, min: 5, max: 50, step: 1, unit: "%" },
      { id: "ks-ls-hours", label: "…over", def: 2, min: 1, max: 24, step: 1, unit: "hours" },
      { id: "ks-ls-wallet", label: "Max share of your wallet's coin per burn", def: 10, min: 1, max: 10, step: 1, unit: "%" },
      { id: "ks-ls-gap", label: "Min time between burns", def: 15, min: 15, max: 1440, step: 5, unit: "minutes" }],
      "Burned coin is gone for good.");
  }
  $("ksf").innerHTML = h;
  // SOL-only wall (beta, Solana only): next to the download button rather than inside Customize, so it's seen
  const wall = document.getElementById("kwall");
  if (wall) wall.innerHTML = evm ? "" : chk({ id: "ks-solwall", label: `${SOL_WALL_LABEL} <span class="mute">(off unless you tick it)</span>`, def: false,
    help: `${esc(SOL_WALL_WHAT)} ${esc(SOL_WALL_TRADEOFF)} <a href="/docs#sol-wall">How it works</a>` });
  $("ksf").querySelectorAll(".kx > .kck input").forEach((c: HTMLInputElement) => {
    const box = $("ksf").querySelector(`.kxf[data-for="${c.id}"]`) as HTMLElement;
    c.addEventListener("change", () => { box.hidden = !c.checked; });
  });
  document.getElementById("ks-mix")?.addEventListener("change", () => renderAuto());
  document.getElementById("ks-solwall")?.addEventListener("change", () => renderAuto());
  // show the limit right away when a number is out of range
  $("ksf").querySelectorAll('input[type="number"]').forEach((el: HTMLInputElement) => {
    el.addEventListener("change", () => { if (el.value.trim() !== "") el.value = String(kv(el.id, Number(el.value))); });
  });
}
// ---- Auto settings: Jarvis reads the coin and fills every setting; Customize overrides any of them ----
const AUTO_FIELDS: [string, string, number][] = [["ks-trigger", "trigger", 100], ["ks-maxday", "maxReMorphsPerDay", 1], ["ks-gen", "generationMinutes", 1],
  ["ks-slip", "slippagePct", 1], ["ks-comp-at", "compoundAtSol", 1], ["ks-comp-h", "compoundEveryHours", 1]];
let auto: any = null; const locked = new Set<string>();
async function loadAuto() {
  auto = null; locked.clear();
  const box = $("kauto"), cust = $("kcust") as HTMLDetailsElement;
  if (!setup || setup.evm || !setup.pool) { box.innerHTML = ""; cust.open = true; return; }
  cust.open = false;
  box.innerHTML = `<div class="ka"><b>Auto</b> <span class="mute small">Jarvis is reading your coin…</span></div>`;
  try {
    const r = await fetch(`/api/autotune?pool=${encodeURIComponent(setup.pool)}`); const j = await r.json();
    if (!r.ok) throw new Error(j.error || "couldn't read the coin");
    auto = j;
    for (const [id, key, k] of AUTO_FIELDS) { const el = document.getElementById(id) as HTMLInputElement | null; if (el && j.settings[key] != null) el.value = String(Math.round(j.settings[key] * k * 1000) / 1000); }
    for (const [id, key] of [["ks-rescue", "rangeRescue"], ["ks-launch", "launchArmor"], ["ks-ladder", "feeLadder"]]) { const el = document.getElementById(id) as HTMLInputElement | null; if (el) el.checked = !!j.settings[key]; }
    for (const [id, key] of AUTO_FIELDS) document.getElementById(id)?.addEventListener("change", () => { locked.add(key); renderAuto(); });
    renderAuto();
  } catch (e: any) {
    box.innerHTML = `<div class="ka"><b>Auto</b><p class="small mute" style="margin:6px 0 0">Couldn't read the coin right now (${esc(e?.message ?? e)}), so the standard settings are filled in. The keeper re-tunes itself once it's running.</p><p class="small mute" style="margin:6px 0 0">${esc(policyLine())}</p></div>`;
  }
}
const policyLine = () => `Deposit: ${MIX_NAME[kMix()]}, nothing swapped. Rules: ${policyMode() === "coin" ? "your coin's pool, so it never pulls out and never sells your coin" : "stays in the pool (exits off)"}.${kc("ks-solwall", false) ? " SOL-only wall: on (SOL below price only)." : ""}${QS.get("genome") ? " Starts from the genome in your link." : ""}`;
function renderAuto() {
  if (!auto) return;
  const why = auto.reasons.map((x: string) => `<li>${esc(x)}</li>`).join("");
  $("kauto").innerHTML = `<div class="ka"><b>Auto: Jarvis set everything for ${esc(auto.symbol || "this coin")}</b>
    <p class="small mute" style="margin:6px 0 0">Nothing to fill in. He re-checks the coin every day once the keeper runs and re-tunes it.${locked.size ? ` You changed ${locked.size} setting${locked.size > 1 ? "s" : ""}; ${locked.size > 1 ? "those stay" : "that stays"} the way you set ${locked.size > 1 ? "them" : "it"}.` : ""}</p>
    <ul>${why}<li>${esc(policyLine())}</li></ul></div>`;
}
// ---- Species (phase 4): start the Swarm from a genome, inherited newborns, the opt-in Multi-pool Router ----
let keeperGenome: GenomeChoice | null = null;
function renderSpecies() {
  const box = $("kspecies") as HTMLElement;
  keeperGenome = null;
  const head = document.getElementById("kspecies-h"); if (head) head.hidden = !setup || !!setup.evm;
  if (!setup || setup.evm) { box.innerHTML = ""; return; }
  box.innerHTML = `<div id="kgenome"></div>
    <label class="kck"><input id="ks-inherit" type="checkbox" checked> <span>Newborns inherit<small>When Jarvis retires an agent, the newborn takes its width from the best genome of a coin like this one (Copy-Swarm), instead of a random width.</small></span></label>
    ${routerCheckbox("ks-router")}`;
  genomePicker($("kgenome"), {
    initial: new URLSearchParams(location.search).get("genome"),
    onChange: (c) => { keeperGenome = c; },
    note: "The keeper starts its Swarm from this genome (widths and shares) and keeps evolving it on your pool. A Copy-Swarm genome goes into settings.json as its id and gives its creator credit; a file goes in as the genome itself.",
  });
}
/** Species keys for settings.json: genome only when chosen, router only when ticked. */
function kSpecies() {
  const g = genomeSetting(keeperGenome);
  return { ...(g !== undefined ? { genome: g } : {}), inherit: { enabled: kc("ks-inherit", true) }, ...(kc("ks-router", false) ? { router: { enabled: true } } : {}) };
}
const showDl = (v: boolean) => { $("dl").hidden = !v; $("kset").hidden = !v; if (v) { renderKS(); renderSpecies(); loadAuto(); } };
// a number field clamped to its own min/max; the default when empty
const kv = (id: string, d: number) => {
  const el = document.getElementById(id) as HTMLInputElement | null; if (!el) return d;
  let x = Number(el.value); if (!isFinite(x) || el.value.trim() === "") return d;
  if (el.min !== "") x = Math.max(Number(el.min), x); if (el.max !== "") x = Math.min(Number(el.max), x); return x;
};
const kc = (id: string, d: boolean) => { const el = document.getElementById(id) as HTMLInputElement | null; return el ? el.checked : d; };
function kBase() {
  return { checkEverySeconds: 60, trigger: kv("ks-trigger", 60) / 100, maxReMorphsPerDay: Math.round(kv("ks-maxday", 24)), slippagePct: kv("ks-slip", 1),
    swarm: { enabled: !kc("ks-engine", false), generationMinutes: Math.round(kv("ks-gen", 60)), netFitness: kc("ks-net", true) }, jarvis: { enabled: kc("ks-jarvis", true) },
    ...(kc("ks-engine", false) ? { shape: { engine: "site" } } : {}) };
}
function kArmor() {
  const tok = ((document.getElementById("ks-tg-token") as HTMLInputElement | null)?.value || "").trim();
  const chat = ((document.getElementById("ks-tg-chat") as HTMLInputElement | null)?.value || "").trim();
  return { armor: { enabled: true, rangeRescue: kc("ks-rescue", true), rescuePerDay: 6, autoCompound: kc("ks-comp", true), compoundAtSol: kv("ks-comp-at", 0.03), compoundEveryHours: kv("ks-comp-h", 3),
    telegram: tok && chat ? { botToken: tok, chatId: chat } : undefined },
    launchArmor: { enabled: kc("ks-launch", true) }, feeLadder: { enabled: kc("ks-ladder", true) } };
}
function kExtras() {
  const mm = kc("ks-mm", false), bp = kc("ks-bp", false), ls = kc("ks-ls", false);
  return {
    marketMaker: mm ? { enabled: true, maxShareOfWalletPerTopUp: kv("ks-mm-share", 25) / 100, minMinutesBetween: kv("ks-mm-gap", 15), maxPerDay: kv("ks-mm-day", 5e6), maxTotal: kv("ks-mm-total", 1e7) } : { enabled: false },
    backstopPool: bp ? { enabled: true, feePct: kv("ks-bp-fee", 2), binStep: 100 } : { enabled: false },
    lastStand: ls ? { enabled: true, dropPct: kv("ks-ls-drop", 15), hours: kv("ks-ls-hours", 2), maxWalletPct: kv("ks-ls-wallet", 10), minMinutes: kv("ks-ls-gap", 15) } : { enabled: false },
  };
}

const isEVM = () => $("net").value !== "solana";
async function lookupEVM() {
  const net = $("net").value, n = NET[net], coin = $("mint").value.trim(), owner = $("owner").value.trim();
  const ADDR = /^0x[0-9a-fA-F]{40}$/;
  if (!ADDR.test(coin)) return log("Paste the coin's 0x address.", "err");
  if (!ADDR.test(owner)) return log("Paste your wallet's 0x address (the keeper only signs for that wallet).", "err");
  log(`Looking up the coin's ${n.dexName} pool on ${n.name}…`);
  try {
    const r = await fetch(`/api/evm/pool?chain=${net}&dex=${n.dex}&coin=${coin}&owner=${owner}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "lookup failed");
    $("log").innerHTML = "";
    const sym = j.coin?.symbol || "coin";
    if (j.pool) log(`${esc(n.dexName)} pool found: ${esc(sym)}/${esc(n.native)} at ${j.pool.feePct}% fee, price ${esc(String(Number(j.pool.price).toPrecision(4)))} ${esc(n.native)}. ${j.positions.length ? `You already have ${j.positions.length} positions there; the keeper adopts them.` : "The keeper deploys your budget there."}`, "ok");
    else if (j.v2) log(`No ${esc(n.dexName)} pool yet, but the coin trades in a v2 pair at ${esc(String(Number(j.v2.price).toPrecision(4)))} ${esc(n.native)}. The keeper will open a 1% v3 pool at that price (createPool on).`, "ok");
    else return log(`This coin has no ${esc(n.dexName)} pool and no v2 pair against ${esc(n.native)}.`, "err");
    if (!j.pool && !(Number($("bn").value) > 0 || Number($("bc").value) > 0)) log("Set a budget above, so the keeper knows how much to put in.", "err");
    setup = { evm: true, net, coin, wallet: owner, sym, create: !j.pool && !!j.v2, hasPositions: !!j.positions?.length };
    showDl(true);
  } catch (err: any) { log(esc(err?.message ?? err), "err"); }
}
// ---- Morph Hook (beta): /keeper?mode=hook&chain=&hook=&coin=[&owner=&keeper=&ts=] from /evm ----
const hookQ = () => QS.get("mode") === "hook" && isAddr(QS.get("hook") || "") && isAddr(QS.get("coin") || QS.get("mint") || "");
let hookMode = false;
async function lookupHook() {
  const chain = QS.get("chain") || "", hook = QS.get("hook")!, coin = ($("mint").value.trim() || QS.get("coin") || QS.get("mint") || "");
  if (!isAddr(coin)) return log("Paste the coin's 0x address.", "err");
  const keeperQ = QS.get("keeper") || "", ownerQ = QS.get("owner") || "";
  let chains = mergeChains(null), s: any = null, why = "";
  try { const r = await fetch("/api/evm-hook"); if (r.ok) { const j = await r.json(); chains = mergeChains(j.chains || j); } } catch {}
  const c: any = chains[chain];
  if (!c) return log(`Unknown chain "${esc(chain)}". Open this from the Morph Hook panel on <a href="/evm?mode=hook">/evm</a>.`, "err");
  if (c.hook && c.hook.toLowerCase() !== hook.toLowerCase()) return log(`That hook address isn't Morph Hook's on ${esc(c.name)}. Open this from <a href="/evm?mode=hook">/evm</a> again.`, "err");
  try {
    const tsQ = Number(QS.get("ts") || 0), r = await fetch(`/api/evm-hook?chain=${encodeURIComponent(chain)}&coin=${coin}&hook=${hook}${Number.isInteger(tsQ) && tsQ > 0 ? `&tickSpacing=${tsQ}` : ""}`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
    s = normalizeHookState(j);
  } catch (e: any) { why = e?.message || String(e); }
  const ts = Number(s?.tickSpacing || QS.get("ts") || 0);
  const keeper = isAddr(keeperQ) ? keeperQ : s?.keeper || "", owner = isAddr(ownerQ) ? ownerQ : s?.owner || "";
  $("log").innerHTML = "";
  if (s && !s.official) return log(`${c.hook ? "That hook address isn't Morph Hook" : "Morph Hook isn't deployed"} on ${esc(c.name)}${c.hook ? "" : " yet"}. Open this from <a href="/evm?mode=hook">/evm</a> again.`, "err");
  if (s && !s.exists) return log(`No Morph Hook pool for this coin on ${esc(c.name)} yet. Create it on <a href="/evm?mode=hook&chain=${esc(chain)}&coin=${esc(coin)}">/evm</a> first.`, "err");
  if (!ts) return log(`Couldn't read the pool just now${why ? ` (${esc(why)})` : ""}. Try again in a minute.`, "err");
  if (s) log(`Morph Hook pool on ${esc(c.name)}: ${esc(s.coin.symbol)}/${esc(s.native.symbol)}, fee now ${s.fee != null ? s.fee / 10000 + "%" : "—"}. Owner <code>${esc(shortHex(owner))}</code>, keeper ${keeper ? `<code>${esc(shortHex(keeper))}</code>` : "not set yet"}.`, "ok");
  else log(`Using the pool settings from the link (couldn't read the pool just now: ${esc(why)}).`);
  if (!keeper) log(`Set the keeper wallet on <a href="/evm?mode=hook&chain=${esc(chain)}&coin=${esc(coin)}">/evm</a> first (step 4), or the hook will refuse this keeper's moves.`, "err");
  setup = { evm: true, hook: true, net: chain, chainName: c.name, native: s?.native?.symbol || c.native, hookAddr: hook, coin, wallet: keeper, owner, tickSpacing: ts, sym: s?.coin?.symbol || "coin" };
  showDl(true);
}
async function downloadHook() {
  const btn = $("dl"); btn.disabled = true;
  try {
    log("Building your Morph Hook keeper folder…");
    const settings = hookSettings({ chain: setup.net, hook: setup.hookAddr, coin: setup.coin, keeper: setup.wallet, owner: setup.owner, tickSpacing: setup.tickSpacing,
      extra: { allowChain: true, gasReserve: kv("ks-gas", 0.002), dynamicFee: { enabled: kc("ks-fee", true) }, ...kBase() } });
    const prog = await fetch("/keeper/morph-evm-keeper.mjs");
    if (!prog.ok) throw new Error("couldn't load the keeper program");
    const sym = ($("sym").value.trim() || setup.sym || "coin").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10) || "COIN";
    const enc = new TextEncoder(), name = `MorphHookKeeper-${sym}-${setup.net}`, dir = `${name}/`;
    const blob = zip([
      { name: dir + "morph-evm-keeper.mjs", data: new Uint8Array(await prog.arrayBuffer()) },
      { name: dir + "settings.json", data: enc.encode(JSON.stringify(settings, null, 2)) },
      { name: dir + "evm-key.txt", data: enc.encode("PASTE YOUR KEEPER WALLET PRIVATE KEY HERE (replace this whole line)\n") },
      { name: dir + "Start Morph Keeper.bat", data: enc.encode(run(BAT, "morph-evm-keeper.mjs")) },
      { name: dir + "start-morph-keeper.sh", data: enc.encode(run(SH, "morph-evm-keeper.mjs")) },
      { name: dir + "README.txt", data: enc.encode(readmeHook(sym, setup.net, setup.wallet || "", setup.hookAddr)) },
    ]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = `${name}.zip`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    log(`Downloaded <b>${esc(name)}.zip</b>. Unzip it, paste the keeper wallet's key into evm-key.txt, then start it.`, "ok");
    log(`Watch it on <a href="${esc(liveUrl({ chain: setup.net, hook: setup.hookAddr, coin: setup.coin }))}">the pool's live page</a>.`);
  } catch (err: any) { log(esc(err?.message ?? err), "err"); }
  finally { btn.disabled = false; }
}
async function downloadEVM() {
  if (setup.hook) return downloadHook();
  const n = NET[setup.net], btn = $("dl"); btn.disabled = true;
  try {
    const budget = { native: Number($("bn").value) || 0, coin: Number($("bc").value) || 0 };
    if (!setup.hasPositions && !(budget.native > 0 || budget.coin > 0)) throw new Error("Set a budget first (native and/or coins to put in).");
    log("Building your EVM keeper folder…");
    const prog = await fetch("/keeper/morph-evm-keeper.mjs");
    if (!prog.ok) throw new Error("couldn't load the keeper program");
    const sym = ($("sym").value.trim() || setup.sym || "coin").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10) || "COIN";
    const settings = { site: "https://morphliquidity.fun", chain: setup.net, dex: n.dex, coin: setup.coin, wallet: setup.wallet, budget,
      createPool: setup.create && kc("ks-create", true), poolFee: 10000, maxV2Deviation: kv("ks-dev", 2) / 100, gasReserve: kv("ks-gas", 0.01),
      binPct: 1, ...kBase() };
    const enc = new TextEncoder(), dir = `MorphKeeper-${sym}-${setup.net}/`;
    const blob = zip([
      { name: dir + "morph-evm-keeper.mjs", data: new Uint8Array(await prog.arrayBuffer()) },
      { name: dir + "settings.json", data: enc.encode(JSON.stringify(settings, null, 2)) },
      { name: dir + "evm-key.txt", data: enc.encode("PASTE YOUR WALLET PRIVATE KEY HERE (replace this whole line)\n") },
      { name: dir + "Start Morph Keeper.bat", data: enc.encode(run(BAT, "morph-evm-keeper.mjs")) },
      { name: dir + "start-morph-keeper.sh", data: enc.encode(run(SH, "morph-evm-keeper.mjs")) },
      { name: dir + "README.txt", data: enc.encode(readmeEVM(sym, setup.net, setup.wallet, setup.create)) },
    ]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = `MorphKeeper-${sym}-${setup.net}.zip`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    log(`Downloaded <b>MorphKeeper-${esc(sym)}-${esc(setup.net)}.zip</b>. Unzip it, paste your wallet's key into evm-key.txt, then start it.`, "ok");
  } catch (err: any) { log(esc(err?.message ?? err), "err"); }
  finally { btn.disabled = false; }
}

const holderPct = (x: number) => `${Math.round(x * 1000) / 10}%`; // Morph cut shares, e.g. 2.5%
/** The pool a link asked for (/me's cards: ?mint=&pool=), while the coin box still holds that link's coin; else "". */
const linkPool = (mint: string) => { const p = QS.get("pool") || ""; return mint === QS.get("mint") && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(p) ? p : ""; };
let lookupSeq = 0; // bumped on every lookup, so a slow holder check can't add a line to a newer one
async function lookup(e?: Event) {
  e?.preventDefault();
  const seq = ++lookupSeq;
  $("log").innerHTML = ""; setup = null; showDl(false); hideChoice();
  if (hookMode) return lookupHook();
  if (isEVM()) return lookupEVM();
  const mint = $("mint").value.trim(), owner = $("owner").value.trim();
  if (!mint) return log("Paste your coin's address.", "err");
  await lookupSol(mint, owner);
  // a newer lookup (e.g. the saved-wallet retry below) shows its own
  if (seq === lookupSeq) await showChoice(mint);
}
async function lookupSol(mint: string, owner: string) {
  noDownloadWhy = "";
  log(owner ? "Looking up the coin and your Morph liquidity in its pool…" : "Looking up the coin, its dev wallet and its Morph pool…");
  try {
    const ref = getRef(owner || undefined);
    const r = await fetch(`/api/keeper-setup?mint=${encodeURIComponent(mint)}${owner ? `&owner=${encodeURIComponent(owner)}` : ""}${owner && ref ? `&ref=${ref}` : ""}${linkPool(mint) ? `&pool=${linkPool(mint)}` : ""}`);
    const j = await r.json();
    // No wallet typed: if this browser has connected a wallet that isn't the coin's dev, it's an LP's own liquidity
    if (!owner) {
      let saved = ""; try { saved = localStorage.getItem("morph_wallet") || ""; } catch {}
      if (saved && (!r.ok || !j.ready || j.devWallet !== saved)) {
        $("owner").value = saved; ($("more") as HTMLDetailsElement).open = true;
        return lookup();
      }
      if (!r.ok || !j.ready) { noDownloadWhy = `${esc(j.error || j.next || "lookup failed")} If you added liquidity yourself, paste your wallet address under "Not the dev" (or connect it on My positions) and try again.`; return; }
    }
    if (!r.ok) { noDownloadWhy = esc(j.error || "lookup failed"); return; }
    $("log").innerHTML = "";
    if (j.community) log(`Community LP keeper for your wallet <code>${esc(short(j.wallet))}</code>. Download keeper fee split: 50% back into your shape, 45% to you, 5% to Morph${j.referrer ? ` (3% to the treasury, 2% to <code>${esc(short(j.referrer))}</code>, who referred you)` : " (the treasury)"}.`);
    else log(`Dev wallet: <code>${esc(short(j.devWallet))}</code> (the wallet that launched the coin).`);
    // Holder rate (Phase 9): a community LP whose wallet holds 2,000,000+ Morph pays half of Morph's cut. Best effort,
    // 4 s at most, and never holds up the rest of setup (a line from an older lookup is dropped).
    if (j.community) {
      const seq = lookupSeq;
      fetch(`/api/holder?wallet=${encodeURIComponent(j.wallet)}`, { signal: AbortSignal.timeout(4000) }).then((r) => r.json()).then((h) => {
        if (seq !== lookupSeq || !h || h.wallet !== j.wallet || h.holder !== true) return;
        log(`Holder rate: this wallet holds ${esc(Math.floor(Number(h.balance) || 0).toLocaleString("en-US"))} Morph, so Morph's cut is ${HOLDER_TEXT.holder} instead of ${HOLDER_TEXT.normal}${j.referrer ? ` (${holderPct(Math.min(Number(j.referralShare) || 0.02, HOLDER_CUT))} to your referrer, ${holderPct(Math.max(0, HOLDER_CUT - (Number(j.referralShare) || 0.02)))} to the treasury)` : ""}. The keeper starts it once it has seen the Morph held on two checks 6 hours apart.`, "ok");
      }).catch(() => { /* no holder line: the normal cut is shown above */ });
    }
    // no Morph liquidity in this wallet yet: only the download keeper needs it (Morph's servers put a new deposit in)
    if (!j.ready) { noDownloadWhy = `${esc(j.next)} <a href="/app?pool=${esc(j.mint)}">Open it in the Morph app</a>.`; return; }
    const p = j.pools.find((x: any) => x.pool === j.pool) || j.pools[0];
    const v = p.valueSol != null ? `worth about ${p.valueSol} SOL` : `${p.sol} SOL`;
    log(`Morph pool: <code>${esc(short(j.pool))}</code> · ${p.positions} positions · ${v}.`, "ok");
    if (j.pools.some((x: any) => x.role === "backstop")) log("The Backstop's 2% pool is run by this same keeper, so there's nothing extra to set up for it.");
    setup = j;
    showDl(true);
  } catch (err: any) { noDownloadWhy = esc(err?.message ?? err); }
}

// ---- the two ways side by side: Run it on Morph's servers (primary) and Download my keeper, each with a "?" ----
let noDownloadWhy = ""; // why Download my keeper can't be built for this lookup (HTML), shown when it's pressed
let hosted: { pool: string; coin: string; price: number; solWall: boolean } | null = null;
let hBusy = false, statusSeq = 0;
// the connected wallet (set only by the header button's callback below; it doesn't change while a hosted press is running)
let wallet: { provider: any; address: string } | null = null, walletBtn: ReturnType<typeof walletButton>;
const kset = () => $("kset") as HTMLElement;
/** Put Download my keeper back in Keeper settings (EVM and the Hook use it there) and hide the choice card. */
function hideChoice() {
  hosted = null;
  const dl = $("dl") as HTMLButtonElement;
  if (dl.parentElement !== kset()) { kset().insertBefore(dl, $("kcust")); dl.className = "btn primary"; dl.textContent = DOWNLOAD_LABEL; }
  $("hrun").hidden = true; $("hrun").innerHTML = "";
}
const hSay = (html: string, cls = "") => { const el = document.getElementById("hstat"); if (el) el.innerHTML = `<div class="${cls}">${html}</div>`; };
async function showChoice(mint: string) {
  const seq = lookupSeq;
  let find: any = null, why = "";
  const want = setup?.pool || linkPool(mint); // the pool shown above, or the one the link named
  try {
    const r = await fetch(`/api/hosted?find=${encodeURIComponent(mint)}${want ? `&pool=${encodeURIComponent(want)}` : ""}`);
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.pool) find = j; else why = j.error || "Couldn't find a Meteora coin/SOL pool for this coin.";
  } catch { why = "Couldn't reach Morph just now. Press Find my pool again."; }
  if (seq !== lookupSeq) return;
  if (!setup) $("log").innerHTML = ""; // the "Looking up…" line: the card below says what's possible
  if (find && find.hosted?.ok === false) why = `Morph's servers can't run this pool: ${find.hosted.why || "it isn't supported yet."}`;
  // never another pool than the one asked for (the site falls back to the coin's biggest one)
  if (find && want && find.pool !== want) why = find.poolNotSol ? "Morph's servers run coin/SOL pools only, and this pool isn't one." : "Couldn't confirm this pool on Meteora just now. Press Find my pool again.";
  hosted = find && !why ? { pool: find.pool, coin: mint, price: Number(find.price) > 0 ? Number(find.price) : 0, solWall: find.solWall === true } : null;
  let known = wallet?.address || ""; if (!known) try { known = localStorage.getItem("morph_wallet") || ""; } catch {}
  // full: said on the card and on the button, before anything is pressed (asked for this browser's wallet, which may have its place already)
  const full = hosted ? await hostedFull(hosted.pool, known) : null;
  if (seq !== lookupSeq) return;
  const box = $("hrun") as HTMLElement;
  kset().insertBefore($("dl"), $("kcust")); // out of the old card first: replacing the card deletes what's in it
  box.innerHTML = `<h3>Run it 24/7</h3>
    ${hosted ? `<p class="small mute" style="margin:0">Pool <code>${esc(short(hosted.pool))}</code>${find.symbol ? ` · ${esc(find.symbol)} / SOL` : ""}. Both run with Jarvis on Auto.</p>
      <div class="hsolrow"><label for="hsol">SOL to put in <span class="mute">(Morph's servers, at least ${HOSTED_MIN_SOL})</span></label><input id="hsol" type="text" inputmode="decimal" autocomplete="off" placeholder="SOL amount"></div>`
      : `<p class="small err" style="margin:0">${esc(why)}</p>`}
    <div class="runpick"><span><button class="btn primary" type="button" id="hgo"${hosted && !full ? "" : " disabled"}>${full ? "Full right now" : esc(HOSTED_LABEL)}</button>${hostedHelp()}</span><span id="hdlslot"></span></div>
    ${hosted ? `<ul class="hknow">${hostedDisclosure({ coin: mint }).map((x) => `<li>${x}</li>`).join("")}<li>${esc(hostedAsks("enroll"))}</li></ul>` : ""}
    ${full ? `<p class="small err" id="hfull" style="margin:0">${esc(full)}</p>` : ""}
    <div id="hstat" role="status"></div>`;
  // the same Download my keeper button as before (its click still builds the folder), moved next to the hosted one
  const dl = $("dl") as HTMLButtonElement, slot = $("hdlslot");
  dl.className = "btn"; dl.textContent = DOWNLOAD_LABEL; dl.hidden = false; slot.appendChild(dl); slot.insertAdjacentHTML("beforeend", downloadHelp());
  $("hgo").addEventListener("click", () => flow(runHosted)());
  box.hidden = false;
  if (!hosted && noDownloadWhy) log(noDownloadWhy, "err");
  // a wallet this site already knows: say if it has a keeper here on Morph's servers
  if (hosted && known) hostedStatus(known, hosted.pool, mint);
  const how = QS.get("how");
  if (how === "hosted") document.getElementById("hsol")?.focus(); else if (how === "download") dl.focus();
}

/** This wallet's keeper for the pool, as its funds on chain say (an unfunded one is "Waiting for your deposit", never "Running"). */
async function hostedStatus(owner: string, pool: string, mint: string) {
  const seq = ++statusSeq, look = lookupSeq;
  try {
    const rec = keeperFor(await listKeepers(owner), pool); if (!rec) return;
    const v = statusView(rec, null, null, Date.now(), rec.keeper && ["ready", "running"].includes(rec.status) ? await keeperFunds(rec) : null);
    if (seq !== statusSeq || look !== lookupSeq || hBusy) return; // another account, coin or press meanwhile
    hSay(`Your keeper here on Morph's servers: <b>${esc(v.label)}</b>. ${v.waiting ? `Type the SOL above and press ${esc(HOSTED_LABEL)} to send it: nothing new to sign first. ` : ""}Watch it or Stop &amp; withdraw on <a href="/run?coin=${esc(mint)}">Run it here</a>.`);
  } catch { /* no status line: the button still checks everything itself */ }
}

/** Run it on Morph's servers: sign one message (free) when a keeper wallet has to be made or started, then approve one deposit. */
async function runHosted() {
  if (hBusy || !hosted) return;
  const h = hosted;
  const amt = parseAmount(($("hsol") as HTMLInputElement).value, { maxDecimals: 9, what: "SOL" });
  const dep = amt.error ? { sol: 0, error: amt.error } : hostedDeposit({ mix: "sol", sol: amt.value });
  if (dep.error) return hSay(esc(dep.error), "err");
  // the SOL-only wall box applies here too, but only while it's on screen (a hidden box is an older lookup's)
  const boxOn = !$("kset").hidden, wall = boxOn && kc("ks-solwall", false);
  if (wall && !h.solWall) return hSay("The SOL-only wall isn't available on Morph's servers yet. Untick it, or download the keeper.", "err");
  const c = await walletBtn.connect(); if (!c) return;
  const owner = c.address;
  // how it ended; when a switch of account waited for it (which then clears this card), also where it stays
  const end = (html: string, cls: string) => { hSay(html, cls); if (walletMoved(c.provider, owner)) toast(html, cls === "err" ? "err" : "info"); };
  const btn = $("hgo") as HTMLButtonElement; hBusy = true; statusSeq++; btn.disabled = true;
  let keeper: string | null = null;
  try {
    const rec = keeperFor(await listKeepers(owner), h.pool), plan = hostedPlan(rec, "sol");
    if (plan.blocked) throw new Error(plan.blocked);
    // a keeper that's already set up keeps its own wall setting: it's switched on /run, not by a deposit
    if (!plan.sign && wall && rec?.settings?.solBelow !== true) return hSay(`Your keeper for this pool has the SOL-only wall off. Turn it on at <a href="/run?coin=${esc(h.coin)}">Run it here</a>, or untick it to just send the deposit.`, "err");
    // money already there, or a last deposit nobody could confirm: say so before the wallet opens again
    if (rec?.keeper) { const warn = retryWarning(rec.keeper, await keeperFunds(rec)); if (warn && !confirm(`${warn}\n\nSend ${amt.value} SOL?`)) return hSay("Not sent."); }
    const bal = await fetch(`/api/balance?owner=${owner}&mint=${encodeURIComponent(h.coin)}`).then((r) => r.json()).catch(() => ({}));
    const need = Math.max(dep.sol + TX_FEE_SOL, OWNER_MIN_SOL);
    if (bal?.sol != null && !(Number(bal.sol) >= need)) throw new Error(`Wallet ${short(owner)} has ${Math.floor(Number(bal.sol) * 1e4) / 1e4} SOL. It needs about ${need.toFixed(3)} SOL for this.`);
    if (plan.sign) {
      hSay(`${esc(fromWalletText(owner))}. Step 1 of 2: sign in your wallet (free, it moves nothing). ${plan.sign === "enroll" ? "It asks Morph to make your keeper wallet." : "It starts your keeper again."}`);
      const options = startOptions({ mix: "sol", deposit: { sol: dep.sol, coin: 0, price: h.price, at: Date.now() },
        // said either way when it can be: a started-again keeper keeps its own setting while the box isn't on screen
        ...(h.solWall ? { solBelow: boxOn ? wall : plan.sign === "resume" && rec?.settings?.solBelow === true } : {}) });
      await signHosted({ provider: c.provider, owner, action: plan.sign, pool: h.pool, options });
    }
    keeper = rec?.keeper || null;
    if (!keeper) {
      hSay("Making your keeper wallet (about a minute)…");
      keeper = (await waitForKeeper({ owner, pool: h.pool, onStatus: (k: any) => hSay(`${esc(STATUS_TEXT[k.status as keyof typeof STATUS_TEXT] || k.status)}`) })).keeper;
    }
    hSay(`${plan.sign ? "Step 2 of 2: a" : "A"}pprove sending exactly ${esc(String(amt.value))} SOL to your keeper wallet <code>${esc(short(keeper!))}</code> in your wallet.`);
    const sig = await sendDeposit({ provider: c.provider, owner, pool: h.pool, sol: dep.sol, coin: 0, Transaction: solanaWeb3.Transaction, canWalletSend, walletSendOne, expect: { keeper, exact: true } });
    end(`Deposit sent. Morph's servers put it into the pool within a few minutes and run it 24/7; you can close this page. <a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">Deposit</a> · watch it or Stop &amp; withdraw on <a href="/run?coin=${esc(h.coin)}">Run it here</a>.`, "ok");
  } catch (e: any) {
    const again = keeper && e?.deposit === "cancelled" ? ` Your keeper wallet is ready and waiting: press ${esc(HOSTED_LABEL)} again to send the deposit.` : "";
    end(`${esc(hostedErrorText(e))}${again}${e?.sig ? ` <a href="https://solscan.io/tx/${esc(e.sig)}" target="_blank" rel="noopener">See the transaction</a>` : ""}`, "err");
  } finally { hBusy = false; btn.disabled = false; }
}

async function download() {
  if (!setup) { if (noDownloadWhy) log(noDownloadWhy, "err"); return; }
  if (setup.evm) return downloadEVM();
  // the SOL-only wall is built from SOL: a tokens-only keeper would have nothing to build it with
  if (kc("ks-solwall", false) && kMix() === "token") { log(esc(SOL_WALL_NEEDS_SOL), "err"); return; }
  const btn = $("dl"); btn.disabled = true;
  try {
    log("Building your keeper folder…");
    const prog = await fetch("/keeper/morph-keeper.mjs");
    if (!prog.ok) throw new Error("couldn't load the keeper program");
    const sym = ($("sym").value.trim() || "coin").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10) || "COIN";
    const lp = !!setup.community;
    const back = kv("ks-back", 50) / 100;
    const policy = await kPolicy();
    const split: any = { pool: back, owner: Math.round((0.95 - back) * 100) / 100, treasury: 0.05, treasuryWallet: setup.treasury || null };
    if (setup.referrer && setup.treasury) { split.referrer = setup.referrer; split.referral = setup.referralShare || 0.02; }
    const settings: any = lp ? {
      site: "https://morphliquidity.fun", pool: setup.pool, coin: setup.mint, devWallet: setup.wallet,
      ...kBase(), creatorFeesToPool: false, topUpAtSol: 0, feeSplit: split, ...kExtras(), ...kArmor(),
      walletBudgetSol: Math.max(0, kv("ks-budget", 0)), ...(kv("ks-budget", 0) > 0 ? { walletSolReserve: 0.1, sweepMinSol: Math.min(0.2, Math.max(0.01, kv("ks-budget", 0))) } : {}),
      ...kMixSettings(), policy,
      ...kSpecies(),
      auto: { enabled: true, locked: [...locked], profile: auto?.profile || null, at: auto?.at || null },
    } : {
      site: "https://morphliquidity.fun", pool: setup.pool, coin: setup.mint, devWallet: setup.devWallet,
      ...kBase(), creatorFeesToPool: kc("ks-cfees", true), creatorFeesPct: kv("ks-cfpct", 100), topUpAtSol: kv("ks-topup", 0.05), ...kExtras(), ...kArmor(),
      ...kMixSettings(), policy,
      ...kSpecies(),
      auto: { enabled: true, locked: [...locked], profile: auto?.profile || null, at: auto?.at || null },
    };
    const enc = new TextEncoder();
    const dir = `MorphKeeper-${sym}/`;
    const blob = zip([
      { name: dir + "morph-keeper.mjs", data: new Uint8Array(await prog.arrayBuffer()) },
      { name: dir + "settings.json", data: enc.encode(JSON.stringify(settings, null, 2)) },
      { name: dir + "dev-key.txt", data: enc.encode(`PASTE YOUR ${lp ? "" : "DEV "}WALLET PRIVATE KEY HERE (replace this whole line)\n`) },
      { name: dir + "Start Morph Keeper.bat", data: enc.encode(run(BAT, "morph-keeper.mjs")) },
      { name: dir + "start-morph-keeper.sh", data: enc.encode(run(SH, "morph-keeper.mjs")) },
      { name: dir + "README.txt", data: enc.encode(lp ? readmeLP(sym, setup.wallet, split) : readme(sym, setup.devWallet)) },
    ]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = `MorphKeeper-${sym}.zip`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    log(`Downloaded <b>MorphKeeper-${esc(sym)}.zip</b>. Unzip it, paste your ${lp ? "" : "dev "}wallet's key into dev-key.txt, then start it.`, "ok");
    log(`Once it's running, watch it on <a href="/live?coin=${esc(setup.mint)}${lp ? `&owner=${esc(setup.wallet)}` : ""}#keeper">your coin's dashboard</a>.`);
  } catch (err: any) { log(esc(err?.message ?? err), "err"); }
  finally { btn.disabled = false; }
}

{
  // the header button: shows a wallet connected on any page (lookups use it as "your wallet"); press to connect/disconnect
  walletBtn = walletButton($("wallet"), (c) => {
    const old = wallet?.address; wallet = c;
    if (c?.address === old) return;
    // another account, or none: the old one's keeper status and any late answer about it go
    statusSeq++; hSay("");
    if (!c) return;
    // a lookup made for the old account is made again for this one; else just this one's status
    if (old && ["", old].includes($("owner").value.trim())) {
      if ($("owner").value.trim()) $("owner").value = c.address;
      if ($("mint").value.trim() && !isEVM() && !hookMode) { lookup(); return; }
    }
    // a full card is asked again for this wallet: it may have its place already
    if (hosted && document.getElementById("hfull")) showChoice(hosted.coin); else if (hosted) hostedStatus(c.address, hosted.pool, hosted.coin);
  });
  $("f").addEventListener("submit", lookup);
  $("dl").addEventListener("click", download);
  wireHelp();
  const netUI = () => {
    const evm = isEVM();
    $("evmrow").hidden = !evm; if (evm) ($("more") as HTMLDetailsElement).open = true;
    $("mint").placeholder = evm ? "The coin's 0x address" : "Your coin's mint address";
    $("owner").placeholder = evm ? "Your 0x wallet address (required on EVM)" : "Your wallet address, to run a keeper for your own liquidity";
    $("log").innerHTML = ""; setup = null; showDl(false); hideChoice(); hookMode = false;
  };
  $("net").addEventListener("change", netUI);
  const qs = QS, q = qs.get("mint");
  if (qs.get("net") && NET[qs.get("net")!]?.dex) { $("net").value = qs.get("net"); netUI(); }
  if (qs.get("owner")) { $("owner").value = qs.get("owner"); ($("more") as HTMLDetailsElement).open = true; }
  if (hookQ()) { hookMode = true; $("mint").value = qs.get("coin") || qs.get("mint"); lookup(); }
  else if (q) { $("mint").value = q; lookup(); }
}
