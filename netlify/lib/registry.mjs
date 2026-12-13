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

export async function listCoins() {
  const store = getStore({ name: "coins" });
  const { blobs } = await store.list();
  const out = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" }).catch(() => null)));
  return out.filter(Boolean);
}
