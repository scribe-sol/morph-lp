// Jarvis: the leader of the Swarm and the Morph. After every generation Jarvis reviews the results and
// makes sure the shape keeps evolving in a useful direction.
//
//   1. Agents that keep failing die. An agent fails a generation when it earns nothing, or less than
//      10% of what the best agent earned per unit of capital. Three failed generations in a row and
//      it dies: a new agent is born in its place with a fresh width (well away from the one that
//      failed) and the minimum share of capital. At most one death per generation.
//
//   2. A lineage that keeps failing dies. If the last three generations each earned less than half of
//      the best generation in recent history, Jarvis brings back the genome (widths and split) that
//      earned that best generation. Then it waits at least three generations before doing it again.
//
// Jarvis only changes the genome (widths and split). It never moves funds itself: the keeper applies
// the new genome on its next re-morph, with all the usual limits.
//
// Scoring: a generation the Swarm scored vs just holding (history entry .vsHold, keeper-src/swarm.mjs: end value +
// withdrawn − (start holdings + added), all at end prices) is judged on that, so an agent whose fees came from selling
// coin into a pump that never came back fails. Older entries fall back to fees minus markout (.net) or fees. The lineage
// check compares generations on vs-hold per hour only when every generation it compares has it (else fees per hour).

const IDS = ["scalper", "flank", "backstop"];
const LIMITS = { scalper: [5, 40], flank: [10, 60], backstop: [10, 60] };
const MIN_W = 0.1, MAX_W = 0.75, MAX_HALF = 120;

export const JARVIS_DEFAULTS = {
  enabled: true,
  failShare: 0.1,      // an agent fails a generation below 10% of the best agent's fees per capital
  failsToDie: 3,       // three failed generations in a row and the agent dies
  lineageShare: 0.5,   // a generation fails below 50% of the best recent generation's fees per hour
  lineageFails: 3,     // three failed generations in a row and the lineage is rolled back
  lookback: 12,        // "recent history" = the last 12 generations
  cooldown: 3,         // generations to wait after a rollback
};

export const jarvisOpts = (cfg) => ({ ...JARVIS_DEFAULTS, ...(cfg?.jarvis || {}) });

export function initJarvis(prev) {
  return { streak: { scalper: 0, flank: 0, backstop: 0 }, born: { scalper: 1, flank: 1, backstop: 1 }, deaths: [], rollbacks: [], verdicts: [], lastGen: 0, ...(prev || {}) };
}

/** Rebuild failure streaks from the Swarm's history the first time Jarvis runs. */
export function seedFromHistory(j, history, opt = JARVIS_DEFAULTS) {
  const streak = { scalper: 0, flank: 0, backstop: 0 };
  for (const id of IDS) {
    for (let i = (history || []).length - 1; i >= 0; i--) {
      if (agentFailed(history[i], id, opt)) streak[id]++; else break;
    }
  }
  return { ...j, streak, seeded: true };
}

// vs just holding when the generation recorded it; else net (fees minus what price moves took); else fees (oldest).
function fitness(entry, id) {
  const w = entry.weightsBefore?.[id] ?? entry.weightsAfter?.[id] ?? 0.1;
  const v = entry.vsHold && Number.isFinite(entry.vsHold[id]) ? entry.vsHold[id] : entry.netFitness && entry.net ? entry.net[id] : entry.fees?.[id];
  return (v || 0) / Math.max(0.05, w);
}

function agentFailed(entry, id, opt) {
  // a generation where the whole Swarm earned nothing says the market was dead, not that one agent failed
  if (IDS.reduce((t, a) => t + (entry.fees?.[a] || 0), 0) <= 0) return false;
  const best = Math.max(...IDS.map((a) => fitness(entry, a)));
  // every agent net negative: the market took from everyone (a hard trend), so no single agent is blamed
  if (!(best > 0)) return false;
  const f = fitness(entry, id);
  return f <= 0 || (best > 0 && f < opt.failShare * best);
}

function genMinutes(history, i) {
  const e = history[i], prev = history[i - 1];
  return prev ? Math.max(5, (e.endedAt - prev.endedAt) / 60_000) : 60;
}

function genRate(history, i, vs = false) {
  const e = history[i];
  const v = IDS.reduce((t, id) => t + ((vs ? e.vsHold?.[id] : e.fees?.[id]) || 0), 0);
  return (v / genMinutes(history, i)) * 60; // SOL per hour (vs holding, or fees)
}
const hasVs = (e) => !!e?.vsHold && IDS.every((id) => Number.isFinite(e.vsHold[id]));

function normalise(w) {
  let x = { ...w };
  for (let k = 0; k < 8; k++) {
    const s = IDS.reduce((t, id) => t + x[id], 0);
    x = Object.fromEntries(IDS.map((id) => [id, Math.min(MAX_W, Math.max(MIN_W, x[id] / s))]));
  }
  const s = IDS.reduce((t, id) => t + x[id], 0);
  return Object.fromEntries(IDS.map((id) => [id, Math.round((x[id] / s) * 1000) / 1000]));
}

// The newborn starts with the minimum share; what the dead agent held goes to the survivors in proportion.
function rebirthShare(w, dead) {
  const out = { ...w, [dead]: MIN_W };
  let freed = Math.max(0, (w[dead] || 0) - MIN_W);
  for (let k = 0; k < 4 && freed > 1e-9; k++) {
    const room = IDS.filter((id) => id !== dead && out[id] < MAX_W);
    const base = room.reduce((t, id) => t + out[id], 0) || 1;
    let left = 0;
    for (const id of room) { const add = freed * (out[id] / base), cap = MAX_W - out[id]; out[id] += Math.min(add, cap); left += Math.max(0, add - cap); }
    freed = left;
  }
  if (freed > 1e-9) out[dead] += freed; // everyone else is at the cap: the newborn keeps the rest
  return Object.fromEntries(IDS.map((id) => [id, Math.round(out[id] * 1000) / 1000]));
}

function freshWidth(id, old, widths, rand) {
  const [lo, hi] = LIMITS[id];
  const others = IDS.filter((a) => a !== id).reduce((t, a) => t + widths[a], 0);
  const top = Math.max(lo, Math.min(hi, MAX_HALF - others));
  // pick a width at least 30% away from the one that failed; try a few times, else take the far end
  for (let k = 0; k < 20; k++) {
    const w = Math.round(lo + rand() * (top - lo));
    if (Math.abs(w - old) >= Math.max(3, 0.3 * old)) return w;
  }
  return Math.abs(top - old) > Math.abs(lo - old) ? top : lo;
}

// opt.inherit(agent, oldWidth, widths, rand) → { width, from } | null. Only a width inside the agent's limits, the
// 120-bin shape and at least 30% from the failed one is taken; anything else (or an error) falls back to freshWidth.
function inherited(opt, id, old, widths, rand) {
  if (typeof opt?.inherit !== "function") return null;
  try {
    const r = opt.inherit(id, old, widths, rand);
    const w = r?.width, [lo, hi] = LIMITS[id];
    const others = IDS.filter((a) => a !== id).reduce((t, a) => t + widths[a], 0);
    if (!Number.isInteger(w) || w < lo || w > hi || others + w > MAX_HALF || Math.abs(w - old) < Math.max(3, 0.3 * old)) return null;
    const f = r.from || {};
    return { width: w, from: { id: typeof f.id === "string" ? f.id.slice(0, 120) : null, name: typeof f.name === "string" ? f.name.slice(0, 60) : "a genome", similarity: Number.isFinite(f.similarity) ? f.similarity : null } };
  } catch { return null; }
}

/**
 * Review the generation that just ended. `g` is the Swarm genome *after* evolve() ran, so the last
 * history entry is the generation under review. Changes g in place and returns what Jarvis did.
 */
export function review(g, jIn, opt = JARVIS_DEFAULTS, rand = Math.random) {
  let j = initJarvis(jIn);
  // opt.sinceGen: only generations from there on count (the Swarm was given another split then, keeper-src/volshape.mjs)
  const h = (g.history || []).filter((e) => !(e.generation < opt.sinceGen));
  if (!h.length) return { j, acts: [] };
  const last = h[h.length - 1];
  if (j.lastGen >= last.generation) return { j, acts: [] };
  if (!j.seeded) { j = seedFromHistory(j, h.slice(0, -1), opt); }
  const acts = [];

  // lineage verdict first: if the whole lineage is rolled back, no single agent dies this generation
  const n = h.length;
  const sinceRollback = (j.rollbacks || []).length ? last.generation - j.rollbacks[j.rollbacks.length - 1].generation : Infinity;
  if (n >= opt.lineageFails + 2 && sinceRollback >= opt.cooldown) {
    const recent = [];
    const vs = h.slice(Math.max(1, n - opt.lookback)).every(hasVs);
    for (let i = n - opt.lineageFails; i < n; i++) recent.push(genRate(h, i, vs));
    let bestI = -1, best = 0;
    for (let i = Math.max(1, n - opt.lookback); i < n - opt.lineageFails; i++) {
      const r = genRate(h, i, vs);
      if (r > best) { best = r; bestI = i; }
    }
    if (bestI >= 0 && best > 0 && recent.every((r) => r < opt.lineageShare * best)) {
      const e = h[bestI];
      g.widths = { ...(e.widthsBefore || e.widthsAfter) };
      g.weights = normalise({ ...(e.weightsBefore || e.weightsAfter) });
      const rb = { at: Date.now(), generation: last.generation, restored: e.generation, bestRate: best, recentRates: recent, scoredOn: vs ? "vsHold" : "fees", widths: { ...g.widths }, weights: { ...g.weights } };
      j.rollbacks = [...(j.rollbacks || []), rb].slice(-10);
      for (const id of IDS) j.streak[id] = 0;
      acts.push({ kind: "rollback", ...rb });
    }
  }

  // agent verdicts
  const failed = {};
  for (const id of IDS) {
    failed[id] = agentFailed(last, id, opt);
    j.streak[id] = failed[id] ? (j.streak[id] || 0) + 1 : 0;
  }
  const dying = IDS.filter((id) => j.streak[id] >= opt.failsToDie).sort((a, b) => j.streak[b] - j.streak[a] || fitness(last, a) - fitness(last, b))[0];
  if (dying && !acts.some((x) => x.kind === "rollback")) {
    const oldW = g.widths[dying], oldShare = g.weights[dying];
    // Species: the newborn may inherit its width from a genome that worked on a similar coin (opt.inherit)
    const inh = inherited(opt, dying, oldW, g.widths, rand);
    const w = inh ? inh.width : freshWidth(dying, oldW, g.widths, rand);
    g.widths = { ...g.widths, [dying]: w };
    g.weights = rebirthShare(g.weights, dying);
    j.born[dying] = (j.born[dying] || 1) + 1;
    const d = { at: Date.now(), generation: last.generation, agent: dying, failedFor: j.streak[dying], oldWidth: oldW, newWidth: w, oldShare, newShare: g.weights[dying], newborn: j.born[dying] };
    if (inh) d.inheritedFrom = inh.from;
    j.deaths = [...(j.deaths || []), d].slice(-20);
    j.streak[dying] = 0;
    acts.push({ kind: "death", ...d });
  }

  j.verdicts = [...(j.verdicts || []), { generation: last.generation, failed: IDS.filter((id) => failed[id]), streak: { ...j.streak }, acts: acts.map((a) => a.kind) }].slice(-24);
  j.lastGen = last.generation;
  return { j, acts };
}

/** For the public report. */
export function jarvisReport(j) {
  if (!j) return null;
  return { streak: j.streak, born: j.born, deaths: (j.deaths || []).slice(-5), rollbacks: (j.rollbacks || []).slice(-3), verdicts: (j.verdicts || []).slice(-6) };
}

const NAME = { scalper: "Scalper", flank: "Flank", backstop: "Backstop" };
export function describe(a) {
  if (a.kind === "death" && a.inheritedFrom) {
    const f = a.inheritedFrom, alike = f.similarity != null ? ` (a coin ${Math.round(f.similarity * 100)}% alike)` : "";
    return `Jarvis: the ${NAME[a.agent]} failed ${a.failedFor} generations in a row and retires. Its newborn, ${NAME[a.agent]} #${a.newborn}, takes a ${a.newWidth}-bin width (was ${a.oldWidth}) from genome "${f.name}"${alike}, with ${Math.round(a.newShare * 100)}% of the liquidity.`;
  }
  if (a.kind === "death") return `Jarvis: the ${NAME[a.agent]} failed ${a.failedFor} generations in a row. It dies. ${NAME[a.agent]} #${a.newborn} is born at ${a.newWidth} bins (was ${a.oldWidth}) with ${Math.round(a.newShare * 100)}% of the liquidity.`;
  return `Jarvis: the last ${a.recentRates.length} generations each ${a.scoredOn === "vsHold" ? "did under half as well vs just holding as" : "earned under half of"} generation ${a.restored} (${a.bestRate.toFixed(4)} SOL/hour${a.scoredOn === "vsHold" ? " vs holding" : ""}). This lineage dies; the genome from generation ${a.restored} comes back.`;
}
