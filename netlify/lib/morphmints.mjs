// The stock of coin addresses that end in "morph". Finding one takes minutes, so they're found ahead of time
// (morph-launchpad/finder.mjs on the owner's PC) and added here, signed with the owner's stock key. A coin address's key
// only ever does one thing, sign its own coin's creation, and it never leaves this server.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { getStore } from "@netlify/blobs";
import { HttpError } from "./dlmm.mjs";
import { DBC, ENDING } from "./morphpad.mjs";
import { LOOKUP_TABLE } from "./morphterms.mjs";

/** Public half of the stock key (raw, hex): only batches signed with its private half are taken. */
export const STOCK_KEY = process.env.MORPH_STOCK_KEY || "";
export const LEASE_MS = 10 * 60_000, PER_IP = 3;
const EMPTY = "No address ending in morph is ready right now. More are being found. Try again in a few minutes.";
const L = ed25519.CURVE.n, Pt = ed25519.Point ?? ed25519.ExtendedPoint;
const mod = (a) => ((a % L) + L) % L, le = (b) => BigInt("0x" + Buffer.from(b).reverse().toString("hex"));
const sha = (...x) => createHash("sha512").update(Buffer.concat(x)).digest();
const store = () => getStore({ name: "morph-mints", consistency: "strong" });
export const addressOf = (scalar) => new PublicKey(Pt.BASE.multiply(BigInt("0x" + scalar)).toBytes());
/** An ordinary ed25519 signature, from the scalar the finder gives (there is no seed). */
export function signWith(scalar, msg) {
  const a = BigInt("0x" + scalar), pub = Buffer.from(Pt.BASE.multiply(a).toBytes()), r = mod(le(randomBytes(64))), R = Buffer.from(Pt.BASE.multiply(r).toBytes());
  return Buffer.concat([R, Buffer.from(mod(r + mod(le(sha(R, pub, Buffer.from(msg)))) * a).toString(16).padStart(64, "0"), "hex").reverse()]);
}
const goodSig = (key, msg, sig) => { try { return verify(null, msg, createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key]), format: "der", type: "spki" }), sig); } catch { return false; } };

/** Add a batch: { mints: [{ address, scalar }], at, sig } with sig over `${at}.${JSON.stringify(mints)}`. */
export async function addMints({ mints, at, sig }, now = Date.now(), st = store()) {
  if (!STOCK_KEY || !Array.isArray(mints) || !mints.length || mints.length > 50 || Math.abs(now - at) > 5 * 60_000
    || !goodSig(Buffer.from(STOCK_KEY, "hex"), Buffer.from(`${at}.${JSON.stringify(mints)}`), Buffer.from(String(sig), "base64"))) throw new HttpError(403, "not allowed");
  let added = 0;
  for (const m of mints) {
    if (!/^[0-9a-f]{64}$/.test(m?.scalar) || addressOf(m.scalar).toBase58() !== m.address || !m.address.endsWith(ENDING)) throw new HttpError(400, "an address in the batch doesn't check out");
    if (await st.get(`used/${m.address}`)) continue;
    if ((await st.setJSON(`free/${m.address}`, { scalar: m.scalar }, { onlyIfNew: true }))?.modified !== false) added++;
  }
  return { added };
}
const names = async (st, prefix) => (await st.list({ prefix })).blobs.map((b) => b.key.slice(prefix.length));
export const stockCount = async (st = store()) => (await names(st, "free/")).length;

/** Whether a coin address is used up: a coin was made there. SOL someone sent to it doesn't count (it stays launchable). */
export const madeAt = (info) => !!info && info.owner.toBase58() !== "11111111111111111111111111111111";
/** Who a limit counts: an IPv4 address, or an IPv6 /64 (one home or server has all of it). */
export function netOf(ip) {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [h, t] = ip.toLowerCase().split("::").map((x) => x.split(":").filter(Boolean));
  return [...h, ...(t ? Array(Math.max(0, 8 - h.length - t.length)).fill("0") : []), ...(t ?? [])].slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":");
}
const leases = async (st, free) => new Map(await Promise.all((await names(st, "lease/")).filter((a) => free.includes(a)).map(async (a) => [a, await st.getWithMetadata(`lease/${a}`, { type: "json" })])));
const liveOf = (held, now) => [...held].filter(([, l]) => l?.data?.until > now);

/** Hold one address for a wallet for 10 minutes. exists(address): whether a coin was already made there. A wallet asking
 *  from another connection gets another address: nobody has proven they own the wallet yet, and a second launch on the
 *  same address would undo the first. */
export async function lease({ owner, ip: from = "", exists, now = Date.now(), st = store() }) {
  const ip = netOf(from), many = () => new HttpError(429, "You have a few unfinished launches open. Finish one, or wait 10 minutes.");
  const free = await names(st, "free/");
  if (!free.length) throw new HttpError(503, EMPTY);
  const held = await leases(st, free), live = liveOf(held, now), mine = live.find(([, l]) => l.data.owner === owner && l.data.ip === ip)?.[0], sameIp = (all) => all.filter(([, l]) => l.data.ip === ip).length;
  if (!mine && ip && sameIp(live) >= PER_IP) throw many();
  for (const a of mine ? [mine] : free.filter((x) => !live.some(([y]) => y === x))) {
    if (await exists(a)) { await st.setJSON(`used/${a}`, { at: now }); await st.delete(`free/${a}`); await st.delete(`lease/${a}`); continue; }
    const old = held.get(a), r = await st.setJSON(`lease/${a}`, { owner, ip, until: now + LEASE_MS }, old?.etag ? { onlyIfMatch: old.etag } : { onlyIfNew: true });
    if (r?.modified === false) continue; // someone else took it in the same moment: try the next
    // many requests at once all pass the check above: counted again now that this one is on record
    if (!mine && ip && sameIp(liveOf(await leases(st, free), now)) > PER_IP) { await st.delete(`lease/${a}`); throw many(); }
    return a;
  }
  if (mine) return lease({ owner, ip: from, exists, now, st }); // the held one had launched already
  throw new HttpError(503, EMPTY);
}
/** Let go of an address whose launch was never prepared, so requests that fail don't use up the stock. */
export async function dropLease(address, owner, st = store()) {
  const l = await st.get(`lease/${address}`, { type: "json" });
  if (l?.owner === owner && !l.creation) await st.delete(`lease/${address}`);
}
/** Remember the exact creation this lease was made for, so its key signs nothing else. */
export async function bindLease(address, owner, creation, st = store(), now = Date.now(), config = "") {
  const l = await st.get(`lease/${address}`, { type: "json" });
  if (l?.owner !== owner) throw new HttpError(409, "That address is taken. Press Launch again.");
  await st.setJSON(`lease/${address}`, { ...l, until: now + LEASE_MS, creation, config });
}

const OK_PROGRAMS = new Set([DBC, "11111111111111111111111111111111", "ComputeBudget111111111111111111111111111111", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo" /* the lock pool */, "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95" /* Phantom's own balance checks */]);
/** Every instruction that touches the coin or Meteora's curve program, in order, as one string: programs, accounts, data. */
export function creationOf(tx, mint, table = LOOKUP_TABLE) {
  const m = tx.message, look = m.addressTableLookups ?? [];
  // only Morph's own table: another one could hide the coin's address
  if (look.some((l) => l.accountKey.toBase58() !== table)) throw new HttpError(400, "unexpected launch transaction");
  const keys = [...m.staticAccountKeys.map((k) => k.toBase58()), ...look.flatMap((l) => [...l.writableIndexes].map((x) => `table w${x}`)), ...look.flatMap((l) => [...l.readonlyIndexes].map((x) => `table r${x}`))], i = keys.indexOf(mint);
  const ixs = m.compiledInstructions.map((x) => ({ p: keys[x.programIdIndex], a: x.accountKeyIndexes, d: Buffer.from(x.data).toString("base64") }));
  if (ixs.some((x) => !OK_PROGRAMS.has(x.p))) throw new HttpError(400, "unexpected launch transaction");
  const touch = ixs.filter((x) => x.p === DBC || x.a.includes(i));
  return touch.some((x) => x.p === DBC && x.a.includes(i)) ? JSON.stringify(touch.map((x) => [x.p, x.a.map((k) => keys[k]), x.d])) : "";
}
/** Check a wallet-signed launch against its lease, add the coin's signature: { raw, config }. */
export async function signLaunch({ mint, raw, st = store(), now = Date.now() }) {
  let tx; try { tx = VersionedTransaction.deserialize(raw); } catch { throw new HttpError(400, "that isn't a transaction"); }
  const [l, f] = await Promise.all([st.get(`lease/${mint}`, { type: "json" }), st.get(`free/${mint}`, { type: "json" })]);
  if (!l || !f || !(l.until > now)) throw new HttpError(409, "This launch took too long and its address was let go. Nothing was launched. Press Launch again.");
  const keys = tx.message.staticAccountKeys, i = keys.findIndex((k) => k.toBase58() === mint), msg = tx.message.serialize();
  if (!l.creation || creationOf(tx, mint) !== l.creation || keys[0].toBase58() !== l.owner || i < 1 || i >= tx.message.header.numRequiredSignatures) throw new HttpError(400, "This isn't the launch that was prepared. Nothing was launched.");
  if (!goodSig(Buffer.from(keys[0].toBytes()), Buffer.from(msg), Buffer.from(tx.signatures[0]))) throw new HttpError(400, "Your wallet's signature is missing. Nothing was launched.");
  tx.signatures[i] = Uint8Array.from(signWith(f.scalar, msg));
  return { raw: Buffer.from(tx.serialize()), config: l.config };
}
// Which config each coin launched on, all in the record's name, so one listing reads every coin. Written just before a launch
// is sent; one that never landed has no pool on chain and is left out when the coins are read.
const recordKey = ({ mint, config, at }) => `coin/${mint}.${config}.${at}`;
export const addRecord = (rec, st = store()) => st.setJSON(recordKey(rec), {});
export const dropRecord = (rec, st = store()) => st.delete(recordKey(rec));
/** Launch records, newest first: all of them, or one coin's. */
export async function records(mint = "", st = store()) {
  const all = (await st.list({ prefix: mint ? `coin/${mint}.` : "coin/" })).blobs.map((b) => { const [m, config, at] = b.key.slice(5).split("."); return { mint: m, config, at: Number(at) }; });
  return [...new Map(all.sort((a, b) => a.at - b.at).map((r) => [`${r.mint}.${r.config}`, r])).values()].reverse(); // (a launch sent twice counts once)
}
