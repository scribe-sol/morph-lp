// DLMM Pro transaction guard (beta): checks every transaction netlify/lib/dlmmpro.mjs builds for this keeper before it
// signs one. Separate from txguard.mjs on purpose: txguard doesn't know the DLMM Pro program, so the keeper's normal
// guard refuses it; only a transaction that passes this check, for one owner-asked open or close, can be signed.
//
// Allowed, and nothing else:
//   open (the owner set dlmmPro.open):  open_position, expand_position, add_liquidity_by_weight
//   close (the owner set dlmmPro.close): refresh_fees_and_rewards, claim_fee, remove_liquidity_by_bps, remove_position,
//                                        close_position
//   For every one of them: the keeper's DLMM Pro pool; the position of THIS keeper's position NFT and this wallet's own
//   NFT account for it; owner / payer / signer = this wallet; tokens only from and back into this wallet's own token
//   accounts for the pool's two mints; rent back to this wallet.
//   Around them: compute budget (priority fee capped), this wallet's own token accounts for the pool's two mints
//   (create), wrapping SOL into its own wrapped-SOL account (open only, at most the SOL asked for) and unwrapping it.
// Signers: this wallet, plus the position NFT's new mint on an open. Nobody else. Legacy transactions only, no durable
// nonce, fee payer set. The check runs on the compiled message (as sniperguard.mjs does) and returns exactly the bytes
// the keeper signs.
// What the program itself needs, checked too (a build in the wrong layout fails on chain after the keeper has signed):
// every account at its place in the IDL's order, writable / signing where the IDL says, the program's fixed accounts
// (pool_authority) where they belong, and in one transaction add_liquidity_by_weight only after the open_position
// that creates its position (hosted, oneTx: always in the same transaction). The IDL must be the program's layout since
// its upgrade to the SDK 0.2.0 layout (Dec 2026: pool_authority in every allowed instruction); an older SDK is refused.
// (no @solana/spl-token here: the keeper imports this at start-up, and spl-token loads native bindings it doesn't need)
import { PublicKey, Transaction } from "@solana/web3.js";
import { PROGRAMS, priorityLamports, DEFAULT_MAX_PRIORITY_SOL } from "./txguard.mjs";

export const WSOL = "So11111111111111111111111111111111111111112";
export const PRO_KINDS = {
  open: ["open_position", "expand_position", "add_liquidity_by_weight"],
  close: ["refresh_fees_and_rewards", "claim_fee", "remove_liquidity_by_bps", "remove_position", "close_position"],
};

/**
 * sdk: the DLMM Pro SDK (netlify/lib/dlmmpro-sdk.cjs): its IDL (names, discriminators, account order) and its
 * position / NFT-account derivations. Returns check(tx, expect, opts) → { why, bytes }.
 *   expect: { kind: "open" | "close", nftMint, maxWrapLamports (open: the most SOL it may wrap or deposit, base units),
 *             maxCoin (open: the most coin it may deposit, base units), oneTx (open on a hosted keeper: every deposit
 *             after an open_position in the same transaction) }
 *   opts:   { me, pool: { address, tokenXMint, tokenYMint, tokenXProgram, tokenYProgram } (base58, read from chain by
 *           the keeper), maxPrioritySol }
 */
export function proGuard(sdk) {
  const idl = sdk.DlmmProIDL;
  const program = new PublicKey(idl.address).toBase58();
  const defs = new Map(idl.instructions.map((d) => [Buffer.from(d.discriminator).toString("hex"), d]));
  // the program in its SDK 0.2.0 layout names pool_authority in every instruction allowed here; an IDL without it
  // (SDK 0.1.4 or older) builds transactions the program refuses
  const stale = [...PRO_KINDS.open, ...PRO_KINDS.close].filter((n) => !idl.instructions.find((d) => d.name === n)?.accounts.some((a) => a.name === "pool_authority" && a.address));
  return function proMessage(tx, expect, opts = {}) {
    try {
      if (stale.length) return { why: `this DLMM Pro SDK is older than the program on chain (${stale[0]} has no pool_authority); update the keeper`, bytes: null };
      if (!tx || typeof tx !== "object" || tx.version !== undefined || "message" in tx || typeof tx.compileMessage !== "function") return { why: "only legacy transactions are checked", bytes: null };
      if (tx.nonceInfo) return { why: "durable-nonce transactions are refused", bytes: null };
      if (!tx.feePayer) return { why: "no fee payer set", bytes: null };
      const msg = tx.compileMessage();
      const tot = { wrapped: 0n, maxX: 0n, maxY: 0n };
      const why = check(Transaction.populate(msg), msg, expect, opts, tot);
      return why ? { why, bytes: null } : { why: null, bytes: msg.serialize(), ...tot };
    } catch (e) { return { why: `unreadable transaction or settings (${String(e?.message || e).slice(0, 80)})`, bytes: null }; }
  };

  function check(tx, msg, expect, { me, pool, maxPrioritySol = DEFAULT_MAX_PRIORITY_SOL } = {}, tot) {
    if (!expect || !PRO_KINDS[expect.kind]) return "no planned action to check against";
    if (!pool || !["address", "tokenXMint", "tokenYMint", "tokenXProgram", "tokenYProgram"].every((k) => typeof pool[k] === "string")) return "no pool";
    const toks = new Set([PROGRAMS.TOKEN, PROGRAMS.TOKEN22]);
    if (!toks.has(pool.tokenXProgram) || !toks.has(pool.tokenYProgram)) return "unknown token program";
    me = new PublicKey(me).toBase58();
    const nft = new PublicKey(expect.nftMint);
    const nftMint = nft.toBase58();
    const position = sdk.derivePosition(nft).toBase58(), nftAccount = sdk.findNftAccount(nft, new PublicKey(me)).toBase58();
    const ata = (mint, prog) => PublicKey.findProgramAddressSync([new PublicKey(me).toBuffer(), new PublicKey(prog).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(PROGRAMS.ATA))[0].toBase58();
    const myX = ata(pool.tokenXMint, pool.tokenXProgram), myY = ata(pool.tokenYMint, pool.tokenYProgram), myWsol = ata(WSOL, PROGRAMS.TOKEN);
    const okSigner = (s) => s === me || (expect.kind === "open" && s === nftMint);
    const ks = msg.accountKeys.map((x) => x.toBase58());
    if (ks[0] !== me || tx.feePayer?.toBase58() !== me) return "not paid by this wallet";
    for (let j = 0; j < msg.header.numRequiredSignatures; j++) if (!okSigner(ks[j])) return "the signed message asks someone else to sign";
    for (const ix of tx.instructions) for (const k of ix.keys) if (k.isSigner && !okSigner(k.pubkey.toBase58())) return "signed by someone other than this wallet";
    const fee = priorityLamports(tx.instructions);
    if (fee > maxPrioritySol * 1e9) return `priority fee ${(fee / 1e9).toFixed(6)} SOL is above the ${maxPrioritySol} SOL limit`;
    const allowed = new Set(PRO_KINDS[expect.kind]);
    // what each named account must be (only names the instruction has are checked; every allowed instruction has
    // pool, position and nft_account)
    const must = { pool: pool.address, position, nft_account: nftAccount, nft_mint: nftMint, owner: me, payer: me, signer: me, rent_receiver: me,
      user_token_x: myX, user_token_y: myY, token_x_mint: pool.tokenXMint, token_y_mint: pool.tokenYMint, token_x_program: pool.tokenXProgram, token_y_program: pool.tokenYProgram };
    let wrapped = 0n, pro = 0, opened = false;
    const nameOf = (ix) => ix.programId.toBase58() === program ? defs.get(Buffer.from(ix.data).subarray(0, 8).toString("hex"))?.name : null;
    const opensHere = tx.instructions.some((ix) => nameOf(ix) === "open_position");
    for (const [i, ix] of tx.instructions.entries()) {
      const pid = ix.programId.toBase58(), d = Buffer.from(ix.data), k = ix.keys.map((x) => x.pubkey.toBase58());
      const where = `instruction ${i + 1}`;
      if (pid === PROGRAMS.CB) { if (![2, 3].includes(d[0])) return `${where}: unexpected compute-budget instruction`; continue; }
      if (pid === PROGRAMS.SYSTEM) {
        if (expect.kind !== "open" || d.length !== 12 || d.readUInt32LE(0) !== 2 || k[0] !== me || k[1] !== myWsol) return `${where}: SOL transfer to someone else`;
        wrapped += d.readBigUInt64LE(4); continue;
      }
      if (pid === PROGRAMS.TOKEN || pid === PROGRAMS.TOKEN22) {
        if (d.length === 1 && d[0] === 17 && k[0] === myWsol) continue; // SyncNative of this wallet's wrapped SOL
        if (d.length === 1 && d[0] === 9 && k[0] === myWsol && k[1] === me && k[2] === me) continue; // unwrap into this wallet
        return `${where}: token instruction ${d[0]} is not allowed`;
      }
      if (pid === PROGRAMS.ATA) {
        if (!(d.length === 0 || d[0] === 0 || d[0] === 1) || k[0] !== me || k[2] !== me || (k[1] !== myX && k[1] !== myY)) return `${where}: token account for someone else`;
        continue;
      }
      if (pid !== program) return `${where}: program ${pid} is not allowed`;
      const def = defs.get(d.subarray(0, 8).toString("hex"));
      if (!def || !allowed.has(def.name)) return `${where}: DLMM Pro instruction ${def?.name || "unknown"} is not allowed for this ${expect.kind}`;
      if (def.name === "open_position") opened = true;
      if (def.name === "add_liquidity_by_weight") { // parameters start with max_amount_x, max_amount_y (u64)
        if (d.length < 24) return `${where}: deposit data too short`;
        if (!opened && (opensHere || expect.oneTx)) return `${where}: funds the position before the open_position that creates it`;
        tot.maxX += d.readBigUInt64LE(8); tot.maxY += d.readBigUInt64LE(16);
      }
      for (const [n, a] of def.accounts.entries()) {
        if (n >= k.length) return `${where}: missing account ${a.name}`;
        if (a.address) {
          if (k[n] !== a.address) return `${where}: ${a.name} isn't the program's fixed account`;
          if (a.name === "pool_authority" && ix.keys[n].isWritable) return `${where}: pool_authority must not be writable`;
          continue;
        }
        if (must[a.name] !== undefined && k[n] !== must[a.name]) return `${where}: ${a.name} isn't this keeper's (${k[n].slice(0, 6)}…)`;
        if (!a.optional && ((a.writable && !ix.keys[n].isWritable) || (a.signer && !ix.keys[n].isSigner))) return `${where}: ${a.name} must be ${a.signer ? "a signer" : "writable"}`;
      }
      pro++;
    }
    if (!pro) return "no DLMM Pro instruction";
    tot.wrapped = wrapped;
    if (expect.kind === "open") {
      let capY = 0n, capX = 0n; try { capY = BigInt(expect.maxWrapLamports ?? 0); capX = BigInt(expect.maxCoin ?? 0); } catch { return "bad caps"; }
      if (wrapped > capY) return "wraps more SOL than the open asked for";
      if (tot.maxY > capY) return "deposits more SOL than the open asked for";
      if (tot.maxX > capX) return "deposits more coin than the open asked for";
    }
    return null;
  }
}

/**
 * Every transaction of one open or close, checked together: each must pass on its own, and an open's transactions
 * together may wrap and deposit at most the SOL asked for (maxWrapLamports) and deposit at most the coin asked for
 * (maxCoin). Returns { why, list: [{ bytes }] }; nothing is signable unless why is null.
 */
export function checkProBatch(check, txs, expect, opts) {
  const list = txs.map((tx) => check(tx, expect, opts));
  const bad = list.find((c) => c.why);
  if (bad) return { why: bad.why, list: null };
  if (expect.kind === "open") {
    const sum = (k) => list.reduce((t, c) => t + c[k], 0n);
    let capY, capX; try { capY = BigInt(expect.maxWrapLamports ?? 0); capX = BigInt(expect.maxCoin ?? 0); } catch { return { why: "bad caps", list: null }; }
    if (sum("wrapped") > capY) return { why: "together the transactions wrap more SOL than the open asked for", list: null };
    if (sum("maxY") > capY) return { why: "together the transactions deposit more SOL than the open asked for", list: null };
    if (sum("maxX") > capX) return { why: "together the transactions deposit more coin than the open asked for", list: null };
  }
  return { why: null, list };
}
