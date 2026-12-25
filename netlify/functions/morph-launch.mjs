// Morph Liquidity launches (our own launchpad: netlify/lib/morphpad.mjs).
// GET  /api/morph-launch → { open, upgrade }: upgrade is who can change the graduation program (morphterms.mjs facts)
// POST { publicKey, terms?, newConfig } → { config, tx?, costSol? }: the coin's settings (morphterms.mjs), first. tx (unsigned) puts them on
//   Solana at the address newConfig; there's none when the same settings are there already, and config says where
// POST { publicKey, config, name, symbol, description?, twitter?, telegram?, website?, image, banner?, devBuySol } → { tx, mint, costSol, buyLater }:
//   unsigned: the coin and its empty lock pool, always together, and the first buy. buyLater: the buy didn't fit, it's a trade after the launch
// POST { mint, signed } → { sig }: the wallet-signed launch; the coin's own signature is added here and it's sent
// POST { mint, publicKey, drop: true } → {}: the wallet said no, so its address and pictures aren't kept
// POST { mints, at, sig } → { added }: the owner's PC topping up the stock of addresses
import { ComputeBudgetProgram, Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { connection, handle, HttpError, livePriority, pubkey, withPriority } from "../lib/dlmm.mjs";
import { cleanLinks } from "../lib/links.mjs";
import { calm, ipOf } from "../lib/calm.mjs";
import { checkMeta, clip, removeMeta } from "../lib/meta.mjs";
import { buildConfig, buildLaunch, cheapFirstBuy, checkFirstBuy, findConfig, mayLaunch, padMode, presetReady, readAcc, sameTerms, upgradeKey } from "../lib/morphpad.mjs";
import { checkConfig, cleanTerms, LOOKUP_TABLE, readTerms } from "../lib/morphterms.mjs";
import { addMints, addRecord, bindLease, creationOf, dropLease, dropRecord, endLease, lease, madeAt, records, signLaunch, stockCount } from "../lib/morphmints.mjs";
import { sendRaw } from "./send.mjs";

/** Test-run a transaction: what it costs its payer, and what an account it makes will hold. Refuses one that would fail. */
async function tryOut(conn, tx, owner, make, what) {
  const look = [owner, ...(make ? [make] : [])], before = await conn.getBalance(owner);
  const { value: s } = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "base64", addresses: look.map(String) } });
  if (s.err) throw new HttpError(409, /insufficient|0x1\b/i.test((s.logs || []).join(" ")) || s.err === "AccountNotFound" ? `Not enough SOL in your wallet for ${what}. Nothing was launched.` : `Solana refused ${what} in a test run. Nothing was launched. Try again.`);
  const [me, made] = s.accounts ?? [], left = me?.lamports ?? 0;
  return { costSol: (before - left) / 1e9, leftSol: left / 1e9, made: made ? { owner: new PublicKey(made.owner), data: Buffer.from(made.data[0], "base64") } : null };
}
async function settings(conn, b, owner, { minRaise }) {
  const { terms, errors } = cleanTerms(b.terms, minRaise), bad = Object.values(errors)[0];
  if (bad) throw new HttpError(400, `Those launch settings can't be used. ${bad}`);
  const there = await findConfig(conn, terms, minRaise);
  if (there) return { config: there.toBase58() };
  const config = pubkey(b.newConfig, "config"), tx = withPriority(await buildConfig(conn, { owner, config, terms }), await livePriority(conn));
  tx.feePayer = owner; tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false }), { made, costSol } = await tryOut(conn, VersionedTransaction.deserialize(raw), owner, config, "these settings");
  // what the program would really store, not what we meant to send
  const c = readAcc(made, "poolConfig", conn);
  if (!c || checkConfig(c, undefined, minRaise) || !sameTerms(c, terms)) throw new HttpError(400, "Those launch settings can't be used. Change a number a little and try again.");
  return { config: config.toBase58(), tx: raw.toString("base64"), costSol };
}

export default handle(async (req) => {
  if (req.method === "GET") {
    const mode = padMode(new URL(req.url).searchParams.get("t"));
    if (!mode) return { open: false };
    calm(req, "launch-state", 30);
    const conn = await connection(), [stock, preset, upgrade] = await Promise.all([stockCount(), presetReady(conn), upgradeKey(conn)]);
    return { open: stock > 0 && preset, upgrade };
  }
  if (req.method !== "POST") throw new HttpError(405, "GET or POST");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  if (b.mints) return addMints(b);
  const mode = padMode(b.t);
  if (!mode) throw new HttpError(404, "Not found.");
  calm(req, "launch", 15);
  const allow = (wallet) => { if (!mayLaunch(mode, wallet)) throw new HttpError(403, "This page is private. This wallet can't launch from it."); };
  const conn = await connection();
  if (b.drop) { await endLease(pubkey(b.mint, "coin").toBase58(), pubkey(b.publicKey, "wallet").toBase58(), { ip: ipOf(req) }); return {}; }
  if (b.signed) {
    const mint = pubkey(b.mint, "coin").toBase58(), { raw, config } = await signLaunch({ mint, raw: Buffer.from(String(b.signed), "base64") });
    const payer = VersionedTransaction.deserialize(raw).message.staticAccountKeys[0]; allow(payer); // (signLaunch has checked this wallet's signature)
    const rec = { mint, config, at: Date.now() };
    if (!(await records(mint)).some((r) => r.config === config)) await addRecord(rec); // before sending: a coin that launched is never missing from /pad
    try { await sendRaw(conn, raw); }
    catch (e) {
      // refused before it went out, and not because the same launch is there already: nothing of it is kept
      if (/simulation failed/i.test(e?.message ?? "") && !/already/i.test(e.message) && !madeAt(await conn.getAccountInfo(new PublicKey(mint)))) for (const undo of [dropRecord(rec), endLease(mint, String(payer), { sent: true })]) await undo.catch(() => {});
      throw e;
    }
    return { sig: bs58.encode(VersionedTransaction.deserialize(raw).signatures[0]), mint };
  }
  const owner = pubkey(b.publicKey, "wallet");
  allow(owner);
  if (!(await presetReady(conn))) throw new HttpError(503, "Launches are paused: Meteora's settings for the lock pool couldn't be confirmed. Nothing was launched.");
  if (!b.config) return settings(conn, b, owner, mode);

  const key = pubkey(b.config, "config");
  let c = null;
  for (let i = 0; i < 4 && !c; i++) { if (i) await new Promise((ok) => setTimeout(ok, 1000)); c = readAcc(await conn.getAccountInfo(key), "poolConfig", conn); } // (just made: this RPC can be a moment behind)
  if (!c) throw new HttpError(409, "Your settings aren't on Solana yet. Wait a moment, then press Launch again.");
  if (checkConfig(c, undefined, mode.minRaise) || !cheapFirstBuy(c)) throw new HttpError(400, "Those launch settings aren't Morph Liquidity's.");
  const buySol = b.devBuySol ? Number(b.devBuySol) : 0, badBuy = checkFirstBuy(buySol, readTerms(c).raisedSol);
  if (badBuy) throw new HttpError(400, badBuy);
  // Solana counts bytes, not letters: an emoji takes four
  if (Buffer.byteLength(clip(b.name, 32)) > 32 || Buffer.byteLength(clip(b.symbol, 10).toUpperCase()) > 10) throw new HttpError(400, "The name or ticker is too long for Solana. Emoji and accented letters take more room.");
  const { bad, ...links } = cleanLinks(b);
  if (bad.length) throw new HttpError(400, `That ${bad[0] === "twitter" ? "X" : bad[0]} link doesn't look right. Check it, or leave it empty.`);
  const address = await lease({ owner: owner.toBase58(), ip: ipOf(req), exists: async (a) => madeAt(await conn.getAccountInfo(new PublicKey(a))) });
  const id = Keypair.generate().publicKey.toBase58(); let saved = false;
  try {
    // the details get their own link id, so an address someone let go never brings along the last person's picture
    const meta = checkMeta({ ...b, ...links }, id, "https://morphliquidity.fun", address);
    const table = LOOKUP_TABLE ? (await conn.getAddressLookupTable(new PublicKey(LOOKUP_TABLE)).catch(() => null))?.value : null;
    const extra = [ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: await livePriority(conn) })];
    const { tx, buyLater } = await buildLaunch(conn, { owner, mint: new PublicKey(address), name: meta.name, symbol: meta.symbol, uri: meta.uri, buySol, config: { key, c }, table, extra, test: mode.test });
    const { costSol, leftSol } = await tryOut(conn, tx, owner, null, `this launch${buySol && !buyLater ? ` and your ${buySol} SOL first buy` : ""}`);
    if (buyLater && leftSol < buySol + 0.005) throw new HttpError(409, `Not enough SOL in your wallet for the launch (about ${costSol.toFixed(3)} SOL) and your ${buySol} SOL first buy. Nothing was launched.`);
    saved = true; await meta.save(); // only now: a launch that would fail stores nothing
    await bindLease(address, owner.toBase58(), creationOf(tx, address), undefined, undefined, key.toBase58(), id);
    return { tx: Buffer.from(tx.serialize()).toString("base64"), mint: address, costSol, buyLater };
  } catch (e) { if (saved) await removeMeta(id).catch(() => {}); await dropLease(address, owner.toBase58()).catch(() => {}); throw e; }
});
export const config = { path: "/api/morph-launch", rateLimit: { windowSize: 60, windowLimit: 30, aggregateBy: ["ip", "domain"] } };
