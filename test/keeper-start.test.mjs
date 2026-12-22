// Starting a downloaded keeper: reading dev-key.txt (keeper-src/keyfile.mjs), one keeper per folder (keeper-src/lock.mjs),
// and the start files in the zip (site/keeper-pack.mjs). Throwaway keys only.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";
import { readKey } from "../keeper-src/keyfile.mjs";
import { takeLock } from "../keeper-src/lock.mjs";
import { launchers, zip } from "../site/keeper-pack.mjs";

const dir = mkdtempSync(join(tmpdir(), "morph-start-")); process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const kp = Keypair.generate(), me = kp.publicKey.toBase58(), k58 = bs58.encode(kp.secretKey), arr = JSON.stringify([...kp.secretKey]);
const PLACE = "PASTE YOUR DEV WALLET PRIVATE KEY HERE (replace this whole line)";

test("the key is found however it was pasted or saved", () => {
  const utf16 = (s) => Buffer.from(s, "utf16le");
  const forms = { plain: k58, spaces: `  ${k58} \r\n\r\n`, quotes: `"${k58}"`, curly: `\u201c${k58}\u201d`, label: `Private key: ${k58}`, array: arr, "array on lines": arr.replaceAll(",", ",\n "),
    "after the placeholder": `${PLACE}\n${k58}\n`, "same line": `${PLACE} ${k58}`, "with the address": `${me}\n${k58}`, bom: `\ufeff${k58}`,
    utf16le: Buffer.concat([Buffer.from([0xff, 0xfe]), utf16(k58)]), "utf16le, no BOM": utf16(k58), utf16be: Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16(k58)).swap16()]) };
  for (const [name, f] of Object.entries(forms)) assert.equal(readKey(Buffer.from(f)).publicKey.toBase58(), me, name);
  const other = Keypair.generate(), two = Buffer.from(`${bs58.encode(other.secretKey)}\n${k58}`);
  assert.equal(readKey(two, { want: me }).publicKey.toBase58(), me, "two keys: the one this keeper is set up for");
  assert.throws(() => readKey(two), /more than one private key/);
});

test("anything else: what it is, whose wallet, and never a piece of the file in the message", () => {
  const hex = Buffer.from(kp.secretKey.slice(0, 32)).toString("hex");
  const seed = "abandon ability able about above absent absorb abstract absurd abuse access accident";
  const cases = [["", /is empty/], [` ${PLACE}\r\n`, /is empty/], [me, /wallet address/], [seed, /seed phrase/], [seed.split(" ").map((w, i) => `${i + 1}. ${w}`).join("\n"), /seed phrase/],
    [hex, /hex key/], [`0x${hex}`, /hex key/], [k58.slice(0, 60), /complete Solana private key/], [k58.slice(0, -1), /complete Solana private key/], [k58 + "x", /complete Solana private key/],
    [arr.slice(0, -9), /complete Solana private key/], [arr.replace("]", "x]"), /complete Solana private key/], [JSON.stringify([...kp.secretKey].slice(0, 32)), /complete Solana private key/]];
  for (const [text, re] of cases) {
    assert.throws(() => readKey(Buffer.from(text), { who: "your wallet" }), (e) => {
      assert.match(e.message, re); assert.match(e.message, /export your wallet's private key/); assert.doesNotMatch(e.message, /dev wallet/);
      for (const w of text.replace(PLACE, "").split(/[\s,.[\]]+/).filter((x) => x.length > 3 && !["able", "about", "above"].includes(x))) assert.ok(!`${e.message}${e.stack.split("\n")[0]}`.includes(w), "leaked");
      return true;
    });
  }
});

const fast = { beatMs: 40, watchMs: 600 };
const waitFor = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 25)); };
test("one keeper per folder: a second copy is refused; a crash, a reused process id or a damaged lock never blocks a start", async () => {
  const f = join(dir, "keeper.lock"), mod = new URL("../keeper-src/lock.mjs", import.meta.url).href;
  const p = spawn(process.execPath, ["--input-type=module", "-e", `import { takeLock } from ${JSON.stringify(mod)}; const l = await takeLock(${JSON.stringify(f)}, { beatMs: 40 }); console.log(l ? "held" : "no"); setTimeout(() => {}, 1e6);`]);
  let out = ""; p.stdout.on("data", (d) => (out += d)); await waitFor(() => out);
  assert.equal(out.trim(), "held");
  assert.equal(await takeLock(f, fast), null, "refused while the first one runs");
  p.kill("SIGKILL"); await new Promise((r) => p.on("exit", r)); // a crash: nothing is cleaned up
  let t = Date.now(); const a = await takeLock(f, fast);
  assert.ok(a && Date.now() - t < 500, "starts at once after a crash"); assert.equal(a.lost(), false);
  // after a reboot another program has that process id: taken over once its counter is seen not to move
  const g = join(dir, "reused.lock"); writeFileSync(g, JSON.stringify({ pid: process.ppid, host: hostname(), id: "old", n: 7 }));
  assert.ok(await takeLock(g, fast));
  const h = join(dir, "damaged.lock"); writeFileSync(h, "{\"pid\":"); assert.ok(await takeLock(h, fast));
  // a copy that was frozen (sleep) while another took the folder over notices, and doesn't take it back
  writeFileSync(f, JSON.stringify({ pid: process.ppid, host: "x", id: "newer", n: 1 })); await waitFor(() => a.lost());
  assert.equal(a.lost(), true); assert.equal(JSON.parse(readFileSync(f, "utf8")).id, "newer");
});

test("zip: start files are programs, the key file is private; Mac gets a double-click start", async () => {
  const enc = new TextEncoder(), files = [{ name: "K/morph-keeper.mjs", data: enc.encode("console.log('keeper ran in', process.cwd())\n") }, { name: "K/dev-key.txt", data: enc.encode("x") }, ...launchers("K/", "morph-keeper.mjs")];
  const z = join(dir, "k.zip"); writeFileSync(z, Buffer.from(await zip(files).arrayBuffer()));
  // the modes as stored in the zip's directory, whatever unzip does with them
  const b = readFileSync(z), modes = {};
  for (let i = b.indexOf("PK\x01\x02", 0, "latin1"); i >= 0; i = b.indexOf("PK\x01\x02", i + 1, "latin1")) { assert.equal(b[i + 5], 3, "made by Unix"); modes[b.toString("utf8", i + 46, i + 46 + b.readUInt16LE(i + 28))] = b.readUInt16LE(i + 40).toString(8); }
  assert.deepEqual(modes, { "K/morph-keeper.mjs": "100644", "K/dev-key.txt": "100600", "K/Start Morph Keeper.bat": "100755", "K/Start Morph Keeper.command": "100755", "K/start-morph-keeper.sh": "100755" });
  if (process.platform === "win32" || spawnSync("unzip", ["-v"]).status !== 0) return;
  execFileSync("unzip", ["-q", z, "-d", dir]);
  assert.equal(statSync(join(dir, "K/Start Morph Keeper.command")).mode & 0o777, 0o755);
  assert.match(execFileSync(join(dir, "K/Start Morph Keeper.command"), { encoding: "utf8" }), /keeper ran in .*K$/m);
  assert.match(execFileSync("sh", ["start-morph-keeper.sh"], { cwd: join(dir, "K"), encoding: "utf8" }), /keeper ran in/);
  rmSync(join(dir, "K/morph-keeper.mjs"));
  const r = spawnSync("sh", [join(dir, "K/start-morph-keeper.sh")], { encoding: "utf8" }); assert.equal(r.status, 1); assert.match(r.stdout, /Extract the whole zip first/);
});

test("Windows start file: CRLF, checks the folder, Node 20 and what winget answered, and has every label it jumps to", () => {
  const bat = new TextDecoder().decode(launchers("", "morph-keeper.mjs")[0].data), lines = bat.split("\r\n");
  assert.ok(!/[^\r]\n/.test(bat)); assert.ok(!bat.includes("PROGRAM"));
  const labels = lines.filter((l) => l.startsWith(":")).map((l) => l.slice(1));
  for (const [, l] of bat.matchAll(/goto (\w+)/g)) assert.ok(labels.includes(l), l);
  assert.ok(bat.indexOf("Extract the zip first") > 0 && lines.indexOf('if not exist "morph-keeper.mjs" goto unzip') < lines.indexOf("where node >nul 2>nul"));
  assert.match(bat, />=20\?0:1/); assert.match(bat, /winget install [^\r]*\r\nif %errorlevel% equ -1978335189 goto reopen\r\nif %errorlevel% equ -1978335135 goto reopen\r\nif %errorlevel% neq 0 goto manual/);
});
