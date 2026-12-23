import { walletButton, flow, walletMoved, toast, canWalletSend, walletSendOne, b64ToBytes, signAll, addKeySigs, relay, SETTLE_MS } from "./wallet";
import { getRef } from "./ref";
import { decode, encode, render, Genes, Shape } from "../src/core/genome.js";
import { spot, SOL_DEPTHS, TOKEN_DEPTHS, ONE_SIDED_PREFIX } from "../src/core/presets.js";
import type { Candles } from "../src/core/market.js";
import type { Score } from "../src/core/sim.js";
import { amountsFor, planSegments, withCoinGap } from "../src/deploy/plan.js";
import { poolEconomics } from "../netlify/lib/economics.mjs";
import { genomePicker, genomeParam, genomeSetting, GenomeChoice } from "./genome-ui";
// "Run it on Morph's servers" (a hosted keeper): behind ONE_BUTTON_247 in site/flags.mjs (on). While it's off, the
// button opens the keeper download page as it always has. The steps are shared with /run (site/hosted-flow.mjs).
import { ONE_BUTTON_247 } from "./flags.mjs";
import { hostedFull, hostedAvailable, hostedPlan, hostedDeposit, hostedLiquiditySol, hostedDisclosure, hostedErrorText, keeperFunds, retryWarning, HOSTED_MIN_SOL, startOptions, signHosted, listKeepers, keeperFor, waitForKeeper, sendDeposit, statusView,
  profitCheck, profitInputs, profitSummary, keeperButtonAction, OWNER_MIN_SOL, TX_FEE_SOL, STATUS_TEXT } from "./hosted-flow.mjs";
import { estimateProfit } from "../netlify/lib/profit.mjs";
import { HOSTED_LABEL, DOWNLOAD_LABEL, hostedHelp, downloadHelp, hostedAsks, wireHelp } from "./run-choice.mjs";
import { mountSeeIt } from "./seeit-card";
import { appLink, linkedPoolFor } from "./app-link.mjs";
import { genomePlan, BUILD_MAX_LEGS } from "./genome-shape.mjs";
import { goodToKnow, deploySummaryHtml, severeConfirmHtml, severeFlags } from "./deploy-confirm.mjs";

declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pct = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(2)}%`;
const fmt = (v: number) => (v === 0 ? "0" : Math.abs(v) < 0.001 ? v.toFixed(Math.min(20, 2 - Math.floor(Math.log10(Math.abs(v))))) : v.toLocaleString(undefined, { maximumSignificantDigits: 6 }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface PoolInfo {
  address: string; binStep: number; activeBinId: number; price: number;
  mintX: string; mintY: string; decimalsX: number; decimalsY: number; baseFeePct: number;
  name?: string; symX?: string; symY?: string; reserveUsd?: number; priceUsdY?: number;
  depthY?: number[];
  gtPool?: any; // GeckoTerminal's own record of this pool (24h volume, liquidity, created at), when it has one
}

let pool: PoolInfo | null = null;
let candles: Candles | null = null;
let candleTimes: number[] = []; // unix seconds of each candle in `candles`, for volatility and price change by the clock
let mode: "pool" | "synthetic" | null = null;
let worker: Worker | null = null;
let running = false, finished = false;
let GENS = 50;
let history: { best: number; mean: number }[] = [];
let ghosts: Genes[] = [];
let lastKey = "";
let champ: { genes: Genes; test: Score; shape?: Shape; label?: string } | null = null;
let top: { genes: Genes; fitness: number; origin: string }[] = [];
let presets: { name: string; s: Score; genes?: number[]; shape?: Shape }[] = [];
// the shape on show and on deploy: the evolved one, or a one-sided wall when that tested better
const champShape = (): Shape => champ!.shape ?? decode(champ!.genes);
// What the user puts in on /app: SOL only, the coin only, or both (settings.json `mix`)
type Mix = "sol" | "token" | "both";
const MIX_LABEL: Record<Mix, string> = { sol: "SOL only", token: "tokens only", both: "SOL + tokens" };
// Which pool side a one-sided shape fills: "y" = the bins below the price (token Y), "x" = the bins above (token X)
const sideOf = (s?: Shape | null) => (s?.oneSided as "x" | "y" | undefined);
// Which side holds SOL: bins below the price hold token Y, bins above hold token X. In the usual coin/SOL pool SOL is Y
// (a SOL bid wall sits below the price); in a SOL/coin pool SOL is X, so the same wall sits above (same convention as
// the morphIt sizing below: solIsY = pool.mintY === SOL)
const solXY = (): "x" | "y" => (pool && pool.mintX === SOL ? "x" : "y");
// one-sided rows from the shape search: SOL bid walls (SOL side) and token sell walls (coin side), by the side they fill
const solLadders = () => presets.filter((p) => p.shape && sideOf(p.shape) === solXY());
const coinWalls = () => presets.filter((p) => p.shape && sideOf(p.shape) && sideOf(p.shape) !== solXY());
const meteoraPresets = () => presets.filter((p) => p.genes);
const presetLabel = (name: string, shape?: Shape) => {
  if (!sideOf(shape)) return `Meteora ${name.replace("-R", " ±")} bins`;
  const d = name.match(/(\d+)/)?.[1];
  return sideOf(shape) === solXY() ? `SOL bid wall below the price${d ? `, ${d}% deep` : ""}` : `Token sell wall above the price${d ? `, ${d}% up` : ""}`;
};
// Plan a shape's positions (planSegments plans only the filled side of a one-sided shape, "y" or "x")
const planShape = (s: Shape, maxSeg = 6) => planSegments(s, maxSeg);
// One-sided rows the shape search scores, by name (src/core/presets.ts): "solbid-<d>" fills the Y side (below the
// price), "tokask-<d>" the X side (above). Set by morphIt per deposit choice; undefined = all of them (expert view).
let searchCandidates: string[] | undefined;
const oneSidedNames = (side: "x" | "y") => (side === "y" ? SOL_DEPTHS : TOKEN_DEPTHS).map((d) => `${ONE_SIDED_PREFIX[side]}-${d}`);
// plain decimals for links and fields (never scientific notation, e.g. 0.00000018, not 1.8e-7)
const plain = (v: number) => {
  if (!Number.isFinite(v) || v === 0) return "0";
  const d = Math.max(0, Math.min(20, 9 - Math.floor(Math.log10(Math.abs(v)))));
  return v.toFixed(d).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
};
let doneResolve: ((ok: boolean) => void) | null = null;
let shortCap = 0;
// the connected wallet, and the account this page acts for (it only changes between transactions: wallet.ts flow)
let wallet: any = null, me = "";
// "Start from a genome" (phase 4, Species): when chosen, the deploy uses its Swarm shape instead of the shape search
let genomeChoice: GenomeChoice | null = null;
let genomeBox: ReturnType<typeof genomePicker> | null = null;
let genomeFailOk = ""; // the failed ?genome= link the user already agreed to deploy without

const status = (msg: string, err = false) => { const s = $("status"); s.textContent = msg; s.className = "status" + (err ? " err" : ""); };

// ---------------- market data ----------------
// GeckoTerminal's free API allows ~30 calls a minute, so: cache non-candle lookups,
// back off patiently on 429, and say so plainly instead of failing quietly.
class RateLimited extends Error { rate = true; }
const gtCache = new Map<string, any>();
async function gt(path: string) {
  const cacheable = !path.includes("/ohlcv/");
  if (cacheable && gtCache.has(path)) return gtCache.get(path);
  const waits = [3000, 6000, 10000, 15000, 20000];
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    // straight from the browser (each visitor has their own quota); the site's proxy is the backup
    const r = await fetch(`https://api.geckoterminal.com/api/v2/${path}`, { headers: { accept: "application/json" } })
      .catch(() => fetch(`/api/gt/${path}`, { headers: { accept: "application/json" } }));
    if (r.status === 429) {
      if (attempt === waits.length) break;
      status(`Market-data service is busy, retrying in ${waits[attempt] / 1000}s\u2026`);
      await sleep(waits[attempt]); continue;
    }
    if (!r.ok) throw new Error(`GeckoTerminal ${r.status}`);
    const j = await r.json();
    if (cacheable) gtCache.set(path, j);
    return j;
  }
  throw new RateLimited("The market-data service (GeckoTerminal) is rate-limiting right now. Wait a minute and press Load again.");
}
// swallow ordinary misses, but never hide a rate limit behind "no data"
const soft = <T,>(fallback: T) => (e: any): T => { if (e?.rate) throw e; return fallback; };

const SOL = "So11111111111111111111111111111111111111112";
const gtMint = (id: unknown) => String(id ?? "").replace(/^solana_/, "");

// Pool or token? Pools load directly; for a token we look for its Meteora DLMM pool,
// and offer to create one if it has none.
async function loadPool() {
  const addr = ($("pool") as HTMLInputElement).value.replace(/[^1-9A-HJ-NP-Za-km-z]/g, ""); // drop stray dots, spaces, quotes from pasting
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) return status("That doesn't look like a Solana address.", true);
  setBusy(true);
  $("createpanel").style.display = "none";
  try {
    status("Reading from Meteora…");
    const r = await fetch(`/api/pool?address=${addr}`);
    if (r.ok) { await openPool(await r.json()); return; }
    // not a DLMM pool: treat it as a token
    status("Looking up this token's markets…");
    const tp = await gt(`networks/solana/tokens/${addr}/pools?page=1`).catch(soft(null));
    const pools: any[] = tp?.data ?? [];
    if (!pools.length) throw new Error("That address isn't a Meteora pool, and no markets were found for it as a token.");
    const dlmm = pools.filter((p) => /meteora/i.test(String(p.relationships?.dex?.data?.id)) && !/damm|dbc|dyn/i.test(String(p.relationships?.dex?.data?.id)));
    for (const p of dlmm) {
      const a = String(p.attributes?.address ?? "");
      const pr = await fetch(`/api/pool?address=${a}`);
      if (pr.ok) { ($("pool") as HTMLInputElement).value = a; await openPool(await pr.json(), addr); return; }
    }
    await offerCreate(addr, pools);
  } catch (e: any) {
    status(e.message || String(e), true);
  } finally { setBusy(false); }
}

// Fill in the pool, pick the best trading history for it, and get ready to evolve.
async function openPool(info: PoolInfo, tokenHint?: string, allowShort = false): Promise<string> {
  pool = info;
  const tx = await gt(`networks/solana/tokens/${pool.mintX}`).catch(soft(null));
  const ty = await gt(`networks/solana/tokens/${pool.mintY}`).catch(soft(null));
  pool.symX = tx?.data?.attributes?.symbol || (pool.mintX === SOL ? "SOL" : "coin");
  pool.symY = ty?.data?.attributes?.symbol || (pool.mintY === SOL ? "SOL" : "coin");
  pool.priceUsdY = Number(ty?.data?.attributes?.price_usd) || 0;
  const pj = await gt(`networks/solana/pools/${pool.address}`).catch(soft(null));
  pool.gtPool = pj?.data ?? null;
  const depthUsd = (pool.depthY ?? []).reduce((a, v) => a + v, 0) * (pool.priceUsdY || 0);
  pool.reserveUsd = Number(pj?.data?.attributes?.reserve_in_usd) || depthUsd || 0;
  pool.name = `${pool.symX} / ${pool.symY}`;

  // history: this pool's own candles if it has enough, otherwise the coin's busiest market
  let rows = pj ? await candlesFor(pool.address, pj.data).catch(soft([] as number[][])) : [];
  let source = "this pool";
  if (rows.length < 300) {
    const coin = tokenHint && tokenHint !== SOL ? tokenHint : pool.mintX !== SOL ? pool.mintX : pool.mintY;
    const tp = await gt(`networks/solana/tokens/${coin}/pools?page=1`).catch(soft(null));
    const best = (tp?.data ?? []).filter((p: any) => p.attributes?.address !== pool!.address)
      .sort((a: any, b: any) => Number(b.attributes?.volume_usd?.h24 || 0) - Number(a.attributes?.volume_usd?.h24 || 0))[0];
    if (best) {
      const alt = await candlesFor(best.attributes.address, best).catch(soft([] as number[][]));
      if (alt.length > rows.length) { rows = alt; source = `${best.attributes.name} on ${best.relationships?.dex?.data?.id ?? "another market"}`; }
    }
  }
  let short = false;
  if (rows.length < 300 && allowShort) {
    // young coin: try 1-minute candles from its busiest market
    const coin = tokenHint && tokenHint !== SOL ? tokenHint : pool.mintX !== SOL ? pool.mintX : pool.mintY;
    const tp = await gt(`networks/solana/tokens/${coin}/pools?page=1`).catch(soft(null));
    const best = (tp?.data ?? []).sort((a: any, b: any) => Number(b.attributes?.volume_usd?.h24 || 0) - Number(a.attributes?.volume_usd?.h24 || 0))[0];
    if (best) {
      const m1 = await Promise.race([candlesFor(best.attributes.address, best, 1).catch(() => [] as number[][]), sleep(Math.max(0, (shortCap || Date.now() + 60000) - Date.now())).then(() => [] as number[][])]);
      if (m1.length >= 120) { rows = m1; source = `${best.attributes.name} on ${best.relationships?.dex?.data?.id ?? "another market"} (1-minute candles)`; }
    }
    if (rows.length < 120) short = true;
  }
  if (rows.length < 300 && !allowShort) throw new Error(`only ${rows.length} candles of trading history so far; try again once the coin has traded for a day or two`);
  candles = short ? null : { close: rows.map((r) => r[4]), volumeUsd: rows.map((r) => r[5]), reserveUsd: pool.reserveUsd || 1 };
  candleTimes = short ? [] : rows.map((r) => r[0]);

  mode = "pool";
  $("ysym").textContent = pool.symY!;
  const days = rows.length > 1 ? (rows.at(-1)![0] - rows[0][0]) / 86400 : 0;
  $("poolcard").style.display = "flex";
  $("poolcard").innerHTML = [
    `<span><b>${esc(pool.name)}</b></span>`,
    `<span>bin step <b>${pool.binStep} bps</b></span>`,
    `<span>base fee <b>${pool.baseFeePct.toFixed(2)}%</b></span>`,
    `<span>TVL <b>$${Math.round(pool.reserveUsd!).toLocaleString()}</b></span>`,
    `<span>price <b>${fmt(pool.price)} ${esc(pool.symY)}</b></span>`,
    short ? `<span>history <b>too little trading yet · evolving on simulated markets with this pool's settings</b></span>` : `<span>history <b>${rows.length} candles · ${days.toFixed(1)} days · from ${esc(source)}</b></span>`,
  ].join("");
  status("Pool loaded. Press Evolve.");
  resetRun();
  return short ? "simulated markets (not enough trading yet)" : `${rows.length} candles from ${source}`;
}

// 5-minute candles for any GeckoTerminal pool, priced as pool token X in token Y
// (the market's own base/quote order is matched or inverted as needed). Volume in USD.
async function candlesFor(addr: string, gtPool: any, agg = 5): Promise<number[][]> {
  const base = gtMint(gtPool?.relationships?.base_token?.data?.id), quote = gtMint(gtPool?.relationships?.quote_token?.data?.id);
  const X = pool!.mintX, Y = pool!.mintY;
  let side = "base", invert = false;
  if (base === X) side = "base";
  else if (quote === X) side = "quote";
  else if (base === Y) { side = "base"; invert = true; }
  else if (quote === Y) { side = "quote"; invert = true; }
  else return [];
  const priceRows: number[][] = [], volRows: number[][] = [];
  let before = "";
  for (let page = 0; page < 2; page++) {
    status(`Fetching trading history ${page + 1}/2…`);
    const q = `aggregate=${agg}&limit=1000${before}`;
    const p = await gt(`networks/solana/pools/${addr}/ohlcv/minute?${q}&currency=token&token=${side}`);
    await sleep(2100);
    const v = await gt(`networks/solana/pools/${addr}/ohlcv/minute?${q}&currency=usd&token=${side}`);
    const pl: number[][] = p?.data?.attributes?.ohlcv_list ?? [];
    const vl: number[][] = v?.data?.attributes?.ohlcv_list ?? [];
    if (!pl.length) break;
    priceRows.push(...pl); volRows.push(...vl);
    before = `&before_timestamp=${pl[pl.length - 1][0]}`;
    if (page < 1) await sleep(2100);
  }
  const vol = new Map(volRows.map((r) => [r[0], r[5]]));
  priceRows.sort((x, y) => x[0] - y[0]);
  return priceRows
    .filter((r, i) => r[4] > 0 && (i === 0 || r[0] !== priceRows[i - 1][0]))
    .map((r) => [r[0], r[1], r[2], r[3], invert ? 1 / r[4] : r[4], vol.get(r[0]) ?? 0]);
}

// No Meteora pool yet: offer to create TOKEN/SOL at today's market price.
let createCtx: { token: string; price: number; sym: string } | null = null;
async function offerCreate(token: string, pools: any[]) {
  const withSol = pools.find((p) => [gtMint(p.relationships?.base_token?.data?.id), gtMint(p.relationships?.quote_token?.data?.id)].includes(SOL));
  const ti = await gt(`networks/solana/tokens/${token}`).catch(soft(null));
  const sym = ti?.data?.attributes?.symbol || "token";
  let price = 0;
  if (withSol) {
    const base = gtMint(withSol.relationships?.base_token?.data?.id);
    price = base === token ? Number(withSol.attributes?.base_token_price_quote_token) : Number(withSol.attributes?.quote_token_price_base_token);
  }
  if (!(price > 0)) {
    const tUsd = Number(ti?.data?.attributes?.price_usd), sol = await gt(`networks/solana/tokens/${SOL}`).catch(soft(null));
    const sUsd = Number(sol?.data?.attributes?.price_usd);
    if (tUsd > 0 && sUsd > 0) price = tUsd / sUsd;
  }
  if (!(price > 0)) throw new Error("This token has no Meteora pool and no market price yet, so there's nothing to start a pool from.");
  createCtx = { token, price, sym };
  $("createsym").textContent = `${sym} / SOL`;
  $("createprice").textContent = `${fmt(price)} SOL per ${sym}`;
  $("createpanel").style.display = "block";
  status(`${sym} has no Meteora pool yet. You can create one below.`);
}

async function createPool() {
  if (!createCtx) return;
  if (!wallet) await connect();
  if (!wallet) return;
  const binStep = Number(($("cbin") as HTMLSelectElement).value), feeBps = Math.round(Number(($("cfee") as HTMLSelectElement).value) * 100);
  const ok = await confirmBox(`Create a Meteora pool for ${esc(createCtx.sym)} / SOL, starting at ${esc(fmt(createCtx.price))} SOL? Creating a pool costs a little SOL for rent. Your wallet will ask you to approve it.`);
  if (!ok) return;
  const btn = $("createbtn") as HTMLButtonElement; btn.disabled = true;
  const note = $("createnote");
  try {
    note.textContent = "Building the transaction…";
    const r = await fetch("/api/create-pool", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: me, mintX: createCtx.token, mintY: SOL, binStep, feeBps, price: createCtx.price }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "could not build the pool");
    if (!j.exists) {
      const tx = solanaWeb3.Transaction.from(b64ToBytes(j.tx));
      note.textContent = "Waiting for your wallet…";
      if (canWalletSend(wallet, me, [tx])) await walletSendOne(wallet, tx, () => (note.textContent = "Confirming…"));
      else {
        const signed = await wallet.signTransaction(tx);
        note.textContent = "Sending…";
        const s = await relay([signed.serialize()]);
        const sent = await s.json();
        if (!s.ok || !sent.results?.[0]?.ok) throw new Error(sent.error || JSON.stringify(sent.results?.[0]?.err) || "send failed");
      }
    }
    note.textContent = j.exists ? "That pool already exists. Opening it…" : "Pool created. Opening it…";
    ($("pool") as HTMLInputElement).value = j.pool;
    await sleep(2500);
    await loadPool();
  } catch (e: any) {
    note.textContent = e.message || String(e);
  } finally { btn.disabled = false; }
}

function useSynthetic() {
  mode = "synthetic"; pool = null; candles = null;
  $("poolcard").style.display = "none";
  $("ysym").textContent = "token Y";
  status("Simulated markets across five regimes: range, trend up, trend down, chop and jumps. Deploying needs a real pool.");
  resetRun();
}

function setBusy(b: boolean) { ($("load") as HTMLButtonElement).disabled = b; ($("synthetic") as HTMLButtonElement).disabled = b; }

// ---------------- evolution ----------------
function resetRun() {
  worker?.terminate(); worker = null;
  running = false; finished = false; history = []; ghosts = []; lastKey = ""; champ = null; top = []; presets = [];
  ($("run") as HTMLButtonElement).disabled = !mode;
  syncButtons(); drawAll();
}

function start() {
  if (!mode) return;
  GENS = Math.max(10, Math.min(150, Number(($("gens") as HTMLInputElement).value) || 50));
  const risk = Number(($("risk") as HTMLInputElement).value);
  const sim: Record<string, number | number[]> = {};
  if (pool) {
    sim.binStep = pool.binStep / 10_000;
    sim.baseFee = pool.baseFeePct / 100;
    const budget = Number(($("budget") as HTMLInputElement).value) || 0;
    const usd = budget * (pool.priceUsdY || 0);
    if (usd > 0 && pool.reserveUsd) sim.myShare = Math.min(0.25, Math.max(0.0005, usd / pool.reserveUsd));
    // score against the pool's real liquidity around price, as a fraction of TVL
    if (pool.depthY && pool.depthY.some((v) => v > 0) && pool.priceUsdY && pool.reserveUsd) (sim as any).extProfile = pool.depthY.map((v) => (v * pool!.priceUsdY!) / pool!.reserveUsd!);
  }
  history = []; ghosts = []; lastKey = ""; champ = null; finished = false;
  worker?.terminate();
  worker = new Worker("/worker.js");
  worker.onmessage = onWorker;
  worker.postMessage({ type: "start", candles: candles ?? undefined, sim, gens: GENS, pop: 40, seed: (Math.random() * 1e9) | 0, risk, candidates: searchCandidates });
  running = true; syncButtons();
}

function onWorker(e: MessageEvent) {
  const m = e.data;
  if (m.type === "error") { status(m.message, true); running = false; syncButtons(); doneResolve?.(false); doneResolve = null; return; }
  if (m.type === "presets") { presets = m.rows; return; }
  if (m.type === "done") { running = false; finished = true; pickChampion(); syncButtons(); drawAll(); doneResolve?.(true); doneResolve = null; return; }
  if (m.type === "gen") {
    history.push({ best: m.best.score.fitness, mean: m.mean });
    const key = m.best.genes.join();
    if (key !== lastKey) { if (lastKey) ghosts.push(lastKey.split(",").map(Number)); if (ghosts.length > 6) ghosts.shift(); lastKey = key; }
    champ = { genes: m.best.genes, test: m.test };
    top = m.top;
    $("k-gen").textContent = `${m.generation} / ${GENS}`;
    drawAll();
  }
}

function syncButtons() {
  const run = $("run") as HTMLButtonElement, stop = $("stop") as HTMLButtonElement;
  run.textContent = finished ? "Evolve again" : "Evolve";
  run.disabled = !mode || running;
  stop.disabled = !worker || finished;
  stop.textContent = running || !worker ? "Pause" : "Resume";
  ($("deploybtn") as HTMLButtonElement).disabled = !(pool && champ && !running);
}

// ---------------- drawing ----------------
function shapePath(w: Float64Array, W: number, H: number, maxBins: number, max: number) {
  const R = (w.length - 1) / 2, bw = W / (2 * maxBins + 1), cx = W / 2;
  let d = `M${cx - (R + 0.5) * bw},${H}`;
  for (let i = 0; i < w.length; i++) { const x0 = cx + (i - R - 0.5) * bw, y = H - (w[i] / max) * (H - 8); d += `L${x0},${y}L${x0 + bw},${y}`; }
  return d + `L${cx + (R + 0.5) * bw},${H}Z`;
}

function drawHero() {
  const svg = $("hero") as unknown as SVGSVGElement;
  const W = svg.clientWidth || 800, H = svg.clientHeight || 300;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const MB = 69;
  let s = "";
  for (let b = -60; b <= 60; b += 10) {
    const x = W / 2 + (b * W) / (2 * MB + 1);
    s += `<line x1="${x}" x2="${x}" y1="${H}" y2="${H - (b % 30 === 0 ? 12 : 6)}" class="tick"/>`;
    if (b % 30 === 0 && b !== 0) s += `<text x="${x}" y="${H - 16}" class="tl" text-anchor="middle">${b > 0 ? "+" : ""}${b} bins</text>`;
  }
  if (champ) {
    const best = render(champShape());
    const all = [best, ...ghosts.map((g) => render(decode(g)))];
    const max = Math.max(...all.map((w) => Math.max(...w))) * 1.05;
    ghosts.forEach((g, i) => { s += `<path d="${shapePath(render(decode(g)), W, H, MB, max)}" class="ghost" style="opacity:${0.08 + (i / ghosts.length) * 0.22}"/>`; });
    s += `<path d="${shapePath(best, W, H, MB, max)}" class="best"/>`;
  }
  s += `<line x1="${W / 2}" x2="${W / 2}" y1="0" y2="${H}" class="ptr"/><text x="${W / 2 + 6}" y="14" class="pl">price now</text>`;
  svg.innerHTML = s;
}

// Once the search ends, a one-sided SOL ladder takes the deploy slot if it scored better on the held-out test data.
function pickChampion() {
  if (!champ) return;
  const best = solLadders().reduce<(typeof presets)[number] | null>((a, b) => (!a || b.s.fitness > a.s.fitness ? b : a), null);
  if (best && best.shape && best.s.fitness > champ.test.fitness) champ = { genes: champ.genes, test: best.s, shape: best.shape, label: presetLabel(best.name, best.shape) };
}

function drawChart() {
  const svg = $("chart") as unknown as SVGSVGElement;
  const W = svg.clientWidth || 600, H = svg.clientHeight || 180;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  if (history.length < 2) { svg.innerHTML = `<text x="4" y="${H / 2}" class="tl">Waiting for a run</text>`; return; }
  const vals = history.flatMap((h) => [h.best, h.mean]);
  const lo = Math.min(...vals), hi = Math.max(...vals), pad = (hi - lo) * 0.1 || 0.01;
  const y = (v: number) => H - 18 - ((v - lo + pad) / (hi - lo + 2 * pad)) * (H - 30);
  const x = (i: number) => 4 + (i / GENS) * (W - 8);
  const line = (k: "best" | "mean") => history.map((h, i) => `${i ? "L" : "M"}${x(i)},${y(h[k])}`).join("");
  svg.innerHTML = `<path d="${line("mean")}" class="lmean"/><path d="${line("best")}" class="lbest"/>` +
    `<text x="4" y="${H - 4}" class="tl">gen 0</text><text x="${W - 4}" y="${H - 4}" class="tl" text-anchor="end">gen ${GENS}</text>` +
    `<text x="${Math.max(80, x(history.length - 1) - 4)}" y="${Math.max(12, y(history.at(-1)!.best) - 8)}" class="tl" text-anchor="end">best ${pct(history.at(-1)!.best)}</text>`;
}

function drawPop() {
  $("pop").innerHTML = top.map((ind, i) => {
    const w = render(decode(ind.genes));
    return `<figure><svg viewBox="0 0 120 48"><path d="${shapePath(w, 120, 48, 69, Math.max(...w))}" class="${i ? "mini" : "best"}"/></svg><figcaption>${pct(ind.fitness)} · ${esc(ind.origin.replace(/-R\d+/, ""))}</figcaption></figure>`;
  }).join("");
}

function drawBoard() {
  if (!champ || !presets.length) { $("board").innerHTML = ""; for (const k of ["k-score", "k-edge", "k-vs"]) $(k).textContent = "—"; return; }
  const rows = [{ name: champ.label ? `Picked: ${champ.label}` : "Morph evolved", s: champ.test, me: true }, ...[...meteoraPresets(), ...solLadders().filter((p) => p.s !== champ!.test), ...coinWalls()].map((p) => ({ name: presetLabel(p.name, p.shape), s: p.s, me: false }))];
  const lo = Math.min(...rows.map((r) => r.s.fitness), 0), hi = Math.max(...rows.map((r) => r.s.fitness), 0), span = hi - lo || 1;
  $("board").innerHTML = rows.sort((a, b) => b.s.fitness - a.s.fitness).map((r) => {
    const left = ((Math.min(r.s.fitness, 0) - lo) / span) * 100, width = (Math.abs(r.s.fitness) / span) * 100;
    return `<div class="row${r.me ? " me" : ""}"><span class="nm">${esc(r.name)}</span><span class="track"><i style="left:${left}%;width:${Math.max(width, 0.5)}%"></i><b style="left:${(-lo / span) * 100}%"></b></span><span class="v">${pct(r.s.fitness)}</span><span class="sub">return ${pct(r.s.meanExcess)} · σ ${pct(r.s.stdExcess)} · worst ${pct(r.s.worst)} · fees ${pct(r.s.meanFees)}</span></div>`;
  }).join("");
  const bp = (meteoraPresets().length ? meteoraPresets() : presets).reduce((a, b) => (a.s.fitness > b.s.fitness ? a : b));
  $("k-score").textContent = pct(champ.test.fitness);
  $("k-edge").textContent = pct(champ.test.meanExcess);
  $("k-vs").textContent = pct(champ.test.fitness - bp.s.fitness);
  $("k-vs").className = champ.test.fitness >= bp.s.fitness ? "up" : "down";
}

function currentLegs() {
  if (!champ) return null;
  const plan = planShape(champShape(), 6);
  const budget = Number(($("budget") as HTMLInputElement).value) || 0;
  const legs = pool ? amountsFor(plan, budget, pool.price) : plan.segments.map((s) => ({ ...s, amountX: 0, amountY: 0 }));
  return { plan, legs };
}

function drawDeploy() {
  const c = currentLegs();
  if (!c) { $("legs").innerHTML = ""; $("need").innerHTML = ""; $("fid").textContent = "—"; syncButtons(); return; }
  const { plan, legs } = c;
  const R = plan.halfWidth;
  $("fid").textContent = `${(plan.fidelity * 100).toFixed(1)}%`;
  const sx = esc(pool?.symX ?? "X"), sy = esc(pool?.symY ?? "Y");
  $("legs").innerHTML = legs.map((l) => {
    const left = ((l.fromOffset + R) / (2 * R + 1)) * 100, w = ((l.toOffset - l.fromOffset + 1) / (2 * R + 1)) * 100;
    const amt = pool ? `${l.amountX > 0 ? fmt(l.amountX) + " " + sx : ""}${l.amountX > 0 && l.amountY > 0 ? " + " : ""}${l.amountY > 0 ? fmt(l.amountY) + " " + sy : ""}` : `${(l.valueShare * 100).toFixed(1)}%`;
    return `<div class="leg"><span>bins ${l.fromOffset > 0 ? "+" : ""}${l.fromOffset} to ${l.toOffset > 0 ? "+" : ""}${l.toOffset}</span><span class="v">${amt}</span><span class="track"><i style="left:${left}%;width:${w}%"></i></span></div>`;
  }).join("");
  if (pool) {
    const tx = legs.reduce((s, l) => s + l.amountX, 0), ty = legs.reduce((s, l) => s + l.amountY, 0);
    $("need").innerHTML = `<span>You'll need <b>${fmt(tx)} ${sx}</b> and <b>${fmt(ty)} ${sy}</b></span><span class="mute">plus a little SOL for fees and position rent (refunded when you close).</span>`;
  } else $("need").innerHTML = "";
  syncButtons();
}

function drawAll() { drawHero(); drawChart(); drawPop(); drawBoard(); drawDeploy(); if (!champ) $("k-gen").textContent = "—"; }

// ---------------- wallet & deploy ----------------
// the header button: a wallet connected on any page shows here too (no pop-up); press it to connect or disconnect
const walletBtn = walletButton($("wallet"), (c) => {
  if (me && c?.address !== me) {
    // another account, or none: what was read for the old one goes, and auto-morph never carries over to the new one
    ($("auto") as HTMLInputElement).checked = false; setAuto(false);
    strategy = null; posState = null; $("posinfo").textContent = "Your wallet changed. Press Check my liquidity to see this wallet's.";
    ($("rebbtn") as HTMLButtonElement).disabled = true; ($("addbtn") as HTMLButtonElement).disabled = true;
    if (ONE_BUTTON_247) { $("hsteps").innerHTML = ""; renderHosted([]); }
  }
  wallet = c?.provider ?? null; me = c?.address ?? "";
  $("cfbtn").hidden = false; refreshCreatorFees();
  refreshBalance();
  if (ONE_BUTTON_247) refreshHosted();
});
async function connect() { await walletBtn.connect(); }


// Guardian: offered on every deposit once it's set up. Normally it rides in the deposit transactions themselves;
// positions whose transaction had no room get it in one follow-up approval.
let guardReady = false; const guardLater: string[] = [];
const guardOn = () => guardReady && ($("guardopt") as HTMLInputElement | null)?.checked === true;
fetch("/api/guardian?owner=11111111111111111111111111111111").then((r) => r.json()).then((j) => { guardReady = !!j.configured && !!j.guardian?.online; const g = document.getElementById("gopt"); if (g) g.hidden = !guardReady; }).catch(() => {});
async function guardianFollowUp(owner: string, log: (h: string) => void): Promise<boolean> {
  const list = guardLater.splice(0);
  if (!list.length) return true;
  try {
    const r = await fetch("/api/guardian", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "op", owner, positions: list, on: true }) });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || "couldn't build it");
    if (!j.txs.length) return true;
    log("One more approval: turning on Guardian for the rest of your positions…");
    await signAndSend(j.txs.map((b: string) => solanaWeb3.Transaction.from(b64ToBytes(b))), () => "Guardian on", log);
    return true;
  } catch (e: any) { log(`Guardian wasn't turned on for ${list.length} position${list.length > 1 ? "s" : ""} (${esc(e?.message ?? e)}). You can turn it on from <a href="/me">My positions</a>.`); return false; }
}

async function deploy() {
  const c = currentLegs();
  if (!pool || !c) return;
  if (!wallet) await connect();
  if (!wallet) return;
  const btn = $("deploybtn") as HTMLButtonElement;
  const log = $("txlog");
  const legs = c.legs.filter((l) => l.amountX > 0 || l.amountY > 0);
  if (!legs.length) { log.textContent = "Set a budget above zero first."; return; }
  const ok = await confirmBox(`Open ${legs.length} Meteora positions in ${esc(pool.name ?? "this pool")}?${guardOn() ? " Guardian protection is included in the same transactions." : ""} Your wallet will ask you to approve ${legs.length} transaction${legs.length > 1 ? "s" : ""}. Review them there before signing.`);
  guardLater.length = 0;
  if (!ok) return;
  btn.disabled = true;
  try {
    log.innerHTML = "<div>Building transactions…</div>";
    const user = me;
    log.innerHTML += "<div>Waiting for your wallet…</div>";
    let opened: string[] = [];
    try { opened = await openLegs(user, legs.map((l) => ({ fromOffset: l.fromOffset, toOffset: l.toOffset, amountX: l.amountX, amountY: l.amountY })), (h) => { log.innerHTML += `<div>${h}</div>`; }, liveLine(log)); }
    // stopped or failed partway: still save, and protect, the positions that did open
    catch (e: any) { opened = Array.isArray(e?.opened) ? e.opened : []; log.innerHTML += `<div class="status err">${esc(e?.message ?? e)}</div>`; }
    if (opened.length) saveStrategy(user, opened);
    if (opened.length && guardOn()) {
      if (await guardianFollowUp(user, (h) => { log.innerHTML += `<div>${h}</div>`; }))
        log.innerHTML += `<div>Guardian is protecting ${opened.length === 1 ? "this position" : "these positions"}. See it on <a href="/me">My positions</a>.</div>`;
    }
    log.innerHTML += `<div class="mute">Manage your positions on <a href="https://app.meteora.ag/dlmm/${esc(pool.address)}" target="_blank" rel="noopener">Meteora</a>, or keep them in shape below.</div>`;
  } catch (e: any) {
    log.innerHTML += `<div class="status err">${esc(e?.message ?? e)}</div>`;
  } finally { btn.disabled = false; syncButtons(); }
}

// relay one signed transaction (one per request keeps every call well under the function time limit)
async function sendOne(tx: any): Promise<{ ok: boolean; sig?: string; err?: string }> {
  const r = await relay([tx.serialize()]);
  const j = await r.json().catch(() => null);
  const x = j?.results?.[0];
  if (!r.ok || !x) return { ok: false, err: j?.error || `the server didn't answer (HTTP ${r.status}); check your wallet on Solscan before retrying` };
  if (!x.ok) return { ok: false, sig: x.sig, err: typeof x.err === "string" ? x.err : JSON.stringify(x.err) };
  if (!x.pending) return { ok: true, sig: x.sig };
  // sent but not confirmed yet: wait for Solana from here (up to ~90s)
  for (let i = 0; i < 45; i++) {
    await sleep(2000);
    const s = await fetch(`/api/status?sig=${x.sig}`).then((q) => q.json()).catch(() => null);
    if (s?.state === "confirmed") return { ok: true, sig: x.sig };
    if (s?.state === "failed") return { ok: false, sig: x.sig, err: JSON.stringify(s.err) };
  }
  return { ok: false, sig: x.sig, err: "not confirmed after 90 seconds; check it on Solscan before retrying" };
}

// ---------------- keep it in shape (rebalancing) ----------------
interface Strategy {
  pool: string; owner: string; legs: { fromOffset: number; toOffset: number; xValueShare: number; yValueShare: number; valueShare: number }[];
  halfWidth: number; trigger: number; genes: number[]; positions: string[]; slippagePct: number; savedAt: string;
  // the "coin side starts above the price" gap chosen at deploy (bins), and which token is the coin
  gapBins?: number; coinSide?: "x" | "y";
  // what the user chose to put in (SOL only, coin only, both), the opt-in one-time buy (% of the SOL, 0 = none), and
  // what went in at deploy (price = SOL per coin, at = unix ms). Older strategies have none of these.
  mix?: Mix; buyPct?: number; deposit?: { sol: number; coin: number; price: number; at: number };
}
// keeper / run link params for this strategy: &mix=<sol|token|both>&dep=<sol>,<coin>,<price>,<at> (plain decimals)
const keeperMixParams = (st: Pick<Strategy, "mix" | "deposit"> | null | undefined) => !st?.mix ? "" :
  `&mix=${st.mix}${st.deposit ? `&dep=${[st.deposit.sol, st.deposit.coin, st.deposit.price, st.deposit.at].map(plain).join(",")}` : ""}`;
const stratKey = (poolAddr: string, owner: string) => `morph:strategy:${poolAddr}:${owner}`;
function loadStrategy(poolAddr: string, owner: string): Strategy | null {
  try { return JSON.parse(localStorage.getItem(stratKey(poolAddr, owner)) || "null"); } catch { return null; }
}
function storeStrategy(st: Strategy) { try { localStorage.setItem(stratKey(st.pool, st.owner), JSON.stringify(st)); } catch { /* storage unavailable */ } }
function strategyFromChampion(owner: string, positions: string[]): Strategy | null {
  if (!pool || !champ) return null;
  const shape = champShape();
  const plan = planShape(shape, 6);
  return {
    pool: pool.address, owner, positions, slippagePct: 1, savedAt: new Date().toISOString(),
    legs: plan.segments.map((g) => ({ fromOffset: g.fromOffset, toOffset: g.toOffset, xValueShare: g.xValueShare, yValueShare: g.yValueShare, valueShare: g.valueShare })),
    halfWidth: shape.halfWidth, trigger: shape.rebalanceTrigger, genes: champ.shape ? [] : Array.from(champ.genes),
  };
}
function strategyFromGenes(owner: string, positions: string[], genes: Genes | number[], maxSeg = 6, given?: Shape, gapBins = 0, coinSide: "x" | "y" = "x"): Strategy | null {
  if (!pool) return null;
  const shape = given ?? decode(genes as Genes);
  const plan = planShape(shape, maxSeg);
  return {
    pool: pool.address, owner, positions, slippagePct: 1, savedAt: new Date().toISOString(), gapBins: gapBins || undefined, coinSide: gapBins ? coinSide : undefined,
    legs: withCoinGap(plan.segments, gapBins, coinSide).map((g) => ({ fromOffset: g.fromOffset, toOffset: g.toOffset, xValueShare: g.xValueShare, yValueShare: g.yValueShare, valueShare: g.valueShare })),
    halfWidth: shape.halfWidth, trigger: shape.rebalanceTrigger, genes: Array.from(genes as ArrayLike<number>),
  };
}
// a genome's segments (already gapped) as the re-morph strategy; trigger: the keeper's default (60% of the way to the edge)
function strategyFromSegments(owner: string, positions: string[], segs: { fromOffset: number; toOffset: number; xValueShare: number; yValueShare: number; valueShare: number }[], halfWidth: number, gapBins = 0, coinSide: "x" | "y" = "x"): Strategy | null {
  if (!pool) return null;
  return {
    pool: pool.address, owner, positions, slippagePct: 1, savedAt: new Date().toISOString(), gapBins: gapBins || undefined, coinSide: gapBins ? coinSide : undefined,
    legs: segs.map((g) => ({ fromOffset: g.fromOffset, toOffset: g.toOffset, xValueShare: g.xValueShare, yValueShare: g.yValueShare, valueShare: g.valueShare })),
    halfWidth, trigger: 0.6, genes: [],
  };
}
function saveStrategy(owner: string, positions: string[]) { const st = strategyFromChampion(owner, positions); if (st) storeStrategy(st); }

let strategy: Strategy | null = null;
let posState: any = null;
let rebalancing = false;
let autoTimer: number | null = null;

async function checkPositions(quiet = false) {
  const info = $("posinfo");
  if (!pool) { info.textContent = "Load the pool you deployed to first."; return null; }
  if (!wallet) { if (quiet) return null; await connect(); if (!wallet) return null; }
  const owner = me;
  strategy = loadStrategy(pool.address, owner);
  if (!quiet) info.textContent = "Reading your positions…";
  const r = await fetch(`/api/positions?pool=${pool.address}&owner=${owner}`);
  const j = await r.json();
  if (!r.ok) { info.textContent = j.error || "Could not read positions."; return null; }
  posState = j;
  const sum = j.summary;
  if (!sum) {
    info.textContent = "No positions for this wallet in this pool yet. Deploy a shape above first.";
    ($("rebbtn") as HTMLButtonElement).disabled = true; ($("addbtn") as HTMLButtonElement).disabled = true; ($("keeperbtn") as HTMLButtonElement).disabled = !ONE_BUTTON_247 && !strategy;
    return j;
  }
  // a stored strategy only tracks its own positions; fall back to the live champion's shape
  const st = strategy ?? strategyFromChampion(owner, []);
  // a coin-side gap moves the middle of the positions off the price they were opened at: measure drift from that price
  const gapAdj = st?.gapBins ? ((st.gapBins - 1) / 2) * (st.coinSide === "y" ? -1 : 1) : 0;
  const drift = Math.round(sum.drift + gapAdj);
  const trigBins = st ? Math.max(1, st.trigger * sum.halfWidth) : NaN;
  const due = st ? Math.abs(drift) > trigBins : false;
  const span = Math.max(sum.halfWidth * 2, Math.abs(sum.drift) * 2 + 4, 10);
  const pos = (b: number) => Math.min(100, Math.max(0, 50 + (b / span) * 100));
  info.innerHTML = `
    <div class="kv"><span><b>${j.positions.length}</b> position${j.positions.length > 1 ? "s" : ""}</span>
      <span>holding <b>${fmt(sum.amountX)} ${esc(pool.symX)}</b> + <b>${fmt(sum.amountY)} ${esc(pool.symY)}</b></span>
      <span>unclaimed fees <b>${fmt(sum.feeX)} ${esc(pool.symX)}</b> + <b>${fmt(sum.feeY)} ${esc(pool.symY)}</b></span></div>
    <div class="drift" title="shaded: your range · line: current price">
      <i style="left:${pos(-sum.halfWidth)}%;width:${pos(sum.halfWidth) - pos(-sum.halfWidth)}%"></i><b style="left:${pos(sum.drift)}%"></b></div>
    <div class="kv"><span>price is <b>${Math.abs(drift)} bins ${drift >= 0 ? "above" : "below"}</b> ${gapAdj ? "where the shape was opened" : "the shape's centre"}</span>
      ${st ? `<span>rebalance trigger <b>${trigBins.toFixed(0)} bins</b></span><span><b class="${due ? "" : "mute"}">${due ? "Rebalance due" : "In shape"}</b></span>` : `<span>No saved shape for these positions. Evolve a champion to rebalance into it.</span>`}
      ${!strategy && st ? `<span class="mute">using the current champion's shape</span>` : ""}</div>`;
  ($("rebbtn") as HTMLButtonElement).disabled = !st || rebalancing;
  ($("addbtn") as HTMLButtonElement).disabled = !st || rebalancing;
  ($("keeperbtn") as HTMLButtonElement).disabled = !ONE_BUTTON_247 && !st;
  return { ...j, due, st };
}

// /api/rebalance inputs from the deposit choice: `mix` on every re-morph. The "also buy" swap is one-time, at deploy
// only, so re-morphs never send coinTarget/maxSwapPct (no swaps after deploy, automatic or manual).
// (a strategy saved before the deposit choice existed sends "both": both sides filled, as before)
function remorphMix(st: Strategy): { mix: Mix } {
  return { mix: st.mix ?? "both" };
}

async function rebalance(auto = false, addCoin = 0, addSol = 0) {
  if (rebalancing || !pool) return;
  const state = await checkPositions(auto);
  if (!state?.summary || !state.st) return;
  if (auto && !state.due) return;
  const st: Strategy = state.st;
  const owner = me;
  const log = $("reblog");
  if (!auto) {
    const tracked = strategy?.positions?.length ? "the positions Morph opened" : `all ${state.positions.length} of your positions in this pool`;
    const extra = (addCoin > 0 ? ` It will also add <b>${fmt(addCoin)}</b> of the coin from your wallet above the price.` : "") + (addSol > 0 ? ` It will add <b>${fmt(addSol)} SOL</b> from your wallet below the price.` : "");
    const swapTxt = " Nothing is swapped: SOL goes back in as SOL and coin as coin.";
    const ok = await confirmBox(`Re-morph ${tracked}? Morph will withdraw them (claiming fees) and reopen the shape on today's price with what comes out.${swapTxt}${extra} Your wallet will ask you to approve the steps, and they go through one at a time.`);
    if (!ok) return;
  }
  rebalancing = true; ($("rebbtn") as HTMLButtonElement).disabled = true; ($("addbtn") as HTMLButtonElement).disabled = true;
  try {
    log.innerHTML = `<div>${auto ? "Rebalance due. " : ""}Building the rebalance…</div>`;
    const only = strategy?.positions?.length ? strategy.positions.filter((a) => state.positions.some((p: any) => p.address === a)) : undefined;
    // filling only the sides held can mirror legs (up to 8 positions): fallback position keys for all of them
    const keys = newKeys(Math.max(st.legs.length, 8));
    const r = await fetch("/api/rebalance", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pool: pool.address, owner, legs: st.legs, positionKeys: keys.map((k: any) => k.publicKey.toBase58()), pdaPositions: true, positions: only?.length ? only : undefined, slippagePct: st.slippagePct || 1, addCoin: addCoin > 0 ? addCoin : undefined, addSol: addSol > 0 ? addSol : undefined, claimCreatorFees: ($("cfees") as HTMLInputElement)?.checked !== false, ...remorphMix(st) }),
    });
    const b = await r.json();
    if (!r.ok) throw new Error(b.error || "could not build the rebalance");
    const txs = b.txs.map((x: string) => solanaWeb3.Transaction.from(b64ToBytes(x)));
    const steps = `${b.kinds.filter((k: string) => k === "withdraw").length} withdraw, ${b.swap ? `1 swap (${esc(b.swap.direction)})` : "no swap"}, ${b.opened.length} reopen`;
    const pct = b.volatility ? Math.round((b.volatility.factor - 1) * 100) : 0;
    const width = Math.abs(pct) < 2 ? "same width" : pct > 0 ? `${pct}% wider (pool is volatile)` : `${-pct}% tighter (pool is calm)`;
    const fees = (b.compounded && (b.compounded.feeX > 0 || b.compounded.feeY > 0) ? " Earned fees go back into the new shape." : "") + (b.creatorFees > 0 ? ` Plus ${fmt(b.creatorFees)} SOL of creator fees.` : "");
    log.innerHTML += `<div>${steps}. New shape: ${width}.${fees} Waiting for your wallet…</div>`;
    const label: Record<string, string> = { claim: "Claimed creator fees", withdraw: "Withdrew", swap: "Swapped", open: "Reopened" };
    // strictly in order, each confirmed before the next: the reopens spend what the withdrawals freed
    const res = await sendBatch(txs, keys, (i, sig) => {
      log.innerHTML += `<div>${label[b.kinds[i]] ?? "Sent"} · <a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">Solscan</a></div>`;
    }, liveLine(log));
    const done = res.sigs.length, failedAt = res.failedAt;
    if (failedAt >= 0) {
      log.innerHTML += res.stopped
        ? `<div class="status err">Stopped at step ${failedAt + 1} (${esc(b.kinds[failedAt])}): ${esc(res.err)}.</div>`
        : `<div class="status err">Step ${failedAt + 1} (${esc(b.kinds[failedAt])}) failed: ${esc(res.err)}${res.sig ? ` (transaction ${esc(res.sig.slice(0, 10))}…)` : ""}</div>`;
      if (auto && res.stopped) { ($("auto") as HTMLInputElement).checked = false; setAuto(false); log.innerHTML += `<div class="mute">Auto mode turned off because the wallet request was declined.</div>`; }
    }
    if (failedAt < 0) {
      storeStrategy({ ...st, owner, positions: b.opened.map((o: any) => o.position), savedAt: new Date().toISOString() });
      log.innerHTML += `<div><b>Back in shape</b>, centred on bin ${b.activeBinId}.${addCoin > 0 ? " The coin you added now sits above price." : ""}</div>`;
      if (addCoin > 0) ($("addcoin") as HTMLInputElement).value = "";
      if (addSol > 0) ($("addsol") as HTMLInputElement).value = "";
    } else if (b.kinds.slice(0, done).includes("withdraw")) {
      const reopened = b.opened.slice(0, Math.max(0, done - b.kinds.indexOf("open"))).map((o: any) => o.position);
      storeStrategy({ ...st, owner, positions: reopened, savedAt: new Date().toISOString() });
      log.innerHTML += `<div class="mute">Anything withdrawn but not reopened is back in your wallet. Use Review &amp; deploy above to reopen the shape.</div>`;
    }
    await checkPositions(true);
  } catch (e: any) {
    log.innerHTML += `<div class="status err">${esc(e?.message ?? e)}</div>`;
    if (auto && /reject|denied|cancel/i.test(String(e?.message))) { ($("auto") as HTMLInputElement).checked = false; setAuto(false); log.innerHTML += `<div class="mute">Auto mode turned off because the wallet request was declined.</div>`; }
  } finally { rebalancing = false; ($("rebbtn") as HTMLButtonElement).disabled = !posState?.summary; ($("addbtn") as HTMLButtonElement).disabled = !posState?.summary; }
}

function setAuto(on: boolean) {
  if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  if (!on) return;
  const tick = () => { flow(rebalance)(true).catch(() => {}); };
  tick();
  autoTimer = window.setInterval(tick, 60_000);
}

// "Run it 24/7": the keeper page, already pointed at this coin and this wallet's own liquidity
function downloadKeeper() {
  if (ONE_BUTTON_247 && (!pool || !wallet)) {
    // one-button mode: the "download it" link also works before anything was deployed from this page
    const c = ($("coin") as HTMLInputElement).value.replace(/[^1-9A-HJ-NP-Za-km-z]/g, "");
    const qs = [/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(c) ? `mint=${encodeURIComponent(c)}` : "", genomeParam(genomeChoice).replace(/^&/, ""), "how=download"].filter(Boolean).join("&");
    location.href = `/keeper${qs ? `?${qs}` : ""}`;
    return;
  }
  if (!pool || !wallet) return;
  const owner = me;
  const coin = pool.mintX !== SOL ? pool.mintX : pool.mintY;
  // an evolved or Meteora shape: the keeper can keep running the same search (a SOL-only ladder is placed once, so not then)
  const engine = champ && !champ.shape && !genomeChoice ? "&engine=site" : "";
  location.href = `/keeper?mint=${encodeURIComponent(coin)}&owner=${encodeURIComponent(owner)}${engine}${genomeParam(genomeChoice)}${keeperMixParams(loadStrategy(pool.address, owner))}`;
}

// ---------------- Morph it: the whole flow from one button ----------------
const RENT_POSITION = 0.0575, RENT_BINARRAY = 0.0715, FEE_RESERVE = 0.02;
let morphing = false;
function stepper(id = "msteps") {
  const ol = $(id); ol.innerHTML = "";
  let cur: HTMLLIElement | null = null;
  return {
    step(text: string) {
      if (cur && cur.className === "active") cur.className = "done";
      cur = document.createElement("li"); cur.className = "active"; cur.innerHTML = `<i></i><span>${text}</span>`; ol.appendChild(cur);
    },
    note(text: string) { if (cur) cur.querySelector("span")!.innerHTML += ` <small>${text}</small>`; },
    // one updating hint on the current step ("Approve 2 of 3 in wallet…", "Confirming…"); null clears it
    live(text: string | null) { if (cur) liveLine(cur.querySelector("span")!, "small")(text); },
    done(text?: string) { if (cur) { liveLine(cur.querySelector("span")!)(null); cur.className = "done"; if (text) cur.querySelector("span")!.innerHTML += ` <small>${text}</small>`; } },
    fail(text: string) { if (cur) { liveLine(cur.querySelector("span")!)(null); cur.className = "err"; cur.querySelector("span")!.innerHTML += ` <small>${text}</small>`; } },
  };
}

async function priceInSol(token: string, pools: any[]) {
  const withSol = pools.find((p) => [gtMint(p.relationships?.base_token?.data?.id), gtMint(p.relationships?.quote_token?.data?.id)].includes(SOL));
  if (withSol) {
    const base = gtMint(withSol.relationships?.base_token?.data?.id);
    const v = base === token ? Number(withSol.attributes?.base_token_price_quote_token) : Number(withSol.attributes?.quote_token_price_base_token);
    if (v > 0) return v;
  }
  const ti = await gt(`networks/solana/tokens/${token}`).catch(soft(null)), so = await gt(`networks/solana/tokens/${SOL}`).catch(soft(null));
  const t = Number(ti?.data?.attributes?.price_usd), u = Number(so?.data?.attributes?.price_usd);
  return t > 0 && u > 0 ? t / u : 0;
}

// Open positions for these legs. If price moves past the slippage limit while the wallet is open
// (Meteora's ExceededBinSlippageTolerance, common on fast new coins), rebuild what's left around the
// new price and ask the wallet again, up to twice.
// Errors thrown from here carry `opened`: the positions that did open before it stopped.
async function openLegs(owner: string, legs: any[], log: (h: string) => void, progress?: (s: string | null) => void): Promise<string[]> {
  const opened: string[] = [];
  const fail = (e: any) => Object.assign(e instanceof Error ? e : new Error(String(e)), { opened: opened.slice() });
  let left = legs, tries = 0;
  for (;;) {
    // pdaPositions: a position's address comes from the wallet, so its transaction needs only the wallet's signature;
    // positionKeys stay for legs that fall back to a browser-made position key
    const keys = newKeys(left.length);
    const r = await fetch("/api/build", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: pool!.address, user: owner, slippagePct: tries ? 8 : 5, legs: left, positionKeys: keys.map((k: any) => k.publicKey.toBase58()), pdaPositions: true, ref: getRef(owner) || undefined, guardian: guardOn() || undefined }) });
    const built = await r.json(); if (!r.ok) throw fail(new Error(built.error || "could not build the deposit"));
    // Guardian goes on in one follow-up approval for positions whose deposit had no room for it (only ones that opened)
    const later = new Set<string>(Array.isArray(built.guardianLater) ? built.guardianLater : []);
    if (!built.txs.length) return opened;
    const txs = built.txs.map((b: string) => solanaWeb3.Transaction.from(b64ToBytes(b)));
    const before = opened.length;
    let res: BatchResult;
    try {
      res = await sendBatch(txs, keys, (i, sig) => {
        opened.push(built.positions[i]);
        if (later.has(built.positions[i])) guardLater.push(built.positions[i]);
        log(`Position ${opened.length} opened · <a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">Solscan</a>`);
      }, progress);
    } catch (e) { throw fail(e); }
    if (res.failedAt < 0) return opened;
    if (res.stopped) throw fail(new Error(`You stopped in the wallet after ${opened.length} of ${before + txs.length} positions opened.`));
    const failed = res.failedAt, err = res.err || "failed", sig = res.sig;
    // price moved past the slippage limit, or the wallet stayed open past the blockhash's ~60–90s life:
    // nothing landed for this leg, so rebuild it fresh and ask the wallet again
    const moved = /ExceededBinSlippage|slippage/i.test(err), expired = /took too long|expired|blockhash/i.test(err);
    if ((!moved && !expired) || tries >= 2) throw fail(new Error(`Position ${opened.length + 1} failed: ${err}${sig ? ` (transaction ${sig.slice(0, 10)}…)` : ""}`));
    tries++;
    const from = Array.isArray(built.legIndex) ? built.legIndex[failed] : failed;
    left = left.slice(from);
    log(`${expired ? "The approval took a while and the transaction expired." : "Price moved while the wallet was open."} Rebuilding the last ${left.length} position${left.length === 1 ? "" : "s"} around the new price (try ${tries + 1} of 3)…`);
  }
}

// Phantom wants to sign first: transactions that arrive already signed by another key can't be checked and get
// flagged. So new position keys are made here, the server builds with their addresses only, the wallet signs,
// and these keys add their signatures last.
const newKeys = (n: number) => Array.from({ length: n }, () => solanaWeb3.Keypair.generate());
async function walletThenKeys(txs: any[], keys: any[]) {
  return addKeySigs(await signAll(wallet, txs), keys);
}

// One updating line at the end of a log box ("Approve 2 of 3 in wallet…", "Confirming…"); null removes it.
function liveLine(box: HTMLElement, tag = "div") {
  return (text: string | null) => {
    box.querySelector(":scope > .txlive")?.remove();
    if (!text) return;
    const el = document.createElement(tag); el.className = "txlive mute"; el.textContent = text;
    if (tag === "small") el.style.marginLeft = ".35em";
    box.appendChild(el);
  };
}
function isRejection(e: any) { return e?.code === 4001 || /reject|denied|declin|cancel|closed/i.test(String(e?.message ?? e)); }
// a failure reported by the wallet path carries Meteora's bare error number: name the slippage ones, so a moved price still rebuilds
function chainErr(m: string) {
  if (/\b6004\b|0x1774/i.test(m) && !/ExceededBinSlippage/i.test(m)) return `${m} (ExceededBinSlippageTolerance: the price moved past the slippage limit)`;
  if (/\b6003\b|0x1773/i.test(m) && !/ExceededAmountSlippage/i.test(m)) return `${m} (ExceededAmountSlippageTolerance: the price moved past the slippage limit)`;
  return m;
}

// Sends a batch strictly in order, each confirmed before the next (a re-morph's reopens spend what its withdrawals
// freed). A transaction that needs only the connected wallet's signature, and has none yet, goes through the wallet's
// own signAndSendTransaction (Phantom checks and broadcasts it itself). One that also needs a browser-made position key
// gets its own approval, then the keys sign, then it's relayed (walletThenKeys + sendOne). A wallet without
// signAndSendTransaction sends every step that second way. Never two steps in one approval: the wallet test-runs
// each against the chain as it is, and a step that spends what the one before frees would fail that test-run.
// Throws only if the very first approval is declined; anything later comes back as failedAt/err (stopped = declined).
interface BatchResult { sigs: string[]; failedAt: number; err: string; sig: string; stopped: boolean }
// A fresh blockhash for a transaction nothing has signed yet: a batch sent one step at a time can outlive the one it was
// built with. A transaction that already carries a signature is left alone (changing it would break that signature).
async function freshen(t: any) {
  if (t.signatures?.some((s: any) => s.signature && s.signature.some((b: number) => b !== 0))) return;
  const r = await fetch("/api/blockhash").then((x) => (x.ok ? x.json() : null)).catch(() => null);
  if (r?.blockhash) { t.recentBlockhash = r.blockhash; t.lastValidBlockHeight = r.lastValidBlockHeight; }
}
async function sendBatch(txs: any[], keys: any[], landed: (i: number, sig: string) => void, progress: (s: string | null) => void = () => {}): Promise<BatchResult> {
  const owner = me, n = txs.length, sigs: string[] = [];
  const solo = (t: any) => canWalletSend(wallet, owner, [t]);
  const of = (a: number, b = a) => (n === 1 ? "" : a === b ? ` ${a} of ${n}` : ` ${a}–${b} of ${n}`);
  const ok = (i: number, sig: string) => { sigs.push(sig); progress(null); landed(i, sig); };
  const stop = (i: number, err: string, sig = "", stopped = false): BatchResult => {
    progress(null);
    return { sigs, failedAt: i, sig, stopped, err: stopped ? `you stopped in the wallet after ${sigs.length} of ${n} went through` : chainErr(err) };
  };
  for (let i = 0; i < n;) {
    // after one lands, a short pause so the wallet's own test-run of the next one sees it
    if (i > 0) await sleep(SETTLE_MS);
    if (solo(txs[i])) {
      progress(`Approve${of(i + 1)} in wallet…`);
      let sent = "";
      await freshen(txs[i]);
      try { ok(i, await walletSendOne(wallet, txs[i], (s) => { sent = s; progress(`Confirming${of(i + 1)}…`); })); }
      catch (e: any) {
        const declined = !sent && isRejection(e);
        if (declined && !sigs.length) { progress(null); throw e; }
        return stop(i, String(e?.message ?? e), sent, declined);
      }
      i++; continue;
    }
    // one at a time here too: signed together, a later step is test-run against the chain before the earlier one has
    // changed it, and the wallet can't simulate it (Phantom: "This dApp could be malicious")
    const j = i + 1;
    progress(`Approve${of(i + 1, j)} in wallet…`);
    let signed: any[];
    for (let k = i; k < j; k++) await freshen(txs[k]);
    try { signed = await walletThenKeys(txs.slice(i, j), keys); }
    catch (e: any) {
      if (!sigs.length) { progress(null); throw e; }
      return stop(i, String(e?.message ?? e), "", isRejection(e));
    }
    for (let k = 0; k < signed.length; k++, i++) {
      progress(`Confirming${of(i + 1)}…`);
      const x = await sendOne(signed[k]);
      if (!x.ok) return stop(i, x.err || "failed", x.sig || "");
      ok(i, x.sig!);
    }
  }
  progress(null);
  return { sigs, failedAt: -1, err: "", sig: "", stopped: false };
}

async function signAndSend(txs: any[], label: (i: number) => string, log: (h: string) => void) {
  // only the wallet signs: let Phantom sign and send it itself (its preferred way), one at a time, each confirmed
  if (canWalletSend(wallet, me, txs)) {
    const sigs: string[] = [];
    for (let i = 0; i < txs.length; i++) {
      try { sigs.push(await walletSendOne(wallet, txs[i])); }
      catch (e: any) { if (!sigs.length) throw e; throw new Error(`${label(i)} failed: ${e?.message ?? e} (${sigs.length} of ${txs.length} went through)`); }
      log(`${label(i)} · <a href="https://solscan.io/tx/${esc(sigs[i])}" target="_blank" rel="noopener">Solscan</a>`);
    }
    return sigs;
  }
  if (!txs.length) throw new Error("the server sent no transactions to sign");
  // every transaction: one signAllTransactions approval, or one signTransaction at a time, in order
  const signed = await signAll(wallet, txs);
  const sigs: string[] = [];
  for (let i = 0; i < signed.length; i++) {
    const x = await sendOne(signed[i]);
    if (!x.ok) throw new Error(`${label(i)} failed: ${x.err}${x.sig ? ` (transaction ${x.sig.slice(0, 10)}…)` : ""}`);
    sigs.push(x.sig!); log(`${label(i)} · <a href="https://solscan.io/tx/${esc(x.sig)}" target="_blank" rel="noopener">Solscan</a>`);
  }
  return sigs;
}

// Coin read: before picking a shape, read the coin the way an LP would. Holders, authorities, trading
// against liquidity and how hard the price swings set how cautious the shape search is, and the reasons
// are shown in plain words. Nothing here blocks a deploy: severe flags (honeypot, live mint or freeze authority) ask
// first; every flag is listed in the one summary before signing.
type CoinRead = { lines: string[]; risk: number; flags: string[]; solUsd?: number; ageH?: number; vol24?: number; liq?: number };
// solIn: the deposit's value in SOL (SOL plus the coin at today's price)
async function readCoin(token: string, solIn: number): Promise<CoinRead> {
  // Rug Radar (/api/radar) reads the pool's liquidity from chain: who holds it, what's locked, slow withdrawals
  const radarP: Promise<any> = pool ? Promise.race([fetch(`/api/radar?pool=${pool.address}`).then((r) => (r.ok ? r.json() : null)), sleep(9000).then(() => null)]).catch(() => null) : Promise.resolve(null);
  const [info, tok] = await Promise.all([gt(`networks/solana/tokens/${token}/info`).catch(soft(null)), gt(`networks/solana/tokens/${token}`).catch(soft(null))]);
  const a = info?.data?.attributes || {}, t = tok?.data?.attributes || {};
  const lines: string[] = [], flags: string[] = [];
  let risk = 0.5;
  const top10 = Number(a.holders?.distribution_percentage?.top_10);
  const count = Number(a.holders?.count);
  if (count > 0) lines.push(`${count.toLocaleString()} holders${top10 > 0 ? `, top 10 hold ${Math.round(top10)}%` : ""}`);
  if (top10 > 60) risk += 0.3; else if (top10 > 40) risk += 0.15;
  if (a.mint_authority === "yes") { flags.push("the dev can still mint more of this coin"); risk += 0.4; }
  if (a.freeze_authority === "yes") { flags.push("the dev can still freeze holders' coins"); risk += 0.4; }
  if (a.is_honeypot === "yes") flags.push("price sites flag it as a honeypot (you may not be able to sell)");
  if (a.mint_authority === "no" && a.freeze_authority === "no") lines.push("mint and freeze revoked");
  const vol = Number(t.volume_usd?.h24) || 0, liq = Number(t.total_reserve_in_usd) || 0;
  if (vol > 0 || liq > 0) lines.push(`$${Math.round(vol).toLocaleString()} traded in 24h on $${Math.round(liq).toLocaleString()} of liquidity`);
  const turnover = liq > 0 ? vol / liq : 0;
  if (turnover > 3) risk -= 0.2; else if (turnover < 0.3) risk += 0.2; // busy pools pay for tighter shapes; quiet ones don't
  // swings: how far price moves in a typical hour, from the candles the shape search will use
  const c = candles?.close || [];
  if (c.length > 30) {
    const w = c.slice(-289), r = w.slice(1).map((v, i) => Math.log(v / w[i])).filter(Number.isFinite);
    const m = r.reduce((x, y) => x + y, 0) / r.length;
    const sd = Math.sqrt(r.reduce((x, y) => x + (y - m) ** 2, 0) / r.length);
    const hourly = sd * Math.sqrt(12) * 100;
    if (Number.isFinite(hourly)) { lines.push(`price swings about ${hourly.toFixed(1)}% in a typical hour`); if (hourly > 8) risk += 0.2; }
  }
  const ageH = a.launchpad_details?.completed_at ? (Date.now() - Date.parse(a.launchpad_details.completed_at)) / 3_600_000 : NaN;
  if (Number.isFinite(ageH) && ageH < 24) { lines.push(`graduated ${ageH < 1 ? "under an hour" : Math.round(ageH) + "h"} ago`); risk += 0.2; }
  // Entry check: the riskiest times to start an LP are the first day and a half of a coin's life and right after a
  // sharp drop. Neither blocks the deploy; both are listed in the summary before signing.
  if (Number.isFinite(ageH) && ageH < 36) flags.push(`the coin graduated only ${ageH < 1 ? "under an hour" : Math.round(ageH) + " hours"} ago: new coins often fall hard in their first day or two, and liquidity below the price buys all the way down`);
  if (c.length > 73) {
    const ch = c.at(-1)! / c.at(-73)!, coinMove = pool && pool.mintY !== SOL ? 1 / ch - 1 : ch - 1; // last 6h of 5-minute candles, in SOL per coin
    if (Number.isFinite(coinMove) && coinMove <= -0.2) flags.push(`the coin is down ${Math.round(-coinMove * 100)}% in the last 6 hours: starting into a fall means the SOL side keeps buying as it drops`);
  }
  const pSol = pool && pool.price > 0 ? (pool.mintY === SOL ? pool.price : 1 / pool.price) : 0; // SOL per coin
  const solUsd = Number(t.price_usd) > 0 && pSol > 0 ? Number(t.price_usd) / pSol : 0;
  if (solUsd > 0 && liq > 0 && solIn * solUsd > liq * 0.5) lines.push(`your deposit (about ${fmt(solIn)} SOL) would be a big share of this pool, so expect price to move through your bins often`);
  const radar = await radarP;
  if (radar && !radar.error) {
    const authority = /authority is live/;
    const gtSaw = (a.mint_authority === "yes" || a.mint_authority === "no") && (a.freeze_authority === "yes" || a.freeze_authority === "no"); // price site already reported both
    for (const f of radar.flags || []) if (!(gtSaw && authority.test(f))) { flags.push(f); risk += 0.2; }
    for (const n of radar.notes || []) lines.push(n);
    for (const b of radar.bonds || []) lines.push(`Bonded: ${b.valueSol} SOL locked in a Morph Liquidity Bond for ${b.lockDays} days, unlocks ${new Date(b.unlockAt).toISOString().slice(0, 10)}`);
  }
  risk = Math.round(Math.max(0, Math.min(1.5, risk)) * 10) / 10;
  return { lines, risk, flags, solUsd: solUsd > 0 ? solUsd : undefined, ageH: Number.isFinite(ageH) ? ageH : undefined, vol24: vol > 0 ? vol : undefined, liq: liq > 0 ? liq : undefined };
}

// ---------------- pool economics (netlify/lib/economics.mjs): does this pool pay, what type, how wide ----------------
// plain numbers only: toFixed never switches to scientific notation below 1e21
const usdP = (v: number) => { const s = Math.abs(v).toFixed(2), [i, d] = s.split("."); return `${v < 0 && s !== "0.00" ? "-" : ""}$${i.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${d}`; };
const pctP = (v: number) => { const a = Math.abs(v), s = a.toFixed(a > 0 && a < 0.01 ? 4 : 2); return `${v < 0 && Number(s) !== 0 ? "-" : ""}${s}%`; };

// From the loaded candles: hourly volatility (stdev of hourly log returns, %) and the coin's price change (in SOL) over
// the last 24h and 6h. Hours with no trades carry the last price forward. Anything the history can't cover is null.
function candleStats(): { hourlyVolPct: number | null; change24Pct: number | null; change6Pct: number | null } {
  const out = { hourlyVolPct: null as number | null, change24Pct: null as number | null, change6Pct: null as number | null };
  const c = candles?.close ?? [], t = candleTimes;
  if (!pool || c.length < 2 || t.length !== c.length) return out;
  const last = t[t.length - 1];
  // hourly closes over (up to) the last 3 days
  const h0 = Math.floor(Math.max(t[0], last - 72 * 3600) / 3600), h1 = Math.floor(last / 3600);
  const hourly: number[] = [];
  let j = 0, px = NaN;
  for (let h = h0; h <= h1; h++) {
    while (j < t.length && t[j] < (h + 1) * 3600) px = c[j++];
    if (px > 0) hourly.push(px);
  }
  let r = hourly.slice(1).map((v, i) => Math.log(v / hourly[i])).filter(Number.isFinite), perHour = 1;
  if (r.length < 6) {
    // too young for hourly returns: per-candle returns over the last day, scaled to an hour by the typical candle spacing
    const w = c.slice(-289), tw = t.slice(-289);
    const gaps = tw.slice(1).map((v, i) => v - tw[i]).filter((g) => g > 0).sort((a, b) => a - b);
    const dt = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 300;
    r = w.slice(1).map((v, i) => Math.log(v / w[i])).filter(Number.isFinite);
    perHour = 3600 / dt;
  }
  if (r.length >= 2) {
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
    const hv = sd * Math.sqrt(perHour) * 100;
    if (Number.isFinite(hv)) out.hourlyVolPct = hv;
  }
  // price change, as the coin's price in SOL (candles are pool token X priced in Y)
  const coin = (p: number) => (pool!.mintY === SOL ? p : 1 / p);
  const ago = (secs: number) => {
    const target = last - secs;
    if (t[0] > target + 900) return null; // history doesn't reach back that far
    let i = 0;
    while (i + 1 < t.length && t[i + 1] <= target) i++;
    const v = (coin(c[c.length - 1]) / coin(c[i]) - 1) * 100;
    return Number.isFinite(v) ? v : null;
  };
  out.change24Pct = ago(86400); out.change6Pct = ago(6 * 3600);
  return out;
}

// Everything poolEconomics needs except the shape's width, from what the page already loaded: GeckoTerminal's record of
// this pool (24h volume, liquidity, created at; the coin's totals only if it has none), /api/pool's base fee and bin
// step, the coin read's SOL price, and the candles.
async function econInputs(token: string, solIn: number, rd: CoinRead | null) {
  const a = pool!.gtPool?.attributes ?? null, notes: string[] = [];
  let vol24: number | null = null, liq: number | null = null;
  if (a) { vol24 = Number(a.volume_usd?.h24); liq = Number(a.reserve_in_usd); }
  else if (rd?.vol24 && rd?.liq) {
    vol24 = rd.vol24; liq = rd.liq;
    notes.push("The price sites don't list this pool yet, so these use the coin's totals across all its markets; this pool will likely see less.");
  } else liq = pool!.reserveUsd || null;
  let solUsd = rd?.solUsd ?? 0;
  if (!(solUsd > 0) && pool!.mintY === SOL) solUsd = pool!.priceUsdY || 0;
  if (!(solUsd > 0)) solUsd = Number((await gt(`networks/solana/tokens/${SOL}`).catch(() => null))?.data?.attributes?.price_usd) || 0;
  const cs = candleStats();
  // not enough candles for a 24h/6h change: GeckoTerminal's own figure, when its base token is the coin (USD, close enough)
  if (a && gtMint(pool!.gtPool?.relationships?.base_token?.data?.id) === token) {
    if (cs.change24Pct == null && Number.isFinite(Number(a.price_change_percentage?.h24))) cs.change24Pct = Number(a.price_change_percentage.h24);
    if (cs.change6Pct == null && Number.isFinite(Number(a.price_change_percentage?.h6))) cs.change6Pct = Number(a.price_change_percentage.h6);
  }
  const created = a?.pool_created_at ? Date.parse(a.pool_created_at) : NaN;
  const ageHours = Number.isFinite(created) ? (Date.now() - created) / 3_600_000 : rd?.ageH ?? null;
  return {
    input: { vol24Usd: vol24, poolLiqUsd: liq, feePct: pool!.baseFeePct, solIn, solUsd: solUsd || null, ...cs, ageHours, binStepBps: pool!.binStep },
    notes,
  };
}

// The same shape, wider or narrower: shapes are drawn in fractions of the half-width, so scaling the half-width scales
// every offset. Kept inside what /api/build accepts (offsets within ±maxR).
function scaleShape(s: Shape, f: number, maxR: number): Shape {
  if (!(f > 0) || f === 1) return s;
  const lo = Math.min(s.halfWidth, s.oneSided ? 3 : 5);
  return { ...s, halfWidth: Math.max(lo, Math.min(maxR, Math.round(s.halfWidth * f))) };
}
// enough positions that none is wider than Meteora's 70 bins (the planner's per-leg limit), and at least the usual 3
const segsFor = (s: Shape) => Math.max(3, Math.ceil((s.oneSided ? s.halfWidth : 2 * s.halfWidth + 1) / 70));

const TYPE_LABEL: Record<string, string> = { "sol-bid-ask": "SOL-only bid-ask below the price", "two-sided-narrow": "two-sided, around the price", "sit-out": "sit out", default: "the usual shape" };
const reasonsOf = (x: { reasons: (string | undefined)[] }) => x.reasons.filter((r): r is string => typeof r === "string" && r !== "");
const isRegimeLine = (r: string) => /^(Dead pool|Quiet pool|Dumping|Trending|Choppy|No clear regime|No recent price)/.test(r);

async function morphIt() {
  if (morphing) return;
  const addr = ($("coin") as HTMLInputElement).value.replace(/[^1-9A-HJ-NP-Za-km-z]/g, ""); // drop stray dots, spaces, quotes from pasting
  // what goes in: SOL only, the coin only, or both. No automatic coin use and no swap unless "also buy" is ticked.
  const mix = depMix();
  const solIn = mix === "token" ? 0 : Number(($("solin") as HTMLInputElement).value) || 0;
  const tokRaw = ($("tokin") as HTMLInputElement).value.trim();
  const coinIn = mix === "sol" ? 0 : Number(tokRaw) || 0;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) { toast("Paste a coin's token address (or a Meteora pool address) first.", "err"); return; }
  if (mix !== "token" && !(solIn > 0)) { toast("Set how much SOL to put in.", "err"); return; }
  const buyTicked = mix === "both" && ($("buyon") as HTMLInputElement).checked;
  if (mix !== "sol" && !(coinIn > 0) && !buyTicked) { toast(mix === "token" ? "Set how many tokens to put in (Max uses your whole balance)." : "Set how many tokens to put in, or pick SOL in the Deposit menu.", "err"); return; }
  // the optional one-time buy: only with SOL + Tokens, only when ticked, at most 50% of the SOL
  const buyPct = mix === "both" && ($("buyon") as HTMLInputElement).checked ? Math.round(Math.min(50, Math.max(1, Number(($("buypct") as HTMLInputElement).value) || 0))) : 0;
  // a ?genome= link must have loaded (or the user must agree to go without it) before anything deploys
  if (!(await genomeLinkReady())) return;
  if (!wallet) await connect();
  if (!wallet) return;
  morphing = true; ($("morphit") as HTMLButtonElement).disabled = true;
  const S = stepper(); const owner = me;
  try {
    // 1) find or create the Meteora pool
    S.step("Finding your coin's pool");
    let info: PoolInfo | null = null, token = addr, created = false;
    // one-click works in SOL: use the coin's coin/SOL Meteora pool, or make one
    // a /app?ca=&pool= link: that pool first, if it really is this coin's coin/SOL pool
    const lp = linkedPool(addr);
    if (lp) {
      const lr = await fetch(`/api/pool?address=${lp}`).catch(() => null);
      const d: PoolInfo | null = lr && lr.ok ? await lr.json().catch(() => null) : null;
      if (d && ((d.mintX === addr && d.mintY === SOL) || (d.mintY === addr && d.mintX === SOL))) info = d;
    }
    const direct = info ? null : await fetch(`/api/pool?address=${addr}`);
    if (direct?.ok) {
      const d: PoolInfo = await direct.json();
      if (d.mintX !== SOL && d.mintY !== SOL) token = d.mintX; // a coin/USDC (etc.) pool: look for its SOL pool instead
      else { info = d; token = d.mintX === SOL ? d.mintY : d.mintX; }
    }
    // Morph liquidity for a coin is the dev's: only the wallet that launched it can deploy
    const cr = await (await fetch(`/api/coin?mint=${token}`)).json().catch(() => ({}));
    // anyone can LP: a wallet that isn't the dev gets its own positions and runs a community keeper
    const notDev = !!cr.creator && cr.creator !== owner;
    let markets: any[] = [];
    if (!info) {
      const tp = await gt(`networks/solana/tokens/${token}/pools?page=1`).catch(soft(null));
      markets = tp?.data ?? [];
      // brand-new coins aren't on price sites yet; pump.fun's own curve still gives a price
      if (!markets.length && !(cr.priceSol > 0)) throw new Error("No price for this coin yet. If it just launched, wait a minute and try again.");
      const solSide = (p: any) => [gtMint(p.relationships?.base_token?.data?.id), gtMint(p.relationships?.quote_token?.data?.id)].includes(SOL);
      for (const p of markets.filter((p) => solSide(p) && /meteora/i.test(String(p.relationships?.dex?.data?.id)) && !/damm|dbc|dyn/i.test(String(p.relationships?.dex?.data?.id)))) {
        const pr = await fetch(`/api/pool?address=${p.attributes?.address}`);
        if (pr.ok) { const d: PoolInfo = await pr.json(); if (d.mintX === SOL || d.mintY === SOL) { info = d; break; } }
      }
    }
    if (info) S.done("found it");
    else {
      const price = (markets.length ? await priceInSol(token, markets) : 0) || cr.priceSol || 0;
      if (!(price > 0)) throw new Error("This coin has no price yet, so there's nothing to start a pool from.");
      const pre = await fetch("/api/create-pool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: owner, mintX: token, mintY: SOL, binStep: 100, feeBps: 100, price }) });
      const pj = await pre.json(); if (!pre.ok) throw new Error(pj.error || "could not check the pool");
      if (pj.exists) { for (let i = 0; i < 10 && !info; i++) { const pr = await fetch(`/api/pool?address=${pj.pool}`); if (pr.ok) info = await pr.json(); else await sleep(1000); } }
    }
    if (info) S.done("found it");
    else {
      const price = (markets.length ? await priceInSol(token, markets) : 0) || cr.priceSol || 0;
      S.note("none yet, creating one");
      const ok = await confirmBox(`This coin has no Meteora pool yet. Create a <b>coin / SOL</b> pool at today's price (${esc(fmt(price))} SOL)? Meteora charges about ${(0.0072 + 2 * RENT_BINARRAY).toFixed(2)} SOL to set up a new pool and its price storage. Your wallet will ask you to approve it.`);
      if (!ok) throw new Error("Stopped before creating the pool.");
      const r = await fetch("/api/create-pool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: owner, mintX: token, mintY: SOL, binStep: 100, feeBps: 100, price }) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || "could not build the pool");
      if (!j.exists) { await signAndSend([solanaWeb3.Transaction.from(b64ToBytes(j.tx))], () => "Pool created", (h) => S.note(h)); created = true; }
      for (let i = 0; i < 20 && !info; i++) { await sleep(1500); const pr = await fetch(`/api/pool?address=${j.pool}`); if (pr.ok) info = await pr.json(); }
      if (!info) throw new Error("The pool was created but isn't readable yet. Press Morph it again in a minute.");
      S.done();
    }
    ($("pool") as HTMLInputElement).value = info!.address;

    // 2) learn from the coin's real trading
    S.step("Reading your coin's trading");
    shortCap = Date.now() + 10000; // brand-new coins: don't wait on slow price sites
    const hist = await openPool(info!, token, true);
    shortCap = 0;
    S.done(hist.startsWith("simulated") ? "very new coin: using typical memecoin markets for now" : "done");

    // the wallet's balances up front: a token deposit can't be more than the wallet holds (checked before the search)
    const bal = await (await fetch(`/api/balance?owner=${owner}&mint=${token}`)).json();
    const coinHeld = Number(bal.token) || 0;
    const solIsY = pool!.mintY === SOL, price = pool!.price; // Y per X
    const symC = esc(solIsY ? pool!.symX : pool!.symY);
    if (coinIn > coinHeld * (1 + 1e-9)) throw new Error(`You set ${fmt(coinIn)} ${symC} to put in, but this wallet holds ${fmt(coinHeld)}. Lower it (Max uses all of it).`);
    // what the deposit is worth in SOL (the coin at today's price), for the coin read and the pool economics
    const pSol = price > 0 ? (solIsY ? price : 1 / price) : 0; // SOL per coin
    const posSol = solIn + coinIn * pSol;

    // 2b) read the coin like an LP would: it sets how careful the shape search is
    S.step("Reading the coin");
    const rd = await readCoin(token, posSol).catch(() => null);
    if (rd) {
      ($("risk") as HTMLInputElement).value = String(rd.risk); $("riskv").textContent = rd.risk.toFixed(1);
      S.done(`${esc(rd.lines.join(" · ") || "not much data yet")}. Caution set to ${rd.risk.toFixed(1)} of 1.5${rd.risk >= 1 ? ": the search favours shapes that hold up when price runs" : rd.risk <= 0.4 ? ": a busy, steady coin, so tighter shapes are allowed" : ""}.`);
      // severe flags only (honeypot, live mint or freeze authority): their own confirm, right here, before anything
      // is searched or signed. Every other warning sign is listed in the one summary before the wallet opens.
      const severe = severeConfirmHtml(rd.flags, esc);
      if (severe) {
        const ok = await confirmBox(severe, { yes: "Deploy anyway", no: "Stop" });
        if (!ok) throw new Error(`Stopped: ${severeFlags(rd.flags).join("; ")}. Nothing was deposited.`);
      }
      if (rd.flags.length) S.note(`Good to know: ${rd.flags.map(esc).join("; ")}. These are in the summary before you sign.`);
    } else S.done("couldn't read holder data; using the default caution");

    // 3) evolve, then deploy whichever shape scored best on the most recent trading (or the chosen genome's shape)
    // Candidates follow the deposit: SOL → SOL bid walls + two-sided shapes (SOL side only); Tokens → token sell walls +
    // two-sided shapes (coin side only); SOL + Tokens → two-sided shapes, one-sided walls only as a fallback.
    const solSide = solXY(), coinSideXY: "x" | "y" = solSide === "y" ? "x" : "y";
    const gsel = genomeChoice;
    type Cand = { name: string; fit: number; genes: number[]; shape?: Shape };
    let win: Cand;
    let cands: Cand[] = [];
    const best = (list: Cand[]) => list.reduce((a, b) => (b.fit > a.fit ? b : a));
    const SPOT: Cand = { name: "Meteora spot ±34 bins", fit: 0, genes: Array.from(encode(spot(34, 1.0))) };
    if (gsel) {
      S.step("Using your genome's shape");
      const g = gsel.genome;
      win = { name: `genome “${g.name}”`, fit: 0, genes: [] };
      S.done(`${esc(g.name)}: Scalper ±${g.widths.scalper} bins ${Math.round(g.weights.scalper * 100)}%, Flank ±${g.widths.flank} bins ${Math.round(g.weights.flank * 100)}%, Backstop ±${g.widths.backstop} bins ${Math.round(g.weights.backstop * 100)}%. No shape search this time.${gsel.problems.length ? ` Adjusted to the keeper's limits: ${esc(gsel.problems.join("; "))}.` : ""}`);
    } else {
    S.step("Finding the best liquidity shape");
    ($("gens") as HTMLInputElement).value = "60";
    searchCandidates = mix === "sol" ? oneSidedNames(solSide) : mix === "token" ? oneSidedNames(coinSideXY) : [...oneSidedNames(solSide), ...oneSidedNames(coinSideXY)];
    // never hang: give the search 20 seconds, then go with the best shape found so far
    const finishedOk = await Promise.race([
      new Promise<boolean>((res) => { doneResolve = res; start(); }),
      sleep(20000).then(() => false),
    ]);
    searchCandidates = undefined;
    if (!finishedOk) { doneResolve = null; worker?.terminate(); worker = null; running = false; syncButtons(); }
    const twoSided: Cand[] = [
      ...(champ && !champ.shape ? [{ name: "Morph's evolved shape", fit: champ.test.fitness, genes: champ.genes as unknown as number[] }] : []),
      ...meteoraPresets().map((p) => ({ name: presetLabel(p.name), fit: p.s.fitness, genes: p.genes! }))];
    const walls = (rows: typeof presets): Cand[] => rows.map((p) => ({ name: presetLabel(p.name, p.shape), fit: p.s.fitness, genes: [] as number[], shape: p.shape }));
    cands = mix === "sol" ? [...twoSided, ...walls(solLadders())]
      : mix === "token" ? [...twoSided, ...walls(coinWalls())]
      : twoSided.length ? twoSided : [...walls(solLadders()), ...walls(coinWalls())];
    if (!cands.length) cands.push(SPOT);
    win = best(cands);
    const ws = sideOf(win.shape);
    S.done(win.name.startsWith("Morph") ? "Morph's evolved shape won" : ws ? `${esc(win.name)} won this time: it only ${ws === solSide ? "buys the coin below" : "sells the coin above"} today's price, with no swap` : `a standard ${esc(win.name.split(" ")[1] ?? "")} shape won this time`);
    }

    // 4) pool economics, before anything deposits: will this pool pay at this size, which position type fits, how wide
    S.step("Checking whether this pool pays");
    const econ = await econInputs(token, posSol, rd);
    // position type and width factor don't depend on the shape's width, so they're read first; the figures shown and
    // the verdict come from a second pass with the final, scaled width. The position type is a suggestion only: the
    // deposit choice always stands.
    const e0 = poolEconomics(econ.input), r0 = reasonsOf(e0);
    const type = e0.positionType;
    const suggested = r0.find((r) => r.startsWith("Suggested:")) ?? "";
    const regimeWhy = r0.find(isRegimeLine) ?? "";
    let typeNote = "";
    if (!gsel && mix === "sol" && type === "sol-bid-ask" && !win.shape) {
      // SOL only and the pool suggests a SOL bid wall: take the best wall when there is one (still SOL only)
      const ladders = cands.filter((c) => sideOf(c.shape) === solSide);
      if (ladders.length) { win = best(ladders); typeNote = ` Using ${esc(win.name)}, as suggested.`; }
    } else if (!gsel && mix === "both" && type === "two-sided-narrow" && win.shape) {
      const two = cands.filter((c) => !c.shape);
      win = two.length ? best(two) : SPOT;
      typeNote = ` Using ${esc(win.name)}, as suggested.`;
    }
    const fits = type === "sol-bid-ask" ? mix === "sol" : type === "two-sided-narrow" ? mix === "both" : true;
    const typeLine = `Suggested position type: <b>${esc(TYPE_LABEL[type] ?? type)}</b>. ${esc(suggested.replace(/^Suggested:\s*/, ""))} ${esc(regimeWhy)}${typeNote}${!fits && type !== "sit-out" ? ` You chose ${esc(MIX_LABEL[mix])}, so Morph keeps your choice.` : ""}`;

    // width: the chosen shape, scaled by the economics' width factor, inside /api/build's ±200 bins
    const because: string[] = r0.filter((r) => /^(Thin, quiet pool|Deep, busy pool)/.test(r)).map((r) => r.replace(/\.$/, ""));
    if (e0.poolFeesDayUsd != null && econ.input.poolLiqUsd) {
      const density = (e0.poolFeesDayUsd / econ.input.poolLiqUsd) * 100, f = Math.min(1.25, Math.max(0.8, Math.pow(density, 0.25)));
      if (Math.abs(f - 1) >= 0.01) because.push(`the pool pays about ${pctP(density)} of its liquidity in fees a day (1% is neutral), so ${f > 1 ? "a wider" : "a tighter"} shape`);
    }
    // a genome: its bands first (Scalper, Flank, Backstop, as the keeper's Swarm lays them out), then every band scaled
    // by the same economics width factor; at most 8 positions
    const gp = gsel ? genomePlan(gsel.genome, { factor: e0.widthFactor, maxR: 200, maxLegs: BUILD_MAX_LEGS }) : null;
    if (gsel && !gp) throw new Error("The chosen genome couldn't be read. Clear it and try again.");
    const baseShape = gp ? null : win.shape ?? decode(win.genes as unknown as Genes);
    const shape = baseShape ? scaleShape(baseShape, e0.widthFactor, 200) : null;
    const segN = shape ? segsFor(shape) : gp!.segments.length;
    const gBase = gsel ? gsel.genome.widths.scalper + gsel.genome.widths.flank + gsel.genome.widths.backstop : 0;
    const widthLine = gp ? (gp.halfWidth === gBase
      ? `Width: the genome's own (±${gp.halfWidth} bins, ${gp.segments.length} positions)${e0.widthFactor !== 1 ? `; the suggested ×${e0.widthFactor.toFixed(2)} rounds to the same bins` : ""}. Genome shape first, then the pool-economics width factor.`
      : `Width: genome shape first (±${gBase} bins), then ×${gp.factor.toFixed(2)} from pool economics (→ ±${gp.halfWidth} bins: Scalper ±${gp.widths.scalper}, Flank ${gp.widths.flank}, Backstop ${gp.widths.backstop}) because ${esc(because.join("; ") || "of the pool's depth and fees")}${Math.abs(gp.factor - e0.widthFactor) > 0.02 ? ` (suggested ×${e0.widthFactor.toFixed(2)}, kept within Meteora's limits)` : ""}. Shares stay the genome's.`)
      : (() => {
        const sh = shape!, bs = baseShape!, applied = sh.halfWidth / bs.halfWidth;
        return sh.halfWidth === bs.halfWidth
          ? `Width: unchanged (${segN > 3 ? `${segN} positions, ` : ""}${sh.oneSided ? sh.halfWidth : 2 * sh.halfWidth + 1} bins)${e0.widthFactor !== 1 ? `; the suggested ×${e0.widthFactor.toFixed(2)} rounds to the same bins` : ""}.`
          : `Width ×${applied.toFixed(2)} (${sh.oneSided ? bs.halfWidth : 2 * bs.halfWidth + 1} → ${sh.oneSided ? sh.halfWidth : 2 * sh.halfWidth + 1} bins) because ${esc(because.join("; ") || "of the pool's depth and fees")}${Math.abs(applied - e0.widthFactor) > 0.02 ? ` (suggested ×${e0.widthFactor.toFixed(2)}, kept within Meteora's limits)` : ""}.`;
      })();

    // size it: exactly what the user put in. SOL fills the SOL side, the coin fills the coin side; nothing else is used.
    const plan = gp ? { halfWidth: gp.halfWidth, segments: gp.segments } : planShape(shape!, segN);
    const coinSide: "x" | "y" = solIsY ? "x" : "y";
    const segs = plan.segments;
    const xs = segs.reduce((a, g) => a + g.xValueShare, 0), ys = segs.reduce((a, g) => a + g.yValueShare, 0);
    const coinSideShare = solIsY ? xs : ys, solSideShare = solIsY ? ys : xs;
    if (mix === "token" && !(coinSideShare > 0)) throw new Error("The shape that won has no coin side, so there's nowhere to put the tokens. Nothing was deposited.");
    if (mix === "sol" && !(solSideShare > 0)) throw new Error("The shape that won has no SOL side, so there's nowhere to put the SOL. Nothing was deposited.");
    // the optional one-time buy comes out of the SOL; the rest goes in as SOL
    const swapSol = buyPct > 0 ? Math.floor(solIn * buyPct * 1e7) / 1e9 : 0, solLiq = solIn - swapSol;
    if (buyPct > 0 && !(coinSideShare > 0)) throw new Error("The shape that won has no coin side, so there's nowhere to put bought coin. Untick “Also buy” and press Deploy again.");
    let quote: { inSol: number; outCoin: number; minOutCoin: number; priceImpactPct: number; slippagePct: number } | null = null;
    if (swapSol > 0) {
      const qr = await fetch("/api/swap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: pool!.address, user: owner, sol: swapSol, quoteOnly: true }) });
      const qj = await qr.json(); if (!qr.ok) throw new Error(qj.error || "couldn't price the swap");
      quote = qj.quote;
    }
    // coin from the wallet: only the Tokens amount the user set (a hair under the full balance, for rounding)
    const coinDep = coinIn > 0 ? Math.min(coinIn, coinHeld * 0.999) : 0;
    const mkLegs = (coinTotal: number) => {
      const X = solIsY ? (xs > 0 ? coinTotal : 0) : (xs > 0 ? solLiq : 0), Y = solIsY ? (ys > 0 ? solLiq : 0) : (ys > 0 ? coinTotal : 0);
      return segs.map((g) => ({ fromOffset: g.fromOffset, toOffset: g.toOffset,
        amountX: xs > 0 && g.toOffset >= 0 ? (X * g.xValueShare) / xs : 0, amountY: ys > 0 && g.fromOffset <= 0 ? (Y * g.yValueShare) / ys : 0 }))
        .filter((l) => l.amountX > 0 || l.amountY > 0);
    };
    let legs = mkLegs(coinDep + (quote ? quote.minOutCoin : 0));
    if (!legs.length) throw new Error("Nothing to deposit: set an amount above zero.");

    // the economics for the position as planned: its real width in bins (only the sides that get filled)
    const ec = poolEconomics({ ...econ.input, widthBins: legs.reduce((a, l) => a + l.toOffset - l.fromOffset + 1, 0) });
    const verdictLabel: Record<string, string> = { pays: "pays", thin: "thin: won't pay much at this size", "no-fees": "not a fee opportunity right now" };
    const fig = (label: string, v: string | null) => (v == null ? "" : `<span style="display:inline-block;margin-right:12px">${label} <b>${v}</b></span>`);
    const small = (t: string) => `<span style="display:block;font-size:.92em;opacity:.85">${t}</span>`;
    const twoSidedWin = gp ? true : !sideOf(shape);
    // the profit check (netlify/lib/profit.mjs): fees against running costs, before anything is signed
    const profit = deployProfit(econ.input, posSol, legs.length);
    const block = [
      `<span style="display:block;margin-top:4px"><b>Pool economics</b></span>`,
      `<span style="display:block">${[
        fig("pool fees/day", ec.poolFeesDayUsd != null ? usdP(ec.poolFeesDayUsd) : "unknown"),
        fig("your share", ec.yourShare != null ? pctP(ec.yourShare * 100) : null),
        fig("you'd earn", ec.yourFeesDayUsd != null ? `${usdP(ec.yourFeesDayUsd)}/day` : null),
        fig("of your position", ec.yourFeesDayPct != null ? `${pctP(ec.yourFeesDayPct)}/day` : null),
        fig("rough IL", ec.ilDayPct != null ? `${pctP(ec.ilDayPct)}/day` : null),
        fig("net", ec.netDayPct != null ? `${pctP(ec.netDayPct)}/day` : null),
        fig("verdict", esc(verdictLabel[ec.verdict] ?? ec.verdict)),
      ].join("")}</span>`,
      (() => { const p = profit; return p ? `<span style="display:block">${esc(p.line)}. ${esc(p.note)}</span>${p.warn ? small(esc(p.warn)) : ""}` : ""; })(),
      ...[...econ.notes, ...reasonsOf(ec).filter((r) => !/^(Suggested:|Width:)/.test(r))].map((r) => small(esc(r))),
      `<span style="display:block;margin-top:4px">${typeLine}</span>`,
      `<span style="display:block">${widthLine}</span>`,
      twoSidedWin && mix === "sol" ? small("You're putting in SOL only, so only the shape's SOL side (below the price) is filled: it buys the coin as the price falls. No swap.") : "",
      twoSidedWin && mix === "token" ? small("You're putting in tokens only, so only the shape's coin side (above the price) is filled: it sells the coin as the price rises. No swap.") : "",
    ].join("");
    S.done(block);
    // no separate stop for the fee read or the warning signs: both go into the one summary below ("Good to know"),
    // which is the only confirmation before the wallet opens. Nothing is signed unless that is answered.
    const good = goodToKnow({ flags: rd?.flags ?? [], verdict: ec.verdict, positionType: type, netDayPct: ec.netDayPct ?? null, regime: ec.regime, regimeLine: regimeWhy, profitWarn: profit?.warn ?? null });

    S.step("Deploying your liquidity");
    const span = plan.halfWidth * 2 + 1;
    let newArrays = created ? Math.ceil(span / 70) + 1 : 0;
    // an existing (often thin) pool can also be missing bin arrays over this range: the deposit creates them and
    // the wallet pays their rent, so count them too (if the pool can't be asked, they aren't counted, as before)
    if (!created) {
      const lo = Math.min(...legs.map((l) => l.fromOffset)), hi = Math.max(...legs.map((l) => l.toOffset));
      const mr = await fetch(`/api/pool?address=${pool!.address}&from=${lo}&to=${hi}`).catch(() => null);
      const mj = mr && mr.ok ? await mr.json().catch(() => null) : null;
      if (mj && Number.isInteger(mj.missingBinArrays)) newArrays = mj.missingBinArrays;
    }
    // SOL is always needed for Meteora's refundable position deposits, any new price storage and fees, even for tokens only
    const rent = (legs.length + 1) * RENT_POSITION + newArrays * RENT_BINARRAY + FEE_RESERVE + (swapSol > 0 ? 0.0025 : 0);
    const solNeed = solIn + rent;
    if (bal.sol < solNeed) throw new Error(solIn > 0
      ? `You need about ${solNeed.toFixed(3)} SOL (${fmt(solIn)} to put in plus ${rent.toFixed(3)} for Meteora's refundable deposits and fees) but this wallet has ${bal.sol.toFixed(3)}.`
      : `Putting in only tokens still needs about ${rent.toFixed(3)} SOL in this wallet for Meteora's refundable position deposits and fees, but it has ${bal.sol.toFixed(3)}. Add a little SOL and press Deploy again.`);
    const coinNow = coinDep + (quote ? quote.outCoin : 0);
    const solGoes = solLiq > 0 && legs.some((l) => (solIsY ? l.amountY : l.amountX) > 0);
    const coinGoes = coinNow > 0 && legs.some((l) => (solIsY ? l.amountX : l.amountY) > 0);
    const what = [
      solGoes ? `<b>${fmt(solLiq)} SOL</b>` : "",
      coinGoes ? `<b>${fmt(coinNow)} ${symC}</b>${quote && coinDep > 0 ? ` (${fmt(coinDep)} from your wallet + what the swap buys)` : quote ? " (what the swap buys)" : ""}` : "",
    ].filter(Boolean).join(" and ");
    const lines = [
      quote ? `First, swap <b>${fmt(quote.inSol)} SOL</b> for about <b>${fmt(quote.outCoin)} ${symC}</b> on this pool (price impact ${quote.priceImpactPct}%, at least ${fmt(quote.minOutCoin)} with ${quote.slippagePct}% slippage). That's a separate approval.` : "",
      `${quote ? "Then open" : "Open"} ${legs.length} Meteora positions in the shape Morph picked, with ${what}${!coinGoes ? " (SOL only, so liquidity goes below the price and buys the coin as it falls)" : !solGoes ? " (tokens only, so liquidity goes above the price and sells the coin as it rises)" : ""}.`,
      (solLiq > 0 && !solGoes) || (coinNow > 0 && !coinGoes) ? `The shape that won has no ${!solGoes ? "SOL" : "coin"} side, so the ${!solGoes ? "SOL" : "tokens"} you set stay in your wallet.` : "",
      `Meteora also holds about ${(legs.length * RENT_POSITION).toFixed(2)} SOL as a refundable deposit${newArrays ? `, plus about ${(newArrays * RENT_BINARRAY).toFixed(2)} SOL one-time price storage ${created ? "for the new pool" : "for the new price range"}` : ""}${solIn > 0 ? "" : `, paid from the ${bal.sol.toFixed(3)} SOL in your wallet`}. Your wallet will show every transaction.`,
    ].filter(Boolean);
    // the one confirmation: what happens, then anything worth knowing (warning signs, the fee read)
    const ok = await confirmBox(deploySummaryHtml(lines, good, esc), { yes: "Deploy", no: "Cancel" });
    if (!ok) throw new Error("Stopped before depositing. Nothing was deposited.");
    if (quote) {
      S.note("Swapping first…");
      const sr = await fetch("/api/swap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: pool!.address, user: owner, sol: swapSol, minOutCoin: quote?.minOutCoin }) });
      const sj = await sr.json(); if (!sr.ok) throw new Error(sj.error || "couldn't build the swap");
      await signAndSend([solanaWeb3.Transaction.from(b64ToBytes(sj.tx))], () => `Swapped ${fmt(sj.quote.inSol)} SOL for the coin`, (h) => S.note(h));
      // count only what the swap really bought
      let after = coinHeld;
      for (let i = 0; i < 6 && after <= coinHeld; i++) { await sleep(1500); after = Number((await (await fetch(`/api/balance?owner=${owner}&mint=${token}`)).json()).token) || coinHeld; }
      const bought = Math.max(0, after - coinHeld);
      if (!(bought > 0)) throw new Error("The swap went through but the coin hasn't shown up in your wallet yet. In a minute, pick SOL + Tokens with the coin you now hold, untick “Also buy” and press Deploy again.");
      legs = mkLegs(coinDep + bought * 0.999);
    }
    // what actually goes in, remembered with the strategy and passed to the keeper (price = SOL per coin)
    const meta: Pick<Strategy, "mix" | "buyPct" | "deposit"> = {
      mix, buyPct: buyPct || undefined,
      deposit: { sol: legs.reduce((a, l) => a + (solIsY ? l.amountY : l.amountX), 0), coin: legs.reduce((a, l) => a + (solIsY ? l.amountX : l.amountY), 0), price: pSol, at: Date.now() },
    };
    let opened: string[];
    try { opened = await openLegs(owner, legs, (h) => S.note(h), (s) => S.live(s)); }
    catch (e: any) {
      // stopped or failed partway: remember the positions that did open, so re-morph can find them
      const part = gp ? strategyFromSegments(owner, e?.opened ?? [], segs, gp.halfWidth, 0, coinSide) : strategyFromGenes(owner, e?.opened ?? [], win.genes, segN, shape!, 0, coinSide);
      if (part && e?.opened?.length) storeStrategy({ ...part, ...meta });
      throw e;
    }
    const st = gp ? strategyFromSegments(owner, opened, segs, gp.halfWidth, 0, coinSide) : strategyFromGenes(owner, opened, win.genes, segN, shape!, 0, coinSide); if (st) storeStrategy({ ...st, ...meta });
    S.done();

    // 5) keep re-morphing as the chart moves
    S.step("Auto-morph on");
    ($("auto") as HTMLInputElement).checked = true; setAuto(true);
    S.done(ONE_BUTTON_247
      ? `Auto-morph is on while this page is open. Want it to keep going with the page closed? Press <b>${HOSTED_LABEL}</b> above: Morph runs a deposit on its server (what you deployed here stays in your wallet). <a href="/me?wallet=${esc(owner)}">My positions</a>`
      : notDev
      ? `Morph moves your liquidity while this page is open. To keep it evolving 24/7, <a href="/keeper?mint=${esc(token)}&owner=${esc(owner)}${champ && !champ.shape && !gsel ? "&engine=site" : ""}${esc(genomeParam(gsel))}${esc(keeperMixParams(meta))}">set up your keeper</a>${gsel ? ` (it starts its Swarm from the same genome)` : ""}. Find this any time under <a href="/me?wallet=${esc(owner)}">My positions</a>.`
      : `Morph moves your liquidity when the price moves. Next: press Run it 24/7 to keep it moving without this page open. <a href="/live?coin=${esc(token)}">Your coin's dashboard</a> · <a href="/me?wallet=${esc(owner)}">My positions</a>`);
    document.getElementById("keepsec")?.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e: any) {
    searchCandidates = undefined;
    S.fail(esc(e?.message ?? e));
  } finally { morphing = false; ($("morphit") as HTMLButtonElement).disabled = false; }
}

// ---------------- the deposit choice: SOL · Tokens · SOL + Tokens ----------------
const DEP_KEY = "morph:deposit";
const depMix = (): Mix => { const v = ($("depmix") as HTMLSelectElement).value; return v === "token" || v === "both" ? v : "sol"; };
let tokAuto = true; // the Tokens field follows the wallet balance until the user types in it
let tokHeld: number | null = null, balSeq = 0, balTimer = 0;
const mintOf = new Map<string, string>(); // pasted address → the coin's mint (a pool address resolves to its coin)
// a balance as a field value: plain decimals, rounded down so it never asks for more than the wallet holds
const fieldNum = (v: number) => (Math.floor(v * 1e6) / 1e6).toFixed(6).replace(/\.?0+$/, "") || "0";
function syncDeposit(save = true) {
  const mix = depMix();
  $("solbox").hidden = mix === "token";
  $("tokbox").hidden = mix === "sol";
  $("depmore").hidden = mix !== "both";
  if (mix !== "both") { ($("buyon") as HTMLInputElement).checked = false; ($("buypct") as HTMLInputElement).disabled = true; }
  if (save) { try { localStorage.setItem(DEP_KEY, mix); } catch { /* storage unavailable */ } }
  refreshBalance();
}
// the wallet's coin (and SOL) balance for the pasted coin: shown under the row, and prefills the Tokens field
async function refreshBalance() {
  const mix = depMix(), note = $("depnote");
  const reserve = (4 * RENT_POSITION + FEE_RESERVE).toFixed(2);
  const solNote = mix === "token" ? ` Tokens only still needs about ${reserve} SOL in the wallet for Meteora's refundable position deposits and fees (more if the price range needs new price storage).` : "";
  const addr = ($("coin") as HTMLInputElement).value.replace(/[^1-9A-HJ-NP-Za-km-z]/g, "");
  const seq = ++balSeq;
  if (mix === "sol") { note.textContent = ""; return; }
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) { tokHeld = null; note.textContent = `Paste the coin's address to see how much of it your wallet holds.${solNote}`; return; }
  if (!wallet) { tokHeld = null; note.innerHTML = `Connect your wallet to see how much of the coin it holds.${esc(solNote)}`; return; }
  try {
    const owner = me;
    const get = async (mint: string) => (await fetch(`/api/balance?owner=${owner}&mint=${mint}`)).json();
    let mint = mintOf.get(addr) ?? addr, j = await get(mint);
    if (!mintOf.has(addr)) {
      if (!(Number(j.token) > 0)) {
        // maybe a pool address: use its coin
        const pr = await fetch(`/api/pool?address=${addr}`).catch(() => null);
        const d = pr && pr.ok ? await pr.json().catch(() => null) : null;
        const m = d ? (d.mintX === SOL ? d.mintY : d.mintX) : "";
        if (m && m !== addr) { mint = m; j = await get(mint); }
      }
      mintOf.set(addr, mint);
    }
    if (seq !== balSeq) return;
    tokHeld = Number(j.token) || 0;
    if (tokAuto) ($("tokin") as HTMLInputElement).value = tokHeld > 0 ? fieldNum(tokHeld) : "";
    note.innerHTML = `In your wallet: <b>${esc(fmt(tokHeld))}</b> of this coin · <b>${esc(fmt(Number(j.sol) || 0))}</b> SOL.${esc(solNote)}`;
  } catch { if (seq === balSeq) note.textContent = `Couldn't read your balance just now.${solNote}`; }
}

// Devs: pump.fun creator fees waiting for this wallet (all its coins together). One approval claims them to the wallet
// and fills in the SOL amount; Deploy then works as usual. Hidden when there's nothing to claim.
let cfSeq = 0;
async function refreshCreatorFees() {
  const seq = ++cfSeq, owner = wallet ? me : "", box = $("cfbox");
  if (!owner) { box.hidden = true; return; }
  const j = await fetch(`/api/creator-fees?creator=${owner}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (seq !== cfSeq) return;
  const sol = Number(j?.claimable) || 0;
  box.hidden = !(sol >= 0.01) || depMix() === "token";
  $("cfbtn").textContent = `Use my creator fees (${fmt(sol)} SOL)`;
  $("cfmsg").textContent = "";
}
async function useCreatorFees() {
  if (!wallet) await connect();
  if (!wallet) return;
  const btn = $("cfbtn") as HTMLButtonElement, msg = $("cfmsg"), owner = me;
  btn.disabled = true;
  try {
    if (!(await confirmBox("Claim your pump.fun creator fees to this wallet, then use that amount for this deposit? pump.fun keeps the fees of every coin this wallet launched together, so this claims all of them. Nothing goes into the pool until you press Deploy."))) return;
    msg.textContent = "Waiting for your wallet…";
    const r = await fetch("/api/creator-fees", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ owner }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "couldn't build the claim");
    await signAndSend([solanaWeb3.Transaction.from(b64ToBytes(j.tx))], () => "Claimed creator fees", (h) => { msg.innerHTML = h; });
    const inp = $("solin") as HTMLInputElement;
    inp.value = fieldNum(j.claimable);
    inp.dispatchEvent(new Event("input"));
    msg.innerHTML += ` · ${esc(fmt(j.claimable))} SOL is in your wallet and filled in above. Press Deploy to put it in the pool.`;
    btn.hidden = true;
  } catch (e: any) { msg.textContent = `Not claimed: ${e?.message ?? e}`; }
  finally { btn.disabled = false; }
}

// true when the ?genome= link (if any) has loaded; while it loads, waits for it; if it failed, asks before deploying
// Morph's own shape instead (once per failed link)
async function genomeLinkReady(): Promise<boolean> {
  const l = genomeBox?.link();
  if (!l) return true;
  if (l.state === "loading") {
    const btn = $("morphit") as HTMLButtonElement, was = btn.textContent;
    btn.disabled = true; btn.textContent = "Loading genome…"; toast("Loading genome…");
    try { await l.wait; } finally { btn.disabled = false; btn.textContent = was; }
    return genomeLinkReady();
  }
  if (l.state === "failed" && genomeFailOk !== l.error && !genomeChoice) {
    const ok = await confirmBox(`The genome from your link didn't load (${esc(l.error)}). Deploy Morph's own shape instead? Or cancel, and pick a genome under "Start from a genome".`, { yes: "Deploy Morph's shape", no: "Cancel" });
    if (!ok) return false;
    genomeFailOk = l.error;
  }
  return true;
}

function confirmBox(html: string, opts: { yes?: string; no?: string; focusYes?: boolean } = {}): Promise<boolean> {
  return new Promise((res) => {
    const d = document.createElement("dialog");
    d.style.cssText = "border:1px solid var(--line);border-radius:12px;background:var(--bg);color:var(--ink);max-width:440px;padding:22px";
    d.innerHTML = `<p style="margin-top:0">${html}</p><div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px"><button class="btn" value="no">${esc(opts.no ?? "Cancel")}</button><button class="btn primary" value="yes"${opts.focusYes ? " autofocus" : ""}>${esc(opts.yes ?? "Continue")}</button></div>`;
    document.body.append(d);
    d.addEventListener("click", (e) => { const v = (e.target as HTMLButtonElement).value; if (v) { d.close(); d.remove(); res(v === "yes"); } });
    d.addEventListener("cancel", () => { d.remove(); res(false); });
    d.showModal();
  });
}

// ---------------- links from other pages: /app?ca=<mint>&pool=<pool> ----------------
// ?ca= (or ?mint=) fills in the coin; with it, ?pool= is the pool to use for that coin (e.g. from the Discover page),
// taken only if it really is a coin/SOL pool of that coin. A ?pool= without ?ca= keeps its old meaning (the expert
// "evolve step by step" view, loading that pool or token, as /me's Rebalance links expect).
const LINK = appLink(location.search);
/** The pool a link asked for, when the coin box still holds the linked coin. */
const linkedPool = (addr: string) => linkedPoolFor(LINK, addr);

// ---------------- profit check (netlify/lib/profit.mjs) ----------------
// Before Deploy (and Run it 24/7 when that's on): "Est. fees ~X SOL/day · looks good / thin / poor", from the pool's
// last 24 hours on Meteora's data service (GET /api/hosted?find=, the coin's biggest coin/SOL pool, or the linked one)
// and the amount typed. A warning when it's poor; "can't tell yet" when the data is missing. Never a guarantee: it's
// fees against running costs only (impermanent loss isn't in it), and the line says it's an estimate.
let profitTimer = 0, profitSeq = 0;
const findCache = new Map<string, Promise<any>>();
/** GET /api/hosted?find=<coin>[&pool=], cached per coin and pool; null if the coin has no Meteora coin/SOL pool yet. */
function poolFigures(coin: string, poolHint: string | null) {
  const k = `${coin}:${poolHint || ""}`;
  if (!findCache.has(k)) findCache.set(k, fetch(`/api/hosted?find=${coin}${poolHint ? `&pool=${poolHint}` : ""}`)
    .then(async (r) => (r.ok ? r.json() : null)).catch(() => null)
    .then((j) => { if (!j) findCache.delete(k); return j; }));
  return findCache.get(k)!;
}
/** The coin for a pasted address: itself, or a pool's coin (the loaded pool, or /api/pool). Returns { coin, poolHint }. */
async function coinOf(addr: string): Promise<{ coin: string; poolHint: string | null }> {
  if (LINK.ca && addr === LINK.ca) return { coin: addr, poolHint: LINK.pool };
  if (pool && pool.address === addr && (pool.mintX === SOL || pool.mintY === SOL)) return { coin: pool.mintX === SOL ? pool.mintY : pool.mintX, poolHint: addr };
  const m = mintOf.get(addr);
  if (m && m !== addr) return { coin: m, poolHint: addr };
  return { coin: addr, poolHint: pool && (pool.mintX === addr || pool.mintY === addr) && (pool.mintX === SOL || pool.mintY === SOL) ? pool.address : null };
}
/** The deposit typed in the row, in SOL (the coin at the pool's price). */
function typedSol(price: number | null) {
  const mix = depMix();
  const sol = mix === "token" ? 0 : Number(($("solin") as HTMLInputElement).value) || 0;
  const coin = mix === "sol" ? 0 : Number(($("tokin") as HTMLInputElement).value) || 0;
  return sol + (price && price > 0 ? coin * price : 0);
}
function showProfit(box: HTMLElement, p: ReturnType<typeof profitSummary>) {
  if (!p) { box.hidden = true; box.innerHTML = ""; return; }
  box.hidden = false;
  box.title = p.reasons.join("\n");
  box.innerHTML = `<span class="pv ${esc(p.verdict)}">${esc(p.line)}</span><small>${esc(p.note)}</small>${p.warn ? `<span class="pwarn">${esc(p.warn)}</span>` : ""}`;
}
// ===== Profit check integration point: called with the pool's data before Deploy / Run it 24/7 =====
async function updateProfitLine() {
  const box = $("profitline"), seq = ++profitSeq;
  const addr = ($("coin") as HTMLInputElement).value.replace(/[^1-9A-HJ-NP-Za-km-z]/g, "");
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) { showProfit(box, null); return; }
  const { find: f } = await hostedTarget(addr);
  if (seq !== profitSeq) return;
  if (!f) { showProfit(box, null); return; } // no Meteora coin/SOL pool yet: Deploy makes one, and says so
  const depositSol = typedSol(Number(f.price) || null);
  if (!(depositSol > 0)) { showProfit(box, null); return; }
  const est = profitCheck({ ...f, tvlUsd: f.tvl }, depositSol);
  // this line is for Deploy; a hosted deposit holds SOL back first, and its own card gives its estimate
  showProfit(box, est && ONE_BUTTON_247 ? { ...est, note: `For Deploy. ${est.note}` } : est);
}
/** The same check inside Deploy's "Does this pool pay" step, from the figures that step already read (USD). */
function deployProfit(input: { vol24Usd: number | null; poolLiqUsd: number | null; feePct: number; solUsd: number | null; binStepBps: number }, depositSol: number, positions: number) {
  const inp = profitInputs({ volume24Usd: input.vol24Usd, fees24Usd: null, tvlUsd: input.poolLiqUsd, solUsd: input.solUsd, binStep: input.binStepBps, baseFeePct: input.feePct }, depositSol);
  return profitSummary(estimateProfit({ ...inp, rentSol: Math.max(1, positions) * RENT_POSITION }));
}

// ---------------- "Run it on Morph's servers" in one button (site/flags.mjs ONE_BUTTON_247) ----------------
// The user presses it, reads one short card, signs ONE message (free) and approves ONE deposit in their own
// wallet; Morph Guardian runs a hosted keeper with every automatic setting on (guardian-src/hosted.mjs settingsFor:
// Auto, Swarm, Jarvis, Armor's auto-compound and Range Rescue, pool economics every 6 h, inherited newborns, the
// Evolution 2 policy in "coin" mode, re-morph cost control). The page never holds a key.
let hostedBusy = false, hostedTimer = 0;
const hostedNames = new Map<string, string>(); // pool → "COIN / SOL", from finds this session
const solscan = (sig: string) => `<a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">View</a>`;
const fmtSol = (v: number | null) => (v == null ? "—" : `${fmt(Math.round(v * 1e4) / 1e4)} SOL`);

function oneButtonSetup() {
  const run = $("run247") as HTMLButtonElement;
  run.hidden = false; run.textContent = HOSTED_LABEL; run.classList.remove("primary");
  // Deploy stays first and primary; this one sits next to it with its "?"
  const pair = document.createElement("span"); pair.className = "hpair";
  $("morphit").after(pair); pair.append(run); pair.insertAdjacentHTML("beforeend", hostedHelp());
  run.addEventListener("click", () => flow(runIt247)());
  // under Your Morph liquidity: the two ways side by side, each with its "?"
  const kb = $("keeperbtn") as HTMLButtonElement;
  kb.disabled = false; kb.textContent = HOSTED_LABEL; kb.classList.add("primary");
  kb.insertAdjacentHTML("afterend", `${hostedHelp()}<button class="btn" id="dlkeeper">${DOWNLOAD_LABEL}</button>${downloadHelp()}`);
  $("dlkeeper").addEventListener("click", () => downloadKeeper());
  const hint = $("gohint"); hint.hidden = false;
  hint.innerHTML = `<b>Deploy</b>: the positions sit in your wallet and Morph moves them while this page is open. <b>${HOSTED_LABEL}</b> (at least ${HOSTED_MIN_SOL} SOL): Morph runs it on its server, even with this page closed.`;
  $("lead").insertAdjacentHTML("beforeend", ` Or press <b>${HOSTED_LABEL}</b> to have Morph keep it running 24/7 for you.`);
  wireHelp();
  ($("flow3") as HTMLAnchorElement).href = "#run247";
  $("keepnote").innerHTML = `Auto-morph checks every minute and asks your wallet to approve each change, while this page is open. "${HOSTED_LABEL}" runs a deposit on Morph's server instead, with no page open and no pop-ups: you sign once and approve one deposit, and Stop &amp; withdraw sends everything back. Prefer your own computer? "${DOWNLOAD_LABEL}": its key stays on your computer.`;
  $("hhead").innerHTML = `<h3>On Morph's servers</h3><p class="small mute" style="margin:0">Morph runs these on its server. Funds can only go back to your wallet.</p>`;
  $("hlist").addEventListener("click", onHostedClick);
}

/** The pool a hosted keeper would run for the pasted address, with its figures (GET /api/hosted?find=). */
async function hostedTarget(addr: string, poolAddr?: string) {
  let { coin, poolHint } = poolAddr ? { coin: addr, poolHint: poolAddr as string | null } : await coinOf(addr);
  let find = await poolFigures(coin, poolHint);
  if (!find && !poolHint && coin === addr) {
    // maybe a pool address nobody loaded yet: use its coin
    const r = await fetch(`/api/pool?address=${addr}`).catch(() => null);
    const d = r && r.ok ? await r.json().catch(() => null) : null;
    if (d && (d.mintX === SOL || d.mintY === SOL)) { coin = d.mintX === SOL ? d.mintY : d.mintX; poolHint = addr; mintOf.set(addr, coin); find = await poolFigures(coin, poolHint); }
  }
  if (find?.pool) hostedNames.set(find.pool, find.symbol ? `${find.symbol} / SOL` : find.name || "");
  return { coin, find };
}

/** coinOverride + poolOverride: a keeper card's own coin and pool (Send deposit / Start again). */
async function runIt247(coinOverride?: string, poolOverride?: string) {
  if (hostedBusy) return;
  if (coinOverride) { ($("coin") as HTMLInputElement).value = coinOverride; refreshBalance(); }
  let addr = ($("coin") as HTMLInputElement).value.replace(/[^1-9A-HJ-NP-Za-km-z]/g, "");
  if (!addr && pool) addr = pool.mintX === SOL ? pool.mintY : pool.mintX;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) { toast("Paste the coin's address first.", "err"); $("coin").focus(); return; }
  const mix = depMix();
  const dep = hostedDeposit({ mix, sol: ($("solin") as HTMLInputElement).value, coin: ($("tokin") as HTMLInputElement).value });
  if (dep.error) { toast(esc(dep.error), "err"); $(mix === "token" ? "tokin" : "solin").focus(); return; }
  if (!wallet) await connect();
  if (!wallet) return;
  const btns = [$("run247"), $("keeperbtn")] as HTMLButtonElement[], was = btns.map((b) => b.textContent);
  hostedBusy = true; btns.forEach((b) => { b.disabled = true; b.textContent = "Checking…"; });
  let S: ReturnType<typeof stepper> | null = null;
  try {
    const owner = me;
    const { coin, find } = await hostedTarget(addr, poolOverride);
    if (poolOverride && find?.pool !== poolOverride) throw new Error("Couldn't read this keeper's pool just now. Try again in a minute.");
    const av = hostedAvailable(find);
    if (!av.ok) {
      // the plain reason, and the way that does work here: Deploy from this page, or the keeper on your own computer
      if (await confirmBox(`${esc(av.why)}`, { yes: "Download the keeper", no: "Close" })) location.href = `/keeper?mint=${encodeURIComponent(coin)}${genomeParam(genomeChoice)}`;
      return;
    }
    const poolAddr: string = find.pool;
    const keepers = await listKeepers(owner); // (a failed read stops here: without it, money already sent could be missed)
    const rec = keeperFor(keepers, poolAddr), plan = hostedPlan(rec, mix);
    if (plan.blocked) { toast(esc(plan.blocked), "err"); renderHosted(keepers); return; }
    // full: said before the card, and before anything is signed
    const full = plan.sign ? await hostedFull(poolAddr, owner) : null;
    if (full) throw new Error(full);
    // money already in the keeper wallet, or a last deposit nobody could confirm: said in the card before the wallet opens
    const warn = rec?.keeper ? retryWarning(rec.keeper, await keeperFunds(rec)) : null;
    // the wallet has to hold what it's about to send (and a little for the network fee)
    const bal = await (await fetch(`/api/balance?owner=${owner}&mint=${coin}`)).json().catch(() => ({}));
    const needSol = Math.max(dep.sol + TX_FEE_SOL, OWNER_MIN_SOL);
    if (!(Number(bal.sol) >= needSol)) throw new Error(`You need about ${needSol.toFixed(3)} SOL in this wallet for this; it has ${fmt(Number(bal.sol) || 0)}.`);
    if (dep.coin > (Number(bal.token) || 0) * (1 + 1e-9)) throw new Error(`You set ${fmt(dep.coin)} tokens, but this wallet holds ${fmt(Number(bal.token) || 0)}. Lower it (Max uses all of it).`);
    const price = Number(find.price) > 0 ? Number(find.price) : 0;
    // what works in the pool, in SOL: the deposit less what the keeper holds back
    const est = profitCheck({ ...find, tvlUsd: find.tvl }, hostedLiquiditySol({ mix, sol: dep.sol, coin: dep.coin, price }));
    const name = hostedNames.get(poolAddr) || `pool ${poolAddr.slice(0, 4)}…${poolAddr.slice(-4)}`;
    const sendTxt = [dep.coin > 0 ? `${esc(fmt(dep.coin))} tokens` : "", dep.sol > 0 ? `${esc(fmt(dep.sol))} SOL${mix === "token" ? " (for Meteora's refundable deposits and fees)" : ""}` : ""].filter(Boolean).join(" + ");
    const asks = hostedAsks(plan.sign);
    const ok = await confirmBox([
      `<b>${HOSTED_LABEL}</b>`,
      `Morph runs your liquidity for you on our server, 24/7: it adapts the shape to the chart, claims fees and compounds. Your funds sit in a keeper wallet only you can withdraw from; Stop &amp; withdraw any time.`,
      `<b>You send:</b> ${sendTxt} to your keeper wallet for ${esc(name)}.${est ? `<br><span class="small">${esc(est.line)}. ${esc(est.note)}</span>` : ""}${est?.warn ? `<br><span class="small" style="color:#ff8a80">${esc(est.warn)}</span>` : ""}`,
      `<span class="small">${hostedDisclosure({ mix, sol: dep.sol, coin }).join("<br>")}</span>`,
      warn ? `<b style="color:#ff8a80">${esc(warn)}</b>` : "",
      `<span class="small mute">${asks}</span>`,
    ].filter(Boolean).join("<br><br>"), { yes: plan.sign ? "Start" : "Send deposit", no: "Not now", focusYes: true });
    if (!ok) return;
    const sec = $("hosted247"); sec.hidden = false;
    S = stepper("hsteps");
    sec.scrollIntoView({ behavior: "smooth", block: "start" });
    if (plan.sign) {
      S.step(plan.sign === "enroll" ? "Sign in your wallet: free, it only asks Morph to make your keeper wallet" : "Sign in your wallet: free, it starts your keeper again");
      const options = startOptions({ mix, deposit: { sol: dep.sol, coin: dep.coin, price, at: Date.now() }, genome: genomeSetting(genomeChoice) });
      await signHosted({ provider: wallet, owner, action: plan.sign, pool: poolAddr, options });
      S.done("signed");
    }
    let keeper: string | null = rec?.keeper || null;
    if (!keeper) {
      S.step("Making your keeper wallet (about a minute)");
      keeper = (await waitForKeeper({ owner, pool: poolAddr, onStatus: (k: any) => S!.live(STATUS_TEXT[k.status as keyof typeof STATUS_TEXT] || k.status) })).keeper;
      S.done("ready");
    }
    S.step("Approve the deposit in your wallet");
    // only to this keeper wallet, and exactly the amounts shown above (the same checks as /run)
    const sig = await sendDeposit({ provider: wallet, owner, pool: poolAddr, sol: dep.sol, coin: dep.coin, Transaction: solanaWeb3.Transaction, canWalletSend, walletSendOne, expect: { keeper, exact: true } });
    S.done(`sent · ${solscan(sig)}`);
    S.step("Morph's servers take it from here");
    S.done("It goes into the pool within a few minutes. You can close this page.");
    refreshHosted();
  } catch (e: any) {
    const msg = `${esc(hostedErrorText(e))}${e?.sig ? ` ${solscan(e.sig)}` : ""}`;
    if (S) S.fail(msg);
    // a switch of account that waited for this clears the steps: say it where it stays
    if (!S || walletMoved(wallet, me)) toast(msg, "err");
    refreshHosted();
  } finally { hostedBusy = false; btns.forEach((b, i) => { b.disabled = false; b.textContent = was[i]; }); }
}

async function hostedWithdraw(poolAddr: string) {
  if (!wallet) await connect();
  if (!wallet) return;
  const ok = await confirmBox("Stop Morph and send everything in your keeper wallet back to your wallet? Your wallet signs one message (free). It takes a few minutes.", { yes: "Stop & withdraw", no: "Keep running" });
  if (!ok) return;
  try {
    await signHosted({ provider: wallet, owner: me, action: "withdraw", pool: poolAddr });
    toast("Stopping: everything comes back to your wallet in a few minutes.");
  } catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e?.message ?? e), "err"); }
  refreshHosted();
}

function onHostedClick(e: Event) {
  const t = e.target as HTMLElement;
  const stop = t.closest("button[data-hstop]") as HTMLButtonElement | null; if (stop) { flow(hostedWithdraw)(stop.dataset.hstop!); return; }
  const go = t.closest("button[data-hgo]") as HTMLButtonElement | null; if (go) flow(runIt247)(go.dataset.hgo!, go.dataset.hpool);
}

/** This wallet's hosted keepers: their real status (Running ✓ only with liquidity in the pool), value now, fees earned, last action, Stop & withdraw. */
async function refreshHosted() {
  if (!ONE_BUTTON_247) return;
  clearTimeout(hostedTimer);
  if (!wallet) return;
  const owner = me;
  let list: any[] | null = null;
  try { list = await listKeepers(owner); } catch { /* a missed read: try again */ }
  if (owner !== me) return; // the wallet switched accounts meanwhile: its own refresh shows its keepers
  if (list) await renderHosted(list);
  if (owner !== me) return;
  clearTimeout(hostedTimer); // another refresh may have finished during this one
  if (!list) hostedTimer = window.setTimeout(refreshHosted, 30000);
  else hostedTimer = window.setTimeout(refreshHosted, list.some((k) => ["creating", "withdrawing"].includes(k.status)) ? 10000 : 60000);
}
async function renderHosted(list: any[]) {
  const owner = me;
  const sec = $("hosted247"), box = $("hlist");
  const shown = list.filter((k) => k.status !== "withdrawn" || Date.now() - Number(k.updatedAt || 0) < 7 * 86_400_000);
  if (!shown.length) { box.innerHTML = ""; if (!$("hsteps").children.length) sec.hidden = true; return; }
  sec.hidden = false;
  const rows = await Promise.all(shown.map(async (k) => {
    const report = k.keeper ? await fetch(`/api/swarm?pool=${k.pool}&owner=${k.keeper}`).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
    const pnl = k.keeper && !report?.armor?.truth ? await fetch(`/api/pnl?owner=${k.keeper}&pool=${k.pool}`).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
    const funds = k.keeper && ["ready", "running"].includes(k.status) ? await keeperFunds(k) : null;
    return { k, v: statusView(k, report, pnl, Date.now(), funds) };
  }));
  if (owner !== me) return;
  box.innerHTML = rows.map(({ k, v }) => {
    const coin = k.mintX === SOL ? k.mintY : k.mintX;
    const name = hostedNames.get(k.pool) || `Pool ${k.pool.slice(0, 4)}…${k.pool.slice(-4)}`;
    return `<div class="hcard"><div class="hhead"><b>${esc(name)}</b><span class="hpill ${v.ok ? "ok" : k.status === "failed" ? "bad" : ""}">${esc(v.label)}</span></div>
      <div class="hstats"><div><small>Value now</small><strong>${esc(fmtSol(v.valueSol))}</strong></div><div><small>Fees earned</small><strong>${esc(fmtSol(v.feesSol))}</strong></div>
        <div class="lastc"><small>Last action</small><span class="last">${v.lastAction ? `${esc(v.lastAction)}${v.lastAgo ? ` <span class="mute">· ${esc(v.lastAgo)}</span>` : ""}` : `<span class="mute">Nothing yet</span>`}</span></div></div>
      <div class="hacts">${v.canSend && v.waiting ? `<button class="btn primary" data-hgo="${esc(coin)}" data-hpool="${esc(k.pool)}">Send deposit</button>` : ""}
        ${v.canResume ? `<button class="btn primary" data-hgo="${esc(coin)}" data-hpool="${esc(k.pool)}">Start again</button>` : ""}
        ${v.canWithdraw ? `<button class="btn" data-hstop="${esc(k.pool)}">${k.status === "withdrawing" ? "Ask again to withdraw" : "Stop &amp; withdraw"}</button>` : ""}
        ${k.keeper ? `<a href="/me?wallet=${esc(k.keeper)}">Positions</a>` : ""}</div>
      ${v.waiting ? `<p class="hnote">Your keeper wallet is ready, but it has ${v.label === "Needs more SOL to start" ? "too little SOL to start" : "no deposit yet"}. Type the amount at the top (at least ${HOSTED_MIN_SOL} SOL) and press Send deposit.</p>` : ""}</div>`;
  }).join("");
}

// ---------------- wiring ----------------
{
  $("load").addEventListener("click", loadPool);
  $("pool").addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Enter") loadPool(); });
  $("synthetic").addEventListener("click", useSynthetic);
  $("run").addEventListener("click", start);
  $("stop").addEventListener("click", () => {
    if (!worker) return;
    if (running) { worker.postMessage({ type: "pause" }); running = false; } else { worker.postMessage({ type: "resume" }); running = true; }
    syncButtons();
  });
  const rk = $("risk") as HTMLInputElement;
  rk.addEventListener("input", () => { $("riskv").textContent = Number(rk.value).toFixed(1); });
  $("budget").addEventListener("input", drawDeploy);
  $("buyon").addEventListener("change", () => { ($("buypct") as HTMLInputElement).disabled = !($("buyon") as HTMLInputElement).checked; });
  $("deploybtn").addEventListener("click", flow(deploy));
  $("createbtn").addEventListener("click", flow(createPool));
  $("morphit").addEventListener("click", flow(morphIt));
  // the deposit choice: last pick remembered (default SOL); the Tokens field prefills from the wallet, Max fills it all
  try { const v = localStorage.getItem(DEP_KEY); if (v === "sol" || v === "token" || v === "both") ($("depmix") as HTMLSelectElement).value = v; } catch { /* storage unavailable */ }
  $("depmix").addEventListener("change", () => { syncDeposit(); refreshCreatorFees(); });
  $("cfbtn").addEventListener("click", flow(useCreatorFees));
  $("coin").addEventListener("input", () => { clearTimeout(balTimer); balTimer = window.setTimeout(refreshBalance, 600); });
  $("tokin").addEventListener("input", () => { tokAuto = ($("tokin") as HTMLInputElement).value.trim() === ""; });
  $("tokmax").addEventListener("click", async () => {
    tokAuto = true;
    if (!wallet) await connect(); else await refreshBalance();
    if (tokHeld != null) ($("tokin") as HTMLInputElement).value = tokHeld > 0 ? fieldNum(tokHeld) : "";
    if (tokHeld === 0) toast("This wallet holds none of this coin.", "err");
  });
  syncDeposit(false);
  $("posbtn").addEventListener("click", () => flow(checkPositions)());
  $("rebbtn").addEventListener("click", () => flow(rebalance)(false));
  $("addbtn").addEventListener("click", () => {
    const n = Number(($("addcoin") as HTMLInputElement).value.replace(/[,\s_]/g, "")) || 0;
    const sol = Number(($("addsol") as HTMLInputElement).value.replace(/[,\s_]/g, "")) || 0;
    if (!(n > 0) && !(sol > 0)) { $("reblog").innerHTML = `<div class="status err">Type how much coin and/or SOL to add.</div>`; return; }
    flow(rebalance)(false, n, sol);
  });
  $("keeperbtn").addEventListener("click", () => (keeperButtonAction(ONE_BUTTON_247) === "hosted" ? flow(runIt247)() : downloadKeeper()));
  // the profit check: a small "Est. fees" line under the deposit row, before anything is deployed
  for (const id of ["solin", "tokin"]) $(id).addEventListener("input", () => { clearTimeout(profitTimer); profitTimer = window.setTimeout(updateProfitLine, 500); });
  $("depmix").addEventListener("change", () => updateProfitLine());
  $("coin").addEventListener("input", () => { clearTimeout(profitTimer); profitTimer = window.setTimeout(updateProfitLine, 700); });
  // "See it on your coin" (site/seeit-card.ts, /api/see-it): replay Morph on the coin's last few days, next to holding.
  // Information only: it never blocks Deploy. The same pool and amount as the profit check.
  let seeIt: { stale(): void } = { stale() {} };
  try { seeIt = mountSeeIt($("seeit"), async () => {
    const addr = ($("coin") as HTMLInputElement).value.replace(/[^1-9A-HJ-NP-Za-km-z]/g, "");
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) return { error: "Paste the coin's address first." };
    const { coin, find } = await hostedTarget(addr);
    if (!find) return { error: "This coin has no Meteora coin/SOL pool yet, so there's no trading to replay. Deploy can create one." };
    const sol = typedSol(Number(find.price) || null);
    if (!(sol >= 0.01)) return { error: "Type at least 0.01 SOL to put in." };
    return { coin, pool: find.pool || null, sol, mix: depMix() };
  }); } catch { /* the card is information only: if it can't mount, the rest of the page carries on */ }
  for (const id of ["coin", "solin", "tokin"]) $(id).addEventListener("input", () => seeIt.stale());
  $("depmix").addEventListener("change", () => seeIt.stale());
  if (ONE_BUTTON_247) oneButtonSetup();
  $("auto").addEventListener("change", async (e) => {
    const on = (e.target as HTMLInputElement).checked;
    if (on && !wallet) { await connect(); if (!wallet) { (e.target as HTMLInputElement).checked = false; return; } }
    setAuto(on);
  });
  genomeBox = genomePicker($("genomebox"), {
    initial: new URLSearchParams(location.search).get("genome"),
    onChange: (c) => { genomeChoice = c; },
    note: "Deploy uses this genome's shape (each agent's band and share) instead of searching for one. Pool economics still runs: it can scale the whole shape wider or tighter, and the step says by how much. The keeper you set up afterwards starts its Swarm from the same genome.",
  });
  // ?ca=<mint>[&pool=<pool>]: fill in the coin (and use that pool); the old ?pool= / ?token= links open the expert view
  if (LINK.ca) { ($("coin") as HTMLInputElement).value = LINK.ca; refreshBalance(); updateProfitLine(); }
  const q = LINK.ca ? null : new URLSearchParams(location.search).get("pool") || new URLSearchParams(location.search).get("token");
  if (q) { ($("pool") as HTMLInputElement).value = q; Promise.resolve(loadPool()).then(() => { if (location.hash === "#positions") $("posbtn")?.scrollIntoView({ block: "center" }); }); }
  const ro = new ResizeObserver(() => { drawHero(); drawChart(); });
  ro.observe($("hero")); ro.observe($("chart"));
  drawAll(); syncButtons();
}
