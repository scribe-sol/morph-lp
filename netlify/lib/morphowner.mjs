// The two things only Morph's owner can do, as unsigned transactions for his wallet (the private test page, morph-owner.mjs).
import { createHash } from "node:crypto";
import { AddressLookupTableProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { upgradeTx } from "../../bond/upgrade-tx.mjs";
import { HttpError } from "./dlmm.mjs";
import { BN, buildLockPool, client, curveConfig, SOL_MINT } from "./morphpad.mjs";
import { GRAD_PDA, GRAD_PROGRAM, LOCK_POOL, TERMS } from "./morphterms.mjs";

/** The accounts that are the same for every launch: what two launches by unrelated people have in common. */
export async function fixedKeys(conn) {
  const key = () => Keypair.generate().publicKey, own = () => ({ payer: key(), config: key(), mint: key() }), to = new PublicKey(GRAD_PDA);
  const one = async ({ payer, config, mint }) => {
    // (this builder needs no config on chain; its config step isn't part of a launch and is left out)
    const { createPoolWithFirstBuyTx: coin } = await client(conn).partner.createConfigAndPoolWithFirstBuy({ ...curveConfig(TERMS), payer, config, feeClaimer: to, leftoverReceiver: to, quoteMint: SOL_MINT, preCreatePoolParam: { name: "x", symbol: "x", uri: "x", poolCreator: payer, baseMint: mint }, firstBuyParam: { buyer: payer, buyAmount: new BN(1), minimumAmountOut: new BN(1), referralTokenAccount: null } });
    const lock = await buildLockPool(conn, { payer, mint, priceSol: LOCK_POOL.startPrice(TERMS) });
    return new Set([...coin.instructions, ...lock.instructions].flatMap((x) => [x.programId, ...x.keys.map((k) => k.pubkey)]).map(String));
  };
  const [a, b] = [await one(own()), await one(own())];
  return [...a].filter((k) => b.has(k)).map((k) => new PublicKey(k));
}
/** The lookup table that lets a launch, its first buy and its lock pool fit in one transaction (LOOKUP_TABLE in
 *  morphterms.mjs): made, filled and frozen for good in one go. costSol: the rent it keeps. */
export async function buildTable(conn, owner) {
  const [make, table] = AddressLookupTableProgram.createLookupTable({ authority: owner, payer: owner, recentSlot: await conn.getSlot("finalized") }), addresses = await fixedKeys(conn);
  const tx = new Transaction().add(make, AddressLookupTableProgram.extendLookupTable({ payer: owner, authority: owner, lookupTable: table, addresses }), AddressLookupTableProgram.freezeLookupTable({ lookupTable: table, authority: owner }));
  tx.feePayer = owner; tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  return { tx, table, addresses, costSol: ((128 + 56 + 32 * addresses.length) * 6960) / 1e9 };
}

/** What a lookup table holds on chain, next to what it should: { found, frozen, addresses, missing, extra, ok }. */
export async function readTable(conn, table) {
  const t = (await conn.getAddressLookupTable(table)).value;
  if (!t) return { found: false, ok: false };
  const has = t.state.addresses.map(String), want = (await fixedKeys(conn)).map(String), missing = want.filter((k) => !has.includes(k)), extra = has.filter((k) => !want.includes(k)), frozen = !t.state.authority;
  return { found: true, frozen, addresses: has, missing, extra, ok: frozen && t.isActive() && !missing.length && !extra.length };
}

const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111", sha = (b) => createHash("sha256").update(b).digest("hex");
/** The sha256 the new version must have, set by whoever checked the build. "" when it isn't set right: nothing upgrades then. */
export const expectedSha = () => { const x = (process.env.MORPH_GRAD_UPGRADE_SHA256 || "").trim().toLowerCase(); return /^[0-9a-f]{64}$/.test(x) ? x : ""; };
/** What a buffer holds on chain, next to what it should: { size, authority, sha256, expected, refundSol, why }. why: "" when the upgrade may be built. */
export async function readBuffer(conn, buffer, owner) {
  const n = await conn.getAccountInfo(buffer);
  if (String(n?.owner) !== LOADER || n.data.readUInt32LE(0) !== 1) throw new HttpError(404, "There is no program buffer at that address.");
  const authority = n.data[4] === 1 ? new PublicKey(n.data.subarray(5, 37)).toBase58() : "", sha256 = sha(n.data.subarray(37)), expected = expectedSha();
  const why = !expected ? "The expected sha256 isn't set on the site (MORPH_GRAD_UPGRADE_SHA256)." : sha256 !== expected ? "This isn't the version that was checked: its sha256 is different." : authority !== String(owner) ? "This buffer doesn't belong to your wallet." : "";
  return { size: n.data.length - 37, authority, sha256, expected, refundSol: n.lamports / 1e9, why };
}
/** Unsigned: upgrades the graduation program, and only that one, to a buffer that passes readBuffer. Its SOL goes to the owner. */
export async function buildUpgrade(conn, buffer, owner) {
  const { why } = await readBuffer(conn, buffer, owner);
  if (why) throw new HttpError(409, `${why} Nothing was built.`);
  const { tx, sha256 } = await upgradeTx(conn, { program: GRAD_PROGRAM, buffer, authority: owner, spill: owner }).catch((e) => { throw new HttpError(409, `The upgrade can't be built: ${e.message}. Nothing was sent.`); });
  if (sha256 !== expectedSha()) throw new HttpError(409, "The buffer changed while it was being read. Nothing was built.");
  return tx;
}
