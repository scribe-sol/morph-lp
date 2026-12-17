// Launch Armor (roadmap phase 2): a Morph pool's first hours are the wildest. For that window the keeper
// runs a wider shape that eases back to normal, waits a few minutes between price re-morphs so it isn't
// whipsawed into paying for every spike, allows more slippage so its own moves don't fail, and pauses
// market-maker top-ups (no coin added from the wallet while price discovery is still going on).

export function launchOpts(cfg) {
  const l = cfg?.launchArmor || {};
  const n = (v, d, lo, hi) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  return {
    enabled: l.enabled !== false,
    hours: n(l.hours, 6, 0.5, 72),
    widen: n(l.widen, 1.5, 1, 3),
    minMinutesBetween: n(l.minMinutesBetween, 3, 0, 60),
    slippagePct: n(l.slippagePct, 3, 1, 10),
    pauseMarketMaker: l.pauseMarketMaker !== false,
    launchedAt: Number(l.launchedAt) > 0 ? Number(l.launchedAt) : null, // override (ms); otherwise the pool's creation time
  };
}

/** Where in its launch window the pool is. k = how much wider the shape runs (full for the first half, easing to 1). */
export function launchPhase(createdAt, now, o) {
  const at = o.launchedAt || Number(createdAt) || 0;
  if (!o.enabled || !(at > 0)) return { on: false, k: 1, hoursLeft: 0, at: at || null };
  const ageH = (now - at) / 3_600_000;
  if (ageH < 0 || ageH >= o.hours) return { on: false, k: 1, hoursLeft: 0, at };
  const half = o.hours / 2;
  const k = ageH <= half ? o.widen : 1 + (o.widen - 1) * (1 - (ageH - half) / half);
  return { on: true, k: Math.round(k * 100) / 100, hoursLeft: Math.round((o.hours - ageH) * 10) / 10, at };
}

/** A price re-morph waits this long after the last one during launch (Range Rescue still goes straight away). */
export function launchHold(phase, o, lastRemorphAt, now) {
  if (!phase.on || !o.minMinutesBetween || !lastRemorphAt) return false;
  return now - lastRemorphAt < o.minMinutesBetween * 60_000;
}

/** count: { activations, firstAt, countingSince } (the keeper's lifetime count of launch windows it switched on in;
 * older keepers start at 0 from countingSince). */
export function launchReport(phase, o, count = null) {
  return { on: !!phase.on, k: phase.k, hoursLeft: phase.hoursLeft, since: phase.at, hours: o.hours, slippagePct: o.slippagePct, pauseMarketMaker: o.pauseMarketMaker,
    ...(count ? { activations: Math.max(0, Math.floor(Number(count.activations) || 0)), firstActivatedAt: Number(count.firstAt) > 0 ? Number(count.firstAt) : null, countingSince: Number(count.since) > 0 ? Number(count.since) : null } : {}) };
}

/** The lifetime count: one more activation when the launch phase goes from off to on. */
export function countLaunch(count, wasOn, nowOn, now = Date.now()) {
  const c = { activations: Math.max(0, Math.floor(Number(count?.activations) || 0)), firstAt: Number(count?.firstAt) > 0 ? Number(count.firstAt) : null, since: Number(count?.since) > 0 ? Number(count.since) : now };
  if (nowOn && !wasOn) { c.activations += 1; if (!c.firstAt) c.firstAt = now; }
  return c;
}
