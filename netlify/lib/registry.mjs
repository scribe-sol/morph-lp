// The list of coins running on Morph liquidity, for the public coins dashboard (/coins).
// A coin is added when its dev wallet builds a Morph deploy or a re-morph. The dashboard
// only shows entries that still have live Morph positions, so a deploy that never landed
// simply doesn't appear.
import { getStore } from "@netlify/blobs";

const SOL = "So11111111111111111111111111111111111111112";

export async function registerCoin({ pool, owner, mintX, mintY }) {
  try {
    const mint = mintX === SOL ? mintY : mintX;
    const store = getStore({ name: "coins" });
    const key = `${pool}:${owner}`;
    const prev = await store.get(key, { type: "json" }).catch(() => null);
    await store.setJSON(key, { pool, owner, mint, first: prev?.first || Date.now(), last: Date.now() });
  } catch { /* the dashboard list is best-effort; never block a deploy on it */ }
}

// The position addresses a build just picked, per wallet ({ position: { pool, at } }, newest 200): a transaction the wallet sent
// itself (/api/send { landed }) counts as a Morph send for a pool only if it opens one of these after the build, so a wallet's own old
// transactions can't be passed off as Morph's (netlify/lib/shapepnl.mjs). Best effort, like the list.
export const BUILT_STORE = "built";
export async function rememberBuild({ owner, pool, positions }) {
  try {
    if (!positions?.length) return;
    const store = getStore({ name: BUILT_STORE });
    const prev = (await store.get(owner, { type: "json" }).catch(() => null)) || {};
    const at = Date.now();
    const next = Object.fromEntries([...positions.map((p) => [p, { pool, at }]), ...Object.entries(prev).filter(([p]) => !positions.includes(p))].slice(0, 200));
    await store.setJSON(owner, next);
  } catch { /* never block a deploy on it */ }
}

export async function listCoins() {
  const store = getStore({ name: "coins" });
  const { blobs } = await store.list();
  const out = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" }).catch(() => null)));
  return out.filter(Boolean);
}
