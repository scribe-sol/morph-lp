// Referrals. A referral link (morphliquidity.fun/?ref=<wallet>) is remembered in the visitor's browser. When that
// visitor deploys Morph liquidity for a coin, or sets up a keeper, the referring wallet is saved once (first come,
// never changed after, never the wallet itself or the treasury):
//   coin:<mint>             the wallet that brought the coin to Morph (its dev deployed through the link)
//   lp:<mint>:<owner>       the wallet that referred this LP's keeper
// A community keeper pays its referrer 2 of the 5 points of LP fees that otherwise go to the Morph treasury;
// the LP pays nothing extra. A keeper with no referrer of its own pays the coin's referrer, if the coin has one.
import { getStore } from "@netlify/blobs";

export const TREASURY = process.env.MORPH_TREASURY || "43pSFBi2K8mQMhdS9xxtYuwHkR6WS8S4MtWcAoqMJqA2";
export const REFERRAL_SHARE = 0.02; // of LP fees, taken out of the treasury's 0.05
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const store = () => getStore({ name: "referrals" });

export const validRef = (ref, owner) => typeof ref === "string" && B58.test(ref) && ref !== owner && ref !== TREASURY;

async function setOnce(key, val) {
  const s = store();
  const prev = await s.get(key, { type: "json" }).catch(() => null);
  if (prev?.ref) return prev;
  await s.setJSON(key, val);
  return val;
}

// save the referrer for a coin's dev deploy (best effort, never blocks a deploy)
export async function referCoin(mint, owner, ref) {
  try { if (validRef(ref, owner)) return await setOnce(`coin:${mint}`, { ref, mint, owner, at: Date.now(), kind: "coin" }); } catch {}
  return null;
}

// the referrer for one LP's keeper: its own saved one, else the link it came through, else the coin's.
// Nothing is saved here (anyone can call keeper-setup for any wallet); the LP's referrer is saved once, from the
// first report its keeper signs with that wallet (saveLpRef, called by /api/swarm).
export async function referrerFor(mint, owner, ref) {
  try {
    const s = store();
    const own = await s.get(`lp:${mint}:${owner}`, { type: "json" }).catch(() => null);
    if (own?.ref) return own.ref;
    if (validRef(ref, owner)) return ref;
    const coin = await s.get(`coin:${mint}`, { type: "json" }).catch(() => null);
    return coin?.ref && coin.ref !== owner ? coin.ref : null;
  } catch { return null; }
}

// first signed keeper report that names a referrer: save it for this LP (first one wins, never changes)
export async function saveLpRef(mint, owner, ref) {
  try { if (validRef(ref, owner)) return await setOnce(`lp:${mint}:${owner}`, { ref, mint, owner, at: Date.now(), kind: "lp" }); } catch {}
  return null;
}

export async function referralsOf(wallet) {
  const s = store();
  const { blobs } = await s.list();
  const all = await Promise.all(blobs.map((b) => s.get(b.key, { type: "json" }).catch(() => null)));
  return all.filter((x) => x && x.ref === wallet);
}
