// The per-pool share card (/api/og): a 1200x630 PNG drawn in plain JS (node:zlib only, no image library), using glyphs
// and the logo pre-drawn by scripts/og-images.py (netlify/lib/og-font.mjs). The background and bars use the same
// formulas as that script, so it matches the static cards in site/og/.
import { deflateSync, inflateSync } from "node:zlib";
import { FONTS, LOGO } from "./og-font.mjs";

export const W = 1200, H = 630;
const BG = [11, 10, 15], PURPLE = [120, 71, 217], CREAM = [245, 237, 224];
export const COLORS = { cream: CREAM, mute: [165, 157, 172], acc: [176, 140, 246], bad: [255, 138, 128], purple: PURPLE };
const GLOWS = [[1056, -50, 980, 640, 0.30], [-144, 680, 800, 560, 0.10]];

const sheets = {};
const sheet = (k) => (sheets[k] ||= new Uint8Array(inflateSync(Buffer.from(FONTS[k].data, "base64"))));
let logoPx = null;
const logoData = () => (logoPx ||= new Uint8Array(inflateSync(Buffer.from(LOGO.data, "base64"))));

/** Can this font draw every character of text? */
export const canDraw = (text, font = "b64") => [...String(text)].every((c) => FONTS[font].glyphs[c]);

/** Width of text in pixels, with the font's kerning. */
export function measure(text, font) {
  const f = FONTS[font], cs = [...String(text)];
  let w = 0;
  cs.forEach((c, i) => { w += f.glyphs[c]?.[6] ?? 0; if (i + 1 < cs.length) w += f.kern[c + cs[i + 1]] || 0; });
  return w;
}

/** Shorten text with "…" until it fits max pixels. */
export function fit(text, font, max) {
  let t = String(text);
  if (measure(t, font) <= max) return t;
  while (t.length > 1 && measure(t + "…", font) > max) t = t.slice(0, -1);
  return t + "…";
}

class Canvas {
  constructor() {
    this.px = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let a = 0;
      for (const [cx, cy, rx, ry, s] of GLOWS) {
        const d = Math.sqrt(((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2) / 0.62;
        if (d < 1) a = a + s * (1 - d) * (1 - a);
      }
      const o = (y * W + x) * 3;
      for (let i = 0; i < 3; i++) this.px[o + i] = Math.floor(BG[i] * (1 - a) + PURPLE[i] * a + 0.5);
    }
  }
  blend(x, y, c, a) {
    if (x < 0 || y < 0 || x >= W || y >= H || a <= 0) return;
    const o = (y * W + x) * 3, p = this.px;
    for (let i = 0; i < 3; i++) p[o + i] = Math.round(p[o + i] * (1 - a) + c[i] * a);
  }
  rect(x, y, w, h, c, a = 1) { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) this.blend(i, j, c, a); }
  /** text with its baseline at y; align "left" or "right" (x is then the right edge) */
  text(str, font, x, y, c, align = "left") {
    const f = FONTS[font], s = sheet(font), cs = [...String(str)];
    let pen = align === "right" ? x - measure(str, font) : x;
    cs.forEach((ch, n) => {
      const g = f.glyphs[ch];
      if (!g) return;
      const [gx, gy, gw, gh, l, t, adv] = g, ox = Math.round(pen) + l, oy = y + t;
      for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
        const v = s[(gy + j) * f.w + gx + i];
        if (v) this.blend(ox + i, oy + j, c, v / 255);
      }
      pen += adv + (n + 1 < cs.length ? f.kern[ch + cs[n + 1]] || 0 : 0);
    });
  }
  logo(x, y) {
    const d = logoData();
    for (let j = 0; j < LOGO.h; j++) for (let i = 0; i < LOGO.w; i++) {
      const o = (j * LOGO.w + i) * 4;
      if (d[o + 3]) this.blend(x + i, y + j, [d[o], d[o + 1], d[o + 2]], d[o + 3] / 255);
    }
  }
  /** the liquidity-shape decoration (same numbers as bar_rects in scripts/og-images.py) */
  bars(x0, x1, base, maxH) {
    const n = 23, mid = 11, step = (x1 - x0) / n;
    for (let i = 0; i < n; i++) {
      const k = (i - mid) / 5.5, h = Math.round(maxH * (0.22 + 0.78 * Math.exp(-k * k)));
      const x = Math.round(x0 + i * step), w = Math.round(step * 0.68);
      if (i < mid) this.rect(x, base - h, w, h, PURPLE, 0.85);
      else if (i === mid) this.rect(x, base - h, w, h, [185, 156, 255], 1);
      else this.rect(x, base - h, w, h, CREAM, 0.5);
    }
  }
  png() { return encodePng(this.px, W, H); }
}

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** RGB pixels → PNG bytes (each row with the "Sub" filter, which suits the smooth background). */
export function encodePng(px, w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const ro = y * (w * 3 + 1), so = y * w * 3;
    raw[ro] = 1;
    for (let i = 0; i < w * 3; i++) raw[ro + 1 + i] = (px[so + i] - (i >= 3 ? px[so + i - 3] : 0)) & 0xff;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * Draw a card from a model made by cardModel() in netlify/lib/share.mjs:
 * { title, titleAlt?, sub, big?: { text, tone: "pos"|"neg"|"flat", label }, cells?: [[label, value] ×≤3], lines?: [string], footer, asOf? }
 */
export function renderCard(m) {
  const c = new Canvas();
  // a symbol the glyphs can't draw (say, not Latin) is shown as the short coin address instead, label included
  if (!canDraw(m.title, "b64") && m.big?.label && m.titleAlt) m = { ...m, big: { ...m.big, label: m.big.label.split(m.title).join(m.titleAlt) } };
  c.bars(780, 1136, 330, 230);
  c.logo(64, 56);
  c.text(fit(canDraw(m.title, "b64") ? m.title : canDraw(m.titleAlt || "", "b64") && m.titleAlt ? m.titleAlt : "Morph liquidity", "b64", 660), "b64", 64, 215, COLORS.cream);
  c.text(fit(m.sub || "", "r26", 680), "r26", 64, 258, COLORS.mute);
  if (m.big && canDraw(m.big.text, "b96")) {
    c.text(m.big.text, "b96", 64, 385, m.big.tone === "neg" ? COLORS.bad : m.big.tone === "pos" ? COLORS.acc : COLORS.cream);
    c.text(fit(m.big.label || "", "r26", 700), "r26", 66, 428, COLORS.mute);
  } else (m.lines || []).slice(0, 2).forEach((l, i) => c.text(fit(l, "m38", 680), "m38", 64, 380 + i * 52, COLORS.cream));
  (m.cells || []).slice(0, 3).forEach(([k, v], i) => {
    const x = 64 + i * 380;
    c.text(fit(k, "r26", 350), "r26", x, 500, COLORS.mute);
    c.text(fit(v, "m38", 350), "m38", x, 548, COLORS.cream);
  });
  c.text(m.footer || "morphliquidity.fun/live", "r26", 64, 598, COLORS.acc);
  if (m.asOf) c.text(m.asOf, "r26", 1136, 598, COLORS.mute, "right");
  return c.png();
}
