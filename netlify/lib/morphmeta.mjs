// Names, tickers and pictures of Morph Liquidity coins, from their on-chain (Metaplex) metadata. Pictures are only shown
// when this site stores them itself.
import { PublicKey } from "@solana/web3.js";
const MPL = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"), OURS = /^https:\/\/morph-lp\.netlify\.app\/api\/meta\/([1-9A-HJ-NP-Za-km-z]{32,44})$/;
export function decodeMeta(data) {
  let o = 65; const next = () => { const n = data.readUInt32LE(o); if (n > 400) throw new Error("bad metadata"); const s = data.subarray(o + 4, o + 4 + n).toString("utf8").replace(/\0/g, ""); o += 4 + n; return s; };
  const name = next(), symbol = next(), id = OURS.exec(next())?.[1];
  return { name, symbol, meta: id ? `/api/meta/${id}` : null, image: id ? `/api/meta/${id}/image` : null };
}
export async function tokenInfo(conn, mints) {
  const keys = mints.map((m) => PublicKey.findProgramAddressSync([Buffer.from("metadata"), MPL.toBuffer(), new PublicKey(m).toBuffer()], MPL)[0]);
  const accs = keys.length ? await conn.getMultipleAccountsInfo(keys) : [];
  return new Map(mints.map((m, i) => { try { return [m, decodeMeta(accs[i].data)]; } catch { return [m, { name: "", symbol: "", meta: null, image: null }]; } }));
}
