// Morph Liquidity's private test mode: closed to everyone, except the listed wallets on a page nobody is linked to.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
const owner = Keypair.generate(), W = owner.publicKey.toBase58();
Object.assign(process.env, { MORPH_PAD_OPEN: "0", MORPH_PAD_TEST_WALLETS: ` ${W} ,not an address`, MORPH_PAD_TEST_MIN_RAISE: "1" });
const { chain, configData, configFrom, fn, m, me, mm, mt, pad, PDA, PIC, poolAt, post, PROGRAM, sent, stock } = await import("./morphpad-chain.mjs"), { TEST_KEY: t, TEST_WALLETS } = await import("../netlify/lib/morphtest.mjs");

const terms = { startCapSol: 0.35, gradCapSol: 4.67 }, tiny = { ...mt.TERMS, ...terms }, coins = (q) => fn("morph-coins", new Request(`https://x/api/morph-coins${q}`)), state = (q = "") => fn("morph-launch", new Request(`https://x/api/morph-launch${q}`));
const coin = { publicKey: W, name: "Test", symbol: "TEST", image: PIC }, other = me.publicKey.toBase58();
test("everyone else sees a closed launchpad: without the page's key, or with a wrong one, every answer is what it is today", async () => {
  stock(6001); assert.deepEqual(TEST_WALLETS, [W]); assert.match(t, /^t-[0-9a-f]{24}$/); assert.equal(pad.PAD_OPEN, false);
  for (const k of [undefined, "", "x", W, `${t}0`, null, [t], { t }]) {
    assert.deepEqual(await state(typeof k === "string" ? `?t=${k}` : ""), { status: 200, open: false });
    for (const [b, f] of [[{ publicKey: W, terms, newConfig: other }], [{ mint: other, signed: "AA==" }], [{ mint: other, side: "buy", amount: 1 }, "morph-trade"]]) { const r = await post({ ...b, t: k }, f); assert.deepEqual(r, { status: 404, error: "Not found." }); }
    assert.equal((await coins(`?t=${typeof k === "string" ? k : ""}`)).status, 404);
  }
  assert.equal((await state(`?t=${t}`)).open, true);
});
test("with the key: a listed wallet launches a 1 SOL coin with its lock pool; no other wallet can, at any step", async () => {
  assert.ok(Math.abs(mt.raisedFor(tiny) - 1) < 0.01); assert.ok(!mt.paysLock(tiny), "it earns far too little for a lock by the normal rule");
  const newConfig = Keypair.generate().publicKey.toBase58();
  for (const b of [{ publicKey: other, terms, newConfig }, { ...coin, publicKey: other, config: newConfig }]) assert.equal((await post({ ...b, t })).status, 403);
  const s = await post({ publicKey: W, terms, newConfig, t }); assert.equal(s.status, 200, s.error);
  chain.set(newConfig, configFrom(VersionedTransaction.deserialize(Buffer.from(s.tx, "base64"))));
  const r = await post({ ...coin, config: newConfig, t }); assert.equal(r.status, 200, r.error);
  const tx = VersionedTransaction.deserialize(Buffer.from(r.tx, "base64")); assert.ok(tx.message.staticAccountKeys.some((k) => k.equals(pad.lockPoolOf(r.mint))), "its lock pool is made with it");
  const signed = (k, x = tx) => { const y = VersionedTransaction.deserialize(x.serialize()); try { y.sign([k]); } catch { /* not its signer */ } return Buffer.from(y.serialize()).toString("base64"); };
  assert.equal((await post({ mint: r.mint, signed: signed(me), t })).status, 400, "named but not signed by the listed wallet"); assert.equal(sent.length, 0);
  // a launch prepared for another wallet, however it got there, isn't signed or sent either
  const m2 = stock(6002), lease = JSON.parse(m.get(`lease/${r.mint}`).v), theirs = VersionedTransaction.deserialize(tx.serialize()); theirs.message.staticAccountKeys[0] = me.publicKey; const keys = theirs.message.staticAccountKeys, i = keys.findIndex((k) => String(k) === r.mint); keys[i] = new PublicKey(m2);
  m.set(`lease/${m2}`, { v: JSON.stringify({ ...lease, owner: other, creation: mm.creationOf(theirs, m2) }), e: "z" });
  assert.equal((await post({ mint: m2, signed: signed(me, theirs), t })).status, 403); assert.equal(sent.length, 0);
  const ok = await post({ mint: r.mint, signed: signed(owner), t }); assert.equal(ok.status, 200, ok.error); assert.equal(sent.length, 1);
  // on its page: any wallet with the link may trade it; without the link it isn't there
  poolAt(r.mint, newConfig, { creator: owner.publicKey });
  assert.equal((await coins(`?mint=${r.mint}&t=${t}`)).coin.lock, "missing", "the lock pool's own state, not 'too small'"); assert.equal((await coins(`?t=${t}`)).coins.length, 1); assert.equal((await coins(`?mint=${r.mint}`)).status, 404);
  assert.equal((await post({ mint: r.mint, side: "lockpool", publicKey: other, t }, "morph-trade")).status, 200); assert.equal((await post({ mint: r.mint, side: "claim", publicKey: other, t }, "morph-trade")).status, 403);
  // once Morph Liquidity opens to everyone, its rules leave the test coin out
  assert.equal(await pad.readCoin(await (await import("../netlify/lib/dlmm.mjs")).connection(), [{ mint: r.mint, config: newConfig }], { test: false, minRaise: 20 }), null);
});
test("the smaller raise is for test mode only, and nothing else gets looser", async () => {
  assert.ok(mt.cleanTerms(terms).errors.startCapSol); assert.deepEqual(mt.cleanTerms(terms, 1).errors, {});
  const c = pad.readAcc({ owner: new PublicKey(pad.DBC), data: configData(pad.curveConfig(tiny), PDA).data }, "poolConfig", null); assert.equal(mt.checkConfig(c, PDA), "raisedSol"); assert.equal(mt.checkConfig(c, PDA, 1), "");
  for (const x of [{ startCapSol: 0.3, gradCapSol: 2 }, { ...terms, feeBps: 600 }, { startCapSol: 0.35, gradCapSol: 8 }, { startCapSol: 0.01, gradCapSol: 0.1 }]) assert.equal((await post({ publicKey: W, terms: x, newConfig: other, t })).status, 400, JSON.stringify(x));
  const run = (env) => execFileSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(new URL("../netlify/lib/morphtest.mjs", import.meta.url).href)}); console.log(JSON.stringify([m.TEST_KEY !== "", m.TEST_MIN_RAISE]))`], { env: { ...process.env, ...env } }).toString().trim();
  for (const v of ["", "0", "-1", "25", "abc", "1e9"]) assert.equal(run({ MORPH_PAD_TEST_MIN_RAISE: v }), "[true,20]", v); assert.equal(run({ MORPH_PAD_TEST_WALLETS: "" }), "[false,1]"); assert.equal(run({ MORPH_PAD_TEST_WALLETS: "junk, x" }), "[false,1]");
});
const own = (b) => post({ publicKey: W, t, ...b }, "morph-owner"), LOADER = "BPFLoaderUpgradeab1e11111111111111111111111", u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const code = Buffer.from("the new version of the program"), hash = createHash("sha256").update(code).digest("hex"), buf = Keypair.generate().publicKey.toBase58(), [data] = PublicKey.findProgramAddressSync([new PublicKey(PROGRAM).toBuffer()], new PublicKey(LOADER));
const buffer = (who, body = code) => ({ owner: LOADER, lamports: 3_200_000_000, data: Buffer.concat([u32(1), Buffer.from([1]), new PublicKey(who).toBuffer(), body]) }), program = (who, room = 500) => ({ owner: LOADER, data: Buffer.concat([u32(3), Buffer.alloc(8), Buffer.from([1]), new PublicKey(who).toBuffer(), Buffer.alloc(room)]) });
test("the owner's two steps: only on the private page, only for a listed wallet", async () => {
  chain.set(buf, buffer(W)); chain.set(String(data), program(W)); process.env.MORPH_GRAD_UPGRADE_SHA256 = hash;
  for (const b of [{ action: "table" }, { action: "buffer", buffer: buf }, { action: "upgrade", buffer: buf }]) {
    for (const k of [undefined, "", "x", `${t}0`]) assert.deepEqual(await own({ ...b, t: k }), { status: 404, error: "Not found." });
    const r = await own({ ...b, publicKey: other }); assert.equal(r.status, 403); assert.ok(!r.tx);
  }
  assert.equal((await fn("morph-owner", new Request(`https://x/api/morph-owner?t=${t}`))).status, 404); assert.equal((await own({ action: "x" })).status, 400);
});
test("lookup table: one transaction that makes, fills and freezes it, paid and signed by the owner alone", async () => {
  const r = await own({ action: "table" }); assert.equal(r.status, 200, r.error);
  const x = Transaction.from(Buffer.from(r.tx, "base64")); assert.ok(Buffer.from(r.tx, "base64").length <= 1232); assert.deepEqual(x.signatures.map((s) => String(s.publicKey)), [W]); assert.equal(String(x.feePayer), W);
  assert.deepEqual(x.instructions.map((i) => [String(i.programId), i.data.readUInt32LE(0)]), [0, 2, 1].map((n) => ["AddressLookupTab1e1111111111111111111111111", n])); assert.ok(x.instructions.every((i) => String(i.keys[0].pubkey) === r.table));
  const n = x.instructions[1].data.readUInt32LE(4), has = [...Array(n)].map((_, i) => new PublicKey(x.instructions[1].data.subarray(12 + 32 * i, 44 + 32 * i)).toBase58()); assert.ok(n >= 12 && !has.includes(W)); assert.ok(r.costSol > 0.003 && r.costSol < 0.006);
  // read back from chain: only a frozen table with exactly these addresses checks out
  const put = (list, authority) => chain.set(r.table, { owner: "AddressLookupTab1e1111111111111111111111111", data: Buffer.concat([u32(1), Buffer.alloc(8, 255), Buffer.alloc(9), Buffer.from([authority ? 1 : 0]), authority ? new PublicKey(authority).toBuffer() : Buffer.alloc(32), Buffer.alloc(2), ...list.map((k) => new PublicKey(k).toBuffer())]) });
  const read = () => own({ action: "readtable", table: r.table }); assert.deepEqual([(await read()).found, (await read()).ok], [false, false]);
  put(has); const good = await read(); assert.ok(good.ok && good.frozen); assert.deepEqual(good.addresses, has);
  put(has, W); const open = await read(); assert.ok(!open.ok && !open.frozen); put(has.slice(1)); const short = await read(); assert.ok(!short.ok); assert.deepEqual(short.missing, [has[0]]);
  put([...has, other]); const more = await read(); assert.ok(!more.ok); assert.deepEqual(more.extra, [other]);
  assert.equal((await own({ action: "readtable", table: r.table, publicKey: other })).status, 403); assert.equal((await own({ action: "readtable", table: r.table, t: "x" })).status, 404);
});
test("upgrade: shows what the buffer holds, and is built only when the hash, the buffer and the program are all right", async () => {
  const ok = await own({ action: "buffer", buffer: buf }); assert.deepEqual([ok.size, ok.authority, ok.sha256, ok.expected, ok.refundSol, ok.why, ok.program], [code.length, W, hash, hash, 3.2, "", PROGRAM]);
  const r = await own({ action: "upgrade", buffer: buf }); assert.equal(r.status, 200, r.error);
  const x = Transaction.from(Buffer.from(r.tx, "base64")); assert.equal(x.instructions.length, 1); const [i] = x.instructions;
  assert.equal(String(i.programId), LOADER); assert.equal(i.data.toString("hex"), "03000000"); assert.deepEqual([0, 1, 2, 3, 6].map((k) => String(i.keys[k].pubkey)), [String(data), PROGRAM, buf, W, W], "this program, this buffer, the buffer's SOL back to the owner"); assert.deepEqual(x.signatures.map((s) => String(s.publicKey)), [W]);
  const no = async (what, words) => { const u = await own({ action: "upgrade", buffer: buf }); assert.equal(u.status, 409, what); assert.ok(!u.tx); assert.match(u.error, words, what); };
  for (const v of ["", "abc", "0".repeat(64)]) { process.env.MORPH_GRAD_UPGRADE_SHA256 = v; await no(`expected ${v}`, v.length === 64 ? /sha256 is different/ : /isn't set/); assert.ok((await own({ action: "buffer", buffer: buf })).why); }
  process.env.MORPH_GRAD_UPGRADE_SHA256 = ` ${hash.toUpperCase()}\n`; assert.equal((await own({ action: "upgrade", buffer: buf })).status, 200);
  chain.set(buf, buffer(W, Buffer.concat([code, Buffer.alloc(1)]))); await no("one byte more", /sha256 is different/);
  chain.set(buf, buffer(other)); await no("someone else's buffer", /doesn't belong to your wallet/);
  chain.set(buf, buffer(W)); chain.set(String(data), program(other)); await no("someone else's program", /can't upgrade this program/);
  chain.set(String(data), program(W, 10)); await no("no room", /bigger than the room/); chain.set(String(data), program(W));
  chain.set(buf, { ...buffer(W), owner: "11111111111111111111111111111111" }); assert.equal((await own({ action: "buffer", buffer: buf })).status, 404); chain.set(buf, buffer(W));
  assert.equal((await own({ action: "buffer" })).status, 400); process.env.MORPH_GRAD_UPGRADE_BUFFER = buf; assert.equal((await own({ action: "buffer" })).buffer, buf); assert.equal((await own({ action: "upgrade", buffer: String(data) })).status, 404, "a typed address is used, not the set one");
});
test("the build: the public site is byte for byte the closed one; the two test pages exist only under their own name, unlisted", () => {
  const root = new URL("..", import.meta.url).pathname, dir = mkdtempSync(join(tmpdir(), "padbuild-")); after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of ["site", "netlify", "keeper-src", "keeper-evm", "guardian-src", "bond", "results", "src", "package.json", "tsconfig.json"]) try { cpSync(join(root, f), join(dir, f), { recursive: true, filter: (p) => !/\/(dist|dist-functions|target)(\/|$)/.test(p) }); } catch { /* not every folder is there in every checkout */ }
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  const terms = join(dir, "netlify/lib/morphterms.mjs"), source = readFileSync(terms, "utf8"); writeFileSync(terms, source.replace(/GRAD_PDA = "[^"]*"/, 'GRAD_PDA = "x"').replace(/GRAD_PROGRAM = "[^"]*"/, 'GRAD_PROGRAM = "x"'));
  // (only the pages: the functions are bundled after them, and take long)
  const build = join(dir, "site/build.ts"); writeFileSync(build, readFileSync(build, "utf8").split("const fnOut =")[0]);
  const make = (env) => { const out = execFileSync(process.execPath, [join(root, "node_modules/tsx/dist/cli.mjs"), "site/build.ts"], { cwd: dir, env: { ...process.env, ...env } }).toString(), d = join(dir, "site/dist"); return { out, files: new Map(readdirSync(d).filter((f) => /\.(html|js|css)$/.test(f) && f !== "sw.js").map((f) => [f, readFileSync(join(d, f), "utf8")])) }; };
  const test = make({}), closed = make({ MORPH_PAD_TEST_WALLETS: "" });
  assert.deepEqual([...test.files.keys()].filter((f) => !closed.files.has(f)).sort(), [`${t}-coin.html`, `${t}-coin.js`, `${t}-eats.html`, `${t}-eats.js`, `${t}-owner.js`, `${t}.html`, `${t}.js`]);
  for (const [f, v] of closed.files) { assert.equal(test.files.get(f), v, f); assert.ok(!v.includes(t) && !/^(pad|eats)\./.test(f) && !/\/eats\b|MORPH Eats/.test(v), f); }
  assert.ok(!test.out.includes(t), "its name isn't in the build log"); assert.ok(!/v-morph|Customize launch/.test(closed.files.get("launch.html")));
  // the private pages never hand their own address to a wallet's site; the public ones still offer to open there
  for (const f of [`${t}.js`, `${t}-coin.js`, `${t}-owner.js`, `${t}-eats.js`]) assert.ok(!/phantom\.app\/ul|solflare\.com\/ul/.test(test.files.get(f)), f);
  assert.match(closed.files.get("app.js"), /phantom\.app\/ul\/browse/); assert.match(closed.files.get("launch.js"), /solflare\.com\/ul/);
  // web3.js: our own copy of the published file, on every page that uses it, ahead of the page's script; nothing from another site
  const lib = readFileSync(join(root, "node_modules/@solana/web3.js/lib/index.iife.min.js"), "utf8"); assert.equal(test.files.get("web3.js"), lib);
  const users = [...test.files].filter(([f, v]) => f.endsWith(".js") && f !== "web3.js" && v.includes("solanaWeb3")).map(([f]) => f); assert.ok(users.length >= 10);
  for (const [f, v] of test.files) {
    assert.ok(!/unpkg|jsdelivr|cdnjs/.test(v), f); if (!f.endsWith(".html")) continue;
    const tags = [...v.matchAll(/<script\b[^>]*\ssrc="([^"]+)"/g)].map((x) => x[1]); assert.ok(tags.every((x) => /^\/[^/]/.test(x)), `${f}: ${tags}`);
    const page = tags.findIndex((x) => users.includes(x.slice(1).split("?")[0]) && !/^\/(atlas|discover|coins)\.js/.test(x)); if (page >= 0) assert.match(tags.slice(0, page).join(" "), /\/web3\.js\?v=[0-9a-f]{10}/, f);
  }
  // open: a page and a menu entry for everyone, without the owner's button
  const open = make({ MORPH_EATS_OPEN: "1", MORPH_PAD_TEST_WALLETS: "" }).files; assert.ok(open.has("eats.html") && /"\/eats"/.test(open.get("menu.js"))); assert.ok(!/Feed MORPH/.test(open.get("eats.js")) && ![...open.keys()].some((f) => f.startsWith("t-")));
  writeFileSync(build, readFileSync(build, "utf8").replace('WEB3_SHA384 = "D', 'WEB3_SHA384 = "E')); assert.throws(() => make({}), /isn't the file this site was checked with/, "any other file stops the build");
  for (const f of [`${t}.html`, `${t}-coin.html`]) { const h = test.files.get(f); assert.match(h, /name="robots" content="noindex"/); assert.ok(!/href="\/(pad|launch)"/.test(h), "its links stay inside"); }
  assert.match(test.files.get(`${t}.html`), /v-morph/); assert.match(test.files.get(`${t}-owner.js`), /Feed MORPH/); assert.match(test.files.get(`${t}-eats.js`), /Feed MORPH/); assert.match(test.files.get(`${t}-eats.html`), /name="robots" content="noindex"/); assert.ok(test.files.get(`${t}.html`).includes(`/${t}-owner.js`)); for (const v of closed.files.values()) assert.ok(!/morph-owner|Upgrade the graduation/.test(v)); assert.ok(test.files.get(`${t}.js`).includes(t) && test.files.get(`${t}-coin.js`).includes(t));
});
test("a slow confirmation is told apart from a failure, and keeps its signature", async () => {
  const { waitConfirmed } = await import("../site/wallet-core.mjs"), real = globalThis.fetch, sig = "5".repeat(88); after(() => { globalThis.fetch = real; });
  globalThis.fetch = async () => new Response(JSON.stringify({ state: "pending" })); await assert.rejects(waitConfirmed(sig, 1), (e) => e.pending === true && e.sig === sig);
  globalThis.fetch = async () => new Response(JSON.stringify({ state: "failed", err: "x" })); await assert.rejects(waitConfirmed(sig, 50), (e) => !e.pending); globalThis.fetch = real;
});
test("wording: set up for a lock, not promised one; what happens otherwise is said once", () => {
  for (const x of [mt.GRAD_LINE, mt.lockLine("ready")]) { assert.match(x, /set up to go into a Morph Evolving Lock/); assert.match(x, /Someone can block that lock by keeping their own liquidity in the way, and it waits while the price is over 2\.5 times the graduation price\. If it isn't made, after 7 days anyone can lock all of the liquidity for good in Meteora's pool instead\. Once it's locked, either way, nobody can withdraw it\./); assert.ok(!/goes into a Morph Evolving Lock/.test(x)); }
  assert.ok(!mt.facts("").some((x) => /7 days|2\.5/.test(x)), "not repeated in the notes");
  const launch = readFileSync(new URL("../site/launch.ts", import.meta.url), "utf8"); assert.equal(launch.split("GRAD_LINE").length - 1, 2, "imported, and shown once");
});
