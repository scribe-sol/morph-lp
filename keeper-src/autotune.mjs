// Auto settings: Jarvis reads the coin and picks the keeper's settings (and the Guardian's rule), so a user only enters
// the coin and the SOL amount. Pure function, shared by the site (/api/autotune) and the keeper (daily re-tune).
// Unit-tested in test/autotune.test.mjs.
//
// stats: { hourly: [close,...] oldest first (up to 72), liqUsd, vol24Usd, ageHours }

const r2 = (x) => Math.round(x * 100) / 100;
const pct = (x) => `${r2(x)}%`;

export function readStats(s) {
  const c = (s.hourly || []).filter((x) => Number.isFinite(x) && x > 0);
  const rets = [];
  for (let i = 1; i < c.length; i++) rets.push(Math.log(c[i] / c[i - 1]));
  const last = rets.slice(-48);
  const mean = last.reduce((a, b) => a + b, 0) / (last.length || 1);
  const sd = last.length >= 6 ? Math.sqrt(last.reduce((a, b) => a + (b - mean) ** 2, 0) / (last.length - 1)) : null;
  const ch24 = c.length >= 25 ? (c[c.length - 1] / c[c.length - 25] - 1) * 100 : null;
  const liq = Number(s.liqUsd) || 0, vol = Number(s.vol24Usd) || 0;
  return {
    hourlyVolPct: sd == null ? null : sd * 100,
    change24Pct: ch24,
    turnover: liq > 0 ? vol / liq : null, // a day's volume / liquidity
    liqUsd: liq, vol24Usd: vol,
    ageHours: Number.isFinite(Number(s.ageHours)) ? Number(s.ageHours) : null,
  };
}

export function profileOf(hv) {
  if (hv == null) return "unknown";
  return hv < 2 ? "calm" : hv < 5 ? "normal" : hv < 10 ? "wild" : "extreme";
}

export function autotune(stats) {
  const s = readStats(stats);
  const p = profileOf(s.hourlyVolPct);
  const reasons = [];
  const out = { trigger: 0.6, maxReMorphsPerDay: 24, generationMinutes: 60, slippagePct: 1, compoundAtSol: 0.03, compoundEveryHours: 3, rangeRescue: true, launchArmor: true, feeLadder: true };
  const guardian = { drop: 20, window: 15 };
  if (p === "unknown") {
    reasons.push("Not enough trading history yet, so it starts on the standard settings and re-tunes once there is.");
  } else {
    out.trigger = { calm: 0.5, normal: 0.6, wild: 0.7, extreme: 0.75 }[p];
    out.maxReMorphsPerDay = { calm: 24, normal: 24, wild: 16, extreme: 12 }[p];
    guardian.drop = { calm: 15, normal: 20, wild: 30, extreme: 40 }[p];
    const hv = pct(s.hourlyVolPct);
    reasons.push({
      calm: `Price moves about ${hv} an hour (calm): tighter re-morphs keep the shape on price.`,
      normal: `Price moves about ${hv} an hour: standard re-morph pace.`,
      wild: `Price moves about ${hv} an hour (wild): it waits longer before re-morphing and caps it at 16 a day, so swings don't eat the fees.`,
      extreme: `Price moves about ${hv} an hour (very wild): it waits longest before re-morphing and caps it at 12 a day.`,
    }[p]);
    reasons.push(`Guardian pulls if price falls ${guardian.drop}% within ${guardian.window} min: ${p === "calm" ? "tight, because a fall like that is unusual for this coin" : p === "normal" ? "the standard rule" : "looser, so this coin's normal swings don't trigger it"}.`);
  }
  if (s.change24Pct != null && s.change24Pct > 50) {
    out.maxReMorphsPerDay = Math.min(out.maxReMorphsPerDay, 8);
    out.trigger = Math.max(out.trigger, 0.75);
    reasons.push(`Up ${pct(s.change24Pct)} in 24h: at most 8 re-morphs a day, so it isn't selling into the pump over and over.`);
  }
  if (s.change24Pct != null && s.change24Pct < -40) reasons.push(`Down ${pct(Math.abs(s.change24Pct))} in 24h: the Guardian rule above is what protects the SOL side.`);
  if (s.turnover != null) {
    if (s.turnover > 5) { out.generationMinutes = 30; out.compoundEveryHours = 2; reasons.push(`Busy pool (a day's volume is ${r2(s.turnover)}x its liquidity): the Swarm evolves every 30 min and fees compound every 2h.`); }
    else if (s.turnover < 0.3) { out.generationMinutes = 120; out.compoundEveryHours = 6; reasons.push(`Quiet pool (a day's volume is ${r2(s.turnover)}x its liquidity): slower evolution and compounding, and sleep mode keeps the shape small while nothing trades.`); }
  }
  if (s.liqUsd > 0) {
    out.slippagePct = s.liqUsd < 20_000 ? 2 : s.liqUsd < 100_000 ? 1.5 : 1;
    if (p === "extreme") out.slippagePct += 0.5;
    if (out.slippagePct > 1) reasons.push(`Thin liquidity ($${Math.round(s.liqUsd).toLocaleString("en-US")}): ${out.slippagePct}% slippage so re-morphs don't fail.`);
  }
  if (s.ageHours != null && s.ageHours < 6) reasons.push(`The pool is ${Math.max(1, Math.round(s.ageHours))}h old: Launch Armor is on for its first 6 hours.`);
  return { profile: p, settings: out, guardian, reasons, stats: s };
}

// Keys a user can lock by changing them on the keeper page; the daily re-tune leaves locked ones alone.
export const AUTO_KEYS = ["trigger", "maxReMorphsPerDay", "generationMinutes", "slippagePct", "compoundAtSol", "compoundEveryHours"];
