// MORPH Eats: a cut of Morph's launchpad fees buys MORPH in its main pool and burns it. Swap, burn and memo are one transaction,
// built here unsigned, for the one wallet that may send it: the treasury, where the fees arrive. All three happen, or none.
//
// Everything is read from chain, from one list: the history of the treasury's wrapped-SOL account. Every fee lands there and every
// buy is paid from there, also when the account was closed and opened again in between. Fees are what the graduation program paid
// in; buys are transactions of the treasury that pass readEat(). One small record (Netlify Blobs) keeps both, and how far the
// reading got. Strangers can put dust in that history, so it is read in steps that are kept; nothing is bought until all of it is read.
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { createSyncNativeInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import { MEMO_ID, TOKEN22_ID, TOKEN_ID, ixDisc } from "./bond.mjs";
import { burnIx } from "./burn.mjs";
import { DLMM, HttpError, LBCLMM_PROGRAM_IDS, capCompute, livePriority, oneComputeBudget, snapCompute, withPriority } from "./dlmm.mjs";
import { cleanErrorText } from "./errtext.mjs";
import { GRAD_PROGRAM } from "./morphterms.mjs";
import { TEST_KEY } from "./morphtest.mjs";
import { fitCompute } from "./rebalance.mjs";
import { HOLDER_MINT } from "./holder.mjs";
import { quoteBuy, stillGood } from "./swapquote.mjs";

/** The owner's two choices, and what never changes. */
export const EATS = Object.freeze({
  cutBps: 5000,    // of Morph's own launchpad fees: this part buys MORPH (5000 = 50%)
  burnBps: 10000,  // of the MORPH a buy is sure to bring: this part is burned (10000 = all of it, 0 = none)
  // (keepLamports: ordinary SOL a buy leaves in the wallet, for fees)
  slippagePct: 1, minLamports: 1_000_000n, keepLamports: 50_000_000n, memo: "MORPH Eats",
  mint: HOLDER_MINT, pool: "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", treasury: "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX", program: GRAD_PROGRAM,
  since: Date.UTC(2026, 11, 25) / 1000, // the graduation program went on chain that day: nothing came in before
});
export const EATS_OPEN = process.env.MORPH_EATS_OPEN === "1";
/** Whether a request comes from the owner's private page (its address is TEST_KEY, also after the launchpad opened). */
export const isOwnerPage = (t) => !!TEST_KEY && t === TEST_KEY;

const WSOL = "So11111111111111111111111111111111111111112", CB = ComputeBudgetProgram.programId.toBase58(), ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", DLMM_ID = LBCLMM_PROGRAM_IDS["mainnet-beta"];
const MEMO = MEMO_ID.toBase58(), TOKENS = [TOKEN_ID, TOKEN22_ID].map(String);
const ata = (owner, mint, program = TOKEN_ID) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, new PublicKey(program)).toBase58();
const SPLIT = ixDisc("split_fees");

// ---------------------------------------------------------------- reading transactions
/** A transaction from getTransaction → { ok, signers, ixs: [{ program, accounts, data, inner }] }, whatever its version. */
function plainTx(t) {
  const m = t.transaction.message, keys = m.getAccountKeys({ accountKeysFromLookups: t.meta?.loadedAddresses }).keySegments().flat().map(String);
  const inner = new Map((t.meta?.innerInstructions ?? []).map((x) => [x.index, x.instructions.map((i) => ({ program: keys[i.programIdIndex], accounts: i.accounts.map((a) => keys[a]), data: Buffer.from(bs58.decode(i.data)) }))]));
  return { ok: !!t.meta && t.meta.err === null, signers: keys.slice(0, m.header.numRequiredSignatures),
    ixs: m.compiledInstructions.map((x, i) => ({ program: keys[x.programIdIndex], accounts: [...x.accountKeyIndexes].map((a) => keys[a]), data: Buffer.from(x.data), inner: inner.get(i) ?? [] })) };
}
/** A token transfer inside an instruction: { from, to, raw }, or null. */
function transferOf({ program, accounts, data }) {
  if (!TOKENS.includes(program) || data.length < 9 || (data[0] !== 3 && data[0] !== 12)) return null;
  return { from: accounts[0], to: accounts[data[0] === 12 ? 2 : 1], raw: data.readBigUInt64LE(1) };
}
const moved = (ixs, f) => ixs.map(transferOf).filter((x) => x && f(x)).reduce((n, x) => n + x.raw, 0n);
/** Lamports the graduation program paid Morph in this transaction. The creator's half counts for nothing, also when the
 *  creator is the treasury itself (a coin of ours). SOL that reached the account in any other way isn't a launchpad fee. */
export function feesIn(t, e = EATS) {
  const tx = plainTx(t), to = ata(e.treasury, WSOL); if (!tx.ok) return 0n;
  return tx.ixs.filter((x) => x.program === e.program).reduce((n, x) => {
    const got = moved(x.inner, (m) => m.to === to), both = x.data.subarray(0, 8).equals(SPLIT) && x.accounts[4] === x.accounts[5];
    return n + (both ? got - got / 2n : got);
  }, 0n);
}
/** What a transaction ate: { eat: { sig, at, slot, sol, bought, burned } } (lamports and raw MORPH, as strings), or { why } it doesn't count. */
export function readEat(sig, t, e = EATS) {
  const no = (why) => ({ why }), tx = plainTx(t);
  if (!tx.ok) return no("That transaction failed, so nothing was bought or burned.");
  if (!tx.signers.includes(e.treasury)) return no("That transaction wasn't signed by the treasury.");
  if (!tx.ixs.some((x) => x.program === MEMO && x.data.toString("utf8") === e.memo)) return no(`That transaction doesn't carry the "${e.memo}" memo.`);
  const swaps = tx.ixs.filter((x) => x.program === DLMM_ID);
  if (swaps.length !== 1 || swaps[0].accounts[0] !== e.pool) return no("That transaction isn't one buy in Morph's main pool.");
  // (a wallet may add steps of its own, like Phantom's balance checks: they change none of these numbers)
  const burns = tx.ixs.filter((x) => TOKENS.includes(x.program) && x.data[0] === 15 && x.accounts[1] === e.mint && x.accounts[2] === e.treasury);
  const from = ata(e.treasury, WSOL), mine = TOKENS.map((p) => ata(e.treasury, e.mint, p)), sol = moved(swaps[0].inner, (m) => m.from === from), bought = moved(swaps[0].inner, (m) => mine.includes(m.to)), burned = burns.reduce((n, x) => n + x.data.readBigUInt64LE(1), 0n);
  if (!(sol > 0n && bought > 0n)) return no("That transaction didn't buy MORPH with the treasury's wrapped SOL.");
  if (burned > bought) return no("That transaction burned more than it bought.");
  if (e.burnBps > 0 && burned === 0n) return no("That transaction didn't burn what it bought.");
  return { eat: { sig, at: (t.blockTime ?? 0) * 1000, slot: t.slot, sol: String(sol), bought: String(bought), burned: String(burned) } };
}

// ---------------------------------------------------------------- the record
// fees: lamports. eats: every buy found. to: the newest final transaction with everything up to it read. walk: a reading on its way
// back from `top` to there, which got as far as `at` (`prev`: the one just newer than that). pending: the last buy built, while it could still land.
const KEY = "ledger-2", fresh = () => ({ v: 2, fees: "0", eats: [], to: null, walk: null, read: 0, pending: null });
export const saved = (store) => store.get(KEY, { type: "json" });
/** Change the record; two at once: the second does it again on top of the first. fn returns the new record, or null for no change. */
export async function change(store, fn) {
  for (let i = 0; i < 5; i++) {
    const old = await store.getWithMetadata(KEY, { type: "json" }), next = await fn(old?.data ?? null);
    if (!next) return old?.data ?? null;
    if ((await store.setJSON(KEY, next, old?.etag ? { onlyIfMatch: old.etag } : { onlyIfNew: true }))?.modified !== false) return next;
  }
  throw new HttpError(503, "The record is busy. Try again in a moment.");
}
// (the last buy built is settled by the one that is exactly it; any other leaves it waiting)
const withEat = (doc, eat) => (doc.eats.some((x) => x.sig === eat.sig) ? null : { ...doc, eats: [...doc.eats, eat].sort((a, b) => a.slot - b.slot), pending: doc.pending && eat.sol === doc.pending.sol && eat.burned === doc.pending.burned ? null : doc.pending });
const TX = { maxSupportedTransactionVersion: 1, commitment: "confirmed" }; // (the newest version @solana/web3.js 1.99 can decode)
/** Whether a transaction in a format we can't decode is surely none of ours: the treasury didn't sign it, and its SOL, ordinary and
 *  wrapped together, didn't drop. Every buy needs its signature. If it paid in a fee, that isn't counted: the budget is then too
 *  small, never too big. Anything missing from the answer means no. */
export function surelyForeign(r, e = EATS) {
  const m = r?.transaction?.message, keys = [...(m?.accountKeys ?? []), ...(r?.meta?.loadedAddresses?.writable ?? []), ...(r?.meta?.loadedAddresses?.readonly ?? [])], signers = m?.header?.numRequiredSignatures, { preBalances: a, postBalances: b } = r?.meta ?? {};
  if (!keys.every((k) => typeof k === "string") || !(signers >= 1) || !Array.isArray(a) || a.length !== keys.length || b?.length !== keys.length || !keys.includes(ata(e.treasury, WSOL))) return false;
  const mine = keys.flatMap((k, i) => (k === e.treasury || k === ata(e.treasury, WSOL) ? [i] : [])), sum = (l) => mine.reduce((n, i) => n + l[i], 0);
  return !keys.slice(0, signers).includes(e.treasury) && sum(b) >= sum(a);
}
/** One transaction, null when Solana doesn't have it, { foreign: true } for one in a future format that is surely none of ours. */
async function fetchOne(conn, sig, e) {
  try { return await conn.getTransaction(sig, TX); } catch (first) {
    // refused, or not understood here: the plain answer, whatever its version, is enough to tell whether it can be ours.
    // A format we do know only failed to arrive (it may be a fee): asked once more, never passed over
    const r = await conn._rpcRequest("getTransaction", [sig, { ...TX, maxSupportedTransactionVersion: 255, encoding: "json" }]).catch(() => null);
    if (r?.result?.version > TX.maxSupportedTransactionVersion) { if (surelyForeign(r.result, e)) return { foreign: true }; }
    else { const again = await conn.getTransaction(sig, TX).catch(() => null); if (again) return again; }
    console.error("eats: unreadable transaction", sig, cleanErrorText(first?.message ?? first, 300));
    throw new HttpError(503, "One of the wallet's transactions can't be read right now, so nothing can be bought until it can. Try again in a minute.");
  }
}
/** Transactions by signature, or an error: one that can't be read is never counted as empty. */
async function fetchAll(conn, sigs, e) {
  const out = [];
  for (let i = 0; i < sigs.length; i += 10) out.push(...(await Promise.all(sigs.slice(i, i + 10).map((s) => fetchOne(conn, s, e)))));
  if (out.some((t) => !t)) throw new HttpError(503, "Solana didn't return every transaction just now. Try again in a minute.");
  return out;
}
const AT_ONCE = 200;
/** One step of reading: { next (the record after it), complete (nothing is left unread), n (transactions fetched) }. */
async function step(conn, d, e) {
  // what is already final when this starts; the history has to come from a node that is at least there
  const tip = await conn.getEpochInfo("finalized"), page = await conn.getSignaturesForAddress(new PublicKey(ata(e.treasury, WSOL)), { limit: 2 * AT_ONCE, minContextSlot: tip.absoluteSlot, ...(d.walk ? { before: d.walk.at } : {}) }, "confirmed");
  // "nothing older" ends a first reading for good, so it takes more than one empty answer: asked again from one step earlier, the
  // answer must hold the last transaction read and nothing after it. A node that forgot its past can't give that
  if (d.walk && !d.to && !page.length) {
    const again = await conn.getSignaturesForAddress(new PublicKey(ata(e.treasury, WSOL)), { limit: 2 * AT_ONCE, minContextSlot: tip.absoluteSlot, ...(d.walk.prev ? { before: d.walk.prev } : {}) }, "confirmed");
    if (again.at(-1)?.signature !== d.walk.at || again.length === 2 * AT_ONCE) throw new HttpError(503, "Solana's answer about the oldest transactions wasn't complete. What was read is kept. Try again in a minute.");
  }
  const end = page.findIndex((x) => (d.to ? x.slot <= d.to.slot : x.blockTime && x.blockTime < e.since));
  if (d.to && (end < 0 ? !page.length : page[end].slot !== d.to.slot)) throw new HttpError(503, "Solana's history couldn't be read back to where it was left. Nothing can be bought until it can. Try again in a minute.");
  const list = end < 0 ? page : page.slice(0, end), final = d.walk ? 0 : list.findIndex((x) => x.confirmationStatus === "finalized"), head = final < 0 ? list : list.slice(0, final), rest = list.slice(head.length), take = rest.slice(0, AT_ONCE);
  const newest = head.slice(0, AT_ONCE).filter((x) => !x.err), older = take.filter((x) => !x.err), txs = await fetchAll(conn, [...newest, ...older].map((x) => x.signature), e);
  let next = { ...d, read: d.read + take.length };
  txs.forEach((t, i) => {
    if (t.foreign) return;
    const eat = readEat((newest[i] ?? older[i - newest.length]).signature, t, e).eat; if (eat) next = withEat(next, eat) ?? next;
    if (i >= newest.length) next.fees = String(BigInt(next.fees) + feesIn(t, e)); // a buy counts at once, a fee only when it's final
  });
  const spot = (x) => ({ sig: x.signature, slot: x.slot }), done = take.length === rest.length && (end >= 0 || !page.length);
  if (done) { next.to = d.walk?.top ?? (rest[0] ? spot(rest[0]) : d.to); next.walk = null; } else if (take.length) next.walk = { top: d.walk?.top ?? spot(rest[0]), at: take.at(-1).signature, prev: (take.at(-2)?.signature ?? d.walk?.at) || null };
  const complete = done && !d.walk && head.length <= AT_ONCE;
  // the last buy never landed: its blockhash is over for good, and everything up to after that is read. Decided and written on the same record
  if (complete && next.pending && tip.blockHeight > next.pending.last + 30) next.pending = null;
  return { next, complete, n: txs.length };
}
/** The record brought further: { doc, complete }. A long history takes several calls. */
export async function sync(conn, store, e = EATS) {
  let doc, complete = false;
  for (let i = 0, n = 0; i < 4 && !complete && n < AT_ONCE; i++) doc = await change(store, async (old) => { const r = await step(conn, old ?? fresh(), e); complete = r.complete; n += r.n; return JSON.stringify(r.next) === JSON.stringify(old) ? null : r.next; });
  return { doc, complete };
}
/** Lamports that may still be spent: the cut of what came in, less what was eaten. Never below 0. */
export function budget(doc, e = EATS) { const left = (BigInt(doc.fees) * BigInt(e.cutBps)) / 10_000n - doc.eats.reduce((n, x) => n + BigInt(x.sol), 0n); return left > 0n ? left : 0n; }

/** Record one transaction, once it's on chain and passes. The same one twice changes nothing: { eat, added }. */
export async function record(conn, store, sig, e = EATS) {
  const t = await fetchOne(conn, sig, e);
  if (t?.foreign) throw new HttpError(409, "That transaction wasn't signed by the treasury.");
  if (!t) throw new HttpError(404, "Solana doesn't have that transaction yet. Try again in a few seconds.");
  const { eat, why } = readEat(sig, t, e); if (!eat) throw new HttpError(409, why);
  let added = false;
  await change(store, async (old) => { const next = withEat(old ?? fresh(), eat); added = !!next; return next; });
  return { eat, added };
}
// ---------------------------------------------------------------- the buy
// (an address whose account was closed can hold plain SOL somebody sent there: that isn't a token account)
const isToken = (a) => !!a && TOKENS.includes(a.owner.toBase58()), rawOf = (a) => (isToken(a) ? a.data.readBigUInt64LE(64) : 0n), sol = (l) => +(Number(l) / 1e9).toFixed(6), big = (x) => (x > 0n ? x : 0n), less = (a, b) => (a < b ? a : b);
/** Wrapped SOL an account really holds: all its SOL but the rent. More than it says when somebody sent some without telling the token
 *  program. When it has to be made first, SOL that lies there already pays the rent, and what's over is wrapped SOL from the start. */
const heldBy = (a, rent) => (isToken(a) ? BigInt(a.lamports) - a.data.readBigUInt64LE(113) : big(BigInt(a?.lamports ?? 0) - rent)), rentFor = (a, rent) => (isToken(a) ? 0n : big(rent - BigInt(a?.lamports ?? 0)));
/** A buy of `lamports` (left out: all that may be spent). What the wrapped fees don't cover any more is wrapped from the wallet's
 *  ordinary SOL, exactly that. build: also the unsigned transaction, checked in a test run; wrapSeen: the ordinary part the owner saw. */
export async function planEat(conn, store, { lamports = null, minOutSeen = 0, wrapSeen = 0n, build = false }, e = EATS) {
  const { doc, complete } = await sync(conn, store, e);
  if (!complete) { if (build) throw new HttpError(503, "New transactions have to be read first. Look at the numbers again."); return { reading: true, read: doc.read }; }
  if (doc.pending) throw new HttpError(409, "A buy was prepared a moment ago and could still go through. Wait about a minute and a half, then try again.");
  const left = budget(doc, e), owner = new PublicKey(e.treasury), from = ata(owner, WSOL), [[wallet, wrapped], rent] = await Promise.all([conn.getMultipleAccountsInfo([owner, new PublicKey(from)]), conn.getMinimumBalanceForRentExemption(165).then(BigInt)]), has = heldBy(wrapped, rent), due = rentFor(wrapped, rent), own = big(BigInt(wallet?.lamports ?? 0) - e.keepLamports - due);
  const info = { feesSol: sol(doc.fees), cutPct: e.cutBps / 100, leftSol: sol(left), leftLamports: String(left) }, want = lamports ?? less(left, has + own);
  if (want > left) throw new HttpError(409, `Only ${sol(left)} SOL of launchpad fees may be spent right now. Nothing was built.`);
  if (want > has + own) throw new HttpError(409, `The wallet has ${sol(has + own)} SOL for this, wrapped and ordinary, with ${sol(e.keepLamports)} kept for fees. Nothing was built.`);
  if (want < e.minLamports) return { ...info, quote: null, why: left < e.minLamports ? "There is nothing to eat yet." : has + own < e.minLamports ? `${sol(left)} SOL may be spent, but the wallet doesn't have it, with ${sol(e.keepLamports)} SOL kept for fees.` : `The smallest buy is ${sol(e.minLamports)} SOL.` };
  const dlmm = await DLMM.create(conn, new PublicKey(e.pool), { skipSolWrappingOperation: true }), { q, quote, keys } = await quoteBuy(dlmm, want, e.slippagePct);
  if (!keys.outToken.equals(new PublicKey(e.mint))) throw new HttpError(502, "That isn't the MORPH pool. Nothing was built.");
  const token = dlmm.tokenX.publicKey.equals(keys.outToken) ? dlmm.tokenX : dlmm.tokenY, burn = (BigInt(q.minOutAmount.toString()) * BigInt(e.burnBps)) / 10_000n, account = ata(owner, e.mint, token.owner);
  const spent = BigInt(q.consumedInAmount.toString()), wrap = big(spent - has), synced = wrap > 0n || has !== rawOf(wrapped);
  const [coins, rent2] = await Promise.all([conn.getAccountInfo(new PublicKey(account)), conn.getMinimumBalanceForRentExemption(170).then(BigInt)]), rentLamports = due + rentFor(coins, rent2);
  const plan = { ...info, rentSol: sol(rentLamports), lamports: String(want), burn: Number(burn) / 10 ** token.mint.decimals, quote, wrappedSol: sol(spent - wrap), ownSol: sol(wrap), wrapLamports: String(wrap) };
  if (!build) return plan;
  stillGood(quote.minOutCoin, Number(minOutSeen));
  if (wrap > BigInt(wrapSeen)) throw new HttpError(409, `This would now take ${sol(wrap)} SOL of your ordinary SOL, more than you saw. Nothing was built. Look at the numbers again.`);
  const tx = await dlmm.swap({ ...keys, user: owner });
  if (synced) tx.instructions.splice(tx.instructions.findIndex((i) => i.programId.toBase58() === DLMM_ID), 0, ...(wrap > 0n ? [SystemProgram.transfer({ fromPubkey: owner, toPubkey: new PublicKey(from), lamports: wrap })] : []), createSyncNativeInstruction(new PublicKey(from)));
  if (burn > 0n) tx.add(burnIx({ program: token.owner, account, mint: e.mint, owner, raw: burn, decimals: token.mint.decimals }));
  tx.add(new TransactionInstruction({ programId: MEMO_ID, keys: [{ pubkey: owner, isSigner: true, isWritable: false }], data: Buffer.from(e.memo) }));
  oneComputeBudget(tx); capCompute(tx, 400_000); withPriority(tx, await livePriority(conn, [dlmm.pubkey]));
  tx.feePayer = owner; const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed"); tx.recentBlockhash = blockhash; tx.lastValidBlockHeight = lastValidBlockHeight;
  onlyThese(tx, { owner, from, account, token: token.owner, wrap, synced });
  await fitCompute(conn, tx, 1_400_000); snapCompute(tx);
  await tryIt(conn, tx, { owner, from, account, spent, wrap, synced, rent });
  // from here it can land for as long as its blockhash lives: one at a time, and still within what's left
  await change(store, (d) => { if (!d || d.pending || d.eats.length !== doc.eats.length || spent > budget(d, e)) throw new HttpError(409, "Another buy was just prepared. Wait about a minute and a half, then try again."); return { ...d, pending: { sol: String(spent), burned: String(burn), last: lastValidBlockHeight } }; });
  return { ...plan, tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64") };
}
/** Every step is one that belongs there: the swap, the burn and the memo; at most one transfer, of exactly `wrap`, from the wallet to its
 *  own wrapped-SOL account, and one sync of that account. Nothing closes an account or sends anything anywhere else. */
function onlyThese(tx, { owner, from, account, token, wrap, synced }) {
  const key = (i, n) => i.keys[n]?.pubkey.toBase58(), me = owner.toBase58(), count = { swap: 0, burn: 0, memo: 0, wrap: 0, sync: 0 };
  const ok = tx.instructions.every((i) => {
    const p = i.programId.toBase58(), d = i.data;
    if (p === CB) return true;
    if (p === ATA) return d.length === 1 && d[0] === 1 && key(i, 0) === me && [from, account].includes(key(i, 1)) && key(i, 2) === me;
    if (p === DLMM_ID) return ++count.swap === 1;
    if (p === MEMO) return ++count.memo === 1;
    if (p === SystemProgram.programId.toBase58()) return ++count.wrap === 1 && wrap > 0n && d.length === 12 && d.readUInt32LE(0) === 2 && d.readBigUInt64LE(4) === wrap && key(i, 0) === me && key(i, 1) === from;
    if (p === TOKENS[0] && d.length === 1 && d[0] === 17) return ++count.sync === 1 && key(i, 0) === from;
    return i.programId.equals(token) && d[0] === 15 && key(i, 0) === account && ++count.burn === 1;
  });
  if (!ok || count.swap !== 1 || count.memo !== 1 || !!count.wrap !== wrap > 0n || !!count.sync !== synced) throw new HttpError(502, "The transaction holds a step that doesn't belong there. Nothing was built.");
}
/** A test run, looked at afterwards. Wrapped SOL: exactly what was there, plus what was wrapped, less the buy. Ordinary SOL: what was
 *  wrapped, the fee and the rent of a new account, no more. And no MORPH he had before is gone. */
async function tryIt(conn, tx, { owner, from, account, spent, wrap, synced, rent }) {
  const keys = [owner, new PublicKey(from), new PublicKey(account)], [me, w, m] = await conn.getMultipleAccountsInfo(keys), { value: r } = await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, accounts: { encoding: "base64", addresses: keys.map(String) } });
  if (r.err) throw new HttpError(409, "Solana refused this buy in a test run. Nothing was sent. Try again.");
  const [me2, w2, m2] = r.accounts ?? [], raw = (a) => (a ? Buffer.from(a.data[0], "base64").readBigUInt64LE(64) : 0n), room = 3_000_000n + rentFor(w, rent) + (isToken(m) ? 0n : 2n * rent);
  if (!me2 || raw(w2) !== (synced ? heldBy(w, rent) : rawOf(w)) + wrap - spent || raw(m2) < rawOf(m) || BigInt(me.lamports) - BigInt(me2.lamports) > wrap + room) throw new HttpError(409, "In a test run the balances didn't come out as they should, or something else moved in the wallet meanwhile. Nothing was sent. Try again.");
}
