// Graduation bot (keeper-src/gradbot.mjs): its checks, its daily limit and its own wallet. The whole way through a graduation,
// against the real programs, is test/gradbot-e2e.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import BN from "bn.js";
import { apart, credit, decodeGrad, hideRpc, notNow, ownKey, plain, readCfg, rightBin, room, spend } from "../keeper-src/gradbot.mjs";

const Q = 2 ** 64, price = 1.04 ** -199.5 * Q, now = 1_000_000;
const pair = (activeId = -200, ref = activeId, last = 1) => ({ activeId, binStep: 400, vParameters: { indexReference: ref, lastUpdateTimestamp: new BN(last) } });
const grad = (more = {}) => ({ count: 12, lastAt: now - 100, start: price, prices: Array(12).fill(price), ...more });

test("opens a lock only when the program would, and says why not", () => {
  const why = (g = {}, p = pair(), at = price) => notNow({ grad: grad(g), now, price: at, pair: p });
  assert.equal(why(), "");
  assert.match(why({ count: 11 }), /11 of 12/); assert.match(why({ lastAt: now - 901 }), /0 of 12/);
  assert.match(why({ prices: [price * 2.1, ...Array(11).fill(price)] }), /moving/); assert.match(why({}, pair(), price * 1.06), /moving/);
  assert.match(why({ start: price / 2.6 }), /2.5x/); assert.equal(why({ start: price / 2.4 }), "");
  assert.match(why({}, pair(-203)), /needs a trade/); assert.match(why({}, pair(-200, -200, 0)), /nobody has traded/); assert.match(why({}, pair(-200, -202)), /needs a trade/);
  assert.ok(apart(pair(), price) < 0.05);
});
test("an empty lock pool somebody moved away is no obstacle: the bin to put it back to", () => {
  assert.equal(rightBin(pair(), price), -200, "where it is, when that will do"); assert.equal(rightBin(pair(-199, -200), price), -199);
  assert.ok([-200, -199].includes(rightBin(pair(5000, -200), price))); assert.equal(notNow({ grad: grad(), now, price, pair: pair(5000, -200) }), "");
  assert.equal(rightBin(pair(-200, -203), price), null, "too far from its last trades: only a trade helps");
});
test("the daily limit: counts, refuses without counting, starts over the next day", () => {
  const s = {};
  assert.ok(spend(s, 6e8, 1, "a")); assert.equal(room(s, 1, "a"), 4e8); assert.ok(!spend(s, 5e8, 1, "a")); assert.equal(s.spent, 6e8);
  assert.equal(room(s, 1, "b"), 1e9); assert.ok(spend(s, 5e8, 1, "b")); assert.equal(s.spent, 5e8);
  assert.ok(!spend(s, 2e8, 1, "b", 4e8), "what is held for coins that go first can't be spent"); assert.ok(spend(s, 1e8, 1, "b", 4e8));
  credit(s, 2e8, "b"); assert.equal(s.spent, 4e8); credit(s, 9e9, "b"); assert.equal(s.spent, 0); credit(s, 1e8, "c"); assert.equal(s.spent, 0);
});
test("its own wallet: made once, readable only by its user, never shown, and dev-key.txt is never read", () => {
  const dir = mkdtempSync(join(tmpdir(), "gradbot-")), said = [], say = (m) => said.push(m);
  writeFileSync(join(dir, "dev-key.txt"), "x");
  const k = ownKey(dir, say), file = join(dir, "keeper-key.txt"), secret = readFileSync(file, "utf8").trim();
  assert.ok(existsSync(file)); if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(said.join().includes(k.publicKey.toBase58()) && !said.join().includes(secret));
  assert.ok(ownKey(dir, say).publicKey.equals(k.publicKey)); assert.equal(said.length, 1);
  assert.ok(!readFileSync(new URL("../keeper-src/gradbot.mjs", import.meta.url), "utf8").includes("dev-key"));
});
test("reads a coin's record the way morph-grad stores it", () => {
  const d = Buffer.alloc(370); d.writeBigUInt64LE(7n, 104); for (let i = 0; i < 12; i++) d.writeBigUInt64LE(BigInt(i + 1), 120 + 16 * i);
  d.writeBigInt64LE(5n, 312); d[320] = 12; d.fill(9, 321, 353); d.writeBigInt64LE(6n, 353); d.writeInt32LE(-201, 361); d.writeInt32LE(-198, 365);
  const g = decodeGrad(d);
  assert.deepEqual([g.start, g.prices[0], g.prices[11], g.lastAt, g.count, g.openedAt, g.solTop, g.coinBottom], [7, 1, 12, 5, 12, 6, -201, -198]);
});
test("settings: the RPC from another program's file, and no piece of either file in an error", () => {
  const dir = mkdtempSync(join(tmpdir(), "gradbot-")), A = "9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu", other = join(dir, "settings.json"), put = (f, x) => writeFileSync(join(dir, f), typeof x === "string" ? x : JSON.stringify(x));
  assert.deepEqual(readCfg(dir).missing, ["rpc", "program", "treasury"]);
  put("gradbot.json", { rpcFile: other, program: A, treasury: A }); const fails = () => { try { readCfg(dir); } catch (e) { assert.equal(e.exit, 2); assert.ok(!e.message.includes("SECRET"), e.message); return e.message; } assert.fail("should fail"); };
  assert.match(fails(), /can't be opened/); put("settings.json", '{"rpc":"https://x.y/?api-key=SECRET" "pool"'); assert.match(fails(), /can't be read/);
  put("settings.json", Buffer.from('\ufeff{"rpc":"https://x.y/?api-key=SECRET","pool":"z"}').toString()); assert.equal(readCfg(dir).cfg.rpc, "https://x.y/?api-key=SECRET"); assert.equal(readCfg(dir).missing.length, 0);
  put("gradbot.json", '{"rpc":"https://x.y/?api-key=SECRET",}'); assert.match(fails(), /can't be read/); put("gradbot.json", { rpc: "x.y/SECRET" }); assert.match(fails(), /https/); put("gradbot.json", { program: "SECRET" }); assert.match(fails(), /isn't an address/);
});
test("the log: a busy RPC in plain words, and no part of the RPC's address however it's quoted", () => {
  assert.equal(plain('failed to get info: Error: 429 Too Many Requests:  {"jsonrpc":"2.0","error":{"code":429,\n"message":"x"}}\r\n'), "failed to get info: Error: the RPC is busy (too many requests)");
  assert.equal(plain('503 Service Unavailable: <html>\nx</html>'), "the RPC had a problem (503)"); assert.equal(plain('429 : {"a":1}'), "the RPC is busy (too many requests)");
  const own = 'A coin needs 0.429 SOL: {"Custom":4290} at 12:05'; assert.equal(plain(own), own);
  hideRpc("https://My-Node.rpc.example/v2/PATHKEY123/?api-key=QUERY%2FKEY9&x=1");
  for (const m of ["getaddrinfo ENOTFOUND my-node.rpc.example", "bad key PATHKEY123", "bad key QUERY/KEY9", "at https://My-Node.rpc.example/v2/PATHKEY123/?api-key=QUERY%2FKEY9&x=1"]) assert.ok(!/node|PATHKEY|KEY9/i.test(plain(m)), plain(m));
});
test("the folder for a PC: one file that runs with plain node, a start file that restarts it, and what each exit means", async () => {
  const { pack, startFile } = await import("../scripts/gradbot-pack.mjs"), dir = join(mkdtempSync(join(tmpdir(), "gradbot-")), "Bot (1)"), prog = "morph-graduation-bot.mjs"; mkdirSync(dir);
  pack(dir); const bat = readFileSync(join(dir, "Start Morph Graduation Bot.bat"), "utf8"), lines = bat.split("\r\n"); assert.equal(bat, startFile());
  assert.ok(!/[^\r]\n/.test(bat) && !/Morph Keeper|settings\.json|PROGRAM/.test(bat)); const labels = lines.filter((l) => l.startsWith(":")).map((l) => l.slice(1)); for (const [, l] of bat.matchAll(/goto (\w+)/g)) assert.ok(labels.includes(l), l);
  const at = lines.indexOf(`node --no-deprecation ${prog}`); assert.equal(lines[at - 1], ":run");
  assert.deepEqual(lines.slice(at + 1, at + 8), ["if %errorlevel% equ 0 goto stopped", "if %errorlevel% equ 2 goto stopped", "if %errorlevel% equ 3 goto stopped", "echo It stopped by itself. Starting again in 15 seconds.", "ping -n 16 127.0.0.1 >nul", "goto run", ":stopped"]);
  assert.equal(lines.at(-2), "pause", "every way out waits for a key"); assert.ok(!lines.slice(at + 7).some((l) => /^exit/.test(l)));
  const start = () => spawnSync(process.execPath, [prog], { cwd: dir, encoding: "utf8" }), a = start(), key = readFileSync(join(dir, "keeper-key.txt"), "utf8").trim();
  assert.equal(a.status, 2, a.stderr); assert.match(a.stdout, /Made this bot its own wallet: \w{32,44}\./); assert.match(a.stdout, /This bot's wallet is \w{32,44}: morph-grad has to be built with it/); assert.ok(!a.stdout.includes(key));
  const b = start(); assert.equal(b.status, 2); assert.ok(!/Made this bot/.test(b.stdout)); assert.equal(readFileSync(join(dir, "keeper-key.txt"), "utf8").trim(), key);
  writeFileSync(join(dir, "keeper-key.txt"), "broken"); const c = start(); assert.equal(c.status, 2); assert.match(c.stdout, /keeper-key\.txt doesn't have a complete/); assert.doesNotMatch(c.stdout, /dev-key/);
});
