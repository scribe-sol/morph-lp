// launch.json from judge-out.json
import { readFileSync, writeFileSync } from "node:fs";
import { half } from "./pool.mjs";
const o = JSON.parse(readFileSync(new URL("./judge-out.json", import.meta.url))), p1 = (x) => Math.round(x * 1000) / 10, d = (c) => new Date(c.t * 1e3).toISOString();
const s = (x) => ({ coins: x.of, started: x.started, meanPctAllCoins: p1(x.perCoinAll), range90: x.rangeAll.map(p1), meanPctStarted: p1(x.perStarted), medianPctStarted: p1(x.median), aheadPctOfStarted: p1(x.ahead), worst10PctMean: p1(x.worst10), lostOverHalfPctOfStarted: p1(x.lostOverHalf) });
const a = half("all"), n = half("new"), N = o.new;
writeFileSync(new URL("./launch.json", import.meta.url), JSON.stringify({
  verdict: "never-deposit wins: every setting tried on the older half, and every one checked on the held-out half, averaged a loss vs holding SOL",
  autoStart: false,
  settings: { waitMinutes: 360, calm: { windowMinutes: 60, maxSwingPct: 15, giveUpAfterMinutes: 720 }, maxDropPct: 30, maxDropFrom: "PumpSwap pool's opening price at graduation", widthFactor: 1, launchArmor: { enabled: false, widen: 1, hours: 0 }, feePct: 5, binStep: 100 },
  settingsNote: "Least-bad by average on the older half, mainly because they almost never start. On the held-out half every deposit they made lost about 92%. calm is NOT a safety check: calm coins were mostly pumped 200x+ and then collapsed in one candle.",
  confidence: { doNotDepositByDefault: "high", waitingBeatsStartingAtOnce: "high (mostly by not being in the first crash)", exactMinutesAndThresholds: "low", feePct: "low to moderate", widthAndLaunchArmor: "none: differences are noise" },
  data: { nCoins: a.length, from: d(a[0]), to: d(a.at(-1)), heldOutFrom: d(n[0]), sample: "random pump.fun graduations into SOL pools with 30+ SOL, dead coins kept", depositSol: 5 },
  heldOut: { chosen: s(N.chosen), startAtOnceDefault: s(N["start at once, default widths"]), startAtOnceChosenShapeAndFee: s(N["start at once, chosen shape and fee"]), wait60Default: s(N["wait 60 only, default shape"]), wait360Default: s(N["wait 360 only, default shape"]), neverDeposit: { meanPctAllCoins: 0 }, chosenMinusAtOncePoints: { mean: p1(N.diff.mean), range90: N.diff.range.map(p1) } },
  measuredAs: "deposit result vs holding SOL, average of 24 h after start and 72 h after graduation, low and high volume",
}, null, 2) + "\n");
