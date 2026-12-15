import "./ref";
// Hero animation: a liquidity shape morphing between Meteora's presets and evolved shapes.
import { decode, encode, render } from "../src/core/genome.js";
import { spot, curve, bidAsk } from "../src/core/presets.js";

{
  const svg = document.getElementById("morph") as unknown as SVGSVGElement;
  const tag = document.getElementById("tagname")!;
  const BINS = 69, R = 34;
  // fixed width so the morph reads as a change of shape, not of size
  const evolvedA = [0.05, 0.62, 0.35, 0.64, 0.95, 0.58, 0.55, 0.85, 0.05, 0.4, 0.45, 0.2, 0, 1, 0.7];
  const evolvedB = [0.25, 0.75, 0.9, 0.9, 0.52, 0.12, 0.3, 0.7, 0.8, 0.45, 0.6, 0.5, 0.2, 1, 0.7];
  const fix = (g: number[]) => { const s = decode(g); s.halfWidth = R; return encode(s); };
  const keys = [
    { name: "Spot", g: fix(encode(spot(R))) },
    { name: "Curve", g: fix(encode(curve(R))) },
    { name: "Bid-Ask", g: fix(encode(bidAsk(R))) },
    { name: "Evolved · gen 12", g: fix(evolvedA), me: true },
    { name: "Evolved · gen 40", g: fix(evolvedB), me: true },
  ];
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const draw = (w: Float64Array) => {
    const W = svg.clientWidth || 600, H = svg.clientHeight || 320;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const max = Math.max(...w) * 1.08, bw = W / BINS;
    let d = `M0,${H}`;
    for (let i = 0; i < BINS; i++) {
      const y = H - (w[i] / max) * (H - 24);
      d += `L${i * bw + 0.6},${H}L${i * bw + 0.6},${y}L${(i + 1) * bw - 0.6},${y}L${(i + 1) * bw - 0.6},${H}`;
    }
    svg.innerHTML = `<path class="shape" d="${d}Z"/><line class="ptr" x1="${W / 2}" x2="${W / 2}" y1="0" y2="${H}"/><text x="${W / 2 + 6}" y="14">price now</text>`;
  };
  const lerp = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t);
  const blend = (a: number[], b: number[], t: number) => {
    // blend rendered weights (smoother than blending genes)
    const wa = render(decode(a)), wb = render(decode(b));
    return wa.map((v, i) => v + (wb[i] - v) * t);
  };
  let k = 0, start = performance.now();
  const HOLD = 1600, MOVE = 1100;
  const frame = (now: number) => {
    const el = now - start;
    const a = keys[k], b = keys[(k + 1) % keys.length];
    if (el < HOLD) draw(render(decode(a.g)));
    else if (el < HOLD + MOVE) {
      const t = (el - HOLD) / MOVE, e = t * t * (3 - 2 * t);
      draw(blend(a.g, b.g, e));
    } else {
      k = (k + 1) % keys.length; start = now;
      tag.innerHTML = keys[k].me ? `<b>${keys[k].name}</b>` : `Meteora ${keys[k].name}`;
    }
    requestAnimationFrame(frame);
  };
  void lerp;
  if (reduce) { draw(render(decode(keys[4].g))); tag.innerHTML = `<b>${keys[4].name}</b>`; }
  else { tag.textContent = "Meteora Spot"; requestAnimationFrame(frame); }
  new ResizeObserver(() => draw(render(decode(keys[k].g)))).observe(svg);
}
