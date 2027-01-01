// The real keeper (an entry.mjs, bundled) against a mock site with a real ledger: a wallet and a pool that only change when a
// transaction "lands", rent included, and an open the wallet can't pay for fails. A minute takes a second. No real chain.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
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

const SOL = "So11111111111111111111111111111111111111112";
/**
 * sol / token: the wallet. positions: [{ lo, hi, x, y }]. opens: how many positions a re-morph opens (default: the shape's).
 * factor: the site's volatility width. waiting: creator fees. send(kind, n, w): "reject" | "502" (it lands, the answer is
 * lost) | "crash" (it lands, the keeper is killed and started again)
 * | "late" (the answer is lost and it lands 24 seconds later) | "failed" (it failed on the chain: the final word). settings / state: files in the keeper's folder;
 * a function of { me, port, bp }. bp: positions in a second (2%) pool. "die": like "crash", but killed before it lands (it never does).
 * downtime: seconds (keeper clock) before a crashed keeper starts again, onDown(w, dir): what happens to the wallet or the folder meanwhile.
 * candles: 30-minute closes Meteora would answer with (null: it can't be reached).
 * move(ms on the keeper's clock, w): { price, active } from then on.
 * see(answer, { fresh, bp }): what /api/positions says instead.
 * reads(token, n): what the n-th balance read answers for the coin (null: it couldn't be read). entry: the keeper source to run.
 */
export async function runKeeper({ solFirst = false, sol, token = 0, positions = [], opens = null, factor = 1, active = 100, price = 0.001, waiting = 0, bp = null, state = {}, settings = {}, send = () => null, candles = null, reads = (t) => t, downtime = 0, onDown = () => {}, move = null, see = (r) => r, ms = 5000, entry = "keeper-src/entry.mjs" }) {
  const dir = join(tmp, `r${++runs}`); mkdirSync(dir);
  if (!built.has(entry)) {
    const f = join(tmp, `k${built.size}.mjs`);
    buildSync({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", target: "node20", outfile: f, logLevel: "error", banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" } });
    built.set(entry, f);
  }
  copyFileSync(built.get(entry), join(dir, "k.mjs"));
  const key = Keypair.generate(), me = key.publicKey, pool = Keypair.generate().publicKey, pool2 = Keypair.generate().publicKey, coin = address();
  const w = { sol, token, waiting, pos: [...positions.map((p) => ({ ...p, address: address(), pool: pool.toBase58() })), ...(bp || []).map((p) => ({ ...p, address: address(), pool: pool2.toBase58() }))] };
  const sent = [], rebalance = [], build = [], manage = [], reports = [], effects = new Map(); let n = 0, tries = 0, looks = 0;
  const ix = (programId, hex, keys) => new TransactionInstruction({ programId, data: Buffer.from(hex, "hex"), keys: keys.map((pubkey) => ({ pubkey, isSigner: pubkey === me, isWritable: true })) });
  const idOf = (tx) => tx.compileMessage().serialize().toString("base64");
  const make = (kind, land, at = pool) => {
    const tx = new Transaction({ feePayer: me, recentBlockhash: bs58.encode(Buffer.alloc(32, ++n)) });
    tx.add(kind === "open" ? ix(DLMM, "dbc0ea47bebf6650", [me, me, at, me]) : kind === "claim" ? ix(PUMP, "1416567bc61cdb84", [me, pool]) : ix(DLMM, "ae5a2373ba2893e2", [at, me, me]));
    effects.set(idOf(tx), { kind, land }); return tx.serialize({ requireAllSignatures: false }).toString("base64");
  };
  const keyOf = (a) => (a === pool2.toBase58() ? pool2 : pool);
  const open = (p, at = address()) => make("open", () => {
    if (w.sol < p.y + RENT + FEE + 0.0009) return "insufficient lamports";
    if (w.token < p.x - 1e-6) return "insufficient coin";
    w.sol -= p.y + RENT + FEE; w.token -= p.x; w.pos.push({ pool: pool.toBase58(), ...p, address: at }); return null;
  }, keyOf(p.pool));
  const close = (a) => make("withdraw", () => { const i = w.pos.findIndex((p) => p.address === a); if (i < 0) return "no such position"; const [p] = w.pos.splice(i, 1); w.sol += p.y + (p.fy || 0) + RENT - FEE; w.token += p.x + (p.fx || 0); return null; }, keyOf(w.pos.find((p) => p.address === a)?.pool));
  const inPool = (a) => w.pos.filter((p) => (p.pool ?? pool.toBase58()) === (a || pool.toBase58()));
  const summary = (a) => {
    const ps = inPool(a); if (!ps.length) return null;
    const lo = Math.min(...ps.map((p) => p.lo)), hi = Math.max(...ps.map((p) => p.hi)), center = Math.round((lo + hi) / 2);
    return { lowerBinId: lo, upperBinId: hi, center, halfWidth: Math.round((hi - lo) / 2), drift: active - center, amountX: total(ps, (p) => p.x), amountY: total(ps, (p) => p.y), feeX: total(ps, (p) => p.fx || 0), feeY: total(ps, (p) => p.fy || 0) };
  };
  let crash = () => {}; const started = Date.now();
  const site = createServer(async (req, res) => {
    if (move) ({ price, active } = move((Date.now() - started) * 60, w) || { price, active });
    let b = ""; for await (const c of req) b += c; b = b ? JSON.parse(b) : {};
    const path = req.url.split("?")[0], ask = new URL(req.url, "http://x").searchParams.get("pool"), out = (o, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (path === "/api/positions") return out(see({ activeBinId: active, price, summary: summary(ask), positions: inPool(ask).map((p) => ({ address: p.address, lowerBinId: p.lo, upperBinId: p.hi, amountX: p.x, amountY: p.y, feeX: p.fx || 0, feeY: p.fy || 0 })) }, { fresh: req.url.includes("fresh="), bp: ask === pool2.toBase58() }));
    if (path === "/api/balance") { const t = reads(w.token, looks++); return out(t == null ? { sol: w.sol, token: 0, tokenUnread: true } : { sol: w.sol, token: t }); }
    if (path === "/api/pool") return out({ mintX: solFirst ? SOL : coin, mintY: solFirst ? coin : SOL });
    if (path === "/api/creator-fees") return out({ claimable: w.waiting });
    if (path === "/api/rebalance") {
      if (b.legs.length > 8 || b.legs.some((l) => l.toOffset < l.fromOffset || l.toOffset - l.fromOffset >= 70 || Math.abs(l.fromOffset) > 200 || Math.abs(l.toOffset) > 200)) return out({ error: "invalid shape segment" }, 400); // the real site's limits
      const s = summary(b.pool), claims = b.claimCreatorFees && w.waiting >= 0.001, claimed = claims ? w.waiting : 0, fees = claimed * 0.98 * (b.creatorFeesPct ?? 100) / 100;
      const X = s.amountX + s.feeX * (1 - (b.feeKeep || 0)) + (b.addCoin || 0), Y = s.amountY + s.feeY * (1 - (b.feeKeep || 0)) + (b.addSol || 0) + fees, legs = b.noScale ? b.legs : scaleLegs(b.legs, factor);
      const xs = total(legs, (l) => (l.toOffset >= 0 ? l.xValueShare : 0)), ys = total(legs, (l) => (l.fromOffset <= 0 ? l.yValueShare : 0));
      const hb = 1 - (b.holdBack || 0);
      let plan = legs.map((l) => ({ lo: active + l.fromOffset, hi: active + l.toOffset, x: l.toOffset >= 0 && xs > 0 ? X * 0.995 * l.xValueShare / xs : 0, y: l.fromOffset <= 0 && ys > 0 ? Y * 0.995 * l.yValueShare / ys : 0 })).filter((p) => p.x > 0 || p.y > 0);
      if (opens) plan = Array.from({ length: opens }, (_, i) => ({ lo: active + 1 + i * 10, hi: active + 10 + i * 10, x: X * 0.995 / opens, y: Y * 0.995 / opens }));
      plan = plan.map((p) => ({ ...p, x: p.x * hb, y: p.y * hb, pool: b.pool, at: address() }));
      rebalance.push({ ...b, opens: plan.length });
      const x = X - total(plan, (p) => p.x), y = Y - total(plan, (p) => p.y);
      return out({ txs: [...(claims ? [make("claim", () => { w.sol += claimed - FEE; w.waiting = 0; return null; })] : []), ...b.positions.map(close), ...plan.map(({ at, ...p }) => open(p, at))], kinds: [...(claims ? ["claim"] : []), ...b.positions.map(() => "withdraw"), ...plan.map(() => "open")],
        activeBinId: active, price, before: s, opened: plan.map((p) => ({ position: p.at, fromBinId: p.lo, toBinId: p.hi, amountX: p.x, amountY: p.y })), creatorFees: fees, creatorFeesKept: b.creatorFeesPct ? claimed - fees : 0, volatility: b.noScale ? null : { factor },
        leftover: { x: String(Math.floor(x * 1e6)), y: String(Math.floor(y * 1e9)), decX: 6, decY: 9, xIsSol: false } });
    }
    if (path === "/api/manage") { manage.push(b); return out({ txs: b.positions.map(close), positions: b.positions }); }
    if (path === "/api/swarm") { reports.push(JSON.parse(b.report)); return out({ ok: true }); }
    if (path === "/api/build") {
      build.push(b); const l = b.legs.map((g, i) => [g, i]).filter(([g]) => g.amountX > 0 || g.amountY > 0), at = l.map(address);
      return out({ txs: l.map(([g], i) => open({ lo: active + g.fromOffset, hi: active + g.toOffset, x: g.amountX, y: g.amountY, pool: b.pool }, at[i])), positions: at, legIndex: l.map(([, i]) => i) });
    }
    if (path === "/api/send") {
      const { kind, land } = effects.get(idOf(Transaction.from(Buffer.from(b.txs[0], "base64")))), how = send(kind, tries++, w);
      if (how === "die") { sent.push(`${kind} never sent`); return crash(); }
      if (how === "late") { sent.push(`${kind} late`); setTimeout(land, 400); return out({ error: "HTTP 502" }, 502); }
      if (how === "failed") { sent.push(`${kind} failed`); return out({ results: [{ ok: false, sig: "mock", err: { InstructionError: [0, "Custom"] } }] }); }
      const err = how === "reject" ? "mock: refused" : land();
      sent.push(err ? `${kind} failed` : kind);
      if (err) return out({ results: [{ ok: false, err }] });
      if (how === "502") return out({ error: "HTTP 502" }, 502);
      if (how === "crash") return crash();
      return out({ results: [{ ok: true, sig: "mock" }] });
    }
    out({ error: "not in this mock" }, 404);
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const at = { me: me.toBase58(), port: site.address().port, bp: pool2.toBase58() }, of = (v) => (typeof v === "function" ? v(at) : v);
  writeFileSync(join(dir, "dev-key.txt"), bs58.encode(key.secretKey) + "\n");
  writeFileSync(join(dir, "state.json"), JSON.stringify(of(state)));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ site: `http://127.0.0.1:${at.port}`, pool: pool.toBase58(), coin, devWallet: at.me, checkEverySeconds: 60, creatorFeesToPool: false,
    remorph: { outMinutes: 0 }, swarm: { enabled: false }, marketMaker: { enabled: false }, launchArmor: { enabled: false }, ...of(settings) }));
  // the keeper's clock runs 60 times faster, and only the mock site can be reached
  writeFileSync(join(dir, "fast.mjs"), `const st = setTimeout; globalThis.setTimeout = (f, ms, ...a) => st(f, ms / 60, ...a); const now = Date.now, t0 = ${Date.now()}; Date.now = () => t0 + (now() - t0) * 60; const f = fetch; globalThis.fetch = (u, o) => String(u?.url ?? u).startsWith("http://127.0.0.1") ? f(u, o) : ${candles ? `String(u?.url ?? u).includes("timeframe=30m") ? Promise.resolve(new Response(JSON.stringify({ data: ${JSON.stringify(candles)}.map((close, i, a) => ({ timestamp: (Math.floor(Date.now() / 1.8e6) - a.length + 1 + i) * 1800, close })) }))) : ` : ""}Promise.reject(new Error("offline test"));`);
  let log = "", p;
  const start = () => { p = spawn(process.execPath, ["--no-deprecation", "--import", pathToFileURL(join(dir, "fast.mjs")).href, join(dir, "k.mjs")], { cwd: dir }); p.stdout.on("data", (d) => (log += d)); p.stderr.on("data", (d) => (log += d)); };
  const kill = async () => { const q = p; q.kill("SIGKILL"); if (q.exitCode == null && !q.signalCode) await new Promise((r) => q.on("exit", r)); };
  crash = async () => { await kill(); onDown(w, dir); if (downtime) await new Promise((r) => setTimeout(r, downtime / 60 * 1000)); start(); };
  start(); await new Promise((r) => setTimeout(r, ms)); await kill(); site.closeAllConnections(); site.close();
  if (log.includes(bs58.encode(key.secretKey))) throw new Error("the private key was logged");
  return { w, sent, rebalance, build, manage, reports, log, state: JSON.parse(readFileSync(join(dir, "state.json"), "utf8")), bp: { n: inPool(pool2.toBase58()).length, sol: total(inPool(pool2.toBase58()), (q) => q.y), coin: total(inPool(pool2.toBase58()), (q) => q.x) }, pool: { n: w.pos.length, sol: total(w.pos, (q) => q.y), coin: total(w.pos, (q) => q.x) } };
}
