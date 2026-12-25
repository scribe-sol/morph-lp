// Morph Liquidity (our launchpad): the terms, the stock of "morph" addresses, and what a coin's key may sign.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction } from "@solana/web3.js";
import { registerHooks } from "node:module";
import { readFileSync as readFile } from "node:fs";
// this file tests the launchpad before there is a program: the real address is blanked
registerHooks({ load: (u, c, next) => { const r = next(u, c); return u.endsWith("/morphterms.mjs") ? { ...r, source: String(r.source).replace(/GRAD_PROGRAM = "[^"]*"/, 'GRAD_PROGRAM = ""').replace(/GRAD_PDA = "[^"]*"/, 'GRAD_PDA = ""') } : r; } });
const kp = generateKeyPairSync("ed25519");
process.env.MORPH_STOCK_KEY = kp.publicKey.export({ type: "spki", format: "der" }).subarray(12).toString("hex");
const pad = await import("../netlify/lib/morphpad.mjs"), mt = await import("../netlify/lib/morphterms.mjs"), mm = await import("../netlify/lib/morphmints.mjs"), { decodeMeta } = await import("../netlify/lib/morphmeta.mjs");

/** Netlify Blobs, in memory, with its conditional writes. */
function fakeStore() {
  const m = new Map(); let n = 0;
  return { m, async get(k, o) { const x = m.get(k); return x ? (o?.type === "json" ? JSON.parse(x.v) : x.v) : null; }, async getWithMetadata(k) { const x = m.get(k); return x ? { data: JSON.parse(x.v), etag: x.e } : null; },
    async setJSON(k, v, o = {}) { const x = m.get(k); if ((o.onlyIfNew && x) || (o.onlyIfMatch && x?.e !== o.onlyIfMatch)) return { modified: false }; m.set(k, { v: JSON.stringify(v), e: `e${++n}` }); return { modified: true }; },
    async delete(k) { m.delete(k); }, async list({ prefix }) { return { blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; } };
}
const no = async () => false, scalar = (i) => i.toString(16).padStart(64, "0");
const WALLET = Keypair.generate().publicKey, PDA = PublicKey.findProgramAddressSync([Buffer.from("test")], new PublicKey(pad.DBC))[0];
const A = mm.addressOf(scalar(12345)).toBase58(), B = mm.addressOf(scalar(67890)).toBase58(), T = 1_800_000_000_000;
const stocked = async () => { const st = fakeStore(); await st.setJSON(`free/${A}`, { scalar: scalar(12345) }); await st.setJSON(`free/${B}`, { scalar: scalar(67890) }); return st; };

test("terms: opens at 30 SOL, about 86 SOL to graduate, fee falls 20% to 1%, 90/10 at graduation, nobody can mint more", () => {
  const c = pad.curveConfig();
  assert.ok(Math.abs(c.migrationQuoteThreshold.toNumber() / 1e9 - 86) < 0.5);
  assert.ok(Math.abs(pad.priceOf(c.sqrtStartPrice) * mt.SUPPLY - 30) < 0.01);
  assert.equal(c.creatorTradingFeePercentage, 50);
  assert.deepEqual([c.partnerLiquidityPercentage, c.partnerPermanentLockedLiquidityPercentage, c.creatorLiquidityPercentage, c.creatorPermanentLockedLiquidityPercentage], [90, 10, 0, 0]);
  assert.equal(c.tokenUpdateAuthority, 1);
  const f = c.poolFees.baseFee, end = f.cliffFeeNumerator.toNumber() - f.firstFactor * Number(f.thirdFactor);
  assert.equal(f.cliffFeeNumerator.toNumber(), 200_000_000); assert.ok(Math.abs(end - 10_000_000) < 100, "1% at the end"); assert.equal(f.firstFactor * Number(f.secondFactor), 60);
  const cl = pad.client(new Connection("http://localhost:1")), buy = (first) => Number(cl.pool.getQuoteFromInputAmount({ config: c, swapBaseForQuote: false, amountIn: new pad.BN(1e9), currentPoint: new pad.BN(1), eligibleForFirstSwapWithMinFee: first }).outputAmount.toString());
  assert.ok(Math.abs(buy(true) / buy(false) - 0.99 / 0.8) < 0.02, "the creator's own first buy pays 1%, a sniper in the first second 20%");
});
test("stock: only batches signed by the owner's key, only real addresses", async () => {
  const st = fakeStore(), mk = (mints, at = T) => ({ mints, at, sig: edSign(null, Buffer.from(`${at}.${JSON.stringify(mints)}`), kp.privateKey).toString("base64") });
  await assert.rejects(mm.addMints({ ...mk([{ address: A, scalar: scalar(1) }]), sig: Buffer.alloc(64).toString("base64") }, T, st), /not allowed/);
  await assert.rejects(mm.addMints(mk([{ address: A, scalar: scalar(12345) }], T - 6 * 60_000), T, st), /not allowed/);
  await assert.rejects(mm.addMints(mk([{ address: A, scalar: scalar(12345) }]), T, st), /doesn't check out/); // doesn't end in morph
  assert.equal(st.m.size, 0);
});
test("lease: one per wallet, never shared, let go after 5 minutes, launched ones never handed out again", async () => {
  const st = await stocked(), o = { exists: no, st };
  const a = await mm.lease({ ...o, owner: "w1", now: T });
  assert.equal(await mm.lease({ ...o, owner: "w1", now: T + 1000 }), a);
  const b = await mm.lease({ ...o, owner: "w2", now: T });
  assert.notEqual(a, b);
  await assert.rejects(mm.lease({ ...o, owner: "w3", now: T }), /No address ending in morph/);
  assert.ok([a, b].includes(await mm.lease({ ...o, owner: "w3", now: T + mm.LEASE_MS + 2000 })));
  const st2 = await stocked(), gone = await mm.lease({ exists: no, st: st2, owner: "w1", now: T });
  const next = await mm.lease({ exists: async (x) => x === gone, st: st2, owner: "w1", now: T + 1000 });
  assert.notEqual(next, gone); assert.ok(st2.m.has(`used/${gone}`) && !st2.m.has(`free/${gone}`));
});
test("two launches at the same moment never get the same address", async () => {
  const st = await stocked(), r = await Promise.all(["w1", "w2"].map((owner) => mm.lease({ owner, exists: no, now: T, st })));
  assert.equal(new Set(r).size, 2);
});
test("a coin's key signs only the launch that was prepared", async () => {
  const st = await stocked(), me = Keypair.generate(), mint = new PublicKey(A), now = Date.now();
  await st.setJSON(`lease/${A}`, { owner: me.publicKey.toBase58(), until: now + 60_000 });
  const ix = (data) => ({ programId: new PublicKey(pad.DBC), keys: [{ pubkey: me.publicKey, isSigner: true, isWritable: true }, { pubkey: mint, isSigner: true, isWritable: true }], data: Buffer.from(data) });
  const make = (ixs, signer = me) => { const t = new Transaction({ feePayer: me.publicKey, recentBlockhash: "11111111111111111111111111111111" }).add(...ixs); if (signer) t.partialSign(signer); return Buffer.from(t.serialize({ requireAllSignatures: false, verifySignatures: false })); };
  const good = make([ix("launch")]);
  await mm.bindLease(A, me.publicKey.toBase58(), mm.creationOf(VersionedTransaction.deserialize(good), A), st, now);
  const out = VersionedTransaction.deserialize((await mm.signLaunch({ mint: A, raw: good, st, now })).raw);
  Transaction.from(out.serialize()).verifySignatures() || assert.fail("signature");
  await assert.rejects(mm.signLaunch({ mint: A, raw: make([ix("other")]), st, now }), /isn't the launch/);
  await assert.rejects(mm.signLaunch({ mint: A, raw: make([ix("launch")], null), st, now }), /signature is missing/);
  await assert.rejects(mm.signLaunch({ mint: A, raw: make([ix("launch"), ix("extra")]), st, now }), /isn't the launch/);
  // a curve-program step that doesn't name the coin (another config, say) isn't slipped in beside it
  await assert.rejects(mm.signLaunch({ mint: A, raw: make([{ ...ix("config"), keys: [ix("").keys[0]] }, ix("launch")]), st, now }), /isn't the launch/);
  await assert.rejects(mm.signLaunch({ mint: A, raw: make([ix("launch"), SystemProgram.assign({ accountPubkey: mint, programId: me.publicKey })]), st, now }), /isn't the launch/);
  await assert.rejects(mm.signLaunch({ mint: A, raw: good, st, now: now + mm.LEASE_MS + 1 }), /took too long/);
  await assert.rejects(mm.bindLease(A, "someone else", "x", st, now), /taken/);
});
test("coin details: only pictures this site stores are shown", () => {
  const s = (t, n) => { const b = Buffer.alloc(4 + n); b.writeUInt32LE(n); b.write(t, 4); return b; };
  const id = Keypair.generate().publicKey.toBase58(), meta = (u) => decodeMeta(Buffer.concat([Buffer.alloc(65), s("Coin", 32), s("C", 10), s(u, 200)]));
  assert.deepEqual(meta(`https://morph-lp.netlify.app/api/meta/${id}`), { name: "Coin", symbol: "C", meta: `/api/meta/${id}`, image: `/api/meta/${id}/image` });
  assert.equal(meta("https://evil.example/x").image, null);
});
test("links: websites, X and Telegram come out as plain web links; anything else is refused", async () => {
  const { cleanLinks } = await import("../netlify/lib/links.mjs");
  assert.deepEqual(cleanLinks({ website: "coin.xyz/a", twitter: "@morphliquidity", telegram: "t.me/morph" }), { website: "https://coin.xyz/a", twitter: "https://x.com/morphliquidity", telegram: "https://t.me/morph", bad: [] });
  assert.deepEqual(cleanLinks({ website: "", twitter: undefined }).bad, []);
  for (const website of ["javascript:alert(1)", "data:text/html,x", "https://user:pw@bank.com", "http://localhost", "not a link", "//"]) assert.deepEqual(cleanLinks({ website }).bad, ["website"], website);
  assert.deepEqual(cleanLinks({ twitter: "https://x.com.evil.io/a", telegram: "https://evil.io/t.me" }).bad, ["twitter", "telegram"]);
  assert.equal(cleanLinks({ twitter: "https://twitter.com/a/status/1" }).twitter, "https://twitter.com/a/status/1");
});

test("stock: SOL sent to a coin's address doesn't use it up", () => {
  assert.equal(mm.madeAt(null), false);
  assert.equal(mm.madeAt({ owner: SystemProgram.programId, lamports: 1 }), false);
  assert.equal(mm.madeAt({ owner: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), lamports: 1 }), true);
});
test("stock: one connection can't take it all, with many wallets at once or a whole IPv6 network", async () => {
  const many = async () => { const st = fakeStore(); for (let i = 0; i < 12; i++) await st.setJSON(`free/${String.fromCharCode(97 + i)}`, { scalar: "x" }); return st; };
  for (const ip of [() => "1.2.3.4", (i) => `2001:db8:1:2::${i + 1}`]) {
    const st = await many(), r = await Promise.allSettled([...Array(10)].map((_, i) => mm.lease({ owner: `w${i}`, ip: ip(i), exists: no, now: T, st })));
    assert.ok(r.filter((x) => x.status === "fulfilled").length <= mm.PER_IP);
    assert.ok([...st.m.keys()].filter((k) => k.startsWith("lease/")).length <= mm.PER_IP);
    assert.ok(await mm.lease({ owner: "other", ip: "2001:db8:1:3::1", exists: no, now: T, st }), "others still can");
  }
});
test("lease: naming someone else's wallet doesn't touch their launch; a launch that fails gives its address back", async () => {
  const st = await stocked(), a = await mm.lease({ owner: "w1", ip: "1.1.1.1", exists: no, now: T, st });
  await mm.bindLease(a, "w1", "their launch", st, T);
  assert.notEqual(await mm.lease({ owner: "w1", ip: "2.2.2.2", exists: no, now: T, st }), a);
  assert.equal((await st.get(`lease/${a}`, { type: "json" })).creation, "their launch");
  await mm.dropLease(a, "w1", st); assert.ok(st.m.has(`lease/${a}`), "a prepared launch stays");
  const st2 = await stocked(), b = await mm.lease({ owner: "w1", ip: "1.1.1.1", exists: no, now: T, st: st2 });
  await mm.dropLease(b, "w2", st2); assert.ok(st2.m.has(`lease/${b}`), "only its own wallet's");
  await mm.dropLease(b, "w1", st2); assert.ok(!st2.m.has(`lease/${b}`) && st2.m.has(`free/${b}`));
});
test("trades: the fee shown is the whole fee, and the transaction never takes less than the buyer was shown", async () => {
  const c = pad.curveConfig(), conn = { getAccountInfo: async () => { const data = Buffer.alloc(40); data.writeBigInt64LE(1_000n, 32); return { data }; } }, zero = new pad.BN(0);
  const coin = (up = 1) => ({ pool: PDA.toBase58(), cfg: { ...c, poolFees: { ...c.poolFees, dynamicFee: { initialized: 0 } }, quoteMint: pad.SOL_MINT, migrationSqrtPrice: c.curve[0].sqrtPrice }, cl: { pool: { swapQuote2: (x) => pad.client(new Connection("http://localhost:1")).pool.swapQuote2(x), swap2: async (x) => x } },
    v: { poolState: { sqrtPrice: c.sqrtStartPrice.muln(1000 * up).divn(1000), activationPoint: zero, baseReserve: new pad.BN("1000000000000000"), quoteReserve: zero, volatilityTracker: { volatilityAccumulator: zero } } } });
  const t = { side: "buy", amount: 1, slippageBps: 300 }, q = await pad.quoteTrade(conn, coin(), t);
  assert.ok(Math.abs(q.feeSol - 0.01) < 1e-6, `1% of 1 SOL, got ${q.feeSol}`);
  assert.ok(Math.abs(q.minOut / q.out - 0.97) < 1e-6);
  const same = await pad.buildTrade(conn, coin(), { ...t, seenMin: q.minOut });
  assert.equal(same.tx.minimumAmountOut.toString(), q.min.toString());
  const up = await pad.buildTrade(conn, coin(1.01), { ...t, seenMin: q.minOut }); // price up ~2%: inside the 3% shown
  assert.equal(up.tx.minimumAmountOut.toString(), q.min.toString(), "still the shown minimum, not 3% below the new price");
  await assert.rejects(pad.buildTrade(conn, coin(1.03), { ...t, seenMin: q.minOut }), /price moved/);
});
test("stock uploader: sends a batch the site accepts, and never prints a key", async () => {
  const { createServer } = await import("node:http"), { spawn } = await import("node:child_process"), fs = await import("node:fs"), { join } = await import("node:path"), { tmpdir } = await import("node:os");
  const root = fs.mkdtempSync(join(tmpdir(), "stock-")), dir = join(root, "mints"), secret = "ab".repeat(32), addr = "x".repeat(38) + "morph"; fs.mkdirSync(dir);
  fs.writeFileSync(join(dir, `${addr}.json`), JSON.stringify({ address: addr, scalar: secret, used: false }));
  fs.writeFileSync(join(dir, "bad.json"), JSON.stringify({ address: addr, scalar: secret }));
  let got = null, status = 200;
  const srv = createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)).on("end", () => { got = JSON.parse(b); r.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(status === 200 ? { added: 1 } : { error: `bad ${b}` })); }); });
  await new Promise((ok) => srv.listen(0, ok));
  const run = (site = `http://localhost:${srv.address().port}`) => new Promise((ok) => { let out = ""; const p = spawn(process.execPath, ["scripts/stock-upload.mjs", dir, site]); p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.on("close", (code) => ok({ out, code })); });
  const first = await run(); assert.equal(got, null, "nothing goes out before there's a stock key on the site");
  const pub = first.out.match(/half\): ([0-9a-f]{64})/)[1], ok = await run();
  const { verify, createPublicKey } = await import("node:crypto");
  const k = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pub, "hex")]), format: "der", type: "spki" });
  assert.ok(verify(null, Buffer.from(`${got.at}.${JSON.stringify(got.mints)}`), k, Buffer.from(got.sig, "base64")), "the format addMints checks");
  assert.deepEqual(got.mints, [{ address: addr, scalar: secret }]); assert.match(ok.out, /1 sent, 1 new/);
  status = 403; const no2 = await run(); assert.equal(no2.code, 1);
  const plain = await run("http://example.com"); assert.match(plain.out, /Only an https site/);
  srv.close();
  const pemBody = fs.readFileSync(join(root, "stock-key.pem"), "utf8").split("\n")[1];
  for (const r of [first, ok, no2, plain]) assert.ok(!r.out.includes(secret) && !r.out.includes(pemBody));
  fs.rmSync(root, { recursive: true });
});

test("the site uses the program that was deployed, with its own address", () => {
  const src = readFile("netlify/lib/morphterms.mjs", "utf8"), live = JSON.parse(readFile("bond/grad-mainnet.json", "utf8")), of = (k) => src.match(new RegExp(`${k} = "([^"]*)"`))[1];
  assert.equal(of("GRAD_PROGRAM"), live.programId); assert.equal(of("GRAD_PDA"), live.authorityPda);
  assert.equal(PublicKey.findProgramAddressSync([Buffer.from("authority")], new PublicKey(live.programId))[0].toBase58(), live.authorityPda);
});
test("closed: with no program address nothing opens, whatever the switch says, and the site doesn't mention it", async () => {
  assert.equal(mt.GRAD_PDA, ""); assert.equal(mt.GRAD_PROGRAM, ""); assert.equal(mt.PAD_READY, false); assert.equal(pad.PAD_OPEN, false);
  const o = { owner: WALLET, config: Keypair.generate().publicKey };
  await assert.rejects(pad.buildConfig(null, o), /isn't on chain yet/);
  await assert.rejects(pad.buildConfig(null, { ...o, claimer: WALLET.toBase58() }), /not to a wallet/);
  for (const [f, m, body] of [["morph-launch", "POST", { publicKey: String(WALLET), terms: {} }], ["morph-trade", "POST", { mint: String(WALLET), side: "buy", amount: 1 }], ["morph-coins", "GET"]]) {
    const { default: fn } = await import(`../netlify/functions/${f}.mjs`);
    assert.equal((await fn(new Request("https://x/api", { method: m, body: body && JSON.stringify(body) }))).status, 404, f);
  }
  const { readFileSync } = await import("node:fs"), html = readFileSync("site/launch.html", "utf8"), closed = html.replace(/<!--pad-->[\s\S]*?<!--\/pad-->/g, "");
  assert.ok(html.split("<!--pad-->").length === html.split("<!--/pad-->").length && !/Morph Liquidity|launchpad<|\/pad|v-morph/.test(closed));
  assert.match(closed, /id="v-pump" checked/);
  assert.match(readFileSync("site/menu.ts", "utf8"), /__PAD_OPEN__ \? \[\["\/pad"/);
});
test("a creator's numbers: defaults, clear errors, nothing odd gets through", () => {
  assert.deepEqual(mt.cleanTerms(undefined), { terms: { ...mt.TERMS }, errors: {} });
  assert.ok(Math.abs(mt.raisedFor(mt.TERMS) - 85.994) < 0.001);
  assert.ok(Math.abs(mt.curveIncome(mt.TERMS) - 0.4 * 0.01 * 85.994) < 1e-5);
  const bad = (b, k) => assert.ok(mt.cleanTerms(b).errors[k], JSON.stringify(b));
  for (const v of ["30", null, NaN, Infinity, -1, 0, 1e300, 1e-9, [], {}, true]) for (const k of Object.keys(mt.TERMS)) bad({ [k]: v }, k);
  bad([1], "startCapSol"); bad("x", "startCapSol");
  bad({ startCapSol: 30, gradCapSol: 45 }, "gradCapSol"); bad({ startCapSol: 30, gradCapSol: 601 }, "gradCapSol"); bad({ startCapSol: 1000, gradCapSol: 20000 }, "gradCapSol"); bad({ startCapSol: 10, gradCapSol: 40 }, "gradCapSol");
  bad({ feeBps: 501 }, "feeBps"); bad({ feeBps: 49 }, "feeBps"); bad({ feeBps: 300, openFeeBps: 200 }, "openFeeBps"); bad({ openFeeBps: 5001 }, "openFeeBps"); bad({ openSec: 9 }, "openSec"); bad({ openSec: 601 }, "openSec");
  assert.deepEqual(mt.cleanTerms({ feeBps: 200, openFeeBps: 200, claimer: "me", creatorPct: 100, evoPct: 0 }), { terms: { ...mt.TERMS, feeBps: 200, openFeeBps: 200, openSec: 0 }, errors: {} }, "fixed parts can't be asked for");
});
test("fee now: falls every second from the opening fee, never below the normal one", () => {
  const t = mt.TERMS, at = 1_000_000;
  assert.equal(mt.feeNow(t, at, at), 2000); assert.equal(mt.feeNow(t, at, at + 30_000), 1050); assert.equal(mt.feeNow(t, at, at + 9e9), 100); assert.equal(mt.feeNow(t, at, at - 5000), 2000);
});
test("first buy: never the whole curve, never an odd number", () => {
  for (const v of [NaN, -1, 51, Infinity]) assert.match(pad.checkFirstBuy(v, 86), /up to 50 SOL/);
  assert.match(pad.checkFirstBuy(25, 25), /less than the 25 SOL/); assert.equal(pad.checkFirstBuy(24, 25), ""); assert.equal(pad.checkFirstBuy(0, 25), "");
});
