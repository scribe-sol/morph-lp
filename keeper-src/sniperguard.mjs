// Sniper transaction guard: checks a limit-order transaction against the exact action the Sniper planned
// (keeper-src/sniper.mjs) before anything signs it. Separate from txguard.mjs on purpose: txguard's DLMM_ALLOWED does NOT
// list the limit-order instructions, so the keeper's normal guard refuses them; only a transaction that also passes this
// check, for one planned action, could ever be signed once the Sniper is wired in.
//
// Allowed, and nothing else:
//   place_limit_order    the Sniper's one pool, with its reserve, mint and token program for that side (all read from
//                        chain by the keeper, poolInfo); owner = payer = sender = this wallet; the order account is the
//                        fresh one the builder made; the user token account is this wallet's own account for that side's
//                        mint (bid: wrapped SOL, ask: the coin); side, bins and amounts byte-for-byte the planned ones;
//                        no relative bin (absolute bins only). At most the planned SOL is wrapped, and only for a bid.
//   cancel_limit_order   the same pool, reserves, mints and token programs; owner = this wallet; both owner token accounts
//                        are this wallet's own; it cancels exactly the order's bins (all of them, so the close can't fail).
//   close_limit_order_if_empty   the same order; owner = rent receiver = this wallet.
//   initialize_bin_array (+ bitmap extension), only with allowBinArrayInit: paid by this wallet, for the keeper's pool.
//   compute budget (fee capped), memos, this wallet's own token accounts for the pool's two mints (create), wrapping and
//   unwrapping its own wrapped SOL.
// Signers: this wallet, plus the new order account on a place. Nobody else. Legacy transactions only, no durable nonce,
// fee payer set. The check runs on the compiled message itself (sniperMessage), and the keeper signs those exact bytes.
//
// Pure (no SDK): unit-tested in test/keeper-sniper-tx.test.mjs against transactions built by the real Meteora SDK code.
import { PublicKey, Transaction } from "@solana/web3.js";
import { PROGRAMS, priorityLamports, DEFAULT_MAX_PRIORITY_SOL } from "./txguard.mjs";

export const WSOL = "So11111111111111111111111111111111111111112";
// discriminators, from Meteora's DLMM IDL (lb_clmm 0.12.0, @meteora-ag/dlmm 1.9.14; unchanged in 1.9.16-rc.0)
export const LO_IX = { place: "6cb021ba92e501c5", cancel: "849c841f4328e861", close: "397c249b7ef95dab" };
const INIT_BIN_ARRAY = "235613b94ed44bd3", INIT_BITMAP_EXT = "2f9de2b40cf02147";
// account indexes, from the same IDL
export const PLACE_ACC = { pair: 0, reserve: 2, mint: 3, order: 4, payer: 5, owner: 6, user: 7, sender: 8, tokenProgram: 9 };
export const CANCEL_ACC = { pair: 0, reserveX: 2, reserveY: 3, mintX: 4, mintY: 5, order: 6, userX: 7, userY: 8, owner: 9, programX: 10, programY: 11 };
export const CLOSE_ACC = { order: 0, owner: 1, rent: 2 };
const MAX_BINS = 50;

const ata = (owner, mint, prog) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(prog).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(PROGRAMS.ATA))[0].toBase58();
const b58 = (k) => (typeof k === "string" ? k : k?.toBase58?.());

/** place_limit_order data → { ask, relative, bins: [{ id, amount (bigint) }] }, or null if it doesn't parse exactly. */
export function decodePlace(data) {
  try {
    const d = Buffer.from(data);
    if (d.subarray(0, 8).toString("hex") !== LO_IX.place) return null;
    let o = 8;
    const ask = d[o++];
    if (ask !== 0 && ask !== 1) return null;
    if (!d.subarray(o, o + 16).equals(Buffer.alloc(16))) return null; o += 16;
    const tag = d[o++];
    let relative = null;
    if (tag === 1) { relative = { activeId: d.readInt32LE(o), slippage: d.readInt32LE(o + 4) }; o += 8; } else if (tag !== 0) return null;
    const n = d.readUInt32LE(o); o += 4;
    if (n < 1 || n > MAX_BINS) return null;
    const bins = [];
    for (let i = 0; i < n; i++) { bins.push({ id: d.readInt32LE(o), amount: d.readBigUInt64LE(o + 4) }); o += 12; }
    const s = d.readUInt32LE(o); o += 4;
    if (s > 4) return null;
    o += 2 * s; // remaining_accounts_info slices: (accounts_type u8, length u8)
    if (o !== d.length) return null;
    return { ask: ask === 1, relative, bins };
  } catch { return null; }
}

/** cancel_limit_order data → bin ids, or null. */
export function decodeCancel(data) {
  try {
    const d = Buffer.from(data);
    if (d.subarray(0, 8).toString("hex") !== LO_IX.cancel) return null;
    let o = 8;
    const n = d.readUInt32LE(o); o += 4;
    if (n < 1 || n > MAX_BINS) return null;
    const bins = [];
    for (let i = 0; i < n; i++) { bins.push(d.readInt32LE(o)); o += 4; }
    const s = d.readUInt32LE(o); o += 4;
    if (s > 4) return null;
    o += 2 * s;
    if (o !== d.length) return null;
    return bins;
  } catch { return null; }
}

/**
 * The pool, as the keeper reads it from chain itself (DLMM lbPair + mints), never as a website says it is:
 * { pair, reserveX, reserveY, mintX, mintY, tokenProgramX, tokenProgramY } (base58). poolInfo(dlmm) builds it.
 */
export function poolInfo(dlmm) {
  return { pair: b58(dlmm.pubkey), reserveX: b58(dlmm.lbPair.reserveX), reserveY: b58(dlmm.lbPair.reserveY), mintX: b58(dlmm.tokenX.mint.address),
    mintY: b58(dlmm.tokenY.mint.address), tokenProgramX: b58(dlmm.tokenX.owner), tokenProgramY: b58(dlmm.tokenY.owner) };
}
const POOL_KEYS = ["pair", "reserveX", "reserveY", "mintX", "mintY", "tokenProgramX", "tokenProgramY"];
const TOKEN_PROGRAMS = new Set([PROGRAMS.TOKEN, PROGRAMS.TOKEN22]);

/**
 * null if `tx` (legacy web3.js Transaction) does exactly the planned action for `me` on `pool`, else the reason it
 * doesn't. Never throws. expect: { kind: "place", side: "bid"|"ask", order (new order pubkey), bins: [{ id, amount (base
 * units: bigint, string or integer) }] } or { kind: "cancel", order, bins: [ids] }.
 * opts: { me, pool (poolInfo: the one pool this Sniper acts on), maxPrioritySol, allowBinArrayInit }.
 */
export function checkSniperTx(tx, expect, opts = {}) { return sniperMessage(tx, expect, opts).why; }

/**
 * The same check, done on the message as it will be signed: the transaction is compiled ONCE, the instructions are read
 * back from that compiled message and checked, and { why: null, bytes } returns exactly those message bytes. The keeper
 * signs `bytes` (nacl/ed25519 over the message), never the transaction object again, so nothing can change between the
 * check and the signature (a durable nonce, a fee payer filled in later, an object whose instructions change).
 * Returns { why: reason, bytes: null } when refused.
 */
export function sniperMessage(tx, expect, opts = {}) {
  try {
    const pre = precheck(tx);
    if (pre) return { why: pre, bytes: null };
    const msg = tx.compileMessage();
    const view = Transaction.populate(msg);
    const why = check(view, msg, expect, opts);
    return why ? { why, bytes: null } : { why: null, bytes: msg.serialize() };
  } catch (e) { return { why: `unreadable transaction or settings (${String(e?.message || e).slice(0, 80)})`, bytes: null }; }
}

function precheck(tx) {
  if (!tx || typeof tx !== "object" || tx.version !== undefined || "message" in tx || typeof tx.compileMessage !== "function") return "only legacy transactions are checked";
  if (tx.nonceInfo) return "durable-nonce transactions are refused (they add an instruction of their own)";
  if (!tx.feePayer) return "no fee payer set: refused (the first signature slot would pay)";
  return null;
}

// tx here is the transaction read back from the compiled message (Transaction.populate), msg that message
function check(tx, msg, expect, { me, pool, maxPrioritySol = DEFAULT_MAX_PRIORITY_SOL, allowBinArrayInit = false } = {}) {
  if (!pool || typeof pool !== "object" || !POOL_KEYS.every((k) => typeof pool[k] === "string" && pool[k])) return "no pool: the Sniper only acts on its own pool, read from chain";
  if (pool.mintY !== WSOL || pool.mintX === WSOL) return "the Sniper needs the coin as token X and SOL as token Y";
  if (!TOKEN_PROGRAMS.has(pool.tokenProgramX) || !TOKEN_PROGRAMS.has(pool.tokenProgramY)) return "unknown token program";
  if (!expect || (expect.kind !== "place" && expect.kind !== "cancel")) return "no planned action to check against";
  me = new PublicKey(me).toBase58();
  const order = b58(expect.order);
  if (!order) return "no order account";
  if (b58(tx.feePayer) !== me) return "not paid by this wallet";
  const okSigner = (s) => s === me || (expect.kind === "place" && s === order);
  // every signature the message asks for: this wallet (first: it pays), and on a place the new order account
  const ks = msg.accountKeys.map((x) => x.toBase58());
  if (ks[0] !== me) return "not paid by this wallet";
  for (let j = 0; j < msg.header.numRequiredSignatures; j++) if (!okSigner(ks[j])) return "the signed message asks someone else to sign (a signature slot for someone other than this wallet)";
  const fee = priorityLamports(tx.instructions);
  if (fee > maxPrioritySol * 1e9) return `priority fee ${(fee / 1e9).toFixed(6)} SOL is above the ${maxPrioritySol} SOL limit`;
  let want;
  if (expect.kind === "place") {
    if (expect.side !== "bid" && expect.side !== "ask") return "unknown side";
    if (!Array.isArray(expect.bins) || !expect.bins.length || expect.bins.length > MAX_BINS) return "bad planned bins";
    try { want = expect.bins.map((b) => ({ id: b.id, amount: BigInt(b.amount) })); } catch { return "bad planned amounts"; }
    if (!want.every((b, k) => Number.isInteger(b.id) && b.amount > 0n && (k === 0 || b.id > want[k - 1].id))) return "planned bins must be increasing with positive amounts";
  } else if (!Array.isArray(expect.bins) || !expect.bins.length || !expect.bins.every(Number.isInteger)) return "bad planned bins";

  // signers: this wallet, and on a place the new order account; nobody else
  for (const ix of tx.instructions) for (const k of ix.keys) if (k.isSigner && !okSigner(k.pubkey.toBase58())) return `signed by someone other than this wallet (${k.pubkey.toBase58().slice(0, 6)}…)`;

  const myX = ata(me, pool.mintX, pool.tokenProgramX), myY = ata(me, pool.mintY, pool.tokenProgramY);
  const myWsol = ata(me, WSOL, PROGRAMS.TOKEN);

  let places = 0, cancels = 0, closes = 0, wrapped = 0n;
  for (const [i, ix] of tx.instructions.entries()) {
    const pid = ix.programId.toBase58(), d = Buffer.from(ix.data), k = ix.keys.map((x) => x.pubkey.toBase58());
    const where = `instruction ${i + 1}`;
    if (pid === PROGRAMS.CB) { if (![2, 3].includes(d[0])) return `${where}: unexpected compute-budget instruction`; continue; }
    if (pid === PROGRAMS.MEMO || pid === PROGRAMS.MEMO_V1) continue;
    if (pid === PROGRAMS.SYSTEM) {
      if (d.length !== 12 || d.readUInt32LE(0) !== 2 || k[0] !== me || k[1] !== myWsol) return `${where}: SOL transfer to someone else`;
      wrapped += d.readBigUInt64LE(4);
      continue;
    }
    if (pid === PROGRAMS.TOKEN || pid === PROGRAMS.TOKEN22) {
      if (d[0] === 17 && k[0] === myWsol) continue; // SyncNative of this wallet's wrapped SOL
      if (d[0] === 9 && k[0] === myWsol && k[1] === me && k[2] === me) continue; // unwrap: close own wrapped SOL to this wallet
      return `${where}: token instruction ${d[0]} is not allowed`;
    }
    if (pid === PROGRAMS.ATA) {
      // create (idempotent) this wallet's own account for one of the pool's two mints
      if (!(d.length === 0 || d[0] === 0 || d[0] === 1) || k[0] !== me || k[2] !== me || (k[1] !== myX && k[1] !== myY)) return `${where}: token account for someone else`;
      continue;
    }
    if (pid !== PROGRAMS.DLMM) return `${where}: program ${pid} is not allowed`;
    const disc = d.subarray(0, 8).toString("hex");
    if (disc === INIT_BIN_ARRAY || disc === INIT_BITMAP_EXT) {
      if (!allowBinArrayInit) return `${where}: would create a Meteora bin array (rent paid by this wallet); not allowed for this order`;
      if (k[0] !== pool.pair || k[2] !== me) return `${where}: bin array for another pool or paid by someone else`;
      continue;
    }
    if (expect.kind === "place" && disc === LO_IX.place) {
      places++;
      const A = PLACE_ACC, ask = expect.side === "ask";
      if (k[A.pair] !== pool.pair) return `${where}: a Meteora pool that isn't this Sniper's`;
      if (k[A.reserve] !== (ask ? pool.reserveX : pool.reserveY)) return `${where}: tokens would go to an account that isn't the pool's ${ask ? "coin" : "SOL"} reserve`;
      if (k[A.mint] !== (ask ? pool.mintX : pool.mintY)) return `${where}: a ${expect.side} must ${ask ? "put in the coin" : "put in SOL"}`;
      if (k[A.tokenProgram] !== (ask ? pool.tokenProgramX : pool.tokenProgramY)) return `${where}: wrong token program`;
      if (k[A.order] !== order) return `${where}: not the order account this action made`;
      if (k[A.payer] !== me || k[A.owner] !== me || k[A.sender] !== me) return `${where}: owner, payer and sender must all be this wallet`;
      if (k[A.user] !== (ask ? myX : myY)) return `${where}: tokens from an account that isn't this wallet's`;
      const p = decodePlace(d);
      if (!p) return `${where}: order data doesn't parse`;
      if (p.relative) return `${where}: relative bins are not used by the Sniper`;
      if (p.ask !== ask) return `${where}: wrong side`;
      if (p.bins.length !== want.length || p.bins.some((b, j) => b.id !== want[j].id || b.amount !== want[j].amount)) return `${where}: bins or amounts differ from the plan`;
      continue;
    }
    if (expect.kind === "cancel" && disc === LO_IX.cancel) {
      cancels++;
      const A = CANCEL_ACC;
      if (k[A.pair] !== pool.pair || k[A.reserveX] !== pool.reserveX || k[A.reserveY] !== pool.reserveY) return `${where}: a Meteora pool that isn't this Sniper's`;
      if (k[A.mintX] !== pool.mintX || k[A.mintY] !== pool.mintY || k[A.programX] !== pool.tokenProgramX || k[A.programY] !== pool.tokenProgramY) return `${where}: mints or token programs aren't the pool's`;
      if (k[A.order] !== order) return `${where}: not the planned order`;
      if (k[A.owner] !== me) return `${where}: owner must be this wallet`;
      if (k[A.userX] !== myX || k[A.userY] !== myY) return `${where}: proceeds would go to an account that isn't this wallet's`;
      const bins = decodeCancel(d);
      if (!bins || bins.length !== expect.bins.length || bins.some((b, j) => b !== expect.bins[j])) return `${where}: must cancel exactly the order's bins`;
      continue;
    }
    if (expect.kind === "cancel" && disc === LO_IX.close) {
      closes++;
      const A = CLOSE_ACC;
      if (k[A.order] !== order || k[A.owner] !== me || k[A.rent] !== me) return `${where}: the order's rent would go to another wallet`;
      continue;
    }
    return `${where}: Meteora instruction not allowed for this Sniper action`;
  }
  if (expect.kind === "place") {
    if (places !== 1) return `expected exactly one place_limit_order, found ${places}`;
    const total = want.reduce((t, b) => t + b.amount, 0n);
    if (expect.side === "ask" && wrapped > 0n) return "a take-profit must not move SOL";
    if (wrapped > total) return "wraps more SOL than the order puts in";
  } else {
    if (cancels !== 1) return `expected exactly one cancel_limit_order, found ${cancels}`;
    if (closes > 1) return "more than one close";
    if (wrapped > 0n) return "a cancel must not move SOL";
  }
  return null;
}
