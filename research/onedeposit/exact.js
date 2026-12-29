// Runs in a browser tab on dlmm.datapi.meteora.ag after the data load (D: pools with hourly candles, M = seeit.mjs, BC = bigcoins.mjs).
// The exact One Deposit rule. n slots of equal SOL. A wall that holds coin is never touched. An all-SOL wall (price over its top) follows
// the price up past 10 bins and 5%, at most once a day. Every `every` days an all-SOL wall whose coin isn't wanted any more goes back
// to SOL, and free SOL goes to the best wanted coins not held yet. Wanted: the calm wall made something there over the last 14 days.
const DAY = 86400, G = Array.from({ length: 141 }, (_, i) => Math.exp(-(((i - 70) / 25) ** 2) / 2)), GS = G.reduce((a, b) => a + b, 0);
window.prep = () => { for (const d of Object.values(D)) { d.at = new Map(d.k.map((c, i) => [c.t, i])); d.memo = new Map(); d.pool = { ...d.f, extProfile: G.map((g) => (g / GS) * d.f.tvlSol) }; } };
const past = (d, t, n) => d.k.filter((c) => c.t >= t - n * DAY && c.t < t);
window.cardAt = (d, t, others) => { const key = t + ":" + others; if (d.memo.has(key)) return d.memo.get(key); const pre = past(d, t, 28), sw = BC.swing(pre.filter((c) => c.t >= t - 14 * DAY)), bins = sw ? BC.depthFor(sw, d.f.binStep) : null; let score = null;
  if (bins) { const cs = pre.filter((c) => c.t >= t - 14 * DAY); if (cs.length > 250) score = BC.replayWall(cs, { bins, pool: d.pool, others, sol: 3 }).pct; } const r = { bins, score }; d.memo.set(key, r); return r; };
class Wall { constructor(d, sol, bins, c, others) { this.d = d; this.others = others; this.ln = Math.log(1 + d.f.binStep / 1e4); this.bins = bins; this.rate = (d.f.baseFeePct / 100) * Math.min(0.9, d.f.lpFrac ?? 0.8); this.fs = 0; this.fx = 0; this.put(sol, c); }
  B(p) { return Math.floor(Math.log(p) / this.ln + 1e-9); } P(k) { return Math.exp(k * this.ln); }
  put(sol, p) { const b = Math.floor(this.bins / 3), l = this.bins - 2 * b; this.a = this.B(p); this.mid = this.a; this.midP = p; this.prev = p; this.at = new Map(); for (let d = 1; d <= this.bins; d++) this.at.set(this.a - d, { y: sol * (d <= b ? 0.1 / b : d <= 2 * b ? 0.15 / b : 0.75 / l), x: 0 }); }
  hour(c) { for (const q of M.pathOf([c], this.d.f.binStep)) { const p = q.p, n = this.B(p), lo = Math.min(this.a, n), hi = Math.max(this.a, n);
      if (q.v > 0) { let mine = 0, t = 0; for (const [k, b] of this.at) if (k >= lo && k <= hi) mine += b.y + b.x * this.P(k); if (mine > 0) { for (let k = Math.max(lo, this.a - 70); k <= Math.min(hi, this.a + 70); k++) t += this.d.pool.extProfile[k - this.a + 70]; const f = (q.v * this.rate * mine) / (mine + t * this.others); if (p < this.prev) this.fx += f / p; else this.fs += f; } }
      if (n < this.a) { for (const [k, b] of this.at) if (k > n && k <= this.a && b.y > 0) { b.x += b.y / this.P(k); b.y = 0; } } else if (n > this.a) { for (const [k, b] of this.at) if (k >= this.a && k < n && b.x > 0) { b.y += b.x * this.P(k); b.x = 0; } }
      this.a = n; this.prev = p; } }
  sol() { let y = this.fs; for (const b of this.at.values()) y += b.y; return y; } coin() { let x = 0; for (const b of this.at.values()) x += b.x; return x; } val() { return this.sol() + (this.coin() + this.fx) * this.prev; } }
window.one = ({ dep = 5, n = 3, every = 7, others = 1, gate = 0, skip = [], from = null, days = null, enter = 0.01, move = 0.003, pick = "best" }) => {
  const all = Object.values(D).filter((d) => !skip.includes(d.c)), T0 = Math.max(...all.map((d) => d.k[0].t)) + 28 * DAY, t0 = from ?? T0, t1 = Math.min(days ? t0 + days * DAY : Infinity, Math.min(...all.map((d) => d.k.at(-1).t)));
  let free = dep, held = [], cost = 0, moves = 0, entries = 0, next = t0, dust = 0, low = dep; const curve = [], used = new Set();
  for (let t = t0; t <= t1; t += 3600) {
    if (t >= next) { next = t + every * DAY; const best = new Map(); for (const d of all.sort((a, b) => b.f.tvlSol - a.f.tvlSol)) { if (best.has(d.c) || !d.at.has(t)) continue; const k = cardAt(d, t, others); if (k.bins && k.score != null) best.set(d.c, { d, ...k }); }
      let want = [...best.values()].sort((a, b) => b.score - a.score); if (pick === "best") want = want.filter((w) => w.score > gate).slice(0, n); if (pick === "any") want = want.sort((a, b) => b.d.f.tvlSol - a.d.f.tvlSol).slice(0, n);
      for (const w of [...held]) if (w.coin() < 1e-12 && !want.some((x) => x.d.c === w.d.c)) { free += w.sol(); dust += w.fx * w.prev; held = held.filter((h) => h !== w); cost += move; }
      const total = free + held.reduce((s, w) => s + w.val(), 0);
      for (const x of want) { if (held.length >= n) break; if (held.some((h) => h.d.c === x.d.c)) continue; const amt = Math.min(free, total / n); if (amt < 0.3) break; free -= amt; const w = new Wall(x.d, amt, x.bins, x.d.k[x.d.at.get(t)].o, others); w.last = t; held.push(w); cost += enter; entries++; used.add(x.d.c); } }
    for (const w of held) { const i = w.d.at.get(t); if (i === undefined) continue; const c = w.d.k[i]; w.hour(c); if (w.coin() < 1e-12 && w.a - w.mid >= 10 && w.prev >= w.midP * 1.05 && t - w.last >= DAY) { const s = w.sol(); w.fs = 0; const k = cardAt(w.d, Math.floor(t / DAY) * DAY, others); if (k.bins) w.bins = k.bins; w.put(s, w.prev); w.last = t; cost += move; moves++; } }
    const v = free + dust - cost + held.reduce((s, w) => s + w.val(), 0); low = Math.min(low, v); if ((t - t0) % (7 * DAY) === 0) curve.push(v);
  }
  const v = free + dust - cost + held.reduce((s, w) => s + w.val(), 0), wk = (t1 - t0) / (7 * DAY); curve.push(v);
  return { pct: (v / dep - 1) * 100, week: ((v / dep - 1) * 100) / wk, low: (low / dep - 1) * 100, worstWeek: Math.min(...curve.slice(1).map((x, i) => (x / curve[i] - 1) * 100)), fees: (held.reduce((s, w) => s + w.fs + w.fx * w.prev, 0) / dep) * 100, moves, entries, stuck: held.filter((w) => w.coin() > 1e-9).length, free: free / dep, used: [...used].join("+"), T0, t1 };
};
