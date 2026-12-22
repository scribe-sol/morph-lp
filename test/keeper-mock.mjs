// The real keeper (an entry.mjs, bundled) against a mock site with a real ledger: a wallet and a pool that only change when a
// transaction "lands", rent included, and an open the wallet can't pay for fails. A minute takes a second. No real chain.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import bs58 from "bs58";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { scaleLegs } from "../netlify/lib/rebalance.mjs";

const DLMM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"), PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export const RENT = 0.05740608, FEE = 0.00001;
const tmp = mkdtempSync(join(tmpdir(), "morph-keeper-")); process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const built = new Map(); let runs = 0;
const address = () => Keypair.generate().publicKey.toBase58();
const total = (a, f) => a.reduce((t, p) => t + f(p), 0);

/**
 * sol / token: the wallet. positions: [{ lo, hi, x, y }]. opens: how many positions a re-morph opens (default: the shape's).
 * factor: the site's volatility width. waiting: creator fees. send(kind, n, w): "reject" | "502" (it lands, the answer is
 * lost) | "crash" (it lands, the keeper is killed and started again). settings / state: files in the keeper's folder;
 * a function of { me, port }. reads(token, n): what the n-th balance read answers for the coin (null: it couldn't be read). entry: the keeper source to run.
 */
export async function runKeeper({ sol, token = 0, positions = [], opens = null, factor = 1, active = 100, price = 0.001, waiting = 0, state = {}, settings = {}, send = () => null, reads = (t) => t, ms = 5000, entry = "keeper-src/entry.mjs" }) {
  const dir = join(tmp, `r${++runs}`); mkdirSync(dir);
  if (!built.has(entry)) {
    const f = join(tmp, `k${built.size}.mjs`);
    buildSync({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", target: "node20", outfile: f, logLevel: "error", banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" } });
    built.set(entry, f);
  }
  copyFileSync(built.get(entry), join(dir, "k.mjs"));
  const key = Keypair.generate(), me = key.publicKey, pool = Keypair.generate().publicKey, coin = address();
  const w = { sol, token, waiting, pos: positions.map((p) => ({ ...p, address: address() })) };
  const sent = [], rebalance = [], build = [], effects = new Map(); let n = 0, tries = 0, looks = 0;
  const ix = (programId, hex, keys) => new TransactionInstruction({ programId, data: Buffer.from(hex, "hex"), keys: keys.map((pubkey) => ({ pubkey, isSigner: pubkey === me, isWritable: true })) });
  const idOf = (tx) => tx.compileMessage().serialize().toString("base64");
  const make = (kind, land) => {
    const tx = new Transaction({ feePayer: me, recentBlockhash: bs58.encode(Buffer.alloc(32, ++n)) });
    tx.add(kind === "open" ? ix(DLMM, "dbc0ea47bebf6650", [me, me, pool, me]) : kind === "claim" ? ix(PUMP, "1416567bc61cdb84", [me, pool]) : ix(DLMM, "ae5a2373ba2893e2", [pool, me, me]));
    effects.set(idOf(tx), { kind, land }); return tx.serialize({ requireAllSignatures: false }).toString("base64");
  };
  const open = (p, at = address()) => make("open", () => {
    if (w.sol < p.y + RENT + FEE + 0.0009) return "insufficient lamports";
    if (w.token < p.x - 1e-6) return "insufficient coin";
    w.sol -= p.y + RENT + FEE; w.token -= p.x; w.pos.push({ ...p, address: at }); return null;
  });
  const close = (a) => make("withdraw", () => { const i = w.pos.findIndex((p) => p.address === a); if (i < 0) return "no such position"; const [p] = w.pos.splice(i, 1); w.sol += p.y + RENT - FEE; w.token += p.x; return null; });
  const summary = () => {
    if (!w.pos.length) return null;
    const lo = Math.min(...w.pos.map((p) => p.lo)), hi = Math.max(...w.pos.map((p) => p.hi)), center = Math.round((lo + hi) / 2);
    return { lowerBinId: lo, upperBinId: hi, center, halfWidth: Math.round((hi - lo) / 2), drift: active - center, amountX: total(w.pos, (p) => p.x), amountY: total(w.pos, (p) => p.y), feeX: 0, feeY: 0 };
  };
  let crash = () => {};
  const site = createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c; b = b ? JSON.parse(b) : {};
    const path = req.url.split("?")[0], out = (o, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (path === "/api/positions") return out({ activeBinId: active, price, summary: summary(), positions: w.pos.map((p) => ({ address: p.address, lowerBinId: p.lo, upperBinId: p.hi, amountX: p.x, amountY: p.y, feeX: 0, feeY: 0 })) });
    if (path === "/api/balance") { const t = reads(w.token, looks++); return out(t == null ? { sol: w.sol, token: 0, tokenUnread: true } : { sol: w.sol, token: t }); }
    if (path === "/api/creator-fees") return out({ claimable: w.waiting });
    if (path === "/api/rebalance") {
      const s = summary(), claims = b.claimCreatorFees && w.waiting >= 0.001, claimed = claims ? w.waiting : 0, fees = claimed * 0.98 * (b.creatorFeesPct ?? 100) / 100;
      const X = s.amountX + (b.addCoin || 0), Y = s.amountY + (b.addSol || 0) + fees, legs = b.noScale ? b.legs : scaleLegs(b.legs, factor);
      const xs = total(legs, (l) => (l.toOffset >= 0 ? l.xValueShare : 0)), ys = total(legs, (l) => (l.fromOffset <= 0 ? l.yValueShare : 0));
      let plan = legs.map((l) => ({ lo: active + l.fromOffset, hi: active + l.toOffset, x: l.toOffset >= 0 && xs > 0 ? X * 0.995 * l.xValueShare / xs : 0, y: l.fromOffset <= 0 && ys > 0 ? Y * 0.995 * l.yValueShare / ys : 0 })).filter((p) => p.x > 0 || p.y > 0);
      if (opens) plan = Array.from({ length: opens }, (_, i) => ({ lo: active + 1 + i * 10, hi: active + 10 + i * 10, x: X * 0.995 / opens, y: Y * 0.995 / opens }));
      rebalance.push({ ...b, opens: plan.length });
      const x = X - total(plan, (p) => p.x), y = Y - total(plan, (p) => p.y);
      return out({ txs: [...(claims ? [make("claim", () => { w.sol += claimed - FEE; w.waiting = 0; return null; })] : []), ...b.positions.map(close), ...plan.map((p) => open(p))], kinds: [...(claims ? ["claim"] : []), ...b.positions.map(() => "withdraw"), ...plan.map(() => "open")],
        activeBinId: active, price, before: s, opened: plan.map((p) => ({ fromBinId: p.lo, toBinId: p.hi, amountX: p.x, amountY: p.y })), creatorFees: fees, creatorFeesKept: b.creatorFeesPct ? claimed - fees : 0, volatility: { factor },
        leftover: { x: String(Math.floor(x * 1e6)), y: String(Math.floor(y * 1e9)), decX: 6, decY: 9, xIsSol: false } });
    }
    if (path === "/api/build") {
      build.push(b); const l = b.legs.map((g, i) => [g, i]).filter(([g]) => g.amountX > 0 || g.amountY > 0), at = l.map(address);
      return out({ txs: l.map(([g], i) => open({ lo: active + g.fromOffset, hi: active + g.toOffset, x: g.amountX, y: g.amountY }, at[i])), positions: at, legIndex: l.map(([, i]) => i) });
    }
    if (path === "/api/send") {
      const { kind, land } = effects.get(idOf(Transaction.from(Buffer.from(b.txs[0], "base64")))), how = send(kind, tries++, w), err = how === "reject" ? "mock: refused" : land();
      sent.push(err ? `${kind} failed` : kind);
      if (err) return out({ results: [{ ok: false, err }] });
      if (how === "502") return out({ error: "HTTP 502" }, 502);
      if (how === "crash") return crash();
      return out({ results: [{ ok: true, sig: "mock" }] });
    }
    out({ error: "not in this mock" }, 404);
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const at = { me: me.toBase58(), port: site.address().port }, of = (v) => (typeof v === "function" ? v(at) : v);
  writeFileSync(join(dir, "dev-key.txt"), bs58.encode(key.secretKey) + "\n");
  writeFileSync(join(dir, "state.json"), JSON.stringify(of(state)));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ site: `http://127.0.0.1:${at.port}`, pool: pool.toBase58(), coin, devWallet: at.me, checkEverySeconds: 60, creatorFeesToPool: false,
    remorph: { outMinutes: 0 }, swarm: { enabled: false }, marketMaker: { enabled: false }, launchArmor: { enabled: false }, ...of(settings) }));
  // the keeper's clock runs 60 times faster, and only the mock site can be reached
  writeFileSync(join(dir, "fast.mjs"), `const st = setTimeout; globalThis.setTimeout = (f, ms, ...a) => st(f, ms / 60, ...a); const now = Date.now, t0 = ${Date.now()}; Date.now = () => t0 + (now() - t0) * 60; const f = fetch; globalThis.fetch = (u, o) => String(u?.url ?? u).startsWith("http://127.0.0.1") ? f(u, o) : Promise.reject(new Error("offline test"));`);
  let log = "", p;
  const start = () => { p = spawn(process.execPath, ["--no-deprecation", "--import", join(dir, "fast.mjs"), join(dir, "k.mjs")], { cwd: dir }); p.stdout.on("data", (d) => (log += d)); p.stderr.on("data", (d) => (log += d)); };
  const kill = async () => { const q = p; q.kill("SIGKILL"); if (q.exitCode == null && !q.signalCode) await new Promise((r) => q.on("exit", r)); };
  crash = async () => { await kill(); start(); };
  start(); await new Promise((r) => setTimeout(r, ms)); await kill(); site.closeAllConnections(); site.close();
  if (log.includes(bs58.encode(key.secretKey))) throw new Error("the private key was logged");
  return { w, sent, rebalance, build, log, state: JSON.parse(readFileSync(join(dir, "state.json"), "utf8")), pool: { n: w.pos.length, sol: total(w.pos, (q) => q.y), coin: total(w.pos, (q) => q.x) } };
}
