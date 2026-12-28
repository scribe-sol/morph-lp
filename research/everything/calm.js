// Runs in a browser tab on dlmm.datapi.meteora.ag (M = netlify/lib/seeit.mjs). One SOL wall like the keeper's (keeper-src/solbelow.mjs):
// SOL only below price; coin it buys goes back above price only when price is at or over its average cost, else it waits.
const G = Array.from({ length: 141 }, (_, i) => Math.exp(-(((i - 70) / 25) ** 2) / 2)), GS = G.reduce((a, b) => a + b, 0);
window.wall = (cs, { step, fee, tvl, R, minH, trig = 0.6, scale = 1, dep = 10, cost = 0.003 }) => {
  const ln = Math.log(1 + step / 1e4), B = (p) => Math.floor(Math.log(p) / ln + 1e-9), P = (k) => Math.exp(k * ln), pts = M.pathOf(cs, step);
  const w = M.shapeWeights("solWall", R).slice(0, R), ws = w.reduce((a, b) => a + b, 0), ext = (lo, hi, c) => { let t = 0; for (let k = Math.max(lo, c - 70); k <= Math.min(hi, c + 70); k++) t += G[k - c + 70]; return (t / GS) * tvl * scale; };
  let bins = new Map(), idle = 0, led = { x: 0, c: 0 }, fees = 0, fx = 0, moves = 0, spent = 2 * cost, a = B(pts[0].p), centre = a, last = pts[0].t, prev = pts[0].p, inR = 0;
  const place = (sol, coin, p) => { bins = new Map(); for (let i = 0; i < R; i++) bins.set(a - R + i, { y: (sol * w[i]) / ws, x: 0 }); idle = 0; if (coin > 0) { if (p >= led.c) for (let i = 0; i < R; i++) bins.set(a + R - i, { y: 0, x: (coin * w[i]) / ws }); else idle = coin; } centre = a; };
  place(dep, 0, prev);
  for (const q of pts.slice(1)) {
    const p = q.p, n = B(p);
    if (q.v > 0) { const lo = Math.min(a, n), hi = Math.max(a, n); let mine = 0; for (const [k, b] of bins) if (k >= lo && k <= hi) mine += b.y + b.x * P(k); if (mine > 0) { inR++; const f = q.v * fee * (mine / (mine + ext(lo, hi, a))); if (p < prev) fx += f / p; else fees += f; } }
    if (n < a) { for (const [k, b] of bins) if (k > n && k <= a && b.y > 0) { const x = b.y / P(k); led.c = (led.c * led.x + b.y) / (led.x + x); led.x += x; b.x += x; b.y = 0; } }
    else if (n > a) { for (const [k, b] of bins) if (k >= a && k < n && b.x > 0) { b.y += b.x * P(k); led.x = Math.max(0, led.x - b.x); b.x = 0; } }
    a = n; prev = p;
    if (Math.abs(a - centre) > trig * R && q.t - last >= minH * 3600) { let y = 0, x = idle; for (const b of bins.values()) { y += b.y; x += b.x; } if (y + x * p > 0) { place(y, x, p); moves++; spent += cost; last = q.t; } }
  }
  let v = fees + fx * prev + idle * prev - spent; for (const b of bins.values()) v += b.y + b.x * prev;
  return { pct: (v / dep - 1) * 100, fee: ((fees + fx * prev) / dep) * 100, moves, inR: inR / pts.length };
};
