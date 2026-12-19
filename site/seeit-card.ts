// "See it on your coin" on /app: before Deploy, replay Morph on the pasted coin's last few days (GET /api/see-it) and
// show it next to holding the SOL and a set-once range, with a small chart and a plain verdict. Information only: it
// never blocks or changes Deploy. The replay is netlify/lib/seeit.mjs; docs: /docs#see-it.
type Input = { coin: string; pool: string | null; sol: number; mix: string } | { error: string };
type Pt = { t: number; price: number; morph: number; setOnce: number };

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Plain numbers, never scientific notation. */
function plain(v: number | null | undefined, digits = 4): string {
  if (v == null || !Number.isFinite(v)) return "—";
  if (v === 0) return "0";
  const a = Math.abs(v);
  if (a >= 100) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (a >= 1) return v.toLocaleString("en-US", { maximumFractionDigits: 3 });
  const d = Math.min(12, Math.max(digits, 2 - Math.floor(Math.log10(a))));
  return v.toFixed(d).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}
const signed = (v: number | null | undefined, unit = "") => (v == null || !Number.isFinite(v) ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${plain(Math.abs(v))}${unit}`);
const pct = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(Math.abs(v) < 10 ? 2 : 1)}%`);

const MORPH = "#9d74f0", SETONCE = "#c58a2e"; // validated as a pair on the dark card surface (CVD and contrast)

const CSS = `
.seeit{margin:14px 0 0;padding:14px 16px;border-radius:var(--radius-s);background:var(--card);border:1px solid var(--line);max-width:760px}
.seeit-head{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center}
.seeit-head b{font-size:15.5px}
.seeit-head small{color:var(--mute);font-size:13.5px;flex:1 1 260px}
.seeit-head .btn{min-height:38px;font-size:15px}
.seeit-out{margin-top:10px}
.seeit-out[hidden]{display:none}
.seeit-v{font-size:15px;line-height:1.45;display:flex;gap:9px;align-items:baseline}
.seeit-v::before{content:"";flex:none;width:8px;height:8px;border-radius:50%;background:var(--mute);transform:translateY(-1px)}
.seeit-v.yes::before{background:var(--good)}.seeit-v.no::before{background:var(--warn)}
.seeit-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px 14px;margin:12px 0 4px}
.seeit-grid small{display:block;color:var(--mute);font-size:12.5px}
.seeit-grid strong{font:500 17px/1.25 var(--font);font-variant-numeric:tabular-nums}
.seeit-cmp{width:100%;border-collapse:collapse;font-size:14px;margin:8px 0;font-variant-numeric:tabular-nums}
.seeit-cmp th,.seeit-cmp td{text-align:right;padding:5px 8px;border-bottom:1px solid var(--line)}
.seeit-cmp th:first-child,.seeit-cmp td:first-child{text-align:left}
.seeit-cmp th{color:var(--mute);font-weight:500}
.seeit-key{display:inline-block;width:14px;height:0;border-top:2px solid;vertical-align:middle;margin-right:6px}
.seeit-key.hold{border-top-style:dashed;border-color:var(--mute)}
.seeit-chart{position:relative;margin-top:8px}
.seeit-chart svg{display:block;width:100%;height:auto;overflow:visible}
.seeit-chart .ttl{font-size:12.5px;color:var(--mute);margin:6px 0 2px}
.seeit-tip{position:absolute;pointer-events:none;background:var(--card-2);border:1px solid var(--line);border-radius:8px;padding:6px 9px;font-size:12.5px;line-height:1.45;white-space:nowrap;font-variant-numeric:tabular-nums;transform:translate(-50%,-100%);display:none}
.seeit-more{margin-top:8px;font-size:13.5px;color:var(--mute)}
.seeit-more summary{cursor:pointer}
.seeit-more ul{margin:6px 0 0;padding-left:18px}
.seeit-note{color:var(--mute);font-size:13px;margin:6px 0 0}
@media(max-width:640px){.seeit-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

function chartSvg(series: Pt[], deposit: number) {
  const W = 640, H1 = 84, H2 = 150, L = 46, R = 70, gap = 30;
  // x by time: hours without a candle keep their width
  const n = series.length, tMax = n ? Math.max(1, series[n - 1].t) : 1, x = (i: number) => L + (series[i].t / tMax) * (W - L - R);
  // price: % from the start of the test days
  const pr = series.map((s) => (s.price - 1) * 100);
  const pLo = Math.min(0, ...pr), pHi = Math.max(0, ...pr), pSpan = pHi - pLo || 1;
  const yp = (v: number) => 24 + (1 - (v - pLo) / pSpan) * (H1 - 30);
  // value: SOL, with holding as the flat reference
  const vals = series.flatMap((s) => [s.morph, s.setOnce]).concat(deposit).filter((v) => Number.isFinite(v));
  let vLo = Math.min(...vals), vHi = Math.max(...vals);
  const pad = (vHi - vLo) * 0.08 || deposit * 0.01; vLo -= pad; vHi += pad;
  const top2 = H1 + gap;
  const yv = (v: number) => top2 + (1 - (v - vLo) / (vHi - vLo)) * H2;
  const line = (ys: number[]) => ys.map((y, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y.toFixed(1)}`).join("");
  const last = n - 1;
  // end labels, nudged apart when they'd overlap
  const ends = [{ y: yv(series[last].morph), t: "Morph", c: MORPH }, { y: yv(series[last].setOnce), t: "Set once", c: SETONCE }, { y: yv(deposit), t: "Holding", c: "var(--mute)" }].sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 15) ends[i].y = ends[i - 1].y + 15;
  const days = n ? Math.round(series[last].t / 86400) : 0;
  return `<svg viewBox="0 0 ${W} ${top2 + H2 + 22}" role="img" aria-label="Price and position value over the ${days} test days">
    <text x="0" y="10" font-size="12" fill="var(--mute)">Price</text>
    <line x1="${L}" x2="${W - R}" y1="${yp(0).toFixed(1)}" y2="${yp(0).toFixed(1)}" stroke="var(--line)" stroke-width="1"/>
    <text x="${L - 6}" y="${(yp(pHi) + 4).toFixed(1)}" font-size="11" fill="var(--mute)" text-anchor="end">${esc(pct(pHi))}</text>
    <text x="${L - 6}" y="${(yp(pLo) + 4).toFixed(1)}" font-size="11" fill="var(--mute)" text-anchor="end">${esc(pct(pLo))}</text>
    <path d="${line(pr.map(yp))}" fill="none" stroke="var(--ink)" stroke-opacity=".75" stroke-width="1.5" stroke-linejoin="round"/>
    <text x="0" y="${top2 - 8}" font-size="12" fill="var(--mute)">Value (SOL)</text>
    <line x1="${L}" x2="${W - R}" y1="${yv(deposit).toFixed(1)}" y2="${yv(deposit).toFixed(1)}" stroke="var(--mute)" stroke-width="1.5" stroke-dasharray="4 4"/>
    <text x="${L - 6}" y="${(yv(vHi - pad) + 4).toFixed(1)}" font-size="11" fill="var(--mute)" text-anchor="end">${esc(plain(vHi - pad, 3))}</text>
    <text x="${L - 6}" y="${(yv(vLo + pad) + 4).toFixed(1)}" font-size="11" fill="var(--mute)" text-anchor="end">${esc(plain(vLo + pad, 3))}</text>
    <path d="${line(series.map((s) => yv(s.setOnce)))}" fill="none" stroke="${SETONCE}" stroke-width="2" stroke-linejoin="round"/>
    <path d="${line(series.map((s) => yv(s.morph)))}" fill="none" stroke="${MORPH}" stroke-width="2" stroke-linejoin="round"/>
    ${ends.map((e) => `<text x="${W - R + 6}" y="${(e.y + 4).toFixed(1)}" font-size="12" fill="var(--ink)"><tspan fill="${e.c}">●</tspan> ${e.t}</text>`).join("")}
    <text x="${L}" y="${top2 + H2 + 16}" font-size="11" fill="var(--mute)">start of test</text>
    <text x="${W - R}" y="${top2 + H2 + 16}" font-size="11" fill="var(--mute)" text-anchor="end">${days} day${days === 1 ? "" : "s"} later</text>
    <line class="xh" x1="0" x2="0" y1="0" y2="${top2 + H2}" stroke="var(--mute)" stroke-width="1" visibility="hidden"/>
    <rect class="hit" x="${L}" y="0" width="${W - L - R}" height="${top2 + H2}" fill="transparent"/>
  </svg>`;
}

function hover(wrap: HTMLElement, series: Pt[], deposit: number) {
  const svg = wrap.querySelector("svg")!, hit = svg.querySelector(".hit") as SVGRectElement, xh = svg.querySelector(".xh") as SVGLineElement;
  const tip = wrap.querySelector(".seeit-tip") as HTMLElement;
  const W = 640, L = 46, R = 70, n = series.length, tMax = Math.max(1, series[n - 1].t);
  const move = (ev: PointerEvent) => {
    const box = svg.getBoundingClientRect(), k = box.width / W;
    const vx = (ev.clientX - box.left) / k, tAt = ((vx - L) / (W - L - R)) * tMax;
    let i = 0; for (let j = 1; j < n; j++) if (Math.abs(series[j].t - tAt) < Math.abs(series[i].t - tAt)) i = j;
    const sx = L + (series[i].t / tMax) * (W - L - R);
    xh.setAttribute("x1", String(sx)); xh.setAttribute("x2", String(sx)); xh.setAttribute("visibility", "visible");
    const s = series[i], h = Math.round(s.t / 3600);
    tip.innerHTML = `<b>${h < 48 ? `${h} h` : `day ${(s.t / 86400).toFixed(1)}`}</b> · price ${esc(pct((s.price - 1) * 100))}<br>`
      + `<span style="color:${MORPH}">●</span> Morph ${esc(plain(s.morph))} SOL<br><span style="color:${SETONCE}">●</span> Set once ${esc(plain(s.setOnce))} SOL<br>Holding ${esc(plain(deposit))} SOL`;
    tip.style.display = "block"; tip.style.left = `${sx * k}px`; tip.style.top = `${Math.max(0, (ev.clientY - box.top) - 10)}px`;
  };
  hit.addEventListener("pointermove", move);
  hit.addEventListener("pointerleave", () => { tip.style.display = "none"; xh.setAttribute("visibility", "hidden"); });
}

function render(out: HTMLElement, r: any, input: { sol: number; mix: string }) {
  if (!r.ok) {
    out.innerHTML = `<p class="seeit-v">${esc(r.message || "Couldn't run the replay for this coin.")}</p>`
      + (r.coverage?.hours != null ? `<p class="seeit-note">Found ${esc(r.coverage.candles)} hourly candles over ${esc(r.coverage.hours)} hours (${esc(r.coverage.source || "Meteora")}).</p>` : "");
    return;
  }
  const m = r.morph, so = r.setOnce, dep = r.deposit.sol;
  const row = (name: string, key: string, x: any, cls = "") => `<tr><td><span class="seeit-key ${cls}" style="${key ? `border-color:${key}` : ""}"></span>${name}</td><td>${esc(plain(x.endValueSol))}</td><td>${esc(signed(x.vsHoldSol))}</td><td>${esc(x.feesSol != null ? plain(x.feesSol) : "—")}</td></tr>`;
  out.innerHTML = `
    <p class="seeit-v ${r.call === "beat" ? "yes" : r.call === "behind" ? "no" : ""}">${esc(r.verdict)}</p>
    <div class="seeit-grid">
      <div><small>Fees earned</small><strong>${esc(plain(m.feesSol))} SOL</strong></div>
      <div><small>Value at the end</small><strong>${esc(plain(m.endValueSol))} SOL</strong></div>
      <div><small>vs holding</small><strong>${esc(signed(m.vsHoldSol, " SOL"))} (${esc(pct(m.vsHoldPct))})</strong></div>
      <div><small>Time in range</small><strong>${esc(Math.round(m.inRangePct))}%</strong></div>
      <div><small>Re-morphs</small><strong>${esc(m.remorphs)}</strong></div>
      <div><small>Days tested</small><strong>${esc(r.tested.days)} (price ${esc(pct(r.tested.priceChangePct))})</strong></div>
    </div>
    <div class="seeit-chart"><div class="seeit-tip"></div>${chartSvg(r.series || [], dep)}</div>
    <table class="seeit-cmp"><thead><tr><th>${esc(plain(dep))} SOL in</th><th>Value at end</th><th>vs holding</th><th>Fees</th></tr></thead><tbody>
      ${row("Morph", MORPH, m)}${row("Set-once range", SETONCE, so)}${row("Just holding the SOL", "", { endValueSol: dep, vsHoldSol: 0, feesSol: null }, "hold")}
    </tbody></table>
    <details class="seeit-more"><summary>How this was tested</summary><ul>
      <li>Shape picked on the earlier days only (${esc(r.picked.from)} to ${esc(r.picked.to)}): ${esc(r.picked.label)}, run with the keeper's re-morph rules. Then tested on the last ${esc(r.tested.days)} day${r.tested.days === 1 ? "" : "s"} (${esc(r.tested.from)} to ${esc(r.tested.to)}), which the pick never saw.</li>
      <li>Cautious check: with twice the other LPs' liquidity, Morph would end ${esc(signed(r.cautious?.vsHoldSol, " SOL"))} vs holding. "Would have beaten holding" is only said when this is ahead too.</li>
      <li>Set-once range: ${esc(so.label)} with the same SOL, never moved. Holding: keeping the SOL.</li>
      <li>Costs: ${esc(plain(r.assumptions.remorphCostSol))} SOL per re-morph, ${esc(plain(r.assumptions.openCloseCostSol))} SOL to open and close. Fee tier ${esc(r.assumptions.feeTierPct)}%, LPs keep ${esc(r.assumptions.lpSharePct)}% of it, bin step ${esc(r.assumptions.binStep)}. Other LPs: ${esc(r.assumptions.otherLiquidity)}. Volume: ${esc(r.assumptions.volumeInSol || "")}.</li>
      <li>Data: ${esc(r.coverage.candles)} hourly candles over ${esc(r.coverage.hours)} hours (${esc(r.coverage.coveragePct)}% of hours had trades), ${esc(r.coverage.source)}.${r.partialData ? ` ${esc(r.partialData)}` : ""}</li>
      ${input.mix !== "sol" ? `<li>You chose ${input.mix === "token" ? "tokens" : "SOL + tokens"}; this replay tests the same value as a SOL deposit.</li>` : ""}
      ${(r.notes || []).map((x: string) => `<li>${esc(x)}</li>`).join("")}
    </ul></details>
    <p class="seeit-note">A replay of past days, not a guarantee. Values include the cost to close. <a href="/docs#see-it">How it works</a></p>`;
  const wrap = out.querySelector(".seeit-chart") as HTMLElement;
  if (wrap && r.series?.length > 1) hover(wrap, r.series, dep);
}

/** Mount the card in `box`. resolve() reads the coin box and amount the way the profit check does. */
export function mountSeeIt(box: HTMLElement, resolve: () => Promise<Input>) {
  if (!document.getElementById("seeit-css")) { const st = document.createElement("style"); st.id = "seeit-css"; st.textContent = CSS; document.head.appendChild(st); }
  box.classList.add("seeit");
  box.innerHTML = `<div class="seeit-head"><b>See it on your coin</b><small>How Morph would have done on this coin's last few days, picked on the earlier days and tested on the later ones, next to just holding.</small><button type="button" class="btn" id="seeitbtn">See it on your coin</button></div><div class="seeit-out" id="seeitout" hidden></div>`;
  const btn = box.querySelector("#seeitbtn") as HTMLButtonElement, out = box.querySelector("#seeitout") as HTMLElement;
  let seq = 0;
  btn.addEventListener("click", async () => {
    const my = ++seq;
    out.hidden = false; out.innerHTML = `<p class="seeit-note">Replaying the last few days of trading…</p>`;
    btn.disabled = true;
    try {
      const inp = await resolve();
      if (my !== seq) return;
      if ("error" in inp) { out.innerHTML = `<p class="seeit-v">${esc(inp.error)}</p>`; return; }
      const url = `/api/see-it?coin=${encodeURIComponent(inp.coin)}${inp.pool ? `&pool=${encodeURIComponent(inp.pool)}` : ""}&sol=${encodeURIComponent(String(Math.round(inp.sol * 1e4) / 1e4))}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      const j = await res.json().catch(() => ({}));
      if (my !== seq) return;
      if (!res.ok) { out.innerHTML = `<p class="seeit-v">${esc(j.error || "Couldn't run the replay right now. Try again in a minute.")}</p>`; return; }
      render(out, j, inp);
    } catch {
      if (my === seq) out.innerHTML = `<p class="seeit-v">Couldn't run the replay right now. Try again in a minute.</p>`;
    } finally { if (my === seq) btn.disabled = false; }
  });
  return {
    /** The coin or amount changed: the old result no longer matches. */
    stale() { if (!out.hidden && out.innerHTML) { seq++; btn.disabled = false; out.hidden = true; out.innerHTML = ""; } },
  };
}
