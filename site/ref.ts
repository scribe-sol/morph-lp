// Referral link: morphliquidity.fun/<any page>?ref=<wallet>. The wallet is remembered in this browser (first link
// wins, kept 60 days) and sent along when you deploy Morph liquidity or set up a keeper.
const KEY = "morph_ref";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
(() => {
  try {
    const r = new URL(location.href).searchParams.get("ref");
    if (r && B58.test(r)) {
      const prev = JSON.parse(localStorage.getItem(KEY) || "null");
      if (!prev || Date.now() - prev.at > 60 * 86_400_000) localStorage.setItem(KEY, JSON.stringify({ ref: r, at: Date.now() }));
    }
  } catch { /* storage can be off; referrals are optional */ }
})();
export function getRef(self?: string): string | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "null");
    if (!v || !B58.test(v.ref) || Date.now() - v.at > 60 * 86_400_000 || v.ref === self) return null;
    return v.ref;
  } catch { return null; }
}
