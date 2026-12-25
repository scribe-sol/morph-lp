// How often one connection may ask an expensive endpoint. In memory, so per running instance: Netlify's own rateLimit (in each
// function's config) is the one that counts everywhere, but a plan only has a few of those rules.
import { HttpError } from "./dlmm.mjs";
/** Who a limit counts: an IPv4 address, or an IPv6 /64 (one home or server has all of it). */
export function netOf(ip) {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [h, t] = ip.toLowerCase().split("::").map((x) => x.split(":").filter(Boolean));
  return [...h, ...(t ? Array(Math.max(0, 8 - h.length - t.length)).fill("0") : []), ...(t ?? [])].slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":");
}
export const ipOf = (req) => req.headers.get("x-nf-client-connection-ip") || "";
const hits = new Map(); // `${kind}|${net}` → { at, n }: the last minute
export function calm(req, kind, most, n = 1) {
  const ip = netOf(ipOf(req)), key = `${kind}|${ip}`, now = Date.now(), h = hits.get(key);
  if (!ip) return;
  if (hits.size > 5000) hits.clear();
  if (!h || now - h.at > 60e3) hits.set(key, { at: now, n }); else if ((h.n += n) > most) throw new HttpError(429, "Too many at once. Wait a minute, then try again.");
}
