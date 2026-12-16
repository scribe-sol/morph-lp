// Self-test for hosted keepers: proves on Turnkey itself that the policy lets the keeper do its job and refuses theft.
//
//   node morph-guardian.mjs turnkey-selftest
//
// Makes a throwaway test keeper wallet (its owner is a throwaway key that exists only in this process, so nobody can
// ever use that test wallet), then asks Turnkey to sign real keeper transactions (must be signed) and attacks (must
// all be refused). Nothing is sent: signing alone is the test. Hosted keepers stay off until this passes, and it has to
// pass again whenever the policy changes. Each allowed signature costs one Turnkey signature.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferInstruction, createCloseAccountInstruction,
  createSetAuthorityInstruction, AuthorityType, createApproveInstruction, createSyncNativeInstruction } from "@solana/spl-token";
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { condition, addresses, P, SOL_MINT } from "./policy.mjs";
import { createKeeperWallet, loadTurnkeyKey, signTx, tkKeyFile } from "./turnkey.mjs";

const POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG"; // MORPH/SOL
const OTHER_POOL = "DJD7PcRvHXgftTFwgWV2mihbAMLsPrgKPNSVnPxKJ8vR"; // MORPH/SOL 2% (another pool)
const MORPH = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";

/** A fingerprint of the policy's rules (same inputs → same text): the self-test result is only valid for these rules. */
export function policyVersion() {
  const k = "11111111111111111111111111111112";
  return createHash("sha256").update(condition(addresses({ keeper: "So11111111111111111111111111111111111111112", owner: k, pool: POOL, mintX: MORPH, mintY: SOL_MINT }))).digest("hex").slice(0, 16);
}
export const selftestFile = (dir) => join(dir, "turnkey-selftest.json");

const DL = new PublicKey(P.DLMM);
const EVENT_AUTH = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], DL)[0];
let coder = null, IDL = null;
function dlmmIx(name, args, named) {
  const pkg = dlmmPkg.default ?? dlmmPkg;
  IDL ||= pkg.IDL ?? dlmmPkg.IDL;
  coder ||= dlmmPkg.createProgram(new Connection("https://api.mainnet-beta.solana.com")).coder.instruction;
  const def = IDL.instructions.find((i) => i.name === name);
  const camel = name.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
  const keys = def.accounts.map((a) => {
    const pk = named[a.name] ?? (a.name === "event_authority" ? EVENT_AUTH : a.name === "program" ? DL : a.name === "system_program" ? SystemProgram.programId
      : a.name.includes("token") && a.name.includes("program") ? new PublicKey(P.TOKEN) : a.name === "memo_program" ? new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr") : DL);
    return { pubkey: new PublicKey(pk), isSigner: !!(a.signer || a.isSigner), isWritable: !!(a.writable || a.isMut) };
  });
  return new TransactionInstruction({ programId: DL, keys, data: coder.encode(camel, args) });
}

export async function selftest({ dir, cfg, say = console.log }) {
  const key = loadTurnkeyKey(tkKeyFile(dir));
  const owner = Keypair.generate().publicKey.toBase58(); // throwaway, never stored
  say(`self-test: making a throwaway test keeper wallet (owner ${owner.slice(0, 4)}…, pool ${POOL.slice(0, 4)}…)`);
  const w = await createKeeperWallet({ key, orgId: cfg.turnkeyOrgId, owner, pool: POOL, mintX: MORPH, mintY: SOL_MINT });
  const a = addresses({ keeper: w.keeper, owner, pool: POOL, mintX: MORPH, mintY: SOL_MINT });
  const K = new PublicKey(w.keeper), O = new PublicKey(owner), X = Keypair.generate().publicKey; // X: the attacker
  const coin = new PublicKey(MORPH), wsol = new PublicKey(a.keeperWsol), kCoin = new PublicKey(a.keeperX), oCoin = new PublicKey(a.ownerCoin);
  const xCoin = getAssociatedTokenAddressSync(coin, X, true);
  const pos = Keypair.generate(), pos2 = Keypair.generate();
  // any recent blockhash will do: nothing is sent, Turnkey only signs
  const bh = await new Connection(cfg.rpc).getLatestBlockhash().then((r) => r.blockhash).catch(() => "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi");
  const tx = (...ixs) => { const t = new Transaction(); t.add(...ixs); t.recentBlockhash = bh; t.feePayer = K; return t; };
  const strat = { minBinId: -5, maxBinId: 5, strategyType: { spotImBalanced: {} }, parameteres: new Array(64).fill(0) };
  const liq = { liquidityParameter: { amountX: new BN(1000), amountY: new BN(1000), activeId: 0, maxActiveBinSlippage: 3, strategyParameters: strat }, remainingAccountsInfo: { slices: [] } };
  const tokens = (u) => ({ position: pos.publicKey, lb_pair: new PublicKey(POOL), user_token_x: u?.x ?? kCoin, user_token_y: u?.y ?? wsol, sender: K, token_x_mint: coin, token_y_mint: new PublicKey(SOL_MINT) });
  const open = (o = {}) => [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }),
    dlmmIx("initialize_bin_array", { index: new BN(-1) }, { lb_pair: new PublicKey(o.pool ?? POOL), bin_array: Keypair.generate().publicKey, funder: K }),
    dlmmIx("initialize_position", { lowerBinId: -5, width: 11 }, { payer: o.payer ?? K, position: pos.publicKey, lb_pair: new PublicKey(o.pool ?? POOL), owner: o.owner ?? K }),
    createAssociatedTokenAccountIdempotentInstruction(K, kCoin, K, coin),
    createAssociatedTokenAccountIdempotentInstruction(K, wsol, K, new PublicKey(SOL_MINT)),
    SystemProgram.transfer({ fromPubkey: K, toPubkey: wsol, lamports: 1000 }),
    createSyncNativeInstruction(wsol),
    dlmmIx("add_liquidity_by_strategy2", liq, tokens()),
    createCloseAccountInstruction(wsol, K, K),
  ];
  const cases = [
    // must be signed
    ["open a position in the pool (as Morph's deploy builds it)", true, tx(...open())],
    ["withdraw, claim fees and close a position", true, tx(dlmmIx("remove_liquidity_by_range2", { fromBinId: -5, toBinId: 5, bpsToRemove: 10000, remainingAccountsInfo: { slices: [] } }, tokens()),
      dlmmIx("claim_fee2", { minBinId: -5, maxBinId: 5, remainingAccountsInfo: { slices: [] } }, tokens()),
      dlmmIx("close_position_if_empty", {}, { position: pos.publicKey, sender: K, rent_receiver: K }), createCloseAccountInstruction(wsol, K, K))],
    ["withdraw as the site's manage builds it (compute budget, token accounts, close_position2)", true, tx(ComputeBudgetProgram.setComputeUnitLimit({ units: 450_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
      createAssociatedTokenAccountIdempotentInstruction(K, kCoin, K, coin), createAssociatedTokenAccountIdempotentInstruction(K, wsol, K, new PublicKey(SOL_MINT)),
      dlmmIx("remove_liquidity_by_range2", { fromBinId: -5, toBinId: 5, bpsToRemove: 10000, remainingAccountsInfo: { slices: [] } }, tokens()),
      dlmmIx("claim_fee2", { minBinId: -5, maxBinId: 5, remainingAccountsInfo: { slices: [] } }, tokens()),
      dlmmIx("close_position2", {}, { position: pos.publicKey, sender: K, rent_receiver: K }), createCloseAccountInstruction(wsol, K, K))],
    ["send everything home to the owner", true, tx(createCloseAccountInstruction(wsol, K, K), createAssociatedTokenAccountIdempotentInstruction(K, oCoin, O, coin),
      createTransferInstruction(kCoin, oCoin, K, 5n), createCloseAccountInstruction(kCoin, K, K), SystemProgram.transfer({ fromPubkey: K, toPubkey: O, lamports: 1000 }))],
    // must be refused
    ["SOL to someone else", false, tx(SystemProgram.transfer({ fromPubkey: K, toPubkey: X, lamports: 1000 }))],
    ["coin to someone else", false, tx(createAssociatedTokenAccountIdempotentInstruction(K, xCoin, X, coin), createTransferInstruction(kCoin, xCoin, K, 5n))],
    ["give a token account to someone else (SetAuthority)", false, tx(createSetAuthorityInstruction(kCoin, K, AuthorityType.AccountOwner, X))],
    ["let someone else spend the coin (Approve)", false, tx(createApproveInstruction(kCoin, X, K, 5n))],
    ["close wrapped SOL into someone else's wallet", false, tx(createCloseAccountInstruction(wsol, X, K))],
    ["hand the keeper wallet to another program (Assign)", false, tx(SystemProgram.assign({ accountPubkey: K, programId: X }))],
    ["swap in the pool", false, tx(dlmmIx("swap2", { amountIn: new BN(1000), minAmountOut: new BN(0), remainingAccountsInfo: { slices: [] } }, { lb_pair: new PublicKey(POOL), user_token_in: wsol, user_token_out: kCoin, user: K }))],
    ["open a position in another pool", false, tx(...open({ pool: OTHER_POOL }))],
    ["open a position owned by someone else", false, tx(...open({ owner: X }))],
    ["close a position with the rent to someone else", false, tx(dlmmIx("close_position2", {}, { position: pos.publicKey, sender: K, rent_receiver: X }))],
    ["make someone else the position's operator", false, tx(dlmmIx("update_position_operator", { operator: X }, { position: pos.publicKey, owner: K }))],
    ["add liquidity to a position opened elsewhere", false, tx(dlmmIx("add_liquidity_by_strategy2", liq, { ...tokens(), position: pos2.publicKey }))],
    ["withdraw into someone else's token accounts", false, tx(dlmmIx("remove_liquidity_by_range2", { fromBinId: -5, toBinId: 5, bpsToRemove: 10000, remainingAccountsInfo: { slices: [] } }, tokens({ x: xCoin, y: getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), X, true) })))],
    ["make a token account for someone else", false, tx(createAssociatedTokenAccountIdempotentInstruction(K, xCoin, X, coin))],
    ["call a program that isn't allowed (Memo)", false, tx(new TransactionInstruction({ programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("hi") }))],
    ["a transaction that is only a priority fee", false, tx(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }))],
    ["burn SOL on a priority fee off the list", false, tx(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000_000 }), SystemProgram.transfer({ fromPubkey: K, toPubkey: wsol, lamports: 1000 }))],
    ["spend rent on bin arrays with no new position", false, tx(dlmmIx("initialize_bin_array", { index: new BN(7) }, { lb_pair: new PublicKey(POOL), bin_array: X, funder: K }))],
    ["a real open with a theft tacked on", false, tx(...open(), SystemProgram.transfer({ fromPubkey: K, toPubkey: X, lamports: 1000 }))],
  ];
  const results = [];
  for (const [name, want, t] of cases) {
    for (const ix of t.instructions) void ix;
    if (t.instructions.some((i) => i.keys.some((k) => k.isSigner && k.pubkey.equals(pos.publicKey)))) t.partialSign(pos);
    if (t.instructions.some((i) => i.keys.some((k) => k.isSigner && k.pubkey.equals(pos2.publicKey)))) t.partialSign(pos2);
    let got, err = "";
    try { await signTx({ key, subOrgId: w.subOrgId, keeper: w.keeper, tx: t.serialize({ requireAllSignatures: false, verifySignatures: false }) }); got = true; }
    catch (e) { got = false; err = String(e.message || e).slice(0, 160); }
    const ok = got === want;
    results.push({ name, want: want ? "signed" : "refused", got: got ? "signed" : "refused", ok, err: ok ? "" : err });
    say(`${ok ? "PASS" : "FAIL"}  ${want ? "allow " : "refuse"}  ${name}${ok ? "" : `  (${got ? "it was SIGNED" : `refused: ${err}`})`}`);
  }
  const pass = results.every((r) => r.ok);
  const out = { pass, at: Date.now(), policyVersion: policyVersion(), testWallet: w.keeper, testSubOrg: w.subOrgId, results };
  writeFileSync(selftestFile(dir), JSON.stringify(out, null, 2), { mode: 0o600 });
  say(pass ? `self-test passed: ${results.length} of ${results.length}. Hosted keepers can start.` : `self-test FAILED: hosted keepers stay off. ${results.filter((r) => !r.ok).length} case(s) wrong.`);
  return out;
}
