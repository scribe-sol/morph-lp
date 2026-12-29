// Morph Guardian: watches Meteora DLMM positions whose owners made this guardian their position "operator", and pulls
// a position's liquidity back to its OWNER's wallet when the coin dumps fast (the owner's rule, set on morphliquidity.fun/me).
//
// What it can and can't do: Meteora's program lets an operator withdraw a position's liquidity only into the owner's
// own token accounts. Withdrawing anywhere else fails ("Withdraw to wrong token account"). It can't add liquidity, swap,
// or touch anything else in the owner's wallet. Owners can take the permission back at any time from /me.
//
// Commands:  node morph-guardian.mjs init     make this server's guardian key (once) and print its public key
//            node morph-guardian.mjs pubkey   print the public key
//            node morph-guardian.mjs check    one pass: what it watches and the current drops; sends nothing
//            node morph-guardian.mjs          run (the installer sets this up as a service)
import "../netlify/lib/shim.mjs";
import { readFileSync, writeFileSync, existsSync, appendFileSync, chmodSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { OP_OFFSET, DEFAULTS, cleanSettings } from "../netlify/lib/guardian.mjs";
import { sides, addSample, dropPct, decide } from "./rules.mjs";
import { hostedEnabled, startHosted } from "./hosted.mjs";
import { startOne, oneReady } from "./onedeposit.mjs";
import { initTurnkeyKey, tkKeyFile } from "./turnkey.mjs";
import { selftest, selftestLimitOrders, selftestDlmmPro, selftestRouter, selftestOne, hostedFeatures } from "./selftest.mjs";

// 1.3.0: hosted keepers take the SOL-only wall switch (netlify/lib/solwall.mjs SOL_WALL_GUARDIAN; the site waits for it)
// 1.3.1: a hosted withdrawal waits for a settled balance before sending the SOL home, and retries a transfer that comes up a few lamports short
// 1.8.0: One Deposit (guardian-src/onedeposit.mjs; netlify/lib/onedeposit.mjs ONE_GUARDIAN)
const VERSION = "1.8.0";
const DLMM = dlmmPkg.default ?? dlmmPkg;
const { createProgram, decodeAccount, wrapPosition, IDL } = dlmmPkg;
const LB = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const POS_DISC = bs58.encode(Uint8Array.from(IDL.accounts.find((a) => a.name === "PositionV2").discriminator));
const SOL = "So11111111111111111111111111111111111111112";

const DIR = process.env.GUARDIAN_DIR || dirname(fileURLToPath(import.meta.url));
const KEYFILE = join(DIR, "guardian-key.json");
const CONFIG = join(DIR, "config.json");
const STATE = join(DIR, "state.json");
const LOG = join(DIR, "guardian-log.txt");
const say = (m) => { const line = `${new Date().toISOString()}  ${m}`; console.log(line); try { appendFileSync(LOG, line + "\n"); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (a) => `${String(a).slice(0, 4)}…${String(a).slice(-4)}`;

// ---------- key ----------
function loadKey() {
  if (!existsSync(KEYFILE)) throw new Error(`no guardian key yet: run "node morph-guardian.mjs init" first`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(KEYFILE, "utf8"))));
}
function init() {
  if (existsSync(KEYFILE)) { console.log(loadKey().publicKey.toBase58()); return; }
  const k = Keypair.generate();
  writeFileSync(KEYFILE, JSON.stringify(Array.from(k.secretKey)), { mode: 0o600 });
  try { chmodSync(KEYFILE, 0o600); } catch {}
  console.log(k.publicKey.toBase58());
}

// ---------- config & state ----------
function loadConfig() {
  const c = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {};
  const rpc = process.env.SOLANA_RPC_URL || c.rpc;
  if (!rpc) throw new Error(`no RPC set: put "rpc" in ${CONFIG}`);
  return {
    rpc, site: (c.site || "https://morphliquidity.fun").replace(/\/$/, ""),
    tickMs: Math.max(2000, Number(c.tickSeconds || 5) * 1000),
    scanMs: Math.max(20_000, Number(c.scanSeconds || 60) * 1000),
    priorityMicroLamports: Math.max(10_000, Number(c.priorityMicroLamports || 1_000_000)),
    // hosted keepers: Morph's Turnkey organization id (not secret). Off until it's set and turnkey-key.json exists.
    turnkeyOrgId: /^[0-9a-f-]{36}$/.test(String(c.turnkeyOrgId || "")) ? c.turnkeyOrgId : null,
  };
}
const loadState = () => { try { return JSON.parse(readFileSync(STATE, "utf8")); } catch { return {}; } };
const saveState = (st) => { try { writeFileSync(STATE + ".tmp", JSON.stringify(st)); renameSync(STATE + ".tmp", STATE); } catch {} };

// ---------- chain reads ----------
async function scan(conn, me) {
  const accts = await conn.getProgramAccounts(LB, { filters: [{ memcmp: { offset: 0, bytes: POS_DISC } }, { memcmp: { offset: OP_OFFSET, bytes: me.toBase58() } }] });
  const program = scan.program || (scan.program = createProgram(conn));
  const out = [];
  for (const { pubkey, account } of accts) {
    try {
      const w = wrapPosition(program, pubkey, account);
      if (!w.operator().equals(me)) continue; // double-check the filter
      out.push({ position: pubkey.toBase58(), owner: w.owner().toBase58(), pool: w.lbPair().toBase58() });
    } catch { /* not a position we can read */ }
  }
  return out;
}

const pools = new Map(); // pool -> { dlmm, binStep, coinIsX, quoteMint, minQuote }
const failed = new Map(); // pool -> when loading it last failed (retried once a minute, logged once)
async function poolInfo(conn, pool) {
  if (pools.has(pool)) return pools.get(pool);
  if (Date.now() - (failed.get(pool) || 0) < 60_000) return null;
  let dlmm;
  try { dlmm = await DLMM.create(conn, new PublicKey(pool)); failed.delete(pool); }
  catch (e) { if (!failed.has(pool)) say(`can't load pool ${short(pool)}: ${e.message}`); failed.set(pool, Date.now()); return null; }
  const mx = dlmm.tokenX.publicKey.toBase58(), my = dlmm.tokenY.publicKey.toBase58();
  const s = sides(mx, my);
  const qDec = s.coinIsX ? dlmm.tokenY.mint.decimals : dlmm.tokenX.mint.decimals;
  const info = { dlmm, binStep: dlmm.lbPair.binStep, ...s, minQuote: (s.quoteMint === SOL ? 0.01 : 1) * 10 ** qDec };
  pools.set(pool, info);
  return info;
}

async function activeIds(conn, keys) {
  const program = scan.program || (scan.program = createProgram(conn));
  const out = new Map();
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = keys.slice(i, i + 100);
    const infos = await conn.getMultipleAccountsInfo(chunk.map((k) => new PublicKey(k)));
    infos.forEach((a, j) => { if (a) try { out.set(chunk[j], decodeAccount(program, "lbPair", a.data).activeId); } catch {} });
  }
  return out;
}

// Jarvis's rule for a coin (the default for every wallet that hasn't set its own), re-read once an hour per pool
const autoRules = new Map(); // pool -> { at, rule }
async function autoRule(site, pool) {
  const c = autoRules.get(pool);
  if (c && Date.now() - c.at < 3_600_000) return c.rule;
  try {
    const j = await (await fetch(`${site}/api/autotune?pool=${pool}`)).json();
    const g = j?.guardian && cleanSettings(j.guardian);
    if (g && !g.auto) { autoRules.set(pool, { at: Date.now(), rule: g }); return g; }
  } catch { /* fall back below */ }
  autoRules.set(pool, { at: Date.now() - 3_000_000, rule: c?.rule || DEFAULTS }); // retry in ~10 min
  return c?.rule || DEFAULTS;
}

async function rulesFor(site, owners) {
  const out = {};
  for (let i = 0; i < owners.length; i += 50) {
    try {
      const r = await fetch(`${site}/api/guardian?settings=1&owners=${owners.slice(i, i + 50).join(",")}`);
      const j = await r.json();
      for (const [o, s] of Object.entries(j.settings || {})) out[o] = cleanSettings(s);
    } catch { /* keep defaults for this round */ }
  }
  return out;
}

// ---------- the pull ----------
async function pull(conn, me, cfg, p, info) {
  const { dlmm } = info;
  const pk = new PublicKey(p.position), owner = new PublicKey(p.owner);
  await dlmm.refetchStates();
  const pos = await dlmm.getPosition(pk);
  const d = pos.positionData;
  const mx = dlmm.tokenX.publicKey, my = dlmm.tokenY.publicKey, px = dlmm.tokenX.owner, py = dlmm.tokenY.owner;
  const ataX = getAssociatedTokenAddressSync(mx, owner, true, px), ataY = getAssociatedTokenAddressSync(my, owner, true, py);
  const built = [await dlmm.removeLiquidity({ user: me.publicKey, position: pk, fromBinId: d.lowerBinId, toBinId: d.upperBinId, bps: new BN(10000), shouldClaimAndClose: false })].flat();
  const cb = ComputeBudgetProgram.programId;
  const sigs = [];
  for (let i = 0; i < built.length; i++) {
    // keep only Meteora's own instructions (and the compute limit); the owner's token accounts are made first, paid by
    // the guardian, so the withdrawal always has somewhere to land in the owner's wallet
    const lb = built[i].instructions.filter((ix) => ix.programId.equals(LB));
    for (const ix of lb) for (const k of ix.keys) {
      // the program only accepts the owner's accounts; never send anything that names the guardian's own
      if (k.pubkey.equals(getAssociatedTokenAddressSync(mx, me.publicKey, true, px)) || k.pubkey.equals(getAssociatedTokenAddressSync(my, me.publicKey, true, py))) throw new Error("refusing: withdrawal would not go to the owner");
    }
    const limit = built[i].instructions.find((ix) => ix.programId.equals(cb) && ix.data[0] === 2);
    const tx = new Transaction();
    tx.add(limit || ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cfg.priorityMicroLamports }));
    if (i === 0) tx.add(createAssociatedTokenAccountIdempotentInstruction(me.publicKey, ataX, owner, mx, px), createAssociatedTokenAccountIdempotentInstruction(me.publicKey, ataY, owner, my, py));
    tx.add(...lb);
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    tx.feePayer = me.publicKey; tx.recentBlockhash = blockhash; tx.sign(me);
    const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 5 });
    const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    if (res.value.err) throw new Error(`transaction failed: ${JSON.stringify(res.value.err)} (${sig})`);
    sigs.push(sig);
  }
  return sigs;
}

// ---------- report ----------
let oneOn = false; // One Deposit's loop runs in this process
async function report(cfg, me, conn, st, watching) {
  const balanceSol = (await conn.getBalance(me.publicKey).catch(() => 0)) / 1e9;
  const events = (st.pending || []).slice(0, 50);
  // features: hosted-keeper options whose own Turnkey self-test passed here (the site offers them only then)
  const features = hostedEnabled(DIR, cfg) ? hostedFeatures(DIR) : [];
  const beat = JSON.stringify({ pubkey: me.publicKey.toBase58(), at: Date.now(), version: VERSION, balanceSol, watching, events, ...(features.length ? { features } : {}), one: oneOn && oneReady(DIR, cfg) });
  const sig = bs58.encode(ed25519.sign(new TextEncoder().encode(beat), me.secretKey.slice(0, 32)));
  const r = await fetch(`${cfg.site}/api/guardian`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ beat, sig }) });
  if (r.ok) st.pending = (st.pending || []).slice(events.length);
  else say(`report not accepted (${r.status}): ${(await r.text()).slice(0, 200)}`);
  if (balanceSol < 0.01) say(`low balance: ${balanceSol.toFixed(4)} SOL. Send this guardian a little SOL (${me.publicKey.toBase58()}) so it can pay for pulls.`);
}

// ---------- main loop ----------
async function run(dry = false) {
  const cfg = loadConfig();
  const me = loadKey();
  const conn = new Connection(cfg.rpc, "confirmed");
  const st = loadState();
  st.samples ||= {}; st.armed ||= {}; st.streak ||= {}; st.pending ||= []; st.done ||= {};
  say(`Morph Guardian ${VERSION} starting as ${me.publicKey.toBase58()}${dry ? " (check only, sends nothing)" : ""}`);
  if (!dry) {
    if (hostedEnabled(DIR, cfg)) { try { startHosted({ dir: DIR, cfg, me, conn, say }); } catch (e) { say(`hosted keepers: couldn't start (${e.message})`); } }
    else say("hosted keepers: off (needs turnkeyOrgId in config.json, turnkey-key.json, keeper/morph-keeper.mjs and a passed self-test: node morph-guardian.mjs turnkey-selftest)");
    // One Deposit: its loop runs whenever Turnkey is set up, so a withdraw always works; it makes wallets and opens walls only
    // while oneReady (hosted keepers on and its own self-test passed: node morph-guardian.mjs turnkey-selftest one)
    if (cfg.turnkeyOrgId && existsSync(tkKeyFile(DIR))) { try { startOne({ dir: DIR, cfg, me, say }); oneOn = true; } catch (e) { say(`One Deposit: couldn't start (${e.message})`); } }
  }
  let watched = [], rules = {}, lastScan = 0, lastReport = 0;
  for (;;) {
    const now = Date.now();
    try {
      if (now - lastScan >= cfg.scanMs || dry) {
        watched = await scan(conn, me.publicKey);
        rules = await rulesFor(cfg.site, [...new Set(watched.map((w) => w.owner))]);
        for (const w of watched) if (!st.armed[w.position]) st.armed[w.position] = now; // history starts when first seen
        const live = new Set(watched.map((w) => w.position));
        for (const k of Object.keys(st.armed)) if (!live.has(k)) { delete st.armed[k]; delete st.streak[k]; }
        lastScan = now;
        say(`watching ${watched.length} position${watched.length === 1 ? "" : "s"} in ${new Set(watched.map((w) => w.pool)).size} pool(s)`);
      }
      const poolKeys = [...new Set(watched.map((w) => w.pool))];
      const ids = poolKeys.length ? await activeIds(conn, poolKeys) : new Map();
      for (const pool of poolKeys) if (ids.has(pool)) st.samples[pool] = addSample(st.samples[pool], now, ids.get(pool));
      for (const k of Object.keys(st.samples)) if (!poolKeys.includes(k)) delete st.samples[k];
      for (const w of watched) {
        const info = await poolInfo(conn, w.pool);
        if (!info) continue;
        const own = rules[w.owner];
        const rule = own && !own.auto ? own : await autoRule(cfg.site, w.pool);
        const { drop, minutes } = dropPct(st.samples[w.pool], now, rule.window, info.binStep, info.coinIsX, st.armed[w.position] || 0);
        if (dry) { say(`${short(w.position)} owner ${short(w.owner)} pool ${short(w.pool)}: down ${drop}% in ${rule.window} min (rule ${rule.drop}%${own && !own.auto ? "" : ", Jarvis"})`); continue; }
        if (!(drop >= rule.drop)) { st.streak[w.position] = 0; continue; }
        // passed the threshold: on the second check in a row, look at what the position still holds
        let quoteAmount = Infinity;
        if ((st.streak[w.position] || 0) + 1 >= 2) {
          const pos = await info.dlmm.getPosition(new PublicKey(w.position));
          quoteAmount = Number(info.coinIsX ? pos.positionData.totalYAmount : pos.positionData.totalXAmount);
        }
        const dcs = decide({ drop, rule, quoteAmount, minQuote: info.minQuote, streak: st.streak[w.position] });
        st.streak[w.position] = dcs.streak;
        if (dcs.reason) { st.armed[w.position] = now; st.streak[w.position] = 0; continue; } // nothing to protect: start fresh
        if (!dcs.pull) continue;
        say(`PULL ${short(w.position)} (owner ${short(w.owner)}): price down ${drop}% in ${minutes} min, rule ${rule.drop}% / ${rule.window} min${own && !own.auto ? "" : " (Jarvis)"}`);
        const ev = { id: `${w.position}:${now}`, at: now, kind: "pull", owner: w.owner, position: w.position, pool: w.pool, dropPct: drop, minutes, ok: false, sigs: [], note: "" };
        try { ev.sigs = await pull(conn, me, cfg, w, info); ev.ok = true; say(`  done: ${ev.sigs.join(", ")}`); }
        catch (e) { ev.note = String(e.message || e).slice(0, 200); say(`  failed: ${ev.note}`); }
        st.armed[w.position] = Date.now(); st.streak[w.position] = 0;
        st.pending.push(ev);
      }
      if (dry) return;
      if (now - lastReport >= 30_000 || st.pending.length) { await report(cfg, me, conn, st, watched.length); lastReport = now; }
      saveState(st);
    } catch (e) {
      say(`error: ${String(e?.message ?? e).replace(/(api[-_]?key=)[^&\s"']+/gi, "$1…")}`);
      if (dry) return;
      await sleep(5000);
    }
    await sleep(Math.max(500, cfg.tickMs - (Date.now() - now)));
  }
}

export { scan, activeIds, POS_DISC };
const cmd = process.env.GUARDIAN_NO_MAIN === "1" ? "none" : process.argv[2] || "run";
if (cmd === "none") { /* imported by a test */ }
else if (cmd === "init") init();
else if (cmd === "pubkey") console.log(loadKey().publicKey.toBase58());
else if (cmd === "turnkey-key") console.log(initTurnkeyKey(DIR));
else if (cmd === "turnkey-selftest") {
  const cfg = loadConfig();
  if (!cfg.turnkeyOrgId) { console.error("Set the Turnkey organization id first: node morph-guardian.mjs turnkey-org <id>"); process.exit(1); }
  // "turnkey-selftest one": One Deposit's own policy, kept apart; it never turns hosted keepers on or off
  (process.argv[3] === "one" ? selftestOne : selftest)({ dir: DIR, cfg }).then((r) => process.exit(r.pass ? 0 : 2)).catch((e) => { console.error(`self-test stopped: ${e.message}`); process.exit(1); });
}
else if (cmd === "turnkey-selftest-limit-orders") {
  // the Sniper's limit orders (beta): a separate self-test of the limit-order policy; it never turns hosted keepers on or off
  const cfg = loadConfig();
  if (!cfg.turnkeyOrgId) { console.error("Set the Turnkey organization id first: node morph-guardian.mjs turnkey-org <id>"); process.exit(1); }
  selftestLimitOrders({ dir: DIR, cfg }).then((r) => process.exit(r.pass ? 0 : 2)).catch((e) => { console.error(`limit-order self-test stopped: ${e.message}`); process.exit(1); });
}
else if (cmd === "turnkey-selftest-dlmm-pro") {
  // DLMM Pro (beta): a separate self-test of the DLMM Pro policy; it never turns hosted keepers on or off
  const cfg = loadConfig();
  if (!cfg.turnkeyOrgId) { console.error("Set the Turnkey organization id first: node morph-guardian.mjs turnkey-org <id>"); process.exit(1); }
  selftestDlmmPro({ dir: DIR, cfg }).then((r) => process.exit(r.pass ? 0 : 2)).catch((e) => { console.error(`DLMM Pro self-test stopped: ${e.message}`); process.exit(1); });
}
else if (cmd === "turnkey-selftest-router") {
  // the Multi-pool Router: a separate self-test of the Router policy (a second pool fixed at creation); it never turns hosted keepers on or off
  const cfg = loadConfig();
  if (!cfg.turnkeyOrgId) { console.error("Set the Turnkey organization id first: node morph-guardian.mjs turnkey-org <id>"); process.exit(1); }
  selftestRouter({ dir: DIR, cfg }).then((r) => process.exit(r.pass ? 0 : 2)).catch((e) => { console.error(`Router self-test stopped: ${e.message}`); process.exit(1); });
}
else if (cmd === "turnkey-diag") {
  // Builds the hosted keeper's first deposit the way the keeper does, has Turnkey sign it, and checks the result
  // (decodes, verifies every signature, test-runs it). Nothing is sent. Usage: turnkey-diag <keeper wallet>
  (async () => {
    const cfg = loadConfig(), keeper = String(process.argv[3] || "");
    const { readdirSync } = await import("node:fs");
    const f = readdirSync(join(DIR, "hosted")).find((n) => n.endsWith(".json") && JSON.parse(readFileSync(join(DIR, "hosted", n), "utf8")).keeper === keeper);
    if (!f) throw new Error("no hosted keeper with that wallet");
    const rec = JSON.parse(readFileSync(join(DIR, "hosted", f), "utf8"));
    const { loadTurnkeyKey, signTx } = await import("./tk-sign.mjs");
    const tk = loadTurnkeyKey(join(DIR, "turnkey-key.json"));
    const b = await (await fetch(`${cfg.site}/api/build`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pool: rec.pool, user: keeper, slippagePct: 2, legs: [{ fromOffset: -34, toOffset: -1, amountX: 0, amountY: 0.01 }] }) })).json();
    if (!b.txs?.length) throw new Error(`build: ${b.error || "no transactions"}`);
    const tx = Transaction.from(Buffer.from(b.txs[0], "base64"));
    const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    console.log(`unsigned: ${raw.length} bytes, ${tx.signatures.length} signature slots, first byte ${raw[0]}`);
    let signed;
    try { signed = await signTx({ key: tk, subOrgId: rec.subOrgId, keeper, tx: raw }); }
    catch (e) { console.log(`Turnkey refused or failed: ${e.message}`); process.exit(2); }
    console.log(`signed: ${signed.length} bytes, first bytes ${Buffer.from(signed).subarray(0, 4).toString("hex")} (unsigned starts ${raw.subarray(0, 4).toString("hex")})`);
    let back;
    try { back = Transaction.from(Buffer.from(signed)); console.log(`decodes as a legacy transaction: ${back.signatures.length} signatures, valid: ${back.verifySignatures(false)}`); }
    catch (e) { console.log(`does NOT decode: ${e.message}`); }
    if (back) {
      const conn = new Connection(cfg.rpc, "confirmed");
      const sim = await conn.simulateTransaction(back, undefined, false).catch((e) => ({ value: { err: e.message } }));
      console.log(`test-run: ${sim.value?.err ? `error ${JSON.stringify(sim.value.err)}` : "ok"}`);
    }
    // and how Turnkey says no: ask it to sign a 1-lamport transfer to a random wallet (never sent)
    const { refusedByTurnkey } = await import("./tk-sign.mjs");
    const theft = new Transaction().add(SystemProgram.transfer({ fromPubkey: new PublicKey(keeper), toPubkey: Keypair.generate().publicKey, lamports: 1 }));
    theft.recentBlockhash = tx.recentBlockhash; theft.feePayer = new PublicKey(keeper);
    try { await signTx({ key: tk, subOrgId: rec.subOrgId, keeper, tx: theft.serialize({ requireAllSignatures: false, verifySignatures: false }) }); console.log("theft check: SIGNED (bad)"); }
    catch (e) { console.log(`theft check: ${refusedByTurnkey(e) ? "refused (good)" : "NOT counted as a refusal"} | ${e.name} code=${e.code ?? "-"} status=${e.activityStatus ?? "-"} | ${String(e.message).slice(0, 160)}`); }
  })().catch((e) => { console.error(`diag stopped: ${e.message}`); process.exit(1); });
}
else if (cmd === "fees-check") {
  // read-only: does this hosted keeper receive the coin's pump.fun creator fees, and is a payout due? Sends nothing.
  (async () => {
    const cfg = loadConfig(), keeper = String(process.argv[3] || "");
    const { readdirSync } = await import("node:fs");
    const f = readdirSync(join(DIR, "hosted")).find((n) => n.endsWith(".json") && JSON.parse(readFileSync(join(DIR, "hosted", n), "utf8")).keeper === keeper);
    if (!f) throw new Error("no hosted keeper with that wallet");
    const rec = JSON.parse(readFileSync(join(DIR, "hosted", f), "utf8"));
    const { sharedFeeStatus } = await import("./sharedfees.mjs");
    const conn = new Connection(cfg.rpc, "confirmed");
    const st = await sharedFeeStatus(conn, rec.coin, keeper);
    console.log(`coin ${rec.coin.slice(0, 6)}…: keeper is ${st.shared ? `a fee recipient (${st.shareBps / 100}%)` : "NOT a fee recipient yet"}`);
    if (st.shared) {
      const sdk = await import("@pump-fun/pump-sdk");
      const m = await new sdk.OnlinePumpSdk(conn).getMinimumDistributableFee(new PublicKey(rec.coin), new PublicKey(keeper));
      console.log(`waiting to be paid out: ${Number(m.distributableFees.toString()) / 1e9} SOL (minimum ${Number(m.minimumRequired.toString()) / 1e9}), payout possible: ${m.canDistribute}`);
    }
  })().catch((e) => { console.error(`fees-check stopped: ${e.message}`); process.exit(1); });
}
else if (cmd === "turnkey-org") {
  const id = String(process.argv[3] || "").trim();
  if (!/^[0-9a-f-]{36}$/.test(id)) { console.error("That doesn't look like a Turnkey organization id."); process.exit(1); }
  const c = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {};
  writeFileSync(CONFIG, JSON.stringify({ ...c, turnkeyOrgId: id }, null, 2), { mode: 0o600 });
  console.log("Saved.");
}
else if (cmd === "check") run(true).catch((e) => { console.error(e.message); process.exit(1); });
else run().catch((e) => { say(`stopped: ${e.message}`); process.exit(1); });
