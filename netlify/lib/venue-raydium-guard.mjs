// The deploy guard for Raydium CLMM (and the parts every venue shares): checks a transaction /api/venue-build built
// before it's handed out (netlify/lib/venue-raydium.mjs) and again in the browser before the wallet signs it
// (site/atlas-deploy.ts). No imports: the caller passes web3.js's PublicKey (the server's own, or the page's
// solanaWeb3.PublicKey), and bytes are read with DataView, so the same code runs in both places.
//
// checkDeployTx(tx, ctx) allows, and nothing else:
//   at most one compute-unit limit (at most COMPUTE_CAP) and one price (at most MAX_PRIORITY_MICRO);
//   SOL transfers from the owner into the owner's own wrapped-SOL account, together at most ctx.solMax;
//   sync and close of that account (closed back to the owner), and if any SOL went in, the close is the last instruction;
//   creating the owner's own token account for wrapped SOL (Token program) or for the coin (its own token program);
//   exactly one Raydium instruction: open_position_with_token22_nft in this pool, with the ticks, tick arrays and
//   position addresses the builder chose, the NFT minted to the owner's own account, funded from the owner's own token
//   accounts into the pool's vaults, amount caps at most ctx.maxA / ctx.maxB, liquidity at most ctx.liquidity (when
//   given), metadata on and no base flag (as the builder sets them).
// Signers: the owner and that position's NFT mint. Returns a list of problems ([] = fine).
// ctx: { owner, pool, mintA, mintB, vaultA, vaultB, programA, programB, tickSpacing, tickLower, tickUpper,
//        maxA, maxB, solMax (bigints or integer strings), liquidity? }. One of the mints must be wrapped SOL.
// checkCommonTx needs only { owner, mintA, mintB, solMax } (programA / programB optional).
// checkCommonTx(tx, ctx, venueProgram) runs only the shared part (fee payer, signers, compute budget, SOL, token
// accounts) and leaves the venue's own instructions alone: the page uses it for Orca, whose full guard (checkOrcaTx in
// netlify/lib/venue-orca.mjs) needs Node-only modules.
//
// checkCloseTx(tx, ctx) is the close side (the keeper's re-morph on Raydium, roadmap Phase 10), as strict as the deploy:
//   the same compute budget and token-account rules, no SOL moved in at all, and exactly two Raydium instructions in
//   this order: decrease_liquidity_v2 of the position's whole liquidity (ctx.liquidity) in this pool, from its own
//   ticks and tick arrays, out of this pool's vaults into the owner's own token accounts, with minimum amounts at
//   least ctx.minA / ctx.minB (both required), and for each of the pool's farm rewards (ctx.rewards, in the pool's
//   order) exactly its vault, the owner's own account for its mint (derived here from the owner, the mint and its token
//   program: Raydium pays a reward to whatever account is named) and the mint, nothing else; then close_position of that
//   same position (its Token-2022 NFT burned and closed, its rent to the owner). Token accounts made: also the owner's
//   own for each reward mint, idempotent only. The last instruction closes the owner's wrapped-SOL account back to the
//   owner (what came out as wrapped SOL arrives as SOL). Signer: the owner only. With rewards, a close too big for one
//   transaction comes in two, each checked: ctx.step "withdraw" (all of the above but close_position) and "close"
//   (close_position alone, nothing else of the venue's).
//   ctx: { owner, pool, mintA, mintB, vaultA, vaultB, programA, programB, tickSpacing, nftMint, tickLower, tickUpper,
//          liquidity, minA, minB, rewards?: [{ mint, vault, program }], step?: "withdraw" | "close" }.

export const IDS = Object.freeze({
  SYSTEM: "11111111111111111111111111111111",
  TOKEN: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  TOKEN22: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  ATA: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  CB: "ComputeBudget111111111111111111111111111111",
  CLMM: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  WHIRLPOOL: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
  RENT: "SysvarRent111111111111111111111111111111111",
  WSOL: "So11111111111111111111111111111111111111112",
});
export const OPEN_TOKEN22_NFT = "4dffae527d1dc92e"; // sha256("global:open_position_with_token22_nft")[0..8]
export const OPEN_DATA_LEN = 59;                    // discriminator + 4 × i32 + u128 + 2 × u64 + bool + option tag + bool
export const DECREASE_V2 = "3a7fbc3e4f52c460";      // sha256("global:decrease_liquidity_v2")[0..8]
export const CLOSE_POSITION = "7b86510031446262";   // sha256("global:close_position")[0..8]
export const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const COMPUTE_CAP = 600_000;                 // the builder's 400k, or a fitted limit of at most this
export const MAX_PRIORITY_MICRO = 1_000_000;        // top of dlmm.mjs CU_PRICES
const TICK_ARRAY_SIZE = 60;

const hex8 = (d) => Array.from(d.subarray(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
const big = (v) => (v == null ? null : BigInt(v));
const keyOf = (k) => (k?.toBase58 ? k.toBase58() : String(k));

/** Builds the guard with this PublicKey class (web3.js's). Returns { checkDeployTx, checkCommonTx, checkCloseTx, ata }. */
export function makeRaydiumGuard(PublicKey) {
  const pk = (s) => new PublicKey(s);
  const enc = (s) => new TextEncoder().encode(s);
  const pda = (seeds, prog) => PublicKey.findProgramAddressSync(seeds, pk(prog))[0].toBase58();
  const ata = (owner, mint, prog) => pda([pk(owner).toBytes(), pk(prog).toBytes(), pk(mint).toBytes()], IDS.ATA);
  const i32 = (n, le) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n, le); return b; };
  const arrayStart = (t, sp) => Math.floor(t / (TICK_ARRAY_SIZE * sp)) * TICK_ARRAY_SIZE * sp;

  /** The shared part. venueProgram: the one venue program allowed besides the system ones; its instructions are
   *  returned (with their index) for the caller to check. */
  function common(tx, ctx, venueProgram, problems) {
    const owner = keyOf(ctx.owner), mintA = keyOf(ctx.mintA), mintB = keyOf(ctx.mintB);
    // programs may be left out (the page checking an Orca answer): then the coin's account may be under either token program
    const coinIsA = mintB === IDS.WSOL, coin = coinIsA ? mintA : mintB, coinProg = coinIsA ? ctx.programA : ctx.programB;
    const coinPrograms = coinProg != null ? [keyOf(coinProg)] : [IDS.TOKEN, IDS.TOKEN22];
    const solProgram = keyOf((coinIsA ? ctx.programB : ctx.programA) ?? IDS.TOKEN);
    if (mintA !== IDS.WSOL && mintB !== IDS.WSOL) problems.push("not a coin/SOL pool");
    if (solProgram !== IDS.TOKEN) problems.push("wrapped SOL must use the Token program");
    const wsol = ata(owner, IDS.WSOL, IDS.TOKEN), rewards = Array.isArray(ctx.rewards) ? ctx.rewards : [];
    if (keyOf(tx.feePayer) !== owner) problems.push("fee payer isn't the owner");
    const cbSeen = new Set(), venueIxs = [];
    let solIn = 0n, lastClose = -1;
    tx.instructions.forEach((ix, n) => {
      const prog = keyOf(ix.programId), k = (i) => (ix.keys[i] ? keyOf(ix.keys[i].pubkey) : null);
      const d = Uint8Array.from(ix.data), dv = new DataView(d.buffer);
      const bad = (why) => problems.push(`instruction ${n + 1}: ${why}`);
      if (prog === IDS.CB) {
        if (cbSeen.has(d[0])) return bad("a second compute-budget instruction of the same kind");
        cbSeen.add(d[0]);
        if (d[0] === 2 && d.length === 5) { if (dv.getUint32(1, true) > COMPUTE_CAP) bad("compute limit too high"); }
        else if (d[0] === 3 && d.length === 9) { if (dv.getBigUint64(1, true) > BigInt(MAX_PRIORITY_MICRO)) bad("priority fee too high"); }
        else bad("unexpected compute-budget instruction");
        return;
      }
      if (prog === IDS.SYSTEM) {
        if (d.length !== 12 || dv.getUint32(0, true) !== 2) return bad("only SOL transfers are allowed from the system program");
        if (k(0) !== owner) bad("SOL moves from someone other than the owner");
        if (k(1) !== wsol) bad("SOL goes somewhere other than the owner's own wrapped-SOL account");
        solIn += dv.getBigUint64(4, true);
        return;
      }
      if (prog === IDS.ATA) {
        if (!(d.length === 0 || (d.length === 1 && (d[0] === 0 || d[0] === 1)))) return bad("only creating token accounts is allowed");
        if (k(0) !== owner || k(2) !== owner) return bad("a token account is created for someone other than the owner");
        if (k(4) !== IDS.SYSTEM) bad("unexpected system program in a token account creation");
        const pair = `${k(3)}:${k(5)}`;
        // a close also makes the owner's own account for a farm reward mint of this pool (idempotent only)
        const reward = rewards.some((r) => pair === `${keyOf(r.mint)}:${keyOf(r.program)}`) && d.length === 1 && d[0] === 1;
        if (pair !== `${IDS.WSOL}:${IDS.TOKEN}` && !coinPrograms.some((cp) => pair === `${coin}:${cp}`) && !reward) return bad("a token account for another mint or token program");
        if (k(1) !== ata(owner, k(3), k(5))) bad("the created account isn't the owner's own token account");
        return;
      }
      if (prog === IDS.TOKEN || prog === IDS.TOKEN22) {
        if (prog !== IDS.TOKEN) return bad("token instruction not allowed (only sync and close of the owner's wrapped SOL)");
        if (d[0] === 17 && d.length === 1) { if (k(0) !== wsol) bad("sync on an account that isn't the owner's wrapped-SOL account"); return; }
        if (d[0] === 9 && d.length === 1) {
          if (k(0) !== wsol) bad("closes an account that isn't the owner's wrapped-SOL account");
          if (k(1) !== owner) bad("a closed account's SOL goes to someone other than the owner");
          if (k(2) !== owner) bad("an account is closed by someone other than the owner");
          lastClose = n;
          return;
        }
        return bad("token instruction not allowed (only sync and close of the owner's wrapped SOL)");
      }
      if (prog === venueProgram) { venueIxs.push({ ix, n, d, dv }); return; }
      bad(`program ${prog} isn't allowed`);
    });
    const solMax = big(ctx.solMax);
    if (solMax != null && solIn > solMax) problems.push(`moves ${solIn} lamports of SOL, more than this position may take (${solMax})`);
    if (solIn > 0n && lastClose !== tx.instructions.length - 1) problems.push("SOL goes in but the wrapped-SOL account isn't closed back to the owner at the end");
    return venueIxs;
  }
  /** Who signs: only the owner and the given NFT mints. */
  function signers(tx, owner, nftMints, problems) {
    let msg = null;
    try { msg = tx.compileMessage(); } catch (e) { problems.push(`doesn't compile: ${e?.message || e}`); return; }
    msg.accountKeys.slice(0, msg.header.numRequiredSignatures).forEach((s) => {
      const b = keyOf(s);
      if (b !== owner && !nftMints.includes(b)) problems.push(`unexpected signer ${b}`);
    });
  }

  function checkCommonTx(tx, ctx, venueProgram) {
    const problems = [], owner = keyOf(ctx.owner);
    const venue = common(tx, ctx, venueProgram, problems);
    // the venue's own instructions aren't read here: any of their signers other than the owner counts as an NFT mint
    const mints = venue.flatMap(({ ix }) => ix.keys.filter((a) => a.isSigner && keyOf(a.pubkey) !== owner).map((a) => keyOf(a.pubkey)));
    if (new Set(mints).size > 1) problems.push("more than one extra signer");
    signers(tx, owner, mints.slice(0, 1), problems);
    return problems;
  }

  function checkDeployTx(tx, ctx) {
    const problems = [], owner = keyOf(ctx.owner), pool = keyOf(ctx.pool);
    const mintA = keyOf(ctx.mintA), mintB = keyOf(ctx.mintB), programA = keyOf(ctx.programA), programB = keyOf(ctx.programB);
    const venue = common(tx, ctx, IDS.CLMM, problems);
    if (venue.length !== 1) { problems.push(`must hold exactly one Raydium instruction (has ${venue.length})`); signers(tx, owner, [], problems); return problems; }
    const { ix, n, d, dv } = venue[0], k = (i) => (ix.keys[i] ? keyOf(ix.keys[i].pubkey) : null);
    const bad = (why) => problems.push(`instruction ${n + 1}: ${why}`);
    if (hex8(d) !== OPEN_TOKEN22_NFT) { bad("Raydium instruction other than opening a position (Token-2022 NFT)"); signers(tx, owner, [], problems); return problems; }
    if (d.length !== OPEN_DATA_LEN) bad("unexpected instruction data length");
    if (!(ix.keys.length === 20 || ix.keys.length === 21)) bad("unexpected number of accounts");
    const tickLower = dv.getInt32(8, true), tickUpper = dv.getInt32(12, true), startLo = dv.getInt32(16, true), startHi = dv.getInt32(20, true);
    const liquidity = dv.getBigUint64(24, true) + (dv.getBigUint64(32, true) << 64n), capA = dv.getBigUint64(40, true), capB = dv.getBigUint64(48, true);
    const sp = Number(ctx.tickSpacing);
    if (tickLower !== Number(ctx.tickLower) || tickUpper !== Number(ctx.tickUpper)) bad("ticks other than the ones chosen for this position");
    if (!(Number.isInteger(sp) && sp > 0) || startLo !== arrayStart(tickLower, sp) || startHi !== arrayStart(tickUpper, sp)) bad("tick arrays that don't match the ticks");
    if (capA > big(ctx.maxA) || capB > big(ctx.maxB)) bad("amount caps above what this position may take");
    if (ctx.liquidity != null && liquidity > big(ctx.liquidity)) bad("more liquidity than worked out for this position");
    if (d[56] !== 1 || d[57] !== 0 || d[58] !== 0) bad("unexpected metadata or base-token flags");
    const nft = k(2);
    if (k(0) !== owner) bad("the position is paid by someone other than the owner");
    if (k(1) !== owner) bad("the position NFT goes to someone other than the owner");
    if (!ix.keys[2]?.isSigner) bad("the position NFT mint must sign");
    if (k(3) !== ata(owner, nft, IDS.TOKEN22)) bad("the position NFT account isn't the owner's own");
    if (k(4) !== pool) bad("opens a position in another pool");
    if (k(5) !== pda([enc("position"), pk(pool).toBytes(), i32(tickLower, true), i32(tickUpper, true)], IDS.CLMM)) bad("unexpected protocol position address");
    if (k(6) !== pda([enc("tick_array"), pk(pool).toBytes(), i32(startLo, false)], IDS.CLMM) || k(7) !== pda([enc("tick_array"), pk(pool).toBytes(), i32(startHi, false)], IDS.CLMM)) bad("unexpected tick array address");
    if (k(8) !== pda([enc("position"), pk(nft).toBytes()], IDS.CLMM)) bad("unexpected position record address");
    if (k(9) !== ata(owner, mintA, programA) || k(10) !== ata(owner, mintB, programB)) bad("funds come from accounts that aren't the owner's own");
    if (k(11) !== keyOf(ctx.vaultA) || k(12) !== keyOf(ctx.vaultB)) bad("funds go to accounts that aren't this pool's vaults");
    if (k(13) !== IDS.RENT || k(14) !== IDS.SYSTEM || k(15) !== IDS.TOKEN || k(16) !== IDS.ATA || k(17) !== IDS.TOKEN22) bad("unexpected program accounts");
    if (k(18) !== mintA || k(19) !== mintB) bad("the instruction names other mints than the pool's");
    if (ix.keys.length === 21 && k(20) !== pda([enc("pool_tick_array_bitmap_extension"), pk(pool).toBytes()], IDS.CLMM)) bad("unexpected bitmap extension account");
    signers(tx, owner, [nft], problems);
    return problems;
  }

  function checkCloseTx(tx, ctx) {
    const problems = [], owner = keyOf(ctx.owner), pool = keyOf(ctx.pool), nft = keyOf(ctx.nftMint);
    const mintA = keyOf(ctx.mintA), mintB = keyOf(ctx.mintB), programA = keyOf(ctx.programA), programB = keyOf(ctx.programB);
    const rewards = ctx.rewards == null ? [] : ctx.rewards, step = ctx.step ?? null;
    if (!Array.isArray(rewards) || rewards.length > 3 || ![null, "withdraw", "close"].includes(step) || (step && !rewards.length)) { problems.push("unexpected rewards or step to check the close against"); return problems; }
    const venue = common(tx, { ...ctx, solMax: 0n }, IDS.CLMM, problems);
    signers(tx, owner, [], problems);
    if (ctx.minA == null || ctx.minB == null || ctx.liquidity == null) { problems.push("no minimum amounts or liquidity to check the close against"); return problems; }
    // the whole close in one transaction (withdraw, close), or split in two: the withdraw, then the close alone
    const want = step === "withdraw" ? ["withdraw"] : step === "close" ? ["close"] : ["withdraw", "close"];
    if (venue.length !== want.length) { problems.push(`must hold exactly ${want.length === 2 ? "two Raydium instructions, a withdraw and a close" : `one Raydium instruction, the ${want[0]}`} (has ${venue.length})`); return problems; }
    const sp = Number(ctx.tickSpacing), tickLower = Number(ctx.tickLower), tickUpper = Number(ctx.tickUpper);
    const startLo = arrayStart(tickLower, sp), startHi = arrayStart(tickUpper, sp);
    const position = pda([enc("position"), pk(nft).toBytes()], IDS.CLMM), nftAcc = ata(owner, nft, IDS.TOKEN22);
    const withdraw = ({ ix, n, d, dv }) => {
      const k = (i) => (ix.keys[i] ? keyOf(ix.keys[i].pubkey) : null);
      const bad = (why) => problems.push(`instruction ${n + 1}: ${why}`);
      if (hex8(d) !== DECREASE_V2 || d.length !== 40) return bad("the first Raydium instruction must withdraw the position (decrease_liquidity_v2)");
      const liquidity = dv.getBigUint64(8, true) + (dv.getBigUint64(16, true) << 64n), minA = dv.getBigUint64(24, true), minB = dv.getBigUint64(32, true);
      if (liquidity !== big(ctx.liquidity)) bad("withdraws other than the position's whole liquidity");
      if (minA < big(ctx.minA) || minB < big(ctx.minB)) bad("minimum amounts out below what was worked out for this position (or missing)");
      // 16 accounts, the tick-array bitmap extension (optional), then for each reward the pool has set: its vault, the
      // owner's own account for its mint, the mint (Raydium pays a reward to whatever account is named here)
      const ex = ix.keys.length - 16 - 3 * rewards.length;
      if (ex !== 0 && ex !== 1) return bad(`unexpected number of accounts (${rewards.length ? `this pool's ${rewards.length} farm reward${rewards.length === 1 ? "" : "s"} need exactly their own` : "reward accounts aren't allowed"})`);
      if (k(0) !== owner) bad("the position is withdrawn by someone other than the owner");
      if (k(1) !== nftAcc) bad("the position NFT account isn't the owner's own");
      if (k(2) !== position) bad("unexpected position record address");
      if (k(3) !== pool) bad("withdraws from another pool");
      if (k(4) !== pda([enc("position"), pk(pool).toBytes(), i32(tickLower, true), i32(tickUpper, true)], IDS.CLMM)) bad("unexpected protocol position address");
      if (k(5) !== keyOf(ctx.vaultA) || k(6) !== keyOf(ctx.vaultB)) bad("funds come from accounts that aren't this pool's vaults");
      if (!(Number.isInteger(sp) && sp > 0) || k(7) !== pda([enc("tick_array"), pk(pool).toBytes(), i32(startLo, false)], IDS.CLMM) || k(8) !== pda([enc("tick_array"), pk(pool).toBytes(), i32(startHi, false)], IDS.CLMM)) bad("tick arrays that don't match the position's ticks");
      if (k(9) !== ata(owner, mintA, programA) || k(10) !== ata(owner, mintB, programB)) bad("funds go to accounts that aren't the owner's own");
      if (k(11) !== IDS.TOKEN || k(12) !== IDS.TOKEN22 || k(13) !== MEMO) bad("unexpected program accounts");
      if (k(14) !== mintA || k(15) !== mintB) bad("the instruction names other mints than the pool's");
      if (ex === 1 && k(16) !== pda([enc("pool_tick_array_bitmap_extension"), pk(pool).toBytes()], IDS.CLMM)) bad("unexpected bitmap extension account");
      rewards.forEach((r, i) => {
        const o = 16 + ex + 3 * i, mint = keyOf(r.mint), prog = keyOf(r.program);
        if (prog !== IDS.TOKEN && prog !== IDS.TOKEN22) return bad(`farm reward ${i + 1}: unexpected token program`);
        if (k(o) !== keyOf(r.vault) || [keyOf(ctx.vaultA), keyOf(ctx.vaultB)].includes(k(o))) bad(`farm reward ${i + 1} comes from an account that isn't this pool's reward vault`);
        if (k(o + 1) !== ata(owner, mint, prog)) bad(`farm reward ${i + 1} goes to an account that isn't the owner's own for its mint`);
        if (k(o + 2) !== mint) bad(`farm reward ${i + 1} names another mint`);
      });
    };
    const close = ({ ix, n, d }) => {
      const k = (i) => (ix.keys[i] ? keyOf(ix.keys[i].pubkey) : null);
      const bad = (why) => problems.push(`instruction ${n + 1}: ${why}`);
      if (hex8(d) !== CLOSE_POSITION || d.length !== 8) return bad(`the ${want.length === 2 ? "second" : "only"} Raydium instruction must close the position (close_position)`);
      if (!(ix.keys.length === 6 || ix.keys.length === 7)) bad("unexpected number of accounts");
      if (k(0) !== owner) bad("the position is closed by, or its rent goes to, someone other than the owner");
      if (k(1) !== nft || k(2) !== nftAcc || k(3) !== position) bad("closes a position other than the one withdrawn");
      if (k(4) !== IDS.SYSTEM || k(5) !== IDS.TOKEN22) bad("unexpected program accounts");
      if (ix.keys.length === 7 && k(6) !== pool) bad("names another pool");
    };
    want.forEach((w, i) => (w === "withdraw" ? withdraw : close)(venue[i]));
    // what came out as wrapped SOL arrives as SOL: the last instruction closes that account back to the owner
    const last = tx.instructions[tx.instructions.length - 1];
    if (step !== "close" && (!last || keyOf(last.programId) !== IDS.TOKEN || Uint8Array.from(last.data)[0] !== 9)) problems.push("the owner's wrapped-SOL account isn't closed back to the owner at the end");
    return problems;
  }

  return { checkDeployTx, checkCommonTx, checkCloseTx, ata };
}
