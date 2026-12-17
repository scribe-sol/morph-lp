// /app's one-button "Run it 24/7" (parked behind site/flags.mjs ONE_BUTTON_247) and the hosted steps it shares with
// /run (site/hosted-flow.mjs), the live profit check line, and /app?ca=&pool= links (site/app-link.mjs).
// Flag off: /app and /run behave exactly as before. The /run steps are checked against verbatim copies of the code
// run.ts had inline before the refactor.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction } from "@solana/spl-token";
import { ONE_BUTTON_247 } from "../site/flags.mjs";
import {
  keeperButtonAction, hostedPlan, hostedDeposit, hostedAvailable, startOptions, signHosted, waitForKeeper, checkDepositTx, sendDeposit,
  statusView, keeperFor, profitInputs, profitSummary, profitCheck, PROFIT_ASSUMPTIONS, HOSTED_MIN_SOL, HOSTED_TOKENS_SOL, STATUS_TEXT, isRejection,
} from "../site/hosted-flow.mjs";
import { appLink, linkedPoolFor } from "../site/app-link.mjs";
import { hostedMessage, cleanHostedOptions } from "../netlify/lib/hosted.mjs";
import { estimateProfit } from "../netlify/lib/profit.mjs";

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const SOL = "So11111111111111111111111111111111111111112";
const owner = Keypair.generate(), OWNER = owner.publicKey.toBase58();
const KEEPER = Keypair.generate().publicKey.toBase58(), POOL = Keypair.generate().publicKey.toBase58(), MINT = Keypair.generate().publicKey.toBase58();
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// ---------------- the flag ----------------
test("flag: parked (off) in site/flags.mjs; the keeper button downloads unless it's on", () => {
  assert.equal(ONE_BUTTON_247, false, "ONE_BUTTON_247 ships off. Switching it on? Update this test and publish drafts/hosted-one-button-docs.md");
  assert.equal(keeperButtonAction(false), "download");
  assert.equal(keeperButtonAction(undefined), "download");
  assert.equal(keeperButtonAction("true"), "download", "only a real true turns it on");
  assert.equal(keeperButtonAction(true), "hosted");
});

test("flag off: /app's page is what it was (no one-button UI or copy in the HTML; Run it 24/7 still downloads)", () => {
  const html = src("site/app.html"), app = src("site/app.ts");
  assert.match(html, /<button class="btn primary" id="run247" hidden>/, "the one-button is hidden");
  assert.match(html, /<button class="btn primary" id="morphit">Deploy<\/button>/, "Deploy stays the primary button");
  assert.match(html, /<section class="panel" id="hosted247" hidden>/);
  assert.match(html, /<p class="gohint" id="gohint" hidden><\/p>/);
  assert.match(html, /<p class="small" id="dlrow" style="margin:4px 0 0" hidden><\/p>/);
  assert.match(html, /<button class="btn" id="keeperbtn" disabled>Run it 24\/7<\/button>/, "enabled only once there's a shape, as before");
  assert.match(html, /<a href="\/keeper" id="flow3"><b>3<\/b>Run it 24\/7<\/a>/);
  assert.match(html, /"Run it 24\/7" downloads the keeper/);
  for (const phrase of ["Stop &amp; withdraw", "Stop & withdraw", "on our server", "keeper wallet only you"]) assert.ok(!html.includes(phrase), `no one-button copy in app.html: ${phrase}`);
  // every piece of one-button behaviour hangs off the flag
  assert.match(app, /keeperButtonAction\(ONE_BUTTON_247\) === "hosted" \? runIt247\(\) : downloadKeeper\(\)/);
  assert.match(app, /if \(ONE_BUTTON_247\) oneButtonSetup\(\);/);
  assert.match(app, /async function refreshHosted\(\) \{\n  if \(!ONE_BUTTON_247\) return;/);
  assert.match(app, /if \(ONE_BUTTON_247\) refreshHosted\(\);/);
  assert.equal((app.match(/disabled = !ONE_BUTTON_247 && !(strategy|st);/g) || []).length, 2, "keeper button enabling unchanged with the flag off");
  assert.match(app, /if \(ONE_BUTTON_247 && \(!pool \|\| !wallet\)\)/, "downloadKeeper unchanged with the flag off");
  assert.match(app, /S\.done\(ONE_BUTTON_247\n      \? /, "Deploy's last step keeps its old words with the flag off");
});

test("flag off: the docs don't describe the one-button flow (the draft lives outside the site build)", () => {
  const docs = src("site/docs.html");
  assert.ok(!docs.includes("hosted-one-button"));
  assert.ok(!/Run it 24\/7<\/b>[^.]*one button/i.test(docs));
  assert.ok(docs.includes("<b>Run it 24/7</b> downloads the keeper"), "docs still say what the button does today");
  // drafts/ is kept locally and never pushed; only check it when it's there
  if (existsSync(new URL("../drafts/hosted-one-button-docs.md", import.meta.url))) assert.ok(src("drafts/hosted-one-button-docs.md").includes("DRAFT, not published"));
  assert.ok(!/drafts/.test(src("site/build.ts")), "the build never copies drafts/");
});

// ---------------- /run: unchanged by the refactor (old inline code, verbatim, as the reference) ----------------
// run.ts before: sign()
async function oldSign(provider, fetchFn, action, owner, pool, at, opts) {
  const signed = await provider.signMessage(new TextEncoder().encode(hostedMessage(action, { owner, pool, at, ...opts })), "utf8");
  const sig = bs58.encode(signed.signature ?? signed);
  const r = await fetchFn("/api/hosted", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, owner, pool, at, sig, ...opts }) });
  const j = await r.json(); if (!r.ok) throw new Error(j.error || "that didn't go through");
  return j;
}
// run.ts before: the checks in deposit()
function oldCheck(tx, j, owner) {
  const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  const okProgs = ["11111111111111111111111111111111", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "ComputeBudget111111111111111111111111111111", TOKEN22];
  const keeperAccts = new Set();
  for (const ix of tx.instructions) {
    const p = ix.programId.toBase58();
    if (!okProgs.includes(p)) throw new Error("unexpected program in the deposit; not signing");
    if (p === okProgs[0] && ix.keys[1]?.pubkey.toBase58() !== j.keeper) throw new Error("the SOL isn't going to your keeper wallet; not signing");
    if (p === okProgs[2]) { if (ix.keys[2]?.pubkey.toBase58() !== j.keeper) throw new Error("unexpected token account; not signing"); keeperAccts.add(ix.keys[1].pubkey.toBase58()); }
    if ((p === okProgs[1] || p === TOKEN22) && !keeperAccts.has(ix.keys[2]?.pubkey.toBase58() || "")) throw new Error("the coins aren't going to your keeper wallet; not signing");
  }
  if (tx.feePayer?.toBase58() !== owner) throw new Error("not paid by your wallet; not signing");
}
const fakeWallet = () => ({ signMessage: async (m) => ({ signature: ed25519.sign(m, owner.secretKey.slice(0, 32)) }) });

test("/run unchanged: signHosted sends exactly the request run.ts used to (enroll with options, withdraw without)", async () => {
  const { options } = cleanHostedOptions({ mix: "both", deposit: { sol: 0.7, coin: 1500000, price: 0.000000123, at: 1765000000000 } });
  for (const [action, opts] of [["enroll", options], ["resume", {}], ["withdraw", {}]]) {
    const calls = [[], []];
    const mk = (i) => async (url, init) => { calls[i].push([url, init]); return res(200, { ok: true }); };
    const at = 1765000000123;
    const a = await oldSign(fakeWallet(), mk(0), action, OWNER, POOL, at, opts);
    const b = await signHosted({ provider: fakeWallet(), owner: OWNER, action, pool: POOL, options: opts, at, fetchFn: mk(1) });
    assert.deepEqual(calls[1], calls[0], action);
    assert.deepEqual(b, a);
    // and the site can verify it
    const body = JSON.parse(calls[1][0][1].body);
    assert.ok(ed25519.verify(bs58.decode(body.sig), new TextEncoder().encode(hostedMessage(action, { owner: OWNER, pool: POOL, at, ...cleanHostedOptions(body).options })), owner.publicKey.toBytes()));
  }
  // a refusal reads the same
  const bad = async () => res(400, { error: "Your wallet needs at least 0.05 SOL to make a keeper wallet." });
  await assert.rejects(signHosted({ provider: fakeWallet(), owner: OWNER, action: "enroll", pool: POOL, fetchFn: bad }), /at least 0.05 SOL/);
  await assert.rejects(signHosted({ provider: fakeWallet(), owner: OWNER, action: "enroll", pool: POOL, fetchFn: async () => res(500, {}) }), /that didn't go through/);
});

// deposits as /api/hosted?deposit builds them, and some it never would
const o = owner.publicKey, k = new PublicKey(KEEPER), mint = new PublicKey(MINT), TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const BH = Keypair.generate().publicKey.toBase58();
function tx(ixs, payer = o) { const t = new Transaction(); for (const i of ixs) t.add(i); t.recentBlockhash = BH; t.feePayer = payer; return t; }
const solTo = (to, from = o) => SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports: 600_000_000n });
const ataFor = (who) => getAssociatedTokenAddressSync(mint, who, true, TOKEN);
const coinIxs = (dest = k) => [createAssociatedTokenAccountIdempotentInstruction(o, ataFor(dest), dest, mint, TOKEN), createTransferCheckedInstruction(ataFor(o), mint, ataFor(dest), o, 1000n, 6, [], TOKEN)];
const stranger = Keypair.generate().publicKey;
const CASES = {
  "SOL to the keeper": tx([solTo(k)]),
  "SOL + coin to the keeper": tx([solTo(k), ...coinIxs()]),
  "SOL to a stranger": tx([solTo(stranger)]),
  "coin to a stranger's account": tx([solTo(k), ...coinIxs(stranger)]),
  "coin transfer with no keeper account made": tx([createTransferCheckedInstruction(ataFor(o), mint, ataFor(k), o, 1000n, 6, [], TOKEN)]),
  "an unknown program": tx([solTo(k), new TransactionInstruction({ programId: stranger, keys: [], data: Buffer.alloc(0) })]),
  "paid by someone else": tx([solTo(k)], stranger),
};

test("/run unchanged: the deposit check accepts and refuses exactly what run.ts did, with the same words", () => {
  for (const [name, t] of Object.entries(CASES)) {
    let a = null, b = null;
    try { oldCheck(t, { keeper: KEEPER }, OWNER); } catch (e) { a = e.message; }
    try { checkDepositTx(t, { keeper: KEEPER, owner: OWNER }); } catch (e) { b = e.message; }
    assert.equal(b, a, name);
  }
  assert.equal(checkDepositTx(CASES["SOL + coin to the keeper"], { keeper: KEEPER, owner: OWNER }), true);
});

test("/run unchanged: sendDeposit asks for the same deposit, checks it, then the wallet signs (its own send, or sign + /api/send)", async () => {
  const b64 = (t) => t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
  const SIG = "5".repeat(88);
  for (const canSend of [true, false]) {
    const urls = [];
    const fetchFn = async (url, init) => {
      urls.push([url, init?.body ? JSON.parse(init.body) : null]);
      if (String(url).startsWith("/api/hosted?deposit=1")) return res(200, { tx: b64(CASES["SOL + coin to the keeper"]), keeper: KEEPER });
      return res(200, { results: [{ ok: true, sig: SIG }] });
    };
    let walletSent = 0, signed = 0;
    const provider = { signTransaction: async (t) => { signed++; t.partialSign(owner); return t; } };
    const sig = await sendDeposit({ provider, owner: OWNER, pool: POOL, sol: 0.6, coin: 0.00000012, fetchFn, Transaction,
      canWalletSend: () => canSend, walletSendOne: async () => { walletSent++; return SIG; } });
    assert.equal(sig, SIG);
    // run.ts: `/api/hosted?deposit=1&owner=${owner}&pool=${pool}&sol=${sol}&coin=${plain(coin)}` (plain decimals for the coin)
    assert.equal(urls[0][0], `/api/hosted?deposit=1&owner=${OWNER}&pool=${POOL}&sol=0.6&coin=0.00000012`);
    if (canSend) { assert.equal(walletSent, 1); assert.equal(signed, 0); assert.equal(urls.length, 1); }
    else { assert.equal(signed, 1); assert.equal(urls[1][0], "/api/send"); assert.equal(urls[1][1].txs.length, 1); }
  }
  // a deposit that isn't to the keeper never reaches the wallet
  let touched = false;
  await assert.rejects(sendDeposit({ provider: { signTransaction: async () => { touched = true; } }, owner: OWNER, pool: POOL, sol: 1, Transaction,
    fetchFn: async () => res(200, { tx: CASES["SOL to a stranger"].serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), keeper: KEEPER }),
    canWalletSend: () => false, walletSendOne: async () => { touched = true; } }), /isn't going to your keeper wallet/);
  assert.equal(touched, false);
});

test("/run unchanged: run.ts goes through the shared steps and keeps its own wording", () => {
  const run = src("site/run.ts");
  assert.match(run, /import \{ signHosted, sendDeposit, STATUS_TEXT, profitCheck \} from "\.\/hosted-flow\.mjs";/);
  assert.match(run, /const isRejection = \(e: any\) => \/reject\|denied\|cancel\/i\.test\(String\(e\?\.message\)\);/);
  assert.ok(!run.includes("signMessage("), "signing only in the shared module");
  assert.deepEqual(STATUS_TEXT, { creating: "Making your keeper wallet…", ready: "Ready: send SOL to start", running: "Running", withdrawing: "Sending everything back to your wallet…", withdrawn: "Stopped: everything was sent back", failed: "Needs attention" });
});

// ---------------- the one-button flow (flag on) ----------------
test("one button: what a press does for each state of this wallet's keeper", () => {
  assert.deepEqual(hostedPlan(null, "sol"), { sign: "enroll", blocked: null });
  assert.deepEqual(hostedPlan({ status: "failed" }, "sol"), { sign: "enroll", blocked: null }, "a wallet that was never made can be asked for again");
  assert.deepEqual(hostedPlan({ status: "creating" }, "sol"), { sign: null, blocked: null }, "being made: just wait");
  assert.deepEqual(hostedPlan({ status: "ready", keeper: KEEPER, settings: { mix: "sol" } }, "sol"), { sign: null, blocked: null });
  assert.deepEqual(hostedPlan({ status: "running", keeper: KEEPER }, "token"), { sign: null, blocked: null }, "older keepers without a mix take anything");
  assert.deepEqual(hostedPlan({ status: "withdrawn", keeper: KEEPER, settings: { mix: "sol" } }, "both"), { sign: "resume", blocked: null });
  assert.deepEqual(hostedPlan({ status: "failed", keeper: KEEPER }, "sol"), { sign: "resume", blocked: null });
  assert.match(hostedPlan({ status: "withdrawing", keeper: KEEPER }, "sol").blocked, /withdraw is still running/);
  assert.match(hostedPlan({ status: "running", keeper: KEEPER, settings: { mix: "sol" } }, "token").blocked, /runs SOL only/, "a running keeper keeps its deposit choice");
  assert.equal(keeperFor([{ pool: "a" }, { pool: POOL, status: "running" }], POOL).status, "running");
  assert.equal(keeperFor(null, POOL), null);
});

test("one button: what goes to the keeper wallet, with the minimums in plain words", () => {
  assert.deepEqual(hostedDeposit({ mix: "sol", sol: "0.75", coin: "99" }), { sol: 0.75, coin: 0, error: null }, "SOL only ignores tokens");
  assert.match(hostedDeposit({ mix: "sol", sol: 0.3 }).error, new RegExp(`at least ${HOSTED_MIN_SOL} SOL`));
  assert.match(hostedDeposit({ mix: "sol", sol: "" }).error, /how much SOL/);
  assert.deepEqual(hostedDeposit({ mix: "token", sol: 5, coin: 1000 }), { sol: HOSTED_TOKENS_SOL, coin: 1000, error: null }, "tokens only sends SOL for deposits and fees");
  assert.match(hostedDeposit({ mix: "token", coin: 0 }).error, /how many tokens/);
  assert.deepEqual(hostedDeposit({ mix: "both", sol: 1, coin: 5 }), { sol: 1, coin: 5, error: null });
  assert.match(hostedDeposit({ mix: "both", sol: 1, coin: 0 }).error, /tokens/);
});

test("one button: the options it signs are the deposit choice (+ a picked genome); nothing else, and the site verifies them", () => {
  const opts = startOptions({ mix: "sol", deposit: { sol: 0.6, coin: 0, price: 1 / 3e7, at: 1765000000000.4 } });
  assert.deepEqual(Object.keys(opts).sort(), ["deposit", "mix"]);
  assert.equal(opts.deposit.at, 1765000000000);
  assert.ok(!("router" in opts), "the Multi-pool Router stays off");
  const msg = hostedMessage("enroll", { owner: OWNER, pool: POOL, at: 5, ...opts });
  assert.ok(msg.includes("deposit mix: SOL only\n") && !/e-\d/.test(msg));
  const g = `${POOL}:${OWNER}`;
  assert.equal(startOptions({ mix: "both", genome: g }).genome, g);
  assert.throws(() => startOptions({ mix: "everything" }), /mix must be/);
});

test("one button: waits for the keeper wallet, says why when it can't", async () => {
  const seq = [[{ pool: POOL, status: "creating" }], [{ pool: POOL, status: "creating" }], [{ pool: POOL, status: "ready", keeper: KEEPER }]];
  let i = 0; const seen = [];
  const rec = await waitForKeeper({ owner: OWNER, pool: POOL, fetchFn: async () => res(200, { keepers: seq[Math.min(i++, 2)] }), sleepFn: async () => {}, onStatus: (r) => seen.push(r.status) });
  assert.equal(rec.keeper, KEEPER);
  assert.deepEqual(seen, ["creating", "creating", "ready"]);
  await assert.rejects(waitForKeeper({ owner: OWNER, pool: POOL, sleepFn: async () => {}, fetchFn: async () => res(200, { keepers: [{ pool: POOL, status: "failed", note: "Your request expired before Morph Guardian got to it." }] }) }), /expired/);
  let t = 0;
  await assert.rejects(waitForKeeper({ owner: OWNER, pool: POOL, timeoutMs: 10_000, everyMs: 5000, now: () => t, sleepFn: async (ms) => { t += ms; }, fetchFn: async () => res(500, {}) }), /taking longer than usual. Nothing was sent/);
});

test("one button: when hosted can't run it, a plain reason (and the way that does work)", () => {
  assert.match(hostedAvailable({ pool: POOL }, false).why, /opens soon/);
  assert.match(hostedAvailable(null, true).why, /coin\/SOL pool/);
  assert.match(hostedAvailable({ pool: POOL, hosted: { ok: false, why: "Pools with farming rewards aren't supported for hosted keepers yet." } }, true).why, /farming rewards.*Deploy/);
  assert.deepEqual(hostedAvailable({ pool: POOL, hosted: { ok: true } }, true), { ok: true, why: null });
  assert.deepEqual(hostedAvailable({ pool: POOL }, true), { ok: true, why: null }, "older API answers without `hosted` don't block");
});

test("one button: the status panel's numbers (Truth Card first, Meteora's figures before it has one)", () => {
  const now = 1765000000000;
  const rec = { pool: POOL, keeper: KEEPER, status: "running", note: "Running.", updatedAt: now - 3_600_000 };
  const report = { armor: { truth: { valueSol: 1.2345, feesSol: 0.0123 }, events: [{ at: now - 600_000, kind: "compound", text: "Put 0.0123 SOL of fees back in." }, { at: now - 7_200_000, kind: "rescue", text: "older" }] } };
  const v = statusView(rec, report, null, now);
  assert.equal(v.label, "Running ✓"); assert.ok(v.ok);
  assert.equal(v.valueSol, 1.2345); assert.equal(v.feesSol, 0.0123);
  assert.equal(v.lastAction, "Put 0.0123 SOL of fees back in."); assert.equal(v.lastAgo, "10 min ago");
  assert.ok(v.canWithdraw && v.canSend && !v.canResume);
  const p = statusView(rec, { none: true }, { indexed: true, all: { valueSol: 0.9, feesSol: 0.004 } }, now);
  assert.equal(p.valueSol, 0.9); assert.equal(p.feesSol, 0.004); assert.equal(p.lastAction, "Running."); assert.equal(p.lastAgo, "1 h ago");
  const nothing = statusView({ pool: POOL, status: "creating" }, null, null, now);
  assert.equal(nothing.valueSol, null); assert.equal(nothing.label, "Making your keeper wallet…"); assert.ok(!nothing.canWithdraw);
  const gone = statusView({ ...rec, status: "withdrawn" }, null, null, now);
  assert.ok(gone.canResume && !gone.canWithdraw && !gone.canSend);
  assert.ok(isRejection({ code: 4001 }) && isRejection(new Error("User rejected the request")) && !isRejection(new Error("blockhash not found")));
});

// ---------------- live: the profit check ----------------
test("profit check: pool figures in USD become SOL inputs, with the keeper's own re-morph cost", () => {
  const i = profitInputs({ fees24Usd: 1500, volume24Usd: 150000, tvlUsd: 30000, solUsd: 150, binStep: 100, baseFeePct: 1 }, 1);
  assert.deepEqual(i, { fees24hSol: 10, volume24hSol: 1000, tvlSol: 200, depositSol: 1, binStep: 100, baseFeePct: 1, ...PROFIT_ASSUMPTIONS });
  // keeper-src/remorph.mjs COSTS.defaultRemorphSol (and test/costs.test.ts LIVE_COSTS) is 0.003 a re-morph; maxPerDay 8
  assert.ok(src("keeper-src/remorph.mjs").includes("defaultRemorphSol: 0.003"));
  assert.equal(PROFIT_ASSUMPTIONS.remorphCostSol, 0.003);
  assert.ok(PROFIT_ASSUMPTIONS.remorphsPerDay <= 8);
  const none = profitInputs({ fees24Usd: 1500, tvlUsd: 30000, solUsd: null }, 1);
  assert.equal(none.fees24hSol, null, "no SOL price: no figures, rather than wrong ones");
  assert.equal(profitInputs({ fees24Usd: null, volume24Usd: "", tvlUsd: 100, solUsd: 100 }, 1).volume24hSol, null);
});

test("profit check: the line says good / thin / poor / can't tell, warns on poor, and never promises", () => {
  const good = profitCheck({ fees24Usd: 1500, tvlUsd: 30000, solUsd: 150 }, 1);
  assert.equal(good.verdict, "good"); assert.match(good.line, /^Est\. fees ~[0-9.]+ SOL\/day · looks good$/); assert.equal(good.warn, null);
  assert.match(good.note, /not a guarantee/);
  const poor = profitCheck({ fees24Usd: 0, tvlUsd: 30000, solUsd: 150 }, 1);
  assert.equal(poor.verdict, "poor"); assert.match(poor.warn, /^Heads up: .*likely won't earn more in fees than it costs to run/);
  const unknown = profitCheck({ fees24Usd: null, volume24Usd: null, tvlUsd: 30000, solUsd: 150 }, 1);
  assert.equal(unknown.verdict, "unknown"); assert.equal(unknown.line, "Est. fees: can't tell yet"); assert.equal(unknown.warn, null);
  assert.equal(profitCheck({ fees24Usd: 1, tvlUsd: 1, solUsd: 1 }, 0), null, "no amount: no line");
  assert.equal(profitCheck(null, 1), null);
  const thin = profitSummary(estimateProfit({ fees24hSol: 0.5, tvlSol: 200, depositSol: 1, remorphsPerDay: 4, remorphCostSol: 0.0003 }));
  assert.match(thin.line, /· thin$/);
  for (const p of [good, poor, unknown, thin]) assert.ok(!/guaranteed|will earn|risk-free/i.test(`${p.line} ${p.warn || ""}`), "never a promise");
  assert.ok(!/e-\d/.test(profitCheck({ fees24Usd: 0.0001, tvlUsd: 3e6, solUsd: 150 }, 0.01).line), "plain numbers");
});

test("profit check: wired on /app (row line, Deploy's economics step) and /run", () => {
  const app = src("site/app.ts"), run = src("site/run.ts"), html = src("site/app.html");
  assert.match(html, /<p class="profitline" id="profitline" hidden><\/p>/);
  assert.match(app, /Profit check integration point/);
  assert.match(app, /showProfit\(box, profitCheck\(\{ \.\.\.f, tvlUsd: f\.tvl \}, depositSol\)\)/);
  assert.match(app, /deployProfit\(econ\.input, posSol, legs\.length\)/);
  assert.match(run, /profitCheck\(\{ \.\.\.\(found as any\), tvlUsd: found\.tvl \}, depSol\)/);
  const fn = src("netlify/functions/hosted.mjs");
  for (const f of ["volume24Usd", "fees24Usd", "solUsd", "hosted }"]) assert.ok(fn.includes(f), f);
});

// ---------------- live: /app?ca=&pool= ----------------
test("links: /app?ca=<mint>&pool=<pool> fills the coin and picks that pool; ?pool= alone keeps its old meaning", () => {
  assert.deepEqual(appLink(`?pool=${POOL}&ca=${MINT}`), { ca: MINT, pool: POOL }, "Discover's links");
  assert.deepEqual(appLink(`?ca=${MINT}`), { ca: MINT, pool: null });
  assert.deepEqual(appLink(`?mint=${MINT}&pool=${POOL}`), { ca: MINT, pool: POOL });
  assert.deepEqual(appLink(`?pool=${POOL}`), { ca: null, pool: null }, "/me's Rebalance links still open the expert view");
  assert.deepEqual(appLink(`?ca=not-a-mint&pool=${POOL}`), { ca: null, pool: null });
  assert.deepEqual(appLink(`?ca=${MINT}&pool=<script>`), { ca: MINT, pool: null });
  assert.deepEqual(appLink(""), { ca: null, pool: null });
  const L = appLink(`?ca=${MINT}&pool=${POOL}`);
  assert.equal(linkedPoolFor(L, MINT), POOL);
  assert.equal(linkedPoolFor(L, SOL), null, "once the user pastes another coin, the link's pool is dropped");
  const app = src("site/app.ts");
  assert.match(app, /const q = LINK\.ca \? null : new URLSearchParams\(location\.search\)\.get\("pool"\) \|\| new URLSearchParams\(location\.search\)\.get\("token"\);/);
});
