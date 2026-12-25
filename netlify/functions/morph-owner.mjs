// The owner's two one-time steps, on the private test page only (netlify/lib/morphtest.mjs): its key, and a listed wallet.
// POST /api/morph-owner { t, publicKey, action: "table" } → { tx, table, costSol }: the launchpad's lookup table
// POST /api/morph-owner { t, publicKey, action: "readtable", table } → { found, frozen, addresses, missing, extra, ok }: read back from chain
// POST /api/morph-owner { t, publicKey, action: "buffer", buffer? } → { buffer, program, size, authority, sha256, expected, refundSol, why }
// POST /api/morph-owner { t, publicKey, action: "upgrade", buffer? } → { tx }: refused unless `why` above is empty
//   buffer: left out, the one in MORPH_GRAD_UPGRADE_BUFFER. Every tx is unsigned, for that wallet, with a fresh blockhash.
import { connection, handle, HttpError, pubkey } from "../lib/dlmm.mjs";
import { mayLaunch, padMode } from "../lib/morphpad.mjs";
import { buildTable, buildUpgrade, readBuffer, readTable } from "../lib/morphowner.mjs";
import { GRAD_PROGRAM } from "../lib/morphterms.mjs";

const out = (tx) => tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
export default handle(async (req) => {
  const b = req.method === "POST" ? await req.json().catch(() => null) : null, mode = padMode(b?.t);
  if (!mode?.test) throw new HttpError(404, "Not found.");
  const owner = pubkey(b.publicKey, "wallet");
  if (!mayLaunch(mode, owner)) throw new HttpError(403, "This page is private. This wallet can't use it.");
  const conn = await connection();
  if (b.action === "table") { const { tx, table, costSol } = await buildTable(conn, owner); return { tx: out(tx), table: table.toBase58(), costSol }; }
  if (b.action === "readtable") return readTable(conn, pubkey(b.table, "table address"));
  if (b.action !== "buffer" && b.action !== "upgrade") throw new HttpError(400, "unknown action");
  const buffer = pubkey(b.buffer || process.env.MORPH_GRAD_UPGRADE_BUFFER || "", "buffer address");
  return b.action === "buffer" ? { buffer: buffer.toBase58(), program: GRAD_PROGRAM, ...(await readBuffer(conn, buffer, owner)) } : { tx: out(await buildUpgrade(conn, buffer, owner)) };
});
export const config = { path: "/api/morph-owner" };
