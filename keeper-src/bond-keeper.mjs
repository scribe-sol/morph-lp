// Morph Bond Keeper: keeps the liquidity inside a Morph Liquidity Bond on price.
// The Bond owns the liquidity; this keeper can only move it between the vault and the pool, never out.
// Your key stays on this computer: Morph's site builds the transactions, this program signs and sends them.
//
// settings.json:
//   "bond": { "address": "<bond>", "cluster": "devnet", "halfWidth": 15, "trigger": 0.6, "everyMin": 5 }
// Run: node bond-keeper.mjs
import { readFileSync, existsSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import bs58 from "bs58";

const DIR = dirname(fileURLToPath(import.meta.url));
const cfg = (() => { try { return JSON.parse(readFileSync(join(DIR, "settings.json"), "utf8")); } catch { return {}; } })();
const SITE = (cfg.site || "https://morphliquidity.fun").replace(/\/$/, "");
const LOG = join(DIR, "bond-keeper-log.txt");
const say = (m) => { const l = `${new Date().toLocaleString()}  ${m}`; console.log(l); try { appendFileSync(LOG, l + "\n"); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function bondOpts(c) {
  const b = c?.bond || {};
  const halfWidth = Math.min(34, Math.max(3, Math.round(Number(b.halfWidth) || 15))); // one position: up to 69 bins
  return {
    address: typeof b.address === "string" ? b.address : "",
    cluster: b.cluster === "mainnet-beta" ? "mainnet-beta" : "devnet",
    rpc: b.rpc || (b.cluster === "mainnet-beta" ? cfg.rpc : "https://api.devnet.solana.com"),
    halfWidth,
    trigger: Math.min(1, Math.max(0.2, Number(b.trigger) || 0.6)),
    everyMs: Math.max(1, Number(b.everyMin) || 5) * 60_000,
  };
}
// One even (spot) leg around price: coin sits above it, SOL below.
export const bondLegs = (hw) => [{ fromOffset: -hw, toOffset: hw, xValueShare: 1, yValueShare: 1 }];
/** Should the shape move? No positions (fresh bond, or unwound) or price past trigger × halfWidth from the centre. */
export function bondNeedsReshape(state, o) {
  if (!state.positions?.length) return { yes: (state.vault?.x || 0) + (state.vault?.y || 0) > 0, why: "nothing in the pool yet" };
  const lo = Math.min(...state.positions.map((p) => p.lowerBinId)), hi = Math.max(...state.positions.map((p) => p.upperBinId));
  const centre = Math.round((lo + hi) / 2), drift = state.activeBinId - centre;
  return { yes: Math.abs(drift) > o.trigger * o.halfWidth, why: `price is ${drift} bins from the shape's centre`, drift };
}

async function api(body) {
  const r = await fetch(SITE + "/api/bond", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
function loadKey() {
  const p = join(DIR, "dev-key.txt");
  if (!existsSync(p)) throw new Error("dev-key.txt is missing (see README)");
  const raw = readFileSync(p, "utf8").trim();
  return Keypair.fromSecretKey(raw.startsWith("[") ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw));
}

async function tick(o, key, conn) {
  const s = await api({ action: "read", cluster: o.cluster, bond: o.address });
  if (s.keeper !== key.publicKey.toBase58() && s.dev !== key.publicKey.toBase58()) throw new Error("this key is neither the bond's keeper nor its dev");
  const need = bondNeedsReshape(s, o);
  if (!need.yes) return say(`In shape (${need.why}). Locked until ${new Date(s.unlockAt).toLocaleDateString()}.`);
  say(`Reshaping the Bond: ${need.why}`);
  const r = await api({ action: "reshape", cluster: o.cluster, bond: o.address, operator: key.publicKey.toBase58(), legs: bondLegs(o.halfWidth) });
  if (r.skipped) {
    say(`  waiting: ${r.skipped}`);
    return sendAll(r, key, conn).catch((e) => say(`  poke: ${e?.message ?? e}`));
  }
  await sendAll(r, key, conn);
  say(`  shaped around bin ${r.activeBinId}: ${r.opened.map((p) => `${p.fromBinId}..${p.toBinId}`).join(", ") || "all in the vault"}`);
}

async function sendAll(r, key, conn) {
  for (let i = 0; i < (r.txs || []).length; i++) {
    const t = Transaction.from(Buffer.from(r.txs[i], "base64"));
    t.partialSign(key);
    const sig = await conn.sendRawTransaction(t.serialize(), { maxRetries: 5 });
    const c = await conn.confirmTransaction({ signature: sig, blockhash: t.recentBlockhash, lastValidBlockHeight: t.lastValidBlockHeight }, "confirmed");
    if (c.value.err) throw new Error(`${r.kinds[i]} failed: ${JSON.stringify(c.value.err)}`);
    say(`  ${r.kinds[i]}: ${sig}`);
  }
}

async function main() {
  const o = bondOpts(cfg);
  if (!o.address) throw new Error('add "bond": { "address": "<your bond>", "cluster": "devnet" } to settings.json');
  const key = loadKey(), conn = new Connection(o.rpc, "confirmed");
  say(`Morph Bond Keeper: bond ${o.address} on ${o.cluster}, keeper ${key.publicKey.toBase58()}`);
  for (;;) {
    try { await tick(o, key, conn); } catch (e) { say(`problem: ${e?.message ?? e}`); }
    await sleep(o.everyMs);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
