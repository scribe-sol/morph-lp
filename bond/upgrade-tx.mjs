// The unsigned transaction that upgrades a program to what is in a buffer, for the wallet that holds the upgrade key. Nobody else
// needs that key: the deploy workflow writes the buffer and hands it to that wallet, which only signs this.
//   SOLANA_RPC_URL=... node bond/upgrade-tx.mjs <program> <buffer> <upgrade authority> <who gets the buffer's SOL back> <sha256>
// sha256: the new version's, as the workflow's run printed it. Anybody can hand a buffer to that wallet, so any other one is refused.
// It holds a recent blockhash, so it has to be signed within about a minute: run it again (or call upgradeTx) when signing.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Connection, PublicKey, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction } from "@solana/web3.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
/** Checks both accounts on chain and simulates it. Returns { tx, sha256 }: sha256 of the new program. expected: the only one
 *  it accepts; without it the caller has to compare (netlify/lib/morphowner.mjs does). */
export async function upgradeTx(conn, { program, buffer, authority, spill, expected }) {
  const [p, b, a, s] = [program, buffer, authority, spill].map((k) => new PublicKey(k)), data = PublicKey.findProgramAddressSync([p.toBuffer()], LOADER)[0];
  const [d, n] = await conn.getMultipleAccountsInfo([data, b]);
  if (!d?.owner.equals(LOADER) || d.data[12] !== 1 || !new PublicKey(d.data.subarray(13, 45)).equals(a)) throw new Error("that wallet can't upgrade this program");
  if (!n?.owner.equals(LOADER) || n.data.readUInt32LE(0) !== 1 || n.data[4] !== 1 || !new PublicKey(n.data.subarray(5, 37)).equals(a)) throw new Error("that isn't a buffer handed to this wallet");
  if (n.data.length - 37 > d.data.length - 45) throw new Error("the new version is bigger than the room this program has on chain");
  const sha256 = createHash("sha256").update(n.data.subarray(37)).digest("hex");
  if (expected !== undefined && sha256 !== expected) throw new Error(`that isn't the expected version: the buffer's sha256 is ${sha256}`);
  const w = (pubkey) => ({ pubkey, isSigner: false, isWritable: true }), r = (pubkey) => ({ pubkey, isSigner: false, isWritable: false });
  const { blockhash } = await conn.getLatestBlockhash("confirmed"), tx = new Transaction({ feePayer: a, recentBlockhash: blockhash });
  tx.add(new TransactionInstruction({ programId: LOADER, keys: [w(data), w(p), w(b), w(s), r(SYSVAR_RENT_PUBKEY), r(SYSVAR_CLOCK_PUBKEY), { pubkey: a, isSigner: true, isWritable: false }], data: Buffer.from([3, 0, 0, 0]) }));
  const { value } = await conn.simulateTransaction(tx);
  if (value.err === "AccountNotFound") throw new Error("that wallet has no SOL for the transaction fee");
  if (value.err) throw new Error(`it would fail: ${JSON.stringify(value.err)} ${(value.logs || []).slice(-2).join(" ")}`);
  return { tx, sha256 };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [program, buffer, authority, spill, expected = ""] = process.argv.slice(2);
  if (!/^[0-9a-f]{64}$/.test(expected)) { console.error("The last argument has to be the new version's sha256, as the workflow's run printed it."); process.exit(1); }
  const { tx, sha256 } = await upgradeTx(new Connection(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com", "confirmed"), { program, buffer, authority, spill, expected });
  console.log(`New program's sha256: ${sha256}\nUnsigned upgrade transaction (base64), to be signed by ${authority} within a minute:\n${tx.serialize({ requireAllSignatures: false }).toString("base64")}`);
}
