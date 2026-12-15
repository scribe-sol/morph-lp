// GET /api/badge?coin=<mint> → an SVG badge a dev can put on their site or in their community:
// "Morph liquidity · 7.19 SOL in LP fees · 96% in range", from the coin keeper's latest signed report.
import { getStore } from "@netlify/blobs";
import { listCoins } from "../lib/registry.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SEED = [{ pool: "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", owner: "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX", mint: "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe" }];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const num = (x) => (x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2));

export default async (req) => {
  const mint = new URL(req.url).searchParams.get("coin") || "";
  let right = "not found";
  if (B58.test(mint)) {
    const all = [...SEED, ...(await listCoins().catch(() => []))].filter((c) => c.mint === mint);
    const store = getStore({ name: "swarm" });
    const reps = (await Promise.all(all.map((c) => store.get(`${c.pool}:${c.owner}`, { type: "json" }).catch(() => null)))).filter(Boolean);
    const r = reps.sort((a, b) => (Number(b.instinct?.feesTotal) || 0) - (Number(a.instinct?.feesTotal) || 0))[0];
    if (r) {
      const fees = Number(r.instinct?.feesTotal) || (r.agents || []).reduce((t, a) => t + (Number(a.feesTotal) || 0), 0);
      const inr = r.armor?.range?.pct24h;
      right = `${num(fees)} SOL LP fees${inr != null ? ` · ${Math.round(inr)}% in range` : ""}`;
    } else if (all.length) right = "live";
  }
  const left = "Morph liquidity";
  const w = (t) => Math.round(t.length * 6.6 + 20);
  const lw = w(left) + 18, rw = w(right);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + rw}" height="22" role="img" aria-label="${esc(left)}: ${esc(right)}">
<title>${esc(left)}: ${esc(right)}</title><rect rx="4" width="${lw + rw}" height="22" fill="#6a3fd6"/><rect rx="4" x="${lw}" width="${rw}" height="22" fill="#141414"/><rect x="${lw}" width="6" height="22" fill="#141414"/>
<path d="M8 6c3 0 5 10 8 10M8 16c3 0 5-10 8-10" stroke="#fff" stroke-width="1.6" fill="none" stroke-linecap="round"/>
<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="22" y="15">${esc(left)}</text><text x="${lw + 10}" y="15">${esc(right)}</text></g></svg>`;
  return new Response(svg, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
};

export const config = { path: "/api/badge" };
