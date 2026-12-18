#!/usr/bin/env python3
# Share images for link previews (X, Discord, Telegram). Run from the repo root: python3 scripts/og-images.py
#   site/og/<page>.png          1200x630 static cards, one per main page plus default.png (copied to dist by site/build.ts)
#   netlify/lib/og-font.mjs     the glyphs (Inter, OFL) and the logo, pre-drawn, for the per-pool card at /api/og
#                               (netlify/lib/og-render.mjs draws that card in plain JS, no image library needed)
# Needs Pillow with FreeType and the Inter font (Debian/Ubuntu: fonts-inter). The background and the bars are drawn
# with the same formulas as og-render.mjs so both kinds of card look alike.
import base64, json, math, os, zlib
from PIL import Image, ImageDraw, ImageFont, features

W, H = 1200, 630
BG = (11, 10, 15)
PURPLE = (120, 71, 217)
CREAM = (245, 237, 224)
MUTE = (165, 157, 172)
ACC = (176, 140, 246)
FONT_DIR = os.environ.get("INTER_DIR", "/usr/share/fonts/opentype/inter")
REG, MED, BOLD = (f"{FONT_DIR}/Inter-{w}.otf" for w in ("Regular", "Medium", "Bold"))
LAYOUT = ImageFont.Layout.RAQM if features.check("raqm") else ImageFont.Layout.BASIC

# the two soft purple glows of the site's background (styles.css body), as (cx, cy, rx, ry, strength)
GLOWS = [(1056, -50, 980, 640, 0.30), (-144, 680, 800, 560, 0.10)]


def glow_alpha(x, y):
    a = 0.0
    for cx, cy, rx, ry, s in GLOWS:
        d = math.sqrt(((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2) / 0.62
        if d < 1:
            a = a + s * (1 - d) * (1 - a)
    return a


def background():
    import numpy as np
    ys, xs = np.mgrid[0:H, 0:W].astype(np.float64)
    a = np.zeros((H, W))
    for cx, cy, rx, ry, s in GLOWS:
        d = np.sqrt(((xs - cx) / rx) ** 2 + ((ys - cy) / ry) ** 2) / 0.62
        g = np.where(d < 1, s * (1 - d), 0.0)
        a = a + g * (1 - a)
    img = np.zeros((H, W, 3))
    for i in range(3):
        img[..., i] = BG[i] * (1 - a) + PURPLE[i] * a
    return Image.fromarray(np.floor(img + 0.5).clip(0, 255).astype("uint8"), "RGB")


def bar_rects(x0, x1, base, max_h):
    """The liquidity-shape decoration: (x, y, w, h, color, alpha) per bar. Same numbers as og-render.mjs bars()."""
    n, mid = 23, 11
    step = (x1 - x0) / n
    out = []
    for i in range(n):
        k = (i - mid) / 5.5
        h = round(max_h * (0.22 + 0.78 * math.exp(-k * k)))
        x = round(x0 + i * step)
        w = round(step * 0.68)
        if i < mid:
            out.append((x, base - h, w, h, PURPLE, 0.85))
        elif i == mid:
            out.append((x, base - h, w, h, (185, 156, 255), 1.0))
        else:
            out.append((x, base - h, w, h, CREAM, 0.50))
    return out


def draw_bars(img, x0, x1, base, max_h):
    over = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    for x, y, w, h, c, a in bar_rects(x0, x1, base, max_h):
        d.rectangle([x, y, x + w - 1, y + h - 1], fill=c + (round(a * 255),))
    img.paste(Image.alpha_composite(img.convert("RGBA"), over).convert("RGB"))


def logo(width):
    im = Image.open("site/logo-light.png").convert("RGBA")
    h = round(im.height * width / im.width)
    return im.resize((width, h), Image.LANCZOS)


def wrap(text, font, max_w):
    words, lines, cur = text.split(), [], ""
    for w in words:
        t = f"{cur} {w}".strip()
        if font.getlength(t) <= max_w or not cur:
            cur = t
        else:
            lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


PAGES = {
    "default": ("Morph", "Liquidity for Solana coins on Meteora, shaped from real trading and moved with the price.", "morphliquidity.fun"),
    "app": ("Add Morph liquidity", "Evolve a liquidity shape for a Meteora pool and deploy it from your wallet.", "morphliquidity.fun/app"),
    "run": ("Run it here", "A Morph keeper on our server. Funds can only go back to your wallet.", "morphliquidity.fun/run"),
    "discover": ("Discover", "Busy Solana coins with a Meteora pool, checked in plain words.", "morphliquidity.fun/discover"),
    "stats": ("Stats and proof", "Every Morph keeper added up, each number linked to Solana.", "morphliquidity.fun/stats"),
    "docs": ("Morph docs", "How to launch a coin, add Morph liquidity and run the keeper.", "morphliquidity.fun/docs"),
    "me": ("My positions", "Every Morph and Meteora DLMM position your wallet holds.", "morphliquidity.fun/me"),
    "live": ("Live dashboard", "A coin's Morph liquidity, read straight from Solana.", "morphliquidity.fun/live"),
}


def static_cards():
    os.makedirs("site/og", exist_ok=True)
    bg = background()
    lg = logo(180)
    f_title = ImageFont.truetype(BOLD, 76, layout_engine=LAYOUT)
    f_sub = ImageFont.truetype(REG, 32, layout_engine=LAYOUT)
    f_url = ImageFont.truetype(MED, 26, layout_engine=LAYOUT)
    for name, (title, sub, url) in PAGES.items():
        img = bg.copy()
        draw_bars(img, 780, 1136, 566, 300)
        img.paste(lg, (64, 60), lg)
        d = ImageDraw.Draw(img)
        d.text((64, 330), title, font=f_title, fill=CREAM, anchor="ls")
        for i, line in enumerate(wrap(sub, f_sub, 660)[:2]):
            d.text((64, 385 + i * 44), line, font=f_sub, fill=MUTE, anchor="ls")
        d.text((64, 566), url, font=f_url, fill=ACC, anchor="ls")
        path = f"site/og/{name}.png"
        img.save(path, optimize=True)
        print(path, os.path.getsize(path), "bytes")


# ---- glyph atlas for the per-pool card ----
ASCII = "".join(chr(c) for c in range(32, 127)) + "\u00b7\u2212\u2026\u2014"
BIG = "0123456789+\u2212-.,% SOL<"
FONTS = {"r26": (REG, 26, ASCII), "m38": (MED, 38, ASCII), "b64": (BOLD, 64, ASCII), "b96": (BOLD, 96, BIG)}


def atlas(path, size, chars):
    font = ImageFont.truetype(path, size, layout_engine=LAYOUT)
    glyphs, cells = {}, []
    for ch in chars:
        l, t, r, b = font.getbbox(ch, anchor="ls")
        w, h = max(0, r - l), max(0, b - t)
        m = Image.new("L", (max(1, w), max(1, h)), 0)
        if w and h:
            ImageDraw.Draw(m).text((-l, -t), ch, font=font, fill=255, anchor="ls")
        cells.append((ch, m, w, h, l, t, font.getlength(ch)))
    aw, x, y, rowh = 1024, 0, 0, 0
    place = []
    for ch, m, w, h, l, t, adv in cells:
        if x + w > aw:
            x, y, rowh = 0, y + rowh + 1, 0
        place.append((ch, x, y, w, h, l, t, adv, m))
        x += w + 1
        rowh = max(rowh, h)
    ah = y + rowh + 1
    sheet = Image.new("L", (aw, ah), 0)
    for ch, x, y, w, h, l, t, adv, m in place:
        if w and h:
            sheet.paste(m, (x, y))
        glyphs[ch] = [x, y, w, h, l, t, round(adv, 2)]
    # 16 levels of coverage is plenty at these sizes and compresses far better
    sheet = sheet.point(lambda v: round(v / 17) * 17)
    kern = {}
    if LAYOUT == ImageFont.Layout.RAQM:
        letters = [c for c in chars if c.strip()]
        for a in letters:
            for b in letters:
                k = font.getlength(a + b) - font.getlength(a) - font.getlength(b)
                if abs(k) >= 0.5:
                    kern[a + b] = round(k, 1)
    data = base64.b64encode(zlib.compress(sheet.tobytes(), 9)).decode()
    asc, desc = font.getmetrics()
    return {"w": aw, "h": ah, "ascent": asc, "descent": desc, "glyphs": glyphs, "kern": kern, "data": data}


def font_module():
    fonts = {k: atlas(p, s, c) for k, (p, s, c) in FONTS.items()}
    lg = logo(150)
    logo_data = {"w": lg.width, "h": lg.height, "data": base64.b64encode(zlib.compress(lg.tobytes(), 9)).decode()}
    body = ("// GENERATED by scripts/og-images.py: do not edit. Pre-drawn glyphs (Inter, SIL Open Font License) and the Morph\n"
            "// logo for the per-pool share card (netlify/lib/og-render.mjs). Each atlas is a zlib-compressed 8-bit coverage map;\n"
            "// glyphs[ch] = [x, y, w, h, left, top (from the baseline), advance]. The logo is zlib-compressed RGBA.\n"
            f"export const FONTS = {json.dumps(fonts, separators=(',', ':'), ensure_ascii=True)};\n"
            f"export const LOGO = {json.dumps(logo_data, separators=(',', ':'))};\n")
    with open("netlify/lib/og-font.mjs", "w") as f:
        f.write(body)
    print("netlify/lib/og-font.mjs", len(body), "bytes")


if __name__ == "__main__":
    static_cards()
    font_module()
