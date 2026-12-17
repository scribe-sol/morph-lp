import "./ref";
// Hero illustration: liquidity across price bins, morphing from Meteora's presets into shapes evolved by Morph.
// Bins below the price hold SOL (purple), bins above hold the coin (ink), like the Live page's chart.
import { decode, encode, render } from "../src/core/genome.js";
import { spot, curve, bidAsk } from "../src/core/presets.js";

{
  const svg = document.getElementById("morph") as unknown as SVGSVGElement;
  const tag = document.getElementById("tagname")!;
  const BINS = 69, R = 34;
  // fixed width so the morph reads as a change of shape, not of size
  const fix = (g: number[]) => { const s = decode(g); s.halfWidth = R; return encode(s); };
  const evolved = (kernels: { mu: number; sigma: number; p: number; amp: number }[], floor: number) =>
    fix(encode({ kernels, floor, halfWidth: R, rebalanceTrigger: 0.6 }));
  const keys = [
    { name: "Meteora Spot", g: fix(encode(spot(R))) },
    { name: "Shaped by Morph", g: evolved([{ mu: -0.12, sigma: 0.2, p: 1.6, amp: 1 }, { mu: 0.36, sigma: 0.22, p: 2.6, amp: 0.55 }, { mu: -0.72, sigma: 0.13, p: 3, amp: 0.32 }], 0.04), me: true },
    { name: "Meteora Curve", g: fix(encode(curve(R))) },
    { name: "Shaped by Morph", g: evolved([{ mu: 0.06, sigma: 0.11, p: 1.2, amp: 1 }, { mu: -0.42, sigma: 0.3, p: 4, amp: 0.48 }, { mu: 0.68, sigma: 0.16, p: 2, amp: 0.3 }], 0.03), me: true },
    { name: "Meteora Bid-Ask", g: fix(encode(bidAsk(R))) },
  ];
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const draw = (w: Float64Array | number[]) => {
    const W = svg.clientWidth || 600, H = svg.clientHeight || 300, TOP = 30;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const max = Math.max(...w) * 1.04, bw = W / BINS, gap = Math.min(2, bw * 0.25), mid = Math.floor(BINS / 2);
    let sol = "", coin = "";
    for (let i = 0; i < BINS; i++) {
      const h = Math.max(2, (w[i] / max) * (H - TOP));
      const r = `<rect x="${(i * bw + gap / 2).toFixed(1)}" y="${(H - h).toFixed(1)}" width="${(bw - gap).toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(3, (bw - gap) / 2).toFixed(1)}"/>`;
      if (i < mid) sol += r; else coin += r;
    }
    const x = mid * bw;
    svg.innerHTML = `<g class="sol">${sol}</g><g class="coin">${coin}</g><line class="ptr" x1="${x}" x2="${x}" y1="22" y2="${H}"/>`
      + `<rect class="ptrtag" x="${x - 40}" y="0" width="80" height="22" rx="11"/><text x="${x}" y="15" text-anchor="middle">price now</text>`;
  };
  const setTag = (i: number) => {
    tag.textContent = keys[i].name;
    tag.className = `pill ${keys[i].me ? "pill-info" : ""}`;
  };
  const blend = (a: number[], b: number[], t: number) => {
    // blend rendered weights (smoother than blending genes)
    const wa = render(decode(a)), wb = render(decode(b));
    return Array.from(wa, (v, i) => v + (wb[i] - v) * t);
  };
  let k = 0, start = performance.now();
  const HOLD = 2200, MOVE = 1200;
  const frame = (now: number) => {
    const el = now - start;
    const a = keys[k], b = keys[(k + 1) % keys.length];
    if (el < HOLD) draw(render(decode(a.g)));
    else if (el < HOLD + MOVE) {
      const t = (el - HOLD) / MOVE, e = t * t * (3 - 2 * t);
      draw(blend(a.g, b.g, e));
    } else { k = (k + 1) % keys.length; start = now; setTag(k); }
    requestAnimationFrame(frame);
  };
  if (reduce) { k = 1; draw(render(decode(keys[1].g))); setTag(1); }
  else { setTag(0); requestAnimationFrame(frame); }
  new ResizeObserver(() => draw(render(decode(keys[k].g)))).observe(svg);
}
