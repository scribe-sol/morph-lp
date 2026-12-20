// Hosted keepers ("Run it 24/7" on /app, "Run it here" on /run): the browser side, shared by both pages.
// Every request is a message the owner's own wallet signs, and every deposit a transfer the owner's own wallet approves.
// The page never holds a key. Plain JS with no DOM, so test/hosted-flow.test.mjs runs it in Node with fakes.
import bs58 from "bs58";
import { hostedMessage, cleanHostedOptions, HOSTED_OPEN, MIXES } from "../netlify/lib/hosted.mjs";
import { estimateProfit, plainSol, KEEPER_REMORPH_SOL } from "../netlify/lib/profit.mjs";

export { HOSTED_OPEN };

// What a hosted keeper needs to start. The keeper keeps back Meteora's refundable position deposits, two new bin arrays
// and 0.05 SOL for fees before it deploys (keeper-src/entry.mjs hostedFirstDeploy: positions × 0.0575 + 2 × 0.0715 +
// 0.05, about 0.48 SOL for 5 positions), so a SOL deposit under 0.6 leaves too little to put in the pool.
export const HOSTED_MIN_SOL = 0.6;
// Tokens only: SOL sent along for those deposits and fees (it comes back on withdraw, less what the network charged)
export const HOSTED_TOKENS_SOL = 0.5;
// the owner's wallet needs this much to ask for a keeper wallet (functions/hosted.mjs), plus a little for the deposit's fee
export const OWNER_MIN_SOL = 0.05;
export const TX_FEE_SOL = 0.001;

const SYS = "11111111111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const CB = "ComputeBudget111111111111111111111111111111";

export const STATUS_TEXT = {
  creating: "Making your keeper wallet…", ready: "Ready: send SOL to start", running: "Running", withdrawing: "Sending everything back to your wallet…",
  withdrawn: "Stopped: everything was sent back", failed: "Needs attention",
};

/**
 * What /app's "Run it 24/7" button does: "hosted" (the one-button hosted keeper) when site/flags.mjs ONE_BUTTON_247 is
 * on, else "download" (the keeper page, as it has always been).
 */
export const keeperButtonAction = (oneButton) => (oneButton === true ? "hosted" : "download");

/** The wallet said no (closed the pop-up, rejected, cancelled). */
export const isRejection = (e) => e?.code === 4001 || /reject|denied|declin|cancel|closed/i.test(String(e?.message ?? e));

/** The keeper record for this pool in a list from GET /api/hosted?owner=, or null. */
export const keeperFor = (list, pool) => (Array.isArray(list) ? list.find((k) => k && k.pool === pool) : null) || null;

/**
 * What one press of "Run it 24/7" has to do, given this wallet's keeper for the pool (or null):
 *   sign: "enroll" (make a keeper wallet) | "resume" (start a stopped one again) | null (already there)
 *   blocked: a plain reason it can't go ahead right now, or null.
 */
export function hostedPlan(rec, mix) {
  if (!rec) return { sign: "enroll", blocked: null };
  if (!rec.keeper) return rec.status === "failed" ? { sign: "enroll", blocked: null } : { sign: null, blocked: null }; // being made: wait for it
  if (rec.status === "withdrawing") return { sign: null, blocked: "A withdraw is still running for this pool. Wait until everything is back in your wallet, then press Run it 24/7 again." };
  if (rec.status === "withdrawn" || rec.status === "failed") return { sign: "resume", blocked: null };
  // ready or running: just send the deposit. A running keeper keeps the deposit choice it started with (a new one only
  // applies on its next start), so a different choice would leave the new funds sitting in the keeper wallet.
  const cur = rec.settings?.mix;
  if (mix && MIXES.includes(cur) && cur !== mix) {
    const name = { sol: "SOL only", token: "tokens only", both: "SOL + tokens" };
    return { sign: null, blocked: `Your keeper for this pool runs ${name[cur]}. Pick ${cur === "sol" ? "SOL" : cur === "token" ? "Tokens" : "SOL + Tokens"} in the Deposit menu to add to it, or Stop & withdraw first and start again with ${name[mix]}.` };
  }
  return { sign: null, blocked: null };
}

/**
 * Whether a hosted keeper can run this pool, in plain words. find: GET /api/hosted?find= (its `hosted` field when the
 * site has it). Returns { ok, why }.
 */
export function hostedAvailable(find, open = HOSTED_OPEN) {
  if (!open) return { ok: false, why: "Running it on Morph's server opens soon. For now, press Deploy to run it from this page, or download the keeper to run it on your own computer." };
  if (!find || !find.pool) return { ok: false, why: "Run it 24/7 needs a Meteora coin/SOL pool for this coin. Press Deploy first: it makes one if there's none." };
  if (find.hosted && find.hosted.ok === false) return { ok: false, why: `Run it 24/7 can't run this pool: ${find.hosted.why || "it isn't supported yet"} You can still press Deploy to run it from this page.` };
  return { ok: true, why: null };
}

/**
 * What goes to the keeper wallet for a deposit choice. mix: "sol" | "token" | "both"; sol / coin: what the user typed.
 * Tokens only sends HOSTED_TOKENS_SOL along for Meteora's deposits and fees. Returns { sol, coin, error }.
 */
export function hostedDeposit({ mix, sol, coin }) {
  const m = MIXES.includes(mix) ? mix : "sol";
  const s = Math.max(0, Number(sol) || 0), c = m === "sol" ? 0 : Math.max(0, Number(coin) || 0);
  if (m === "token") {
    if (!(c > 0)) return { sol: 0, coin: 0, error: "Set how many tokens to put in." };
    return { sol: HOSTED_TOKENS_SOL, coin: c, error: null };
  }
  if (!(s > 0)) return { sol: 0, coin: 0, error: "Set how much SOL to put in." };
  if (s < HOSTED_MIN_SOL) return { sol: s, coin: c, error: `Run it 24/7 needs at least ${HOSTED_MIN_SOL} SOL: Meteora holds about 0.5 SOL as refundable deposits, and the rest goes into the pool.` };
  if (m === "both" && !(c > 0)) return { sol: s, coin: 0, error: "Set how many tokens to put in, or pick SOL in the Deposit menu." };
  return { sol: s, coin: c, error: null };
}

/**
 * The options a start signs: the deposit choice (always, on a new keeper), what's put in, and a genome if one was picked.
 * Run it 24/7 on /app sets nothing else: Auto, the Swarm, Jarvis, Armor (auto-compound), pool economics, inherited
 * newborns, the Evolution 2 policy and re-morph cost control are the hosted keeper's defaults (guardian-src/hosted.mjs
 * hostedKeeperSettings). The Multi-pool Router stays off. solBelow (the SOL-only wall, /run): only when given as
 * true / false; left out, the keeper keeps what it has (off for a new one). Returns the cleaned options (exactly what
 * gets signed) or throws.
 */
export function startOptions({ mix, deposit, genome, solBelow } = {}) {
  const out = {};
  if (genome != null && genome !== "") out.genome = genome;
  if (mix != null) out.mix = mix;
  if (deposit) out.deposit = deposit;
  if (solBelow != null) out.solBelow = solBelow;
  const { options, error } = cleanHostedOptions(out);
  if (error) throw new Error(error);
  return options;
}

/**
 * Sign a hosted request with the owner's wallet (a message: costs nothing, moves nothing) and post it.
 * provider: the wallet (signMessage). options: from startOptions (enroll / resume only). Returns the site's answer.
 */
export async function signHosted({ provider, owner, action, pool, options = {}, at = Date.now(), fetchFn = fetch }) {
  const opts = action === "withdraw" ? {} : options;
  const msg = hostedMessage(action, { owner, pool, at, ...opts });
  const signed = await provider.signMessage(new TextEncoder().encode(msg), "utf8");
  const sig = bs58.encode(signed?.signature ?? signed);
  const r = await fetchFn("/api/hosted", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, owner, pool, at, sig, ...opts }) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || "that didn't go through");
  return j;
}

/** This wallet's hosted keepers (GET /api/hosted?owner=). */
export async function listKeepers(owner, fetchFn = fetch) {
  const r = await fetchFn(`/api/hosted?owner=${owner}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "couldn't read your keepers");
  return Array.isArray(j.keepers) ? j.keepers : [];
}

/**
 * Wait until the keeper wallet for this pool exists (ready or running). Morph Guardian makes it in about a minute.
 * Throws with the guardian's note if it failed, or after timeoutMs. onStatus(rec) is called on every read.
 */
export async function waitForKeeper({ owner, pool, fetchFn = fetch, timeoutMs = 5 * 60_000, everyMs = 5000, onStatus = (_rec) => {}, sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() }) {
  const end = now() + timeoutMs;
  for (;;) {
    let rec = null;
    try { rec = keeperFor(await listKeepers(owner, fetchFn), pool); } catch { /* a missed read: try again */ }
    if (rec) {
      onStatus(rec);
      if (rec.keeper && (rec.status === "ready" || rec.status === "running")) return rec;
      if (rec.status === "failed" && !rec.keeper) throw new Error(rec.note || "Morph Guardian couldn't make the keeper wallet. Press Run it 24/7 to try again.");
    }
    if (now() >= end) throw new Error("Your keeper wallet is taking longer than usual. Nothing was sent. Check back in a few minutes: it shows below once it's ready.");
    await sleepFn(everyMs);
  }
}

/**
 * Check a deposit transaction before the wallet sees it: only transfers from the owner to their own keeper wallet (and
 * the keeper wallet's own coin account), paid by the owner. Throws a plain reason if anything else is in it.
 * tx: a @solana/web3.js Transaction.
 */
export function checkDepositTx(tx, { keeper, owner }) {
  const ok = [SYS, TOKEN, ATA, CB, TOKEN22];
  const keeperAccts = new Set(); // the keeper wallet's own coin account (made by the associated-token instruction)
  for (const ix of tx.instructions) {
    const p = ix.programId.toBase58();
    if (!ok.includes(p)) throw new Error("unexpected program in the deposit; not signing");
    if (p === SYS && ix.keys[1]?.pubkey.toBase58() !== keeper) throw new Error("the SOL isn't going to your keeper wallet; not signing");
    if (p === ATA) { if (ix.keys[2]?.pubkey.toBase58() !== keeper) throw new Error("unexpected token account; not signing"); keeperAccts.add(ix.keys[1].pubkey.toBase58()); }
    // a coin transfer (transferChecked: source, mint, destination, owner) only into that keeper account
    if ((p === TOKEN || p === TOKEN22) && !keeperAccts.has(ix.keys[2]?.pubkey.toBase58() || "")) throw new Error("the coins aren't going to your keeper wallet; not signing");
  }
  if (tx.feePayer?.toBase58() !== owner) throw new Error("not paid by your wallet; not signing");
  return true;
}

const b64 = (u) => { let s = ""; u.forEach((c) => (s += String.fromCharCode(c))); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
// plain decimals for the URL (never 1.8e-7)
const plainQ = (n) => (n >= 1e-6 || n === 0 ? String(n) : n.toFixed(20).replace(/0+$/, "").replace(/\.$/, ""));

/** A plain decimal string in whole base units (lamports at 9, a coin's smallest unit at its decimals); null if it has more decimals than that. */
export function toUnits(str, decimals) {
  const m = /^(\d+)(?:\.(\d*))?$/.exec(String(str));
  if (!m) return null;
  const frac = (m[2] || "").replace(/0+$/, "");
  if (frac.length > decimals) return null;
  return BigInt(m[1] + frac.padEnd(decimals, "0"));
}
const u64le = (d, at) => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(d[at + i]); return v; };
/** What a deposit transaction moves: lamports in System transfers, coin units (and decimals) in token transferChecked; other: anything else from those programs. */
export function depositAmounts(tx) {
  let lamports = 0n, units = 0n, decimals = null, other = false;
  for (const ix of tx.instructions) {
    const p = ix.programId.toBase58(), d = Uint8Array.from(ix.data || []);
    if (p === SYS) { if (d.length === 12 && d[0] === 2 && !d[1] && !d[2] && !d[3]) lamports += u64le(d, 4); else other = true; }
    else if (p === TOKEN || p === TOKEN22) {
      if (d.length === 10 && d[0] === 12) { if (decimals != null && decimals !== d[9]) other = true; units += u64le(d, 1); decimals = d[9]; } else other = true;
    }
  }
  return { lamports, units, decimals, other };
}
/** /run: the built deposit moves exactly the SOL and coins confirmed (to the base unit), nothing rounded. Throws a plain reason. */
export function checkDepositAmounts(tx, { sol = 0, coin = 0 }) {
  const a = depositAmounts(tx), bad = () => new Error("The deposit built doesn't match the amount you confirmed. Nothing was sent.");
  if (a.other) throw bad();
  if (a.lamports !== (sol > 0 ? toUnits(plainQ(sol), 9) : 0n)) throw bad();
  if (!(coin > 0)) { if (a.units !== 0n) throw bad(); return true; }
  if (a.decimals == null) throw bad();
  const want = toUnits(plainQ(coin), a.decimals);
  if (want == null) throw new Error(`This coin goes down to ${a.decimals} decimal places. Nothing was sent; type fewer decimals.`);
  if (a.units !== want) throw bad();
  return true;
}

/**
 * Send SOL (and coin) from the owner's wallet to their keeper wallet: the site builds an unsigned transfer, this checks
 * it, and the owner's wallet signs it. deps: { Transaction (web3.js), canWalletSend, walletSendOne } from the page.
 * Returns the transaction signature.
 */
export async function sendDeposit({ provider, owner, pool, sol, coin = 0, fetchFn = fetch, Transaction, canWalletSend, walletSendOne, expect = null }) {
  if (!(sol > 0) && !(coin > 0)) throw new Error("Set how much to send.");
  // the same request /run has always made (plain decimals for both amounts)
  const r = await fetchFn(`/api/hosted?deposit=1&owner=${owner}&pool=${pool}&sol=${plainQ(sol)}&coin=${plainQ(coin)}`);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || "couldn't build the deposit");
  // expect (/run's confirm): the keeper wallet the user was shown, and the amounts must be exactly the ones confirmed
  if (expect?.keeper && j.keeper !== expect.keeper) throw new Error("The keeper wallet isn't the one you confirmed. Nothing was sent. Reload the page and check it.");
  const tx = Transaction.from(unb64(j.tx));
  checkDepositTx(tx, { keeper: expect?.keeper || j.keeper, owner });
  if (expect?.exact) checkDepositAmounts(tx, { sol, coin });
  if (canWalletSend(provider, owner, [tx])) return walletSendOne(provider, tx); // Phantom signs and sends it itself
  const signed = await provider.signTransaction(tx);
  const s = await fetchFn("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txs: [b64(signed.serialize())] }) });
  const sj = await s.json(); const res = sj.results?.[0];
  if (!s.ok || !res?.ok) throw new Error(sj.error || String(res?.err ?? "send failed"));
  return res.sig;
}

// ---------------- /run: typed amounts, the confirm line, and waiting for a new keeper wallet ----------------
// A deposit over this much SOL gets an extra "make sure" line in the confirm (it can still go ahead).
export const DEPOSIT_SANITY_SOL = 10;
// SOL a deposit needs on top of the amount: the network fee, plus the keeper wallet's coin account when coins go along
const COIN_ACCOUNT_SOL = 0.0021;
const shortAddr = (a) => { const s = String(a || ""); return s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s; };

/**
 * What the user typed in an amount box, read strictly: plain decimals only ("1", "0.6", ".5"), no signs, letters or
 * exponents. maxDecimals: 9 for SOL (a lamport), null for coins. Returns { value, error } (value 0 for an empty box).
 * @param {unknown} raw
 * @param {{ maxDecimals?: number | null, what?: string }} [opts]
 * @returns {{ value: number, error: string | null }}
 */
export function parseAmount(raw, { maxDecimals = null, what = "SOL" } = {}) {
  const s = String(raw ?? "").trim();
  if (s === "") return { value: 0, error: null };
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return { value: 0, error: `Type the ${what} amount as a plain number, like 1 or 0.6.` };
  const value = Number(s);
  if (!Number.isFinite(value)) return { value: 0, error: `That ${what} amount is too big.` };
  // the typed number written the way the confirm writes it ("007" → "7", ".50" → "0.5")
  const canon = s.replace(/^0+(?=\d)/, "").replace(/^\./, "0.").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  const dec = (canon.split(".")[1] || "").length;
  if (maxDecimals != null && dec > maxDecimals) return { value: 0, error: `${what} goes down to ${maxDecimals} decimal places.` };
  // the confirm and the request show plainQ(value): refuse anything that wouldn't read back exactly as typed
  if (plainQ(value) !== canon) return { value: 0, error: `That ${what} amount has too many digits. Use fewer.` };
  return { value, error: null };
}

/**
 * The check before a deposit is built: refuses what the wallet can't cover, and gives the confirm line the card shows
 * ("Send exactly 1 SOL to keeper G6km…3JmL?"). sol / coin: parsed amounts. keeper: the keeper wallet. mix / status: the
 * keeper's. balance: GET /api/balance's { sol, token } for the owner, or null when it couldn't be read.
 * Returns { ok, error, text, warns }.
 * @param {{ sol?: number, coin?: number, keeper?: string | null, mix?: string | null, status?: string | null, balance?: { sol?: unknown, token?: unknown } | null }} p
 * @returns {{ ok: boolean, error: string | null, text: string | null, warns: string[] }}
 */
export function depositReview({ sol = 0, coin = 0, keeper, mix = null, status = null, balance = null }) {
  const s = Math.max(0, Number(sol) || 0), c = Math.max(0, Number(coin) || 0);
  const out = (error) => ({ ok: false, error, text: null, warns: [] });
  if (!(s > 0) && !(c > 0)) return out(mix === "token" || mix === "both" ? "Set how much to send." : "Set how much SOL to send.");
  if (!keeper) return out("This keeper has no wallet yet. Wait until it's ready.");
  const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const bSol = num(balance?.sol), bTok = num(balance?.token);
  const need = s + TX_FEE_SOL + (c > 0 ? COIN_ACCOUNT_SOL : 0);
  const shown = (x) => plainQ(Math.floor(x * 1e4) / 1e4); // a balance never shown higher than it is
  if (bSol != null && need > bSol + 1e-12) {
    return out(s > 0
      ? `Your wallet has ${shown(bSol)} SOL. That's not enough to send ${plainQ(s)} SOL plus the network fee. Lower the amount.`
      : `Your wallet has ${shown(bSol)} SOL. That's not enough for the network fee.`);
  }
  if (c > 0 && bTok != null && c > bTok) return out(`Your wallet has ${plainQ(bTok)} tokens, fewer than the ${plainQ(c)} typed. Lower the amount.`);
  const warns = [];
  if (s > DEPOSIT_SANITY_SOL) warns.push(`That's more than ${DEPOSIT_SANITY_SOL} SOL. Make sure the amount is right.`);
  if (status === "ready" && mix !== "token" && s > 0 && s < HOSTED_MIN_SOL) warns.push(`Under ${HOSTED_MIN_SOL} SOL may be too little to start: Meteora holds about 0.5 SOL as refundable deposits.`);
  if (bSol == null) warns.push("Couldn't check your wallet balance. Your wallet shows the amount before you approve.");
  const parts = [s > 0 ? `${plainQ(s)} SOL` : null, c > 0 ? `${plainQ(c)} tokens` : null].filter(Boolean);
  return { ok: true, error: null, text: `Send exactly ${parts.join(" and ")} to keeper ${shortAddr(keeper)}?`, warns };
}

// After Start: how often /run reads the keeper list, and when it stops waiting
export const SETUP_POLL_MS = 5000;
export const SETUP_TIMEOUT_MS = 3 * 60_000;
export const SETUP_WAIT_TEXT = "Setting up your keeper wallet… (about a minute)";

/**
 * One read of the keeper list while /run waits for a keeper wallet it just asked for. list: GET /api/hosted?owner=
 * (null when the read failed). The list can lag the request by a little, so "not there yet" is still waiting.
 * oldKeeper: on Start again with a new keeper wallet (netlify/lib/hosted.mjs renewsKeeper), the old keeper wallet's
 * address; a record still showing it is the old one (the list lags), so it is still waiting for the new one.
 * Returns { done, state: "waiting" | "creating" | "ready" | "failed" | "timeout", rec, text }.
 */
export function setupStep({ list, pool, startedAt, now = Date.now(), timeoutMs = SETUP_TIMEOUT_MS, oldKeeper = null }) {
  let rec = keeperFor(list, pool);
  if (oldKeeper && rec?.keeper === oldKeeper) rec = null;
  if (rec?.keeper && (rec.status === "ready" || rec.status === "running"))
    return { done: true, state: "ready", rec, text: rec.status === "running" ? "Your keeper is running." : "Your keeper wallet is ready. Send SOL to it below to start." };
  if (rec && rec.status === "failed" && !rec.keeper)
    return { done: true, state: "failed", rec, text: rec.note || "Morph Guardian couldn't make the keeper wallet. Press Sign again on its card to try again." };
  // a keeper wallet that already existed (Start never replaces one): its card says what it's doing
  if (rec?.keeper) return { done: true, state: "ready", rec, text: "You already have a keeper wallet for this pool. Its card is below." };
  if (now - startedAt >= timeoutMs)
    return { done: true, state: "timeout", rec, text: "Your keeper wallet is taking longer than usual. Nothing was sent. It shows up under Your keepers once it's ready, so check back in a few minutes." };
  return { done: false, state: rec ? "creating" : "waiting", rec, text: SETUP_WAIT_TEXT };
}

const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : null; };
const ago = (ms, now) => {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 90 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
};
// one line for a keeper event, in plain words
const EVENT_WORD = { compound: "Put earned fees back in", rescue: "Moved back onto the price", "out-of-range": "Price left the range", economics: "Re-read the pool", auto: "Re-tuned its settings" };

/**
 * The status panel's numbers for one hosted keeper, from its record (GET /api/hosted?owner=), its latest signed report
 * (GET /api/swarm?pool=&owner=<keeper wallet>) and, when the report has no Truth Card yet, Meteora's own figures
 * (GET /api/pnl?owner=<keeper wallet>&pool=). Any of report / pnl may be null.
 * Returns { label, ok, valueSol, feesSol, lastAction, lastAt, canWithdraw, canSend, canResume }.
 */
export function statusView(rec, report = null, pnl = null, now = Date.now()) {
  const st = rec?.status || "creating";
  const truth = report && !report.none ? report.armor?.truth || null : null;
  const valueSol = n(truth?.valueSol) ?? (pnl?.indexed ? n(pnl.all?.valueSol) : null);
  const feesSol = n(truth?.feesSol) ?? (pnl?.indexed ? n(pnl.all?.feesSol) : null);
  const ev = (report && !report.none && Array.isArray(report.armor?.events) ? report.armor.events : []).filter((e) => e && Number(e.at) > 0);
  const last = ev.length ? ev.reduce((a, b) => (Number(b.at) > Number(a.at) ? b : a)) : null;
  let lastAction = null, lastAt = null;
  if (last) { lastAction = String(last.text || EVENT_WORD[last.kind] || last.kind).slice(0, 160); lastAt = Number(last.at); }
  else if (rec?.note) { lastAction = String(rec.note).slice(0, 160); lastAt = n(rec.updatedAt); }
  return {
    label: st === "running" ? "Running ✓" : STATUS_TEXT[st] || st, ok: st === "running",
    valueSol, feesSol, lastAction, lastAt, lastAgo: lastAt ? ago(lastAt, now) : null,
    canWithdraw: !!rec?.keeper && st !== "withdrawn",
    canSend: !!rec?.keeper && (st === "ready" || st === "running"),
    canResume: !!rec?.keeper && (st === "withdrawn" || st === "failed"),
  };
}

// ---------------- profit check (netlify/lib/profit.mjs) ----------------
// The running-cost side uses the keeper's own numbers: a re-morph costs about 0.003 SOL in network and priority fees
// (keeper-src/remorph.mjs COSTS.defaultRemorphSol), and re-morph cost control allows at most 8 a day (maxPerDay); a
// typical day is taken as half that. Rent is ~5 positions × 0.0575 SOL, refundable (profit.mjs doesn't count it).
export const PROFIT_ASSUMPTIONS = { remorphsPerDay: 4, remorphCostSol: KEEPER_REMORPH_SOL, rentSol: 5 * 0.0575, days: 7 };

/**
 * estimateProfit() inputs from pool figures in USD (GET /api/hosted?find=: volume24Usd, fees24Usd, tvl, solUsd,
 * binStep, baseFeePct; or /app's GeckoTerminal figures), for a deposit worth depositSol. USD → SOL at solUsd.
 * A figure that's missing (or no SOL price) is passed as null, and the estimate says it can't tell.
 */
export function profitInputs({ fees24Usd, volume24Usd, tvlUsd, solUsd, binStep, baseFeePct }, depositSol) {
  const su = Number(solUsd);
  const toSol = (usd) => (usd == null || usd === "" || !Number.isFinite(Number(usd)) || !(su > 0) ? null : Number(usd) / su);
  return { fees24hSol: toSol(fees24Usd), volume24hSol: toSol(volume24Usd), tvlSol: toSol(tvlUsd), depositSol, binStep: binStep ?? null, baseFeePct: baseFeePct ?? null, ...PROFIT_ASSUMPTIONS };
}

const VERDICT_WORD = { good: "looks good", thin: "thin", poor: "poor", unknown: "can't tell yet" };
/**
 * The short line under the deposit row: "Est. fees ~0.0123 SOL/day · looks good", the reasons for a tooltip, and a
 * plain warning when the verdict is poor. Always an estimate, never a promise. est: estimateProfit()'s result.
 */
export function profitSummary(est) {
  if (!est) return null;
  const v = est.verdict || "unknown";
  const line = est.feesPerDaySol == null ? `Est. fees: ${VERDICT_WORD.unknown}` : `Est. fees ~${plainSol(est.feesPerDaySol)} SOL/day · ${VERDICT_WORD[v] || v}`;
  const warn = v === "poor" ? `Heads up: at this size this pool likely won't earn more in fees than it costs to run. ${est.reasons?.[0] || ""}`.trim() : null;
  return { verdict: v, line, warn, reasons: Array.isArray(est.reasons) ? est.reasons : [], note: "An estimate from the last 24 hours, not a guarantee." };
}

/** Both steps at once, for a page: pool figures + deposit → profitSummary, or null if there's nothing to estimate. */
export function profitCheck(poolFigures, depositSol) {
  if (!poolFigures || !(Number(depositSol) > 0)) return null;
  return profitSummary(estimateProfit(profitInputs(poolFigures, Number(depositSol))));
}
