// A coin's links, as typed by whoever launched it: only plain web links come out, or "". No imports: the pages use it too.
export function webLink(v) {
  const s = String(v ?? "").trim(); if (!s || s.length > 200 || /\s/.test(s)) return "";
  try { const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[\w.-]+:\d/.test(s) ? s : `https://${s}`); return /^https?:$/.test(u.protocol) && u.hostname.includes(".") && !u.username && !u.password ? u.href : ""; } catch { return ""; }
}
const on = (hosts) => (v, base) => {
  const s = String(v ?? "").trim(); if (!s) return "";
  if (/^@?\w{1,64}$/.test(s)) return base + s.replace("@", "");
  const l = webLink(s); return l && hosts.includes(new URL(l).hostname.replace(/^(www|mobile)\./, "")) ? l : "";
};
export const xLink = (v) => on(["x.com", "twitter.com"])(v, "https://x.com/");
export const tgLink = (v) => on(["t.me", "telegram.me"])(v, "https://t.me/");
/** { website, twitter, telegram } cleaned, and bad: the fields that had something in them but aren't usable. */
export function cleanLinks(b) {
  const out = { website: webLink(b?.website), twitter: xLink(b?.twitter), telegram: tgLink(b?.telegram) };
  return { ...out, bad: Object.keys(out).filter((k) => String(b?.[k] ?? "").trim() && !out[k]) };
}
