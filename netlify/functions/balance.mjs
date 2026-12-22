// GET /api/balance?owner=<wallet>&mint=<token>  → { sol, token }  (whole units); tokenUnread: true when the coin side
// couldn't be read (token is 0 then, but that says nothing)
import { connection, handle, pubkey } from "../lib/dlmm.mjs";

export default handle(async (req) => {
  const u = new URL(req.url);
  const owner = pubkey(u.searchParams.get("owner"), "wallet");
  const mint = pubkey(u.searchParams.get("mint"), "mint");
  const conn = await connection();
  const [lamports, accts] = await Promise.all([
    conn.getBalance(owner),
    conn.getParsedTokenAccountsByOwner(owner, { mint }).catch(() => null),
  ]);
  const token = (accts?.value || []).reduce((s, a) => s + (a.account.data.parsed?.info?.tokenAmount?.uiAmount ?? 0), 0);
  return { sol: lamports / 1e9, token, ...(accts ? {} : { tokenUnread: true }) };
});

export const config = { path: "/api/balance" };
