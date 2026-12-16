// GET /api/blockhash → { blockhash, lastValidBlockHeight }: a fresh one for a transaction about to be signed, so a long
// batch sent one transaction at a time (wallet signs and sends each itself) doesn't run past the batch's blockhash.
import { connection, handle } from "../lib/dlmm.mjs";

export default handle(async () => {
  const conn = await connection();
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  return { blockhash, lastValidBlockHeight };
});

export const config = { path: "/api/blockhash" };
