// Hosted keepers on Morph Guardian: make each user's Turnkey keeper wallet, run a keeper for it, and send everything
// back to the owner when they ask. The keeper is the same program people download (keeper-src/), started here with
// "hosted" settings, so it signs through Turnkey and Turnkey's policy (guardian-src/policy.mjs) has the last word.
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, createCloseAccountInstruction, getMint } from "@solana/spl-token";
import { coinRefusal, TOKEN } from "../netlify/lib/token22.mjs";
import { hostedMessage, guardianMessage, cleanHostedOptions, hostedGenome, SIGN_WINDOW_MS } from "../netlify/lib/hosted.mjs";
import { solWallPolicy } from "../netlify/lib/solwall.mjs";
// Evolution 2 risk genes for a dev's own coin (scripts/export-policy.mjs), bundled into the guardian program
import coinPolicy from "../site/policy/coin.json" with { type: "json" };
import { createKeeperWallet, loadTurnkeyKey, signTx, tkKeyFile } from "./turnkey.mjs";
import { payOutSharedFees } from "./sharedfees.mjs";
import { SOL_MINT, P } from "./policy.mjs";
import { policyVersion, selftestFile } from "./selftest.mjs";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
const { createProgram, decodeAccount } = dlmmPkg;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The last step of a hosted withdrawal: all the keeper wallet's SOL to the owner, minus the network fee. The balance
 * is read until two reads a moment apart agree (a node that hasn't caught up with the transaction before reports a
 * stale, higher balance), and a transfer refused for being a few lamports short is read and tried again (3 tries).
 * Returns the signature, or null when there was nothing above the fee to send. */
export async function sendSolHome({ conn, keeper, owner, send, log = () => {}, wait = sleep, tries = 3 }) {
  for (let attempt = 1; ; attempt++) {
    let bal = await conn.getBalance(keeper, "confirmed");
    for (let i = 0; i < 5; i++) { await wait(1500); const again = await conn.getBalance(keeper, "confirmed"); if (again === bal) break; bal = again; }
    const probe = new Transaction().add(SystemProgram.transfer({ fromPubkey: keeper, toPubkey: owner, lamports: 1 }));
    probe.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash; probe.feePayer = keeper;
    const quoted = await conn.getFeeForMessage(probe.compileMessage(), "confirmed").catch(() => null);
    const fee = Math.max(5000, Number(quoted?.value ?? 5000) || 5000);
    if (bal <= fee) return null;
    try {
      const sig = await send(new Transaction().add(SystemProgram.transfer({ fromPubkey: keeper, toPubkey: owner, lamports: bal - fee })));
      log(`hosted: SOL home ${sig}`);
      return sig;
    } catch (e) {
      const text = String(e?.message || e) + JSON.stringify(e?.logs || "");
      if (attempt >= tries || !/insufficient lamports|insufficient funds for rent|InsufficientFundsForRent|custom program error: 0x1\b|"Custom":1\b/i.test(text)) throw e;
      log(`hosted: SOL home came up short (try ${attempt}/${tries}); reading the balance again`);
      await wait(3000);
    }
  }
}
// every call to the site gets a time limit, so one hung request can't stall every hosted keeper
const fetch = (url, init = {}) => globalThis.fetch(url, { signal: AbortSignal.timeout(20_000), ...init });
const verify = (msg, sig, pub) => { try { return ed25519.verify(bs58.decode(sig), new TextEncoder().encode(msg), bs58.decode(pub)); } catch { return false; } };

// Hosted keepers run only once the Turnkey self-test (guardian-src/selftest.mjs) has passed for the current policy.
export function hostedEnabled(dir, cfg) {
  if (!cfg.turnkeyOrgId || !existsSync(tkKeyFile(dir)) || !existsSync(join(dir, "keeper", "morph-keeper.mjs"))) return false;
  try { const t = JSON.parse(readFileSync(selftestFile(dir), "utf8")); return t.pass === true && t.policyVersion === policyVersion(); } catch { return false; }
}

/**
 * settings.json for a hosted keeper (pure; tested in test/solwall-setting.test.mjs). rec: the guardian's record, whose
 * settings hold only what the owner signed (genome, router, mix, solBelow). site / dir: the guardian's site and folder;
 * coinPolicy: the Evolution 2 genes for a dev's own coin.
 */
export function hostedKeeperSettings(rec, { site, dir, coinPolicy = null }) {
  // SOL-only wall (opt-in, signed by the owner): its settings are fixed in netlify/lib/solwall.mjs, never the owner's or
  // the site's numbers. Off: nothing added, the same settings as before it existed.
  const wall = solWallPolicy(rec.settings?.solBelow === true);
  return {
    site, pool: rec.pool, coin: rec.coin, devWallet: rec.keeper,
    hosted: { keeper: rec.keeper, owner: rec.owner, subOrgId: rec.subOrgId, turnkeyKeyFile: tkKeyFile(dir), guardianKeyFile: join(dir, "guardian-key.json") },
    checkEverySeconds: 60, trigger: 0.6, maxReMorphsPerDay: 8, slippagePct: 1, // the downloadable keeper's defaults
    swarm: { enabled: true, generationMinutes: 60, netFitness: true }, jarvis: { enabled: true },
    creatorFeesToPool: false, topUpAtSol: 0, marketMaker: { enabled: false }, backstopPool: { enabled: false }, lastStand: { enabled: false },
    armor: { enabled: true, rangeRescue: true, rescuePerDay: 6, autoCompound: true, compoundAtSol: 0.03, compoundEveryHours: 3 },
    launchArmor: { enabled: true }, feeLadder: { enabled: false }, auto: { enabled: true, locked: [] },
    // pool economics: re-read every 6h; sets the next re-morph's width and side, never withdraws (keeper-src/econ.mjs)
    economics: { enabled: true }, economicsEveryHours: 6,
    // new SOL sent to the keeper wallet goes into the pool on the next re-morph (keeps a little for fees)
    walletSolReserve: 0.05, sweepMinSol: 0.02,
    // Species (phase 4): newborn agents may take their width from a similar coin's genome (on by default); the owner's
    // chosen genome seeds the Swarm; the Multi-pool Router moves liquidity between pools, so it is off unless they asked
    inherit: { enabled: true },
    ...(rec.settings?.genome ? { genome: rec.settings.genome } : {}),
    router: { enabled: rec.settings?.router === true },
    // Deposit choice: keepers made before it have no mix and keep behaving exactly as before (the keeper reads a
    // missing mix as "both"). Newer ones deploy only what the owner chose; coin exposure stays opt-in (coinCap 0),
    // and the Evolution 2 policy runs in "coin" mode (never exits, never sells coin; a hosted keeper can't swap anyway).
    // the deposit typed at Start isn't passed on: the owner may send a different amount, so the Truth Card takes
    // its basis from what the keeper actually opens with (tracking), in the mix the owner chose
    ...(rec.settings?.mix ? { mix: rec.settings.mix, coinCap: 0 } : {}),
    // (the SOL-only wall needs the policy block too, also on a keeper from before the deposit choice)
    ...(rec.settings?.mix || wall.solBelow ? {
      policy: { mode: "coin", ...(coinPolicy?.genes ? { genes: coinPolicy.genes } : {}), source: coinPolicy?.source || "default", allowExit: false, ...wall },
    } : {}),
  };
}

export function startHosted({ dir, cfg, me, conn, say }) {
  const tk = loadTurnkeyKey(tkKeyFile(dir));
  const HDIR = join(dir, "hosted"); mkdirSync(HDIR, { recursive: true, mode: 0o700 });
  const recFile = (owner, pool) => join(HDIR, `${owner}_${pool}.json`);
  const loadRec = (owner, pool) => { try { return JSON.parse(readFileSync(recFile(owner, pool), "utf8")); } catch { return null; } };
  const saveRec = (r) => writeFileSync(recFile(r.owner, r.pool), JSON.stringify(r, null, 2), { mode: 0o600 });
  const kids = new Map(); // keeper -> { proc, stop }

  // Creator fees: if the owner made the keeper wallet a pump.fun fee recipient, the Guardian pays the shares out
  // (permissionless, Guardian pays the network fee) every 30 minutes; the SOL lands in the keeper wallet and the
  // keeper adds it to the pool. Runs in the background so a slow RPC never holds up the other keepers.
  let guardianKp = null;
  try { guardianKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(dir, "guardian-key.json"), "utf8")))); } catch {}
  const feeAt = new Map(), feeBusy = new Set();
  function payFees(rec) {
    if (!guardianKp || feeBusy.has(rec.keeper) || Date.now() - (feeAt.get(rec.keeper) || 0) < 30 * 60_000) return;
    feeBusy.add(rec.keeper); feeAt.set(rec.keeper, Date.now());
    payOutSharedFees({ conn, mint: rec.coin, keeper: rec.keeper, payer: guardianKp })
      .then((r) => { if (r.sent) { say(`hosted: creator fees paid out for ${rec.keeper.slice(0, 4)}…: ${(r.keeperLamports / 1e9).toFixed(4)} SOL to the keeper wallet (${r.sent})`); try { appendFileSync(join(HDIR, "journal.jsonl"), JSON.stringify({ step: "creator-fees", owner: rec.owner, pool: rec.pool, keeper: rec.keeper, sig: r.sent, lamports: r.keeperLamports, at: Date.now() }) + "\n"); } catch {} } })
      .catch((e) => say(`hosted: creator fees for ${rec.keeper.slice(0, 4)}…: ${e.message}`))
      .finally(() => feeBusy.delete(rec.keeper));
  }

  // notes are public on the site: keep them short and free of links or long ids from error messages
  const clean = (s) => String(s || "").replace(/https?:\/\/\S+/g, "[link]").replace(/[0-9a-f-]{32,}/gi, "[id]").slice(0, 160);
  let lastAt = 0;
  async function report(update) {
    lastAt = Math.max(Date.now(), lastAt + 1); // strictly increasing, the site refuses older updates
    const up = { ...update, note: clean(update.note), at: lastAt };
    const gsig = bs58.encode(ed25519.sign(new TextEncoder().encode(guardianMessage(up)), me.secretKey.slice(0, 32)));
    const r = await fetch(`${cfg.site}/api/hosted`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ update: up, gsig }) });
    if (!r.ok) say(`hosted: couldn't post the update for ${up.owner.slice(0, 4)}… (${(await r.json().catch(() => ({}))).error || r.status})`);
  }

  // the owner's request, checked here (not trusting the site): signed by their wallet, recent, for this pool
  const signedBy = (k, action) => {
    const s = k.signed;
    if (!s || s.action !== action || s.owner !== k.owner || s.pool !== k.pool || !(Math.abs(Date.now() - Number(s.at)) < SIGN_WINDOW_MS * 3)) return 0;
    // the options (genome, router) are part of what the owner signed; junk options make the whole request not count
    const { options, error } = action === "withdraw" ? { options: {}, error: null } : cleanHostedOptions(s);
    if (error) return 0;
    return verify(hostedMessage(action, { owner: s.owner, pool: s.pool, at: s.at, ...options }), s.sig, s.owner) ? Number(s.at) : 0;
  };
  // the keeper settings a signed start request chose (only what was signed; nothing from the site's own record)
  const signedOptions = (k) => {
    const { options } = cleanHostedOptions(k.signed || {});
    const out = {};
    if (options.genome != null) { const g = hostedGenome(options.genome); if (g) out.genome = g; }
    if (typeof options.router === "boolean") out.router = options.router;
    if (options.mix) out.mix = options.mix;
    if (options.deposit) out.deposit = options.deposit;
    if (typeof options.solBelow === "boolean") out.solBelow = options.solBelow;
    return out;
  };

  async function readPoolMints(pool) {
    const info = await conn.getAccountInfo(new PublicKey(pool));
    if (!info || info.owner.toBase58() !== P.DLMM) throw new Error("not a Meteora DLMM pool");
    const lb = decodeAccount(createProgram(conn), "lbPair", info.data);
    const mintX = lb.tokenXMint.toBase58(), mintY = lb.tokenYMint.toBase58();
    if (mintX !== SOL_MINT && mintY !== SOL_MINT) throw new Error("not a coin/SOL pool");
    const coin = mintX === SOL_MINT ? mintY : mintX;
    // pools with farming rewards need an instruction the keeper policy doesn't allow, so they're refused up front
    if ((lb.rewardInfos || []).some((r) => r?.mint && !r.mint.equals(PublicKey.default))) throw new Error("pools with farming rewards aren't supported for hosted keepers yet");
    const m = await conn.getAccountInfo(new PublicKey(coin));
    if (!m) throw new Error("couldn't read the coin");
    const coinProgram = m.owner.toBase58();
    const mint = await getMint(conn, new PublicKey(coin), "confirmed", m.owner);
    const why = coinRefusal(coinProgram, mint.tlvData);
    if (why) throw new Error(why);
    return { mintX, mintY, coin, coinProgram, decimals: mint.decimals };
  }

  async function create(k) {
    const at = signedBy(k, "enroll");
    // a request too old to trust (Guardian was down or busy): say so, so the owner can simply sign again
    if (!at) { if (k.signed?.action === "enroll") await report({ owner: k.owner, pool: k.pool, status: "failed", note: "Your request expired before Morph Guardian got to it. Sign again to make your keeper wallet." }); return; }
    try {
      const { mintX, mintY, coin, coinProgram, decimals } = await readPoolMints(k.pool);
      say(`hosted: making a Turnkey keeper wallet for ${k.owner.slice(0, 4)}… in ${k.pool.slice(0, 4)}…`);
      appendFileSync(join(HDIR, "journal.jsonl"), JSON.stringify({ step: "create", owner: k.owner, pool: k.pool, at: Date.now() }) + "\n", { mode: 0o600 });
      const w = await createKeeperWallet({ key: tk, orgId: cfg.turnkeyOrgId, owner: k.owner, pool: k.pool, mintX, mintY, coinProgram,
        onSubOrg: (subOrgId, keeper) => appendFileSync(join(HDIR, "journal.jsonl"), JSON.stringify({ step: "sub-org", owner: k.owner, pool: k.pool, subOrgId, keeper, at: Date.now() }) + "\n") });
      // a new keeper deploys SOL only unless its owner signed another deposit choice
      const opts = signedOptions(k);
      saveRec({ owner: k.owner, pool: k.pool, mintX, mintY, coin, coinProgram, decimals, ...w, createdAt: Date.now(), stopped: false, handled: at, settings: { ...opts, mix: opts.mix || "sol" } });
      await report({ owner: k.owner, pool: k.pool, status: "ready", keeper: w.keeper, subOrgId: w.subOrgId, note: "Send SOL to your keeper wallet to start." });
    } catch (e) {
      // a half-made wallet is kept on record (never remade or reused automatically) so it can be checked by hand
      if (e.subOrgId) saveRec({ owner: k.owner, pool: k.pool, subOrgId: e.subOrgId, keeper: e.keeper || null, broken: true, error: String(e.message).slice(0, 200), createdAt: Date.now(), stopped: true, handled: at });
      say(`hosted: couldn't make the keeper wallet for ${k.owner.slice(0, 4)}…: ${e.message}`);
      await report({ owner: k.owner, pool: k.pool, status: "failed", note: `Couldn't make the keeper wallet: ${e.message}` });
    }
  }

  const settingsFor = (rec) => hostedKeeperSettings(rec, { site: cfg.site, dir, coinPolicy });

  const writeSettings = (rec) => { const kdir = join(HDIR, rec.keeper); mkdirSync(kdir, { recursive: true, mode: 0o700 }); writeFileSync(join(kdir, "settings.json"), JSON.stringify(settingsFor(rec), null, 2), { mode: 0o600 }); };
  // The keeper writes idle.json ({ at, until, pid }) when it starts waiting between rounds (keeper-src/entry.mjs main
  // loop). It's idle only if that marker is from the process running now and the wait has at least 10 s left, so a
  // restart never lands in the middle of a re-morph. No marker (an older keeper build): never counts as idle.
  function keeperIdle(keeper) {
    const ent = kids.get(keeper);
    if (!ent?.proc?.pid) return false;
    try {
      const m = JSON.parse(readFileSync(join(HDIR, keeper, "idle.json"), "utf8")), now = Date.now();
      return m?.pid === ent.proc.pid && Number(m.at) <= now && now < Number(m.until) - 10_000;
    } catch { return false; }
  }

  function startKid(rec) {
    if (kids.has(rec.keeper)) return;
    const kdir = join(HDIR, rec.keeper); mkdirSync(kdir, { recursive: true, mode: 0o700 });
    copyFileSync(join(dir, "keeper", "morph-keeper.mjs"), join(kdir, "morph-keeper.mjs"));
    writeSettings(rec);
    const ent = { proc: null, stop: false };
    kids.set(rec.keeper, ent);
    const go = () => {
      if (ent.stop) return;
      const p = spawn(process.execPath, [join(kdir, "morph-keeper.mjs")], { cwd: kdir, stdio: ["ignore", "pipe", "pipe"] });
      ent.proc = p;
      const log = (d) => { try { appendFileSync(join(kdir, "keeper-stdout.txt"), d); } catch {} };
      p.stdout.on("data", log); p.stderr.on("data", log);
      p.on("exit", (code) => { ent.proc = null; if (!ent.stop) { say(`hosted: keeper ${rec.keeper.slice(0, 4)}… stopped (${code}); restarting in 30s`); setTimeout(go, 30_000); } });
    };
    go();
    say(`hosted: keeper ${rec.keeper.slice(0, 4)}… running for ${rec.owner.slice(0, 4)}…`);
  }
  async function stopKid(keeper) {
    const ent = kids.get(keeper); if (!ent) return;
    ent.stop = true; kids.delete(keeper);
    if (ent.proc) { ent.proc.kill("SIGTERM"); for (let i = 0; i < 20 && ent.proc; i++) await sleep(500); }
  }

  // Each transaction gets its own fresh blockhash right before signing, and only counts once it landed without an error.
  async function sendSigned(rec, tx) {
    const bh = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = bh.blockhash; tx.lastValidBlockHeight = bh.lastValidBlockHeight; tx.feePayer = new PublicKey(rec.keeper);
    const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    const signed = await signTx({ key: tk, subOrgId: rec.subOrgId, keeper: rec.keeper, tx: raw });
    const sig = await conn.sendRawTransaction(signed, { skipPreflight: false, maxRetries: 5 });
    const c = await conn.confirmTransaction({ signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }, "confirmed");
    if (c?.value?.err) throw new Error(`transaction ${sig} failed on-chain: ${JSON.stringify(c.value.err)}`);
    return sig;
  }
  const positionsOf = async (rec) => {
    const r = await fetch(`${cfg.site}/api/positions?pool=${rec.pool}&owner=${rec.keeper}`);
    if (!r.ok) throw new Error(`couldn't read the keeper's positions (${r.status})`);
    const j = await r.json();
    if (!Array.isArray(j.positions)) throw new Error("couldn't read the keeper's positions");
    return j.positions;
  };

  // Everything back to the owner: close the positions (liquidity + fees into the keeper wallet), unwrap SOL,
  // send the coin, then send the SOL. Every one of these is a transaction the policy allows.
  async function withdrawAll(rec) {
    const keeper = new PublicKey(rec.keeper), owner = new PublicKey(rec.owner);
    if ((await positionsOf(rec)).length) {
      const m = await (await fetch(`${cfg.site}/api/manage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: rec.pool, owner: rec.keeper, action: "close" }) })).json();
      if (!Array.isArray(m.txs)) throw new Error(m.error || "couldn't build the withdrawal");
      for (const t of m.txs) { const sig = await sendSigned(rec, Transaction.from(Buffer.from(t, "base64"))); say(`hosted: withdraw ${sig}`); }
      // checked again (the site reads the chain), not assumed: every position must be gone before the tokens and SOL go home
      if ((await positionsOf(rec)).length) throw new Error("some liquidity is still in the pool");
    }
    const coin = new PublicKey(rec.coin), wsol = getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), keeper, true);
    // the coin's own token program (records made before Token-2022 support are classic coins)
    const prog = new PublicKey(rec.coinProgram || TOKEN);
    const kCoin = getAssociatedTokenAddressSync(coin, keeper, true, prog), oCoin = getAssociatedTokenAddressSync(coin, owner, true, prog);
    const tx = new Transaction();
    if (await conn.getAccountInfo(wsol)) tx.add(createCloseAccountInstruction(wsol, keeper, keeper));
    const cb = await conn.getTokenAccountBalance(kCoin).catch(() => null);
    if (cb) {
      const amt = BigInt(cb.value.amount);
      if (amt > 0n) {
        tx.add(createAssociatedTokenAccountIdempotentInstruction(keeper, oCoin, owner, coin, prog));
        tx.add(createTransferCheckedInstruction(kCoin, coin, oCoin, keeper, amt, cb.value.decimals, [], prog));
      }
      tx.add(createCloseAccountInstruction(kCoin, keeper, keeper, [], prog));
    }
    if (tx.instructions.length) say(`hosted: tokens home ${await sendSigned(rec, tx)}`);
    await sendSolHome({ conn, keeper, owner, send: (tx) => sendSigned(rec, tx), log: say });
    let acct = await conn.getAccountInfo(kCoin);
    for (let i = 0; i < 6 && acct; i++) { await sleep(2000); acct = await conn.getAccountInfo(kCoin); }
    if (acct) throw new Error("the coin account didn't close");
    // read a few times before calling it stuck: right after the send a lagging node can still show the old balance
    let left = await conn.getBalance(keeper, "confirmed");
    for (let i = 0; i < 6 && left > 5000; i++) { await sleep(2000); left = await conn.getBalance(keeper, "confirmed"); }
    if (left > 5000) throw new Error("some SOL is still in the keeper wallet");
  }

  async function tick() {
    let list = [];
    try { list = (await (await fetch(`${cfg.site}/api/hosted?guardian=1`)).json()).keepers || []; }
    catch (e) { say(`hosted: couldn't read the list: ${e.message}`); return; }
    const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    for (const k of list) {
      // owner and pool name files on this server: only real-looking addresses get that far
      if (!B58.test(String(k?.owner || "")) || !B58.test(String(k?.pool || ""))) continue;
      try {
        let rec = loadRec(k.owner, k.pool);
        if (!rec) { if (k.status === "creating") await create(k); continue; }
        if (rec.broken) { // left for a person to look at
          if (k.status === "creating") await report({ owner: k.owner, pool: k.pool, status: "failed", note: "This keeper wallet needs a manual check by Morph before it can run. No funds were sent to it." });
          continue;
        }
        const wAt = signedBy(k, "withdraw"), rAt = signedBy(k, "resume");
        // a withdraw that was asked for but is too old to act on: never start the keeper again because of it
        if (k.status === "withdrawing" && !wAt) {
          rec = { ...rec, stopped: true }; saveRec(rec); await stopKid(rec.keeper);
          await report({ owner: rec.owner, pool: rec.pool, status: "failed", keeper: rec.keeper, note: "Your withdraw request expired before it finished. The keeper is stopped. Ask again to withdraw." });
          continue;
        }
        if (wAt && wAt > (rec.handled || 0) && !(rec.wFailAt === wAt && rec.wTries >= 3)) {
          // stop the keeper first and keep it stopped; the request counts as handled only once everything is home
          rec = { ...rec, stopped: true }; saveRec(rec);
          await stopKid(rec.keeper);
          try {
            await withdrawAll(rec);
            rec = { ...rec, handled: wAt, wFailAt: 0, wTries: 0 }; saveRec(rec);
            // a fresh start next time: the keeper's memory of the old positions and SOL would size the next deploy wrong
            try { rmSync(join(HDIR, rec.keeper, "state.json"), { force: true }); } catch {}
            await report({ owner: rec.owner, pool: rec.pool, status: "withdrawn", keeper: rec.keeper, note: "Everything was sent back to your wallet." });
          } catch (e) {
            const tries = rec.wFailAt === wAt ? (rec.wTries || 0) + 1 : 1;
            rec = { ...rec, wFailAt: wAt, wTries: tries }; saveRec(rec);
            say(`hosted: withdraw for ${rec.owner.slice(0, 4)}… stopped (try ${tries}/3): ${e.message}`);
            await report({ owner: rec.owner, pool: rec.pool, status: "failed", keeper: rec.keeper,
              note: tries >= 3 ? "Withdraw didn't finish after 3 tries. Ask again to retry. You can also move everything yourself: your Phantom wallet is the only owner of the keeper wallet on Turnkey." : "Withdraw didn't finish yet. Retrying in a minute." });
          }
          continue;
        }
        let resumeNote = null, noted = false;
        if (rAt && rAt > (rec.handled || 0)) {
          // options signed with the resume replace the old ones (kept for the next start). A running keeper is never
          // restarted for a genome: it only seeds a fresh Swarm, and a running Swarm keeps its own shape. It is
          // restarted only when the router or SOL-only wall setting really changed, and then only between rounds
          // (keeperIdle). The keeper reads settings.json when it starts: with the wall turned on it then makes its own
          // one-time switch-over at its next round (keeper-src/entry.mjs sbSwitch, a "migrate" re-morph: the old shape's
          // coin comes out and stays in the keeper wallet, the SOL reopens as the wall); turned off, it drops the wall's
          // bought-coin count and runs the usual shape again.
          const opts = signedOptions(k), running = kids.has(rec.keeper);
          const routerChanged = typeof opts.router === "boolean" && opts.router !== (rec.settings?.router === true);
          const wallChanged = typeof opts.solBelow === "boolean" && opts.solBelow !== (rec.settings?.solBelow === true);
          // a new deposit choice (mix / deposit) never restarts a running keeper: it goes into settings.json for the next start
          const mixChanged = !!opts.mix && opts.mix !== rec.settings?.mix;
          const settings = Object.keys(opts).length ? { ...(rec.settings || {}), ...opts } : rec.settings;
          rec = { ...rec, stopped: false, handled: rAt, settings, restartFor: running && (routerChanged || wallChanged) ? rAt : 0 }; saveRec(rec);
          // the settings file is brought up to date now, so any later start of this keeper uses what the owner chose
          if (running) writeSettings(rec);
          resumeNote = [
            routerChanged ? `Multi-pool Router ${opts.router ? "on" : "off"}${running ? ": the keeper restarts between rounds to apply it." : "."}` : null,
            wallChanged ? `SOL-only wall ${opts.solBelow ? "on" : "off"}${running ? ": applied at the keeper's next round." : "."}` : null,
            // notes are cut at 160 characters: the shorter genome line when the router line is there too
            opts.genome ? (routerChanged || wallChanged ? "Genome saved for the next fresh Swarm; a running Swarm keeps its own shape." : "Genome saved: it seeds the Swarm the next time this keeper starts fresh; a running Swarm keeps evolving its own shape.") : null,
            mixChanged && !routerChanged && !wallChanged && !opts.genome ? `Deposit choice saved: ${opts.mix === "sol" ? "SOL only" : opts.mix === "token" ? "tokens only" : "SOL + tokens"}.` : null,
          ].filter(Boolean).join(" ") || null;
          if (running) { await report({ owner: rec.owner, pool: rec.pool, status: "running", keeper: rec.keeper, note: resumeNote || "Running." }); noted = true; }
        }
        // a router or SOL-only wall change waiting to be applied: restart only while the keeper waits between rounds,
        // never mid re-morph
        if (rec.restartFor && !rec.stopped) {
          if (!kids.has(rec.keeper)) { rec = { ...rec, restartFor: 0 }; saveRec(rec); }
          else if (keeperIdle(rec.keeper)) {
            say(`hosted: keeper ${rec.keeper.slice(0, 4)}… restarting between rounds for new settings`);
            await stopKid(rec.keeper);
            rec = { ...rec, restartFor: 0 }; saveRec(rec);
          }
        }
        if (!rec.stopped && kids.has(rec.keeper) && rec.coin) payFees(rec); // pump.fun shared creator fees -> keeper wallet
        if (!rec.stopped && !kids.has(rec.keeper) && k.status !== "withdrawing") {
          startKid(rec);
          if (!noted && (k.status !== "running" || resumeNote)) await report({ owner: rec.owner, pool: rec.pool, status: "running", keeper: rec.keeper, note: resumeNote || "Running." });
        }
      } catch (e) { say(`hosted: ${k.owner?.slice(0, 4)}…: ${e.message}`); }
    }
  }
  say(`hosted keepers: on (Turnkey organization ${cfg.turnkeyOrgId.slice(0, 8)}…)`);
  (async () => { for (;;) { await tick(); await sleep(30_000); } })();
  return { stopAll: async () => { for (const k of [...kids.keys()]) await stopKid(k); } };
}
