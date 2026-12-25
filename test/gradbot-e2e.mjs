// The graduation bot (keeper-src/gradbot.mjs) from start to finish against the real programs: Meteora's curve, DAMM v2 and
// DLMM, and the compiled morph-grad and morph-lock, in litesvm behind a small JSON-RPC server. The bot runs as its own
// process and is killed right after every transaction it sends, so it restarts between every step.
//
// Not in `npm test`: it needs litesvm (npm i --no-save litesvm@1.6.5) and the program files in
// bond/programs/morph-bond/tests/fixtures (bond/fetch-deps.sh, and morph_grad.so + morph_lock.so built with --features localtest;
// morph_grad_1sol.so is morph_grad.so built with MIN_RAISE at 1 SOL).
//   node test/gradbot-e2e.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { AddressLookupTableProgram, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction as mkAta, createSyncNativeInstruction, getAssociatedTokenAddressSync as ata } from "@solana/spl-token";
import bs58 from "bs58";
import BN from "bn.js";
import { deriveDammV2PoolAddress } from "@meteora-ag/dynamic-bonding-curve-sdk";
const rq = createRequire(process.env.LITESVM_DIR ? `${process.env.LITESVM_DIR}/x.js` : import.meta.url), { LiteSVM } = rq("litesvm"), { getTransactionDecoder } = createRequire(rq.resolve("litesvm"))("@solana/kit");
const FIX = "bond/programs/morph-bond/tests/fixtures", SOL = 1e9, DAY = 86_400, pk = (x) => new PublicKey(x);
const P = { grad: "BKtKo8uTM39PopRXFKFCvBjM6KpXWfzUqJf3bbn3JkqM", lock: "G7KseUgHNWS49LvsJfhQbKsS3tLaNLUbQwsqCSUiUBkH", preset: "2KW2XRd9kwqet15Aha2oK3tYvd3nWbTFH1MBiRAv1BE1", dlmm: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", damm: "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG",
  dbc: "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN", meta: "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s", dbcAuth: "FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM", dammConfig: "A8gMrEPJkacWkcb3DGwtJwTe16HktSEfvwtuDh2MCtck" };
const seed = (n) => Keypair.fromSeed(new Uint8Array(32).fill(n)), TREASURY = seed(2).publicKey, keeper = seed(3), US = PublicKey.findProgramAddressSync([Buffer.from("authority")], pk(P.grad))[0];

// ---------------------------------------------------------------- the chain
const svm = new LiteSVM().withNativeMints().withBlockhashCheck(false), sigs = new Map();
for (const [id, f] of [[P.grad, "morph_grad"], [P.lock, "morph_lock"], [P.dlmm, "lb_clmm_prod"], [P.damm, "cp_amm"], [P.dbc, "dynamic_bonding_curve"], [P.meta, "metaplex"]]) svm.addProgramFromFile(id, `${FIX}/${f}.so`);
const put = (address, programAddress, data) => svm.setAccount({ address: String(address), programAddress, data: new Uint8Array(data), lamports: BigInt(SOL), executable: false, space: BigInt(data.length) });
// Meteora's own settings accounts, which only Meteora can make on chain
const dammConfig = Buffer.alloc(328); Buffer.from([155, 12, 170, 224, 30, 250, 204, 130]).copy(dammConfig); pk(P.dbcAuth).toBuffer().copy(dammConfig, 40); dammConfig[202] = 1; dammConfig[248] = 1; put(P.dammConfig, P.damm, dammConfig);
const fund = (k, sol = 20_000) => svm.airdrop(String(k), BigInt(Math.round(sol * SOL)));
let now = Math.floor(Date.now() / 1000), slot = 1000n;
const wait = (secs) => { now += secs; slot += 10n; svm.warpToSlot(slot); const c = svm.getClock(); c.unixTimestamp = BigInt(now); svm.setClock(c); const [h] = svm.getSlotHashes(); h.slot = slot - 1n; svm.setSlotHashes([h]); svm.expireBlockhash(); };
wait(0);

// ---------------------------------------------------------------- the RPC server
const wire = (a) => (a && a.exists !== false ? { owner: a.programAddress, lamports: Number(a.lamports), executable: a.executable, rentEpoch: 0, data: [Buffer.from(a.data).toString("base64"), "base64"] } : null), ctx = (value) => ({ context: { slot: Number(slot) }, value });
const acc = (k) => { const a = svm.getAccount(k); return a.exists && a.lamports > 0n ? a : null; }, bytes = (f) => (f.encoding === "base64" ? Buffer.from(f.bytes, "base64") : bs58.decode(f.bytes));
const all = (p, filters = []) => svm.getProgramAccounts(p).filter((a) => filters.every((f) => (f.dataSize ? a.data.length === f.dataSize : Buffer.from(a.data).subarray(f.memcmp.offset).subarray(0, bytes(f.memcmp).length).equals(Buffer.from(bytes(f.memcmp))))));
const kit = (b64) => getTransactionDecoder().decode(Buffer.from(b64, "base64"));
let sent = [], crash = null, maxSize = 0, flaky = 0, calls = 0; // flaky: this share of the requests fails
const RPC = {
  getLatestBlockhash: () => ctx({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1e9 }), getBlockHeight: () => 1, getSlot: () => Number(slot - 1n), getBalance: ([k]) => ctx(Number(svm.getBalance(k) ?? 0n)), getRecentPrioritizationFees: () => [], getEpochInfo: () => ({ epoch: 1, slotIndex: 0, slotsInEpoch: 1, absoluteSlot: 1 }), getBlockTime: () => now,
  getMinimumBalanceForRentExemption: ([n]) => Number(svm.minimumBalanceForRentExemption(BigInt(n))),
  getAccountInfo: ([k]) => ctx(wire(acc(k))), getMultipleAccounts: ([ks]) => ctx(ks.map((k) => wire(acc(k)))), getProgramAccounts: ([p, o]) => all(p, o?.filters).map((a) => ({ pubkey: a.address, account: wire(a) })),
  getTokenAccountsByOwner: ([owner, f]) => ctx(all(f.programId, [{ memcmp: { offset: 32, bytes: owner } }]).map((a) => ({ pubkey: a.address, account: wire(a) }))),
  getTokenAccountBalance: ([k]) => { const amount = Buffer.from(acc(k).data).readBigUInt64LE(64).toString(); return ctx({ amount, decimals: 0, uiAmount: null, uiAmountString: amount }); },
  simulateTransaction: ([b64, o]) => {
    const tx = kit(b64), r = svm.withSigverify(false).simulateTransaction(tx); svm.withSigverify(true);
    const err = r.err?.(), m = r.meta(), post = err ? [] : r.postAccounts();
    return ctx({ err: err ? { failed: String(err) } : null, logs: m.logs(), unitsConsumed: Number(m.computeUnitsConsumed()), accounts: (o.accounts?.addresses || []).map((k) => wire(post.find((a) => a.address === k) ?? acc(k))) });
  },
  sendTransaction: ([b64]) => {
    const size = Buffer.from(b64, "base64").length, r = svm.sendTransaction(kit(b64)), sig = bs58.encode(VersionedTransaction.deserialize(Buffer.from(b64, "base64")).signatures[0]);
    if (r.err) throw Object.assign(new Error(`Transaction simulation failed: ${r.err()} ${r.meta().logs().slice(-4).join(" | ")}`));
    assert.ok(size <= 1232, `${size} bytes`); sigs.set(sig, true); sent.push(sig); svm.expireBlockhash();
    if (crash) { maxSize = Math.max(maxSize, size); crash(); }
    return sig;
  },
  getSignatureStatuses: ([l]) => ctx(l.map((s) => (sigs.has(s) ? { slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" } : null))),
};
let site = () => [404, { error: "Not found." }]; // the site's /api/morph-coins: closed, like before the launchpad opens
const srv = createServer((q, a) => { let b = ""; if (q.method === "GET") { const [status, body] = site(Number(new URL(q.url, "http://x").searchParams.get("since"))); a.statusCode = status; return a.end(JSON.stringify(body)); } q.on("data", (d) => (b += d)).on("end", () => {
  const one = (x) => { try { if (!RPC[x.method]) throw new Error(`no ${x.method}`); return { jsonrpc: "2.0", id: x.id, result: RPC[x.method](x.params ?? []) }; } catch (e) { return { jsonrpc: "2.0", id: x.id, error: { code: -32002, message: e.message } }; } };
  if (flaky && (calls = (calls * 48271 + 11) % 2147483647) / 2147483647 < flaky) { a.statusCode = flaky === 1 || calls % 2 ? 429 : 503; return a.end(`{"jsonrpc":"2.0","error":{"code":429,"message":"busy ${url} SECRETKEY"}}`); }
  const j = JSON.parse(b), out = JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)); a.setHeader("content-type", "application/json"); a.end(out); }); });
await new Promise((ok) => srv.listen(0, ok));
const url = `http://localhost:${srv.address().port}/?api-key=SECRETKEY`; process.env.SOLANA_RPC_URL = url;

// ---------------------------------------------------------------- the site's own code launches the coins
const pad = await import("../netlify/lib/morphpad.mjs"), dl = await import("../netlify/lib/dlmm.mjs"), { decodeGrad } = await import("../keeper-src/gradbot.mjs"), { decodeLock } = await import("../netlify/lib/lock.mjs"), { binArraysFor, ixDisc, TOKEN_ID } = await import("../netlify/lib/bond.mjs");
const conn = await dl.connection(), W = pad.SOL_MINT, coder = dl.createProgram(conn).coder.accounts;
const preset = Buffer.alloc(192); Buffer.from([171, 236, 148, 115, 162, 113, 222, 174]).copy(preset); [400, 2500, 300, 1200].forEach((v, i) => preset.writeUInt16LE(v, 8 + 2 * i)); preset.writeUInt32LE(7500, 16); preset.writeUInt32LE(150_000, 20); [5000, 500, 0].forEach((v, i) => preset.writeUInt16LE(v, 24 + 2 * i)); put(P.preset, P.dlmm, preset);
fund(P.dbcAuth, 10); fund(TREASURY, 1); fund(keeper.publicKey, 10);
const act = async (ixs, who, extra = []) => { const t = new Transaction({ feePayer: who.publicKey, recentBlockhash: svm.latestBlockhash() }); t.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs.filter((i) => !i.programId.equals(ComputeBudgetProgram.programId))); t.sign(who, ...extra); const r = svm.sendTransaction(kit(t.serialize().toString("base64"))); assert.ok(!r.err, r.err && `${r.err()} ${r.meta().logs().slice(-6).join("\n")}`); svm.expireBlockhash(); };
const bal = (k) => { const a = acc(String(k)); return a ? Number(Buffer.from(a.data).readBigUInt64LE(64)) : 0; };

async function launch(terms, test = false) {
  const creator = Keypair.generate(), trader = Keypair.generate(), config = Keypair.generate(), mint = Keypair.generate(); fund(creator.publicKey); fund(trader.publicKey);
  await act((await pad.buildConfig(conn, { owner: creator.publicKey, config: config.publicKey, terms, claimer: US })).instructions, creator, [config]);
  const c = await pad.client(conn).state.getPoolConfig(config.publicKey);
  const { tx } = await pad.buildLaunch(conn, { owner: creator.publicKey, mint: mint.publicKey, name: "Test", symbol: "TEST", uri: "https://x.y/z", config: { key: config.publicKey, c }, preset: P.preset, test });
  tx.sign([creator, mint]);
  const r = svm.sendTransaction(kit(Buffer.from(tx.serialize()).toString("base64"))); assert.ok(!r.err, r.err && r.meta().logs().join("\n")); svm.expireBlockhash();
  const m = mint.publicKey, vpool = pad.poolOf(m, config.publicKey), w = ata(W, trader.publicKey);
  await act([mkAta(trader.publicKey, w, trader.publicKey, W), mkAta(trader.publicKey, ata(m, trader.publicKey), trader.publicKey, m), SystemProgram.transfer({ fromPubkey: trader.publicKey, toPubkey: w, lamports: 5_000 * SOL }), createSyncNativeInstruction(w)], trader);
  const dlmmSwap = async (buy, amount) => {
    const d = await dl.DLMM.create(conn, pad.lockPoolOf(m, P.preset)), bins = await d.getBinArrayForSwap(!buy, 4), q = d.swapQuote(new BN(amount), !buy, new BN(5000), bins);
    await act((await d.swap({ inToken: buy ? W : m, outToken: buy ? m : W, inAmount: new BN(amount), minOutAmount: new BN(0), lbPair: d.pubkey, user: trader.publicKey, binArraysPubkey: q.binArraysPubkey })).instructions, trader);
  };
  // anybody may move the lock pool over empty bins
  const shove = async (bin) => { const p = coder.decode("lbPair", Buffer.from(acc(String(pad.lockPoolOf(m, P.preset))).data)), key = pad.lockPoolOf(m, P.preset), arr = (b) => { const k = binArraysFor(key, b, b)[0]; return acc(String(k)) ? k : null; };
    await act([await dl.createProgram(conn).methods.goToABin(bin).accountsPartial({ lbPair: key, binArrayBitmapExtension: null, fromBinArray: arr(p.activeId), toBinArray: arr(bin) }).instruction()], trader); };
  // a trade in DAMM: moves the coin's price
  const damm = deriveDammV2PoolAddress(pk(P.dammConfig), m, W), DA = pk(P.damm), at = (...x) => PublicKey.findProgramAddressSync(x, DA)[0], mine = (k) => ata(k, trader.publicKey), u64 = (n) => new BN(n).toArrayLike(Buffer, "le", 8);
  const dammSwap = (buy, amount) => act([mkAta(trader.publicKey, mine(W), trader.publicKey, W), ...(buy ? [SystemProgram.transfer({ fromPubkey: trader.publicKey, toPubkey: mine(W), lamports: amount }), createSyncNativeInstruction(mine(W))] : []), new TransactionInstruction({ programId: DA, data: Buffer.concat([ixDisc("swap"), u64(amount), u64(0)]), keys: [[pk("HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC")], [damm, 1], [mine(buy ? W : m), 1], [mine(buy ? m : W), 1],
    [at(Buffer.from("token_vault"), m.toBuffer(), damm.toBuffer()), 1], [at(Buffer.from("token_vault"), W.toBuffer(), damm.toBuffer()), 1], [m], [W], [trader.publicKey, 1, 1], [TOKEN_ID], [TOKEN_ID], [DA], [at(Buffer.from("__event_authority"))], [DA]]
    .map(([pubkey, w, sg]) => ({ pubkey, isWritable: !!w, isSigner: !!sg })) })], trader);
  // an attacker's own coins at one bin, bought through so the pool moves there; take(): his liquidity out again
  const wall = async (bin, coins) => { const d = await dl.DLMM.create(conn, pad.lockPoolOf(m, P.preset)), pos = Keypair.generate(), t = await d.initializePositionAndAddLiquidityByStrategy({ positionPubKey: pos.publicKey, user: trader.publicKey, totalXAmount: new BN(coins), totalYAmount: new BN(0), strategy: { minBinId: bin, maxBinId: bin, strategyType: 0 }, slippage: 50 });
    for (const x of [t].flat()) await act(x.instructions, trader, [pos]);
    return async () => { const e = await dl.DLMM.create(conn, d.pubkey); for (const x of [await e.removeLiquidity({ user: trader.publicKey, position: pos.publicKey, fromBinId: bin, toBinId: bin, bps: new BN(10_000), shouldClaimAndClose: true })].flat()) await act(x.instructions, trader); }; };
  return { mint: m, creator, trader, vpool, dlmmSwap, shove, dammSwap, wall,  fill: async () => { wait(700); await act((await pad.client(conn).pool.swap2({ owner: trader.publicKey, pool: vpool, swapBaseForQuote: false, referralTokenAccount: null, swapMode: pad.SwapMode.PartialFill, amountIn: new BN(3000 * SOL), minimumAmountOut: new BN(0) })).instructions, trader); } };
}
const pairOf = (c) => coder.decode("lbPair", Buffer.from(acc(String(pad.lockPoolOf(c.mint, P.preset))).data));
const stateOf = (dir) => JSON.parse(readFileSync(join(dir, "gradbot-state.json"), "utf8"));
const unlocked = (dir, c) => Buffer.from(acc(stateOf(dir).coins[String(c.mint)].position).data).readBigUInt64LE(152) + (Buffer.from(acc(stateOf(dir).coins[String(c.mint)].position).data).readBigUInt64LE(160) << 64n);
const locksOf = (c) => { const dev = PublicKey.findProgramAddressSync([Buffer.from("dev"), c.mint.toBuffer()], pk(P.grad))[0]; return all(P.lock, [{ memcmp: { offset: 8, bytes: dev.toBase58() } }]).map((a) => ({ address: a.address, ...decodeLock(a.data) })); };

// ---------------------------------------------------------------- the bot, as its own process
function folder(cfg, known = true) { // known: not a new or lost state file
  const dir = mkdtempSync(join(tmpdir(), "gradbot-"));
  writeFileSync(join(dir, "keeper-key.txt"), bs58.encode(keeper.secretKey)); writeFileSync(join(dir, "dev-key.txt"), "never read"); writeFileSync(join(dir, "gradbot.json"), JSON.stringify({ rpc: url, program: P.grad, preset: P.preset, treasury: String(TREASURY), site: "", live: true, maxSolPerDay: 5, everySec: 1, minClaimSol: 0.005, ...cfg }));
  if (known) writeFileSync(join(dir, "gradbot-state.json"), '{"known":true}');
  return dir;
}
let output = "";
/** One round of the bot. kill: the process dies the moment its first transaction is on chain, before it hears back. */
function run(dir, kill = false) {
  return new Promise((ok) => {
    const p = spawn(process.execPath, ["keeper-src/gradbot.mjs", dir, "--once"], { stdio: ["ignore", "pipe", "pipe"] }); let out = "";
    crash = kill ? () => { crash = null; p.kill("SIGKILL"); } : null;
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += /bigint: Failed/.test(d) ? "" : d)); p.on("close", () => { crash = null; output += out; if (process.env.SHOW) process.stdout.write(out.split("\n").filter((l) => l && !/Graduation bot:/.test(l)).map((l) => `    ${l.slice(0, 230)}\n`).join("")); ok(out); });
  });
}
const step = (m) => console.log(m), on = (name) => !process.env.ONLY || process.env.ONLY.split(",").includes(name); // ONLY=h1,m3: just those

if (on("base")) {

// ================================================================ 1. a coin all the way, killed after every transaction
const a = await launch({ startCapSol: 30, gradCapSol: 400, feeBps: 100, openFeeBps: 2000, openSec: 60 }), dry = folder({ coins: [String(a.mint)], live: false }), dir = folder({ coins: [String(a.mint)] });
sent = []; await run(dir); assert.equal(sent.length, 0, "nothing to do while it's on its curve");
await a.fill(); await run(dir); assert.equal(sent.length, 0, "gives Meteora's service time first"); wait(700);
assert.match(await run(dry), /DRY RUN, not sent: .*migrate it/); assert.equal(sent.length, 0, "a dry run sends nothing"); step("dry run sends nothing: ok");
let rounds = 0, traded = false; const wallet = () => Number(svm.getBalance(keeper.publicKey.toBase58())), start = wallet();
for (; rounds < 80; rounds++) {
  const w0 = wallet(), s0 = stateOf(dir).spent || 0; await run(dir, true); if (process.env.SHOW && wallet() !== w0) console.log('   paid', (w0 - wallet()) / SOL, 'counted', (stateOf(dir).spent - s0) / SOL); wait(60);
  const at = stateOf(dir).coins[String(a.mint)];
  // somebody else sells into the bot's offer once it's there
  if (at?.position && !traded && Number(pairOf(a).vParameters.lastUpdateTimestamp) === 0 && bal(pairOf(a).reserveY) > 0) { wait(301); await a.dlmmSwap(false, 1_000 * 1e6); traded = true; step(`an outsider makes the first trade in round ${rounds}`); }
  if (at?.position && acc(at.position) && unlocked(dir, a) === 0n) break;
}
assert.ok(traded, "the first trade was somebody else's"); assert.equal(unlocked(dir, a), 0n);
const [lock, ...more] = locksOf(a); assert.equal(more.length, 0, "one lock, however often it was killed"); assert.ok(lock.sealedFlag && lock.permanent && lock.keeper.equals(keeper.publicKey));
const counted = stateOf(dir).spent + stateOf(dir).offers.spent; assert.ok(counted >= start - wallet(), `counted ${counted}, paid ${start - wallet()}`);
step(`graduated: ${sent.length} transactions, killed after each, ${rounds} rounds, largest ${maxSize} bytes, ${(counted / SOL).toFixed(3)} SOL counted`);
assert.equal(all(AddressLookupTableProgram.programId.toBase58()).length, 1, "one lookup table");

// fees: trades, then claims and splits, still killed after every transaction
await a.dlmmSwap(true, 30 * SOL); wait(400);
for (let i = 0; i < 14; i++) { await run(dir, true); wait(60); }
const [c, t] = [a.creator.publicKey, TREASURY].map((k) => bal(ata(W, k, true)));
step(`fees: creator ${(c / SOL).toFixed(4)} SOL, treasury ${(t / SOL).toFixed(4)} SOL`); assert.ok(c > 0 && t > c, "treasury: the same half plus the curve's");
const mine = all(P.dlmm, [{ memcmp: { offset: 40, bytes: keeper.publicKey.toBase58() } }]); assert.equal(mine.length, 0, "the offer was taken back and its account closed");

// re-morphs: the price climbs, the lowest coins go up
wait(301); await run(dir); await a.dlmmSwap(true, 8 * SOL); wait(301); const out = await run(dir); wait(301);
step(`re-morph: ${/lifted locked coin from bins [^.]+\.\.[^ ]+ to [^ ]+/.exec(out)?.[0] ?? out}`); assert.match(out, /lifted locked coin/);

// ================================================================ 2. today's limit: waits, then carries on; one table for all
const b = await launch({ startCapSol: 30, gradCapSol: 400, feeBps: 100, openFeeBps: 2000, openSec: 60 }), small = folder({ coins: [String(b.mint)], maxSolPerDay: 0.1 });
await b.fill(); wait(700); await run(small); sent = []; const o1 = await run(small);
assert.match(o1, /limit; it carries on/); assert.equal(sent.length, 0); step("over today's limit: waits");
writeFileSync(join(small, "gradbot.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(small, "gradbot.json"))), maxSolPerDay: 2 })); await run(small); assert.equal(sent.length, 1); step("limit raised: carries on");

// ================================================================ 3. a coin too small for a lock: only the fallback, after 7 days
const s = await launch({ startCapSol: 12, gradCapSol: 90, feeBps: 50, openFeeBps: 2000, openSec: 60 }), d3 = folder({}); writeFileSync(join(d3, "gradbot-state.json"), JSON.stringify({ known: true, coins: { [String(s.mint)]: {} } })); // (not listed in "coins": those get a lock whatever they earn)
await s.fill(); wait(700); await run(d3); sent = []; assert.match(await run(d3), /too little for a lock/); wait(6 * DAY); await run(d3); assert.equal(sent.length, 0);
wait(DAY + 60); assert.match(await run(d3), /7 days are over/); assert.equal(unlocked(d3, s), 0n); assert.equal(locksOf(s).length, 0); step("too small: locked in place after 7 days");

// ================================================================ 4. first run: its own wallet, only the address shown
const fresh = mkdtempSync(join(tmpdir(), "gradbot-")), first = await run(fresh), made = readFileSync(join(fresh, "keeper-key.txt"), "utf8").trim(), addr = Keypair.fromSecretKey(bs58.decode(made)).publicKey.toBase58();
assert.ok(first.includes(addr) && !first.includes(made) && /Send 1\.2 SOL to it/.test(first)); await run(fresh); assert.equal(readFileSync(join(fresh, "keeper-key.txt"), "utf8").trim(), made); step("first run makes its own wallet and shows only the address: ok");
}

// ================================================================ what the third review asked for
const usual = { startCapSol: 30, gradCapSol: 400, feeBps: 100, openFeeBps: 2000, openSec: 60 };
const rec = (dir, c) => { const k = stateOf(dir).coins[String(c.mint)]; return k?.position ? acc(PublicKey.findProgramAddressSync([Buffer.from("grad"), pk(k.position).toBuffer()], pk(P.grad))[0].toBase58()) : null; }, grad = (dir, c) => { const a = rec(dir, c); return a && decodeGrad(Buffer.from(a.data)); };
const setCfg = (dir, more) => writeFileSync(join(dir, "gradbot.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "gradbot.json"))), ...more }));
const setState = (dir, change) => { const j = stateOf(dir); change(j); writeFileSync(join(dir, "gradbot-state.json"), JSON.stringify(j)); };
const offered = (c) => Number(pairOf(c).vParameters.lastUpdateTimestamp) === 0 && bal(pairOf(c).reserveY) > 0;
const inLock = (dir, c) => { const k = stateOf(dir).coins[String(c.mint)]; return k?.position && unlocked(dir, c) === 0n; };
/** Rounds of the bot, a minute apart, until `done`. each: what others do before a round. */
async function drive(dir, done, { each = () => {}, max = 90, takers = [] } = {}) {
  let out = "";
  for (let i = 0; i < max; i++) {
    for (const c of takers) if (offered(c)) { wait(301); await c.dlmmSwap(false, 1_000 * 1e6); }
    await each(i); out += await run(dir); wait(60);
    if (done(out)) return out;
  }
  assert.fail(`not done after ${max} rounds:\n${out.split("\n").slice(-12).join("\n")}`);
}
const isOpen = (dir, c) => { const g = grad(dir, c); return !!g && g.openedAt > now - 3500; };

// H4 + H1: the attacker moves the lock pool away before every round; then keeps something in between for longer than a reading lasts
if (on("h1")) {
  const c = await launch(usual), d = folder({ coins: [String(c.mint)] }); await c.fill(); wait(700);
  let open = await drive(d, () => isOpen(d, c), { takers: [c] }), at = pairOf(c).activeId;
  const push = async (n) => { const p = pairOf(c).activeId, take = await c.wall(p + n, 50_000 * 1e6); await c.dlmmSwap(true, 0.002 * SOL); assert.equal(pairOf(c).activeId, p + n); return take; };
  let take = await push(3); // his coins stay where the pool now is
  let out = await drive(d, () => !isOpen(d, c), { max: 80 }); // the whole hour: nothing can be filled, and the offer is taken back
  assert.match(out, /somebody's liquidity keeps the lock pool/); assert.match(out, /took its offer back/); assert.ok(!inLock(d, c)); assert.ok((out.match(/price reading 12 of 12/g) || []).length >= 9, "readings go on while a lock is open");
  setState(d, (j) => { j.coins[String(c.mint)].attempts = 3; }); await run(d); wait(60); assert.match(await run(d), /3 locks opened and not filled; it tries again a day after/); setState(d, (j) => { j.coins[String(c.mint)].attempts = 1; });
  // blocked again for 20 minutes, over the 15 a reading lasts; then he only moves the empty pool away
  await take(); const seen = [];
  out = await drive(d, () => isOpen(d, c), { each: async () => { const p = pairOf(c).activeId; if (p === at) await c.shove(at + 40); seen.push(p); } });
  assert.equal(pairOf(c).activeId, at, "opening put the pool back"); take = await c.wall(at + 5, 50_000 * 1e6); await c.dlmmSwap(true, 0.002 * SOL);
  for (let i = 0; i < 20; i++) { await run(d); wait(60); } assert.ok(!inLock(d, c)); await take();
  await c.shove(at + 200); out = await drive(d, () => inLock(d, c), { max: 4 });
  assert.equal(locksOf(c).length, 2); assert.equal(locksOf(c).filter((l) => l.sealedFlag).length, 1); step(`lock pool pushed away and blocked: an hour lost, the next lock filled 20 minutes late, readings kept fresh`);
  const t0 = Number(svm.getBalance(String(TREASURY))); wait(DAY); out = await run(d); assert.match(out, /close an unfilled lock's empty positions/); assert.ok(Number(svm.getBalance(String(TREASURY))) > t0 + 0.04 * SOL); step("the unfilled lock's rent went back to Morph");
}

// H2: the price never rests, so every offer goes stale
if (on("h2")) {
  const c = await launch(usual), d = folder({ coins: [String(c.mint)], maxSolPerDay: 1 }); await c.fill(); wait(700);
  await drive(d, () => grad(d, c)?.count >= 9); let up = true;
  const main = stateOf(d).spent; let most = 0, out = "";
  for (let i = 0; i < 60; i++) { if (up) await c.dammSwap(true, 3 * SOL); else await c.dammSwap(false, 7_000_000 * 1e6); up = !up; out += await run(d); wait(60); most = Math.max(most, stateOf(d).offers.spent || 0); }
  const n = (out.match(/: offer 0\.05 SOL/g) || []).length; assert.ok(n >= 2 && n <= 3, `${n} offers`); assert.ok(most <= 0.5 * SOL); assert.ok(stateOf(d).spent - main < 0.01 * SOL, "the locks' budget is untouched"); assert.ok((stateOf(d).offers.spent || 0) < 0.15 * SOL, "what came back is counted back");
  step(`price moving every minute for an hour: ${n} offers, at most ${(most / SOL).toFixed(3)} SOL out, ${((stateOf(d).offers.spent || 0) / SOL).toFixed(3)} counted in the end, the locks' limit untouched`);
}

// M2 + M4: two coins ready together, room for one and a half locks
if (on("m2")) {
  const old = await launch(usual); await old.fill(); const early = folder({ coins: [String(old.mint)] }); wait(700); await run(early); wait(5.2 * DAY); // migrated five days before the other
  const young = await launch(usual); await young.fill(); wait(700); const d = folder({ coins: [String(young.mint), String(old.mint)] });
  await drive(d, () => [old, young].every((c) => grad(d, c)?.count === 12 && offered(c))); wait(301); for (const c of [old, young]) await c.dlmmSwap(false, 1_000 * 1e6);
  setCfg(d, { maxSolPerDay: stateOf(d).spent / SOL + 0.18 }); // one needs about 0.12
  const out = await drive(d, () => isOpen(d, old), { max: 3 }); assert.ok(!isOpen(d, young), "the one closest to its 7 days, and only it"); assert.match(out, new RegExp(`${String(young.mint).slice(0, 8)}: needs about`));
  await drive(d, () => inLock(d, old), { max: 4 }); assert.equal(locksOf(young).length, 0); setCfg(d, { maxSolPerDay: 5 }); await drive(d, () => inLock(d, young), { takers: [young], max: 40 }); step("two coins, money for one: the older one is locked first, the other the next day");
}

// M3 + H3: a running bot, another copy, and an RPC that fails
const live = (dir) => { const p = spawn(process.execPath, ["keeper-src/gradbot.mjs", dir], { stdio: ["ignore", "pipe", "pipe"] }), b = { out: "", code: null }; for (const f of [p.stdout, p.stderr]) f.on("data", (d) => { b.out += d; output += d; }); b.gone = new Promise((ok) => p.on("close", (c) => ok(b.code = c))); b.p = p; return b; };
const until = async (f, secs = 60) => { for (let i = 0; i < secs * 5 && !f(); i++) await new Promise((r) => setTimeout(r, 200)); assert.ok(f(), String(f)); };
if (on("m3")) {
  const c = await launch(usual), d = folder({ coins: [String(c.mint)] }); await c.fill(); wait(700); await run(d); await run(d); // registered
  flaky = 1; const b = live(d); await until(() => /This round failed/.test(b.out)); assert.equal(b.code, null);
  flaky = 0.3; wait(340); sent = []; await new Promise((r) => setTimeout(r, 25_000)); assert.equal(b.code, null, "still running"); flaky = 0;
  await until(() => sent.length > 0); assert.match(b.out, /the RPC is busy \(too many requests\)/); assert.doesNotMatch(b.out, /jsonrpc|Server responded/); step(`an RPC that's down, then fails 3 in 10: the bot stays up and carries on (${(b.out.match(/failed|error|busy/gi) || []).length} errors)`);
  writeFileSync(join(d, "gradbot.lock"), JSON.stringify({ pid: 1, host: "x", id: "another copy", n: 1 })); wait(340); sent = []; await b.gone; assert.equal(b.code, 3); assert.equal(sent.length, 0); assert.match(b.out, /another copy was started/); step("another copy takes the folder: this one stops before it sends anything");
}

// the first test on mainnet: a 1 SOL raise on a build that allows it, then the upgrade to 20
if (on("one")) {
  const tiny = { ...usual, startCapSol: 0.35, gradCapSol: 4.7 }; svm.addProgramFromFile(P.grad, `${FIX}/morph_grad_1sol.so`);
  const c = await launch(tiny, true), n = await launch(tiny, true), no = folder({ coins: [], site: "" }), d = folder({ coins: [String(c.mint)] }); await c.fill(); await n.fill(); wait(700);
  writeFileSync(join(no, "gradbot-state.json"), JSON.stringify({ known: true, coins: { [String(n.mint)]: {} } })); await run(no); assert.match(await run(no), /not on Morph's launch terms \(raisedSol\)/);
  await drive(d, () => inLock(d, c), { takers: [c] }); const [l] = locksOf(c); assert.ok(l.sealedFlag && l.permanent); await c.dlmmSwap(true, 0.3 * SOL); step(`1 SOL raise, listed in "coins": locked, ${(stateOf(d).spent / SOL).toFixed(3)} SOL counted`);
  svm.addProgramFromFile(P.grad, `${FIX}/morph_grad.so`); wait(DAY); await drive(d, (out) => /claim its lock's fees/.test(out), { max: 3 });
  const d2 = folder({ coins: [String(n.mint)] }); await run(d2); wait(60); assert.match(await run(d2), /BadTerms/); step("after the upgrade to 20: its fees still come in, and the next 1 SOL raise is refused");
}

// R4-L3: a coin past its 5th day whose lock can't open (nobody traded; then somebody's coins in the way) holds nothing back
if (on("l3")) {
  const late = await launch(usual); await late.fill(); const early = folder({ coins: [String(late.mint)] }); wait(700); await run(early); wait(5.2 * DAY);
  const young = await launch(usual); await young.fill(); wait(700); const d = folder({ coins: [String(late.mint), String(young.mint)] });
  await drive(d, () => [late, young].every((c) => grad(d, c)?.count === 12 && offered(c))); wait(301); await young.dlmmSwap(false, 1_000 * 1e6);
  setCfg(d, { maxSolPerDay: stateOf(d).spent / SOL + 0.18 }); // room for one lock
  await drive(d, () => inLock(d, young), { max: 6 }); assert.equal(locksOf(late).length, 0); assert.ok(!stateOf(d).coins[String(late.mint)].hold); step("a late coin that can't open its lock holds nothing back: the newer one gets its lock");
  setCfg(d, { maxSolPerDay: 5 }); wait(301); await late.dlmmSwap(false, 1_000 * 1e6); const p = pairOf(late).activeId, take = await late.wall(p + 3, 50_000 * 1e6); await late.dlmmSwap(true, 0.002 * SOL);
  const out = await drive(d, (o) => /somebody's liquidity keeps the lock pool/.test(o), { max: 8 }); assert.ok(!stateOf(d).coins[String(late.mint)].hold, out); step("nor when somebody's liquidity is in the way"); await take();
}

// R4-L4: a lost state file. Only the site's coins and the ones in "coins" are taken, and the log says so while the site can't be asked
if (on("lost")) {
  const [ours, older, named, stranger] = [await launch(usual), await launch(usual), await launch(usual), await launch(usual)], all4 = [ours, older, named, stranger].map((c) => String(c.mint)), first = folder({ coins: all4 });
  for (const c of [ours, older, named, stranger]) await c.fill(); wait(700); await run(first); await run(first); assert.ok(all4.every((m, i) => rec(first, [ours, older, named, stranger][i])), "all four are registered");
  const d = folder({ live: false, coins: [String(named.mint)], site: `http://localhost:${srv.address().port}` }, false), has = () => Object.keys(stateOf(d).coins).sort();
  let out = await run(d); assert.match(out, /can't be looked up \(the launchpad is closed\)\. .*named in "coins"/); assert.deepEqual(has(), [String(named.mint)]); assert.ok(!stateOf(d).known, "it asks again");
  const coin = (c, at) => ({ mint: String(c.mint), pool: String(c.vpool), at }), down = (t) => (t ? [502, { error: "x" }] : [200, { coins: [coin(ours, 5e6)], next: 5e6 }]);
  site = () => [200, { ready: true, coins: [] }]; assert.match(await run(d), /older than this bot/); assert.ok(!stateOf(d).known);
  site = down; out = await run(d); assert.match(out, /can't be looked up \(the site answered 502\)/); assert.ok(!stateOf(d).known, "not sure about the others yet"); assert.deepEqual(has(), [ours, named].map((c) => String(c.mint)).sort());
  const asked = []; site = (t) => { asked.push(t); return [200, t < 9e6 ? { coins: [coin(ours, 5e6)], next: 9e6 } : { coins: [coin(older, 9e6)], next: null }]; }; // two pages: the older coins are far past the newest 100
  out = await run(d); assert.doesNotMatch(out, /looked up/); assert.ok(stateOf(d).known); assert.deepEqual(has(), [ours, older, named].map((c) => String(c.mint)).sort(), "a stranger's coin isn't taken"); assert.deepEqual(asked, [5e6 - 600_000, 9e6]); assert.equal(stateOf(d).since, 9e6);
  site = () => [404, { error: "Not found." }]; step("no state file: named coins at once, the site's coins as soon as it answers, never a stranger's");
}

assert.ok(!output.includes("SECRETKEY") && !output.includes(bs58.encode(keeper.secretKey)), "no key or RPC URL in the log"); step("no key or RPC URL in any output: ok");
console.log("PASS"); srv.close(); process.exit(0);
