// Webhooks (roadmap phase 4): a wallet registers https URLs to be told when its Swarm does something.
// Pure helpers: URL and request checks, which events a new keeper report brings compared with the last one,
// the payload, and a bounded delivery (fetch and DNS lookup are passed in, so tests run offline).
import { lookup as dnsLookup } from "node:dns/promises";
import { isVerifiedLineage } from "./genomes.mjs";

export const EVENTS = ["generation", "death", "rollback", "sleep", "wake", "out-of-range", "genome-copied"];
export const MAX_HOOKS = 5, MAX_URL = 300, MAX_AGE_MS = 10 * 60_000;
export const USER_AGENT = "morph-webhooks/1 (+https://morphliquidity.fun/docs#api)";
/** The "kind" a signed body must carry, so it can only ever be read as this request (never as a report or the other op). */
export const HOOK_KINDS = { add: "morph-webhook-add", remove: "morph-webhook-remove" };
/** Blob key (in the "webhooks" store) of the last accepted request time per owner: a body is taken only once. */
export const lastKey = (owner) => `last:${owner}`;
/** True when a parsed JSON object is a signed webhook request, not something else (e.g. for /api/swarm to refuse it). */
export const isHookBody = (o) => typeof o?.kind === "string" && o.kind.startsWith("morph-webhook");

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

/** The 8 16-bit words of an IPv6 literal (also with a dotted IPv4 tail or a %zone), or null if it isn't one. */
export function ipv6Words(host) {
  let s = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  const z = s.indexOf("%"); if (z >= 0) s = s.slice(0, z);
  if (!s.includes(":")) return null;
  let tail = [];
  const m = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (m) {
    const p = m.slice(2, 6).map(Number);
    if (p.some((x) => x > 255)) return null;
    tail = [(p[0] << 8) | p[1], (p[2] << 8) | p[3]];
    s = m[1].endsWith("::") ? m[1] : m[1].slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (x) => (x === "" ? [] : x.split(":"));
  const a = groups(halves[0]), b = halves.length === 2 ? groups(halves[1]) : [];
  if (![...a, ...b].every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const need = 8 - tail.length, fill = need - a.length - b.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  return [...a, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...b].map((g) => parseInt(g, 16)).concat(tail);
}

/**
 * True for anything that isn't a public unicast address: loopback, private, link-local, CGNAT, multicast, reserved and
 * documentation IPv4; for IPv6 everything outside 2000::/3, plus 6to4 (2002::/16), Teredo and the other IETF protocol
 * ranges (2001::/23), documentation (2001:db8::/32, 3fff::/20). IPv4-mapped / -compatible / -translated IPv6 (::ffff:a.b.c.d,
 * ::a.b.c.d, ::ffff:0:a.b.c.d, in dotted or hex form) is judged by its IPv4 address. Host names (no IP) are false.
 */
export function isPrivateIp(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])];
    if (v4.slice(1).some((x) => Number(x) > 255)) return true;
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113);
  }
  if (!h.includes(":")) return false;
  const w = ipv6Words(h);
  if (!w) return true; // not a valid IPv6 literal: refuse
  const zeros = (n) => w.slice(0, n).every((x) => x === 0);
  if ((zeros(5) && (w[5] === 0 || w[5] === 0xffff)) || (zeros(4) && w[4] === 0xffff && w[5] === 0))
    return isPrivateIp(`${w[6] >> 8}.${w[6] & 255}.${w[7] >> 8}.${w[7] & 255}`);
  if ((w[0] & 0xe000) !== 0x2000) return true;            // only global unicast 2000::/3
  if (w[0] === 0x2002) return true;                        // 6to4: wraps an IPv4 address
  if (w[0] === 0x2001 && (w[1] < 0x200 || w[1] === 0xdb8)) return true; // Teredo & IETF ranges, documentation
  if (w[0] === 0x3fff && w[1] < 0x1000) return true;      // documentation 3fff::/20
  return false;
}

/** Check a webhook URL: https only, at most 300 characters, a public host name or IP (no localhost or private ranges). */
export function validateHookUrl(url) {
  if (typeof url !== "string" || !url) return { ok: false, why: "url required" };
  if (url.length > MAX_URL) return { ok: false, why: `url longer than ${MAX_URL} characters` };
  let u; try { u = new URL(url); } catch { return { ok: false, why: "not a valid URL" }; }
  if (u.protocol !== "https:") return { ok: false, why: "url must start with https://" };
  if (u.username || u.password) return { ok: false, why: "no user name or password in the url" };
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { ok: false, why: "no host" };
  if (host === "localhost" || /\.(localhost|local|internal|lan|home|arpa|intranet|corp)$/.test(host) || host === "metadata.google.internal")
    return { ok: false, why: "local addresses are not allowed" };
  if (isPrivateIp(host)) return { ok: false, why: "private or local IP addresses are not allowed" };
  if (!host.includes(".") && !host.includes(":")) return { ok: false, why: "host must be a public domain name" };
  return { ok: true, url: u.toString() };
}

/** Only the host is shown when listing hooks: the path can hold a secret token. */
export function maskUrl(url) {
  try { const u = new URL(url); return `${u.protocol}//${u.host}/…`; } catch { return "…"; }
}

/**
 * Check a signed webhook request body (the JSON string the owner signed). op = "add" or "remove".
 * Returns { ok, why } or { ok, owner, url, events, pool, at }. The signature itself is checked by the caller, and so is
 * replay: the caller keeps the last accepted at per owner and refuses any body with at <= that (see acceptAt).
 * kind must be "morph-webhook-add" / "morph-webhook-remove", so a body is never taken as the other op or another request.
 */
export function parseHookBody(bodyStr, op, now = Date.now()) {
  if (typeof bodyStr !== "string" || bodyStr.length > 2000) return { ok: false, why: "body must be the signed JSON string" };
  let b; try { b = JSON.parse(bodyStr); } catch { return { ok: false, why: "body is not JSON" }; }
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false, why: "body is not an object" };
  if (!HOOK_KINDS[op]) return { ok: false, why: "unknown request" };
  if (b.kind !== HOOK_KINDS[op]) return { ok: false, why: `kind must be "${HOOK_KINDS[op]}"` };
  if (!B58.test(b.owner || "")) return { ok: false, why: "bad owner" };
  const at = num(b.at);
  if (!(at && Math.abs(now - at) < MAX_AGE_MS)) return { ok: false, why: "stale request: sign it again (at must be within 10 minutes)" };
  const v = validateHookUrl(b.url);
  if (!v.ok) return v;
  if (b.action != null && b.action !== op) return { ok: false, why: `signed for ${String(b.action).slice(0, 20)}, not ${op}` };
  if (op === "remove") {
    if (b.events != null) return { ok: false, why: "a remove request has no events" };
    return { ok: true, owner: b.owner, url: v.url, at };
  }
  if (!Array.isArray(b.events) || !b.events.length) return { ok: false, why: `events required: any of ${EVENTS.join(", ")}` };
  const bad = b.events.filter((e) => !EVENTS.includes(e));
  if (bad.length) return { ok: false, why: `unknown events: ${bad.map((x) => String(x).slice(0, 30)).join(", ")}` };
  if (b.pool != null && b.pool !== "" && !B58.test(b.pool)) return { ok: false, why: "bad pool" };
  return { ok: true, owner: b.owner, url: v.url, events: [...new Set(b.events)], pool: b.pool || null, at };
}

/** Replay check: a request is taken only if its at is later than the owner's last accepted one. */
export function acceptAt(lastAt, at) {
  const l = num(lastAt) || 0, a = num(at);
  return a != null && a > l ? { ok: true } : { ok: false, why: "this signed request was already used (or an older one): sign a new one" };
}

/** Add or replace (same url) a hook in an owner's list; at most MAX_HOOKS. Returns { ok, hooks } or { ok: false, why }. */
export function upsertHook(list, hook) {
  const hooks = Array.isArray(list) ? list.filter((h) => h && h.url !== hook.url) : [];
  if (hooks.length >= MAX_HOOKS) return { ok: false, why: `at most ${MAX_HOOKS} webhooks per wallet: remove one first` };
  return { ok: true, hooks: [...hooks, { url: hook.url, events: hook.events, pool: hook.pool || null, at: hook.at }] };
}

const deathKey = (d) => `${d?.generation}:${d?.agent}:${d?.at}`;
const rollbackKey = (d) => `${d?.generation}:${d?.restored}:${d?.at}`;

/**
 * What changed between the stored report (prev) and the new one: [{ event, data }]. Nothing on a Swarm's first
 * report (no prev), so a new keeper doesn't flood its hooks with old history.
 *   generation   a new generation started (report.generation went up)
 *   death        a new entry in jarvis.deaths (an agent failed and was replaced by a newborn)
 *   rollback     a new entry in jarvis.rollbacks (the lineage went back to an earlier generation's genome)
 *   sleep, wake  report.quiet.sleep switched on / off
 *   out-of-range armor.range.outSince appeared (price left the shape)
 */
export function diffEvents(prev, report) {
  if (!prev || !report) return [];
  const out = [];
  const g0 = num(prev.generation), g1 = num(report.generation);
  if (g0 != null && g1 != null && g1 > g0) out.push({ event: "generation", data: { generation: g1, previous: g0, agents: agentsBrief(report) } });
  const pd = new Set((prev.jarvis?.deaths || []).map(deathKey));
  // new = not in the last report's list and made after it (lists are append-only, so this is exact; the time check
  // only matters if the last report had no Jarvis section at all)
  const after = (d) => !(num(d?.at) && num(prev.at)) || num(d.at) > num(prev.at) - 60_000;
  for (const d of report.jarvis?.deaths || []) if (d && !pd.has(deathKey(d)) && after(d))
    out.push({ event: "death", data: { agent: d.agent, generation: d.generation ?? null, failedFor: d.failedFor ?? null, oldWidth: d.oldWidth ?? null, newWidth: d.newWidth ?? null, newShare: d.newShare ?? null, newborn: d.newborn ?? null, ...(d.inherited ? { inherited: d.inherited } : {}) } });
  const pr = new Set((prev.jarvis?.rollbacks || []).map(rollbackKey));
  for (const d of report.jarvis?.rollbacks || []) if (d && !pr.has(rollbackKey(d)) && after(d))
    out.push({ event: "rollback", data: { generation: d.generation ?? null, restored: d.restored ?? null, widths: d.widths ?? null, weights: d.weights ?? null } });
  if (prev.quiet && report.quiet) {
    if (!prev.quiet.sleep && report.quiet.sleep) out.push({ event: "sleep", data: { lastHourUsd: report.quiet.lastHour ?? null, normalUsd: report.quiet.normal ?? null } });
    else if (prev.quiet.sleep && !report.quiet.sleep) out.push({ event: "wake", data: { lastHourUsd: report.quiet.lastHour ?? null, normalUsd: report.quiet.normal ?? null } });
  }
  const o0 = prev.armor?.range, o1 = report.armor?.range;
  if (o0 && o1 && !o0.outSince && o1.outSince) out.push({ event: "out-of-range", data: { since: o1.outSince, episodes: o1.episodes ?? null, inRange24hPct: o1.pct24h ?? null } });
  return out;
}

function agentsBrief(r) {
  return (r.agents || []).map((a) => ({ id: a.id, halfWidth: a.halfWidth ?? null, share: a.weight ?? null }));
}

/**
 * "genome-copied" for the owner of the genome a report was seeded from, when that seed first appears (prev had none,
 * or a different one). Returns { owner, pool, data } addressed to the parent, or null.
 */
export function genomeCopied(prev, report) {
  const s = report?.seededFrom;
  if (!s || typeof s !== "object" || !B58.test(s.owner || "") || !B58.test(s.pool || "")) return null;
  const id = `${s.pool}:${s.owner}`;
  const p = prev?.seededFrom;
  if (p && `${p.pool}:${p.owner}` === id) return null;
  if (id === `${report.pool}:${report.owner}`) return null;
  return { owner: s.owner, pool: s.pool, data: { genome: id, name: typeof s.name === "string" ? s.name.slice(0, 60) : null, copiedOnPool: report.pool, copiedBy: report.owner } };
}

/** The JSON sent to a hook. */
export function buildPayload(event, { pool, owner }, data, at = Date.now()) {
  return { event, pool, owner, at, data: data ?? {} };
}

/** Hooks that want this event for this pool (a hook with no pool hears every pool of its wallet). */
export function hooksFor(hooks, event, pool) {
  return (Array.isArray(hooks) ? hooks : []).filter((h) => h && Array.isArray(h.events) && h.events.includes(event) && (!h.pool || h.pool === pool));
}

/**
 * Every delivery to make for a new report: [{ owner, url, payload }]. getHooks(owner) → that wallet's stored hooks.
 * owners = wallets the report's events go to (the keeper wallet and, for a hosted keeper, the dev wallet behind it).
 * opts.copyVerified(report) → bool: when given, genome-copied is only sent if it says the copying report is verified.
 */
export async function plan(prev, report, getHooks, owners = [report?.owner], now = Date.now(), { copyVerified } = {}) {
  const jobs = [];
  const evs = diffEvents(prev, report);
  if (evs.length) {
    for (const owner of [...new Set(owners.filter((o) => B58.test(o || "")))]) {
      const hooks = await getHooks(owner).catch(() => []);
      for (const e of evs) for (const h of hooksFor(hooks, e.event, report.pool)) jobs.push({ owner, url: h.url, payload: buildPayload(e.event, report, e.data, now) });
    }
  }
  const c = genomeCopied(prev, report);
  // copyVerified(report): only a verified copier (registered Morph coin or hosted keeper) tells the parent
  if (c && (typeof copyVerified !== "function" || await Promise.resolve().then(() => copyVerified(report)).catch(() => false))) {
    const hooks = await getHooks(c.owner).catch(() => []);
    for (const h of hooksFor(hooks, "genome-copied", c.pool)) jobs.push({ owner: c.owner, url: h.url, payload: buildPayload("genome-copied", { pool: c.pool, owner: c.owner }, c.data, now) });
  }
  return jobs;
}

/**
 * plan(), with genome-copied sent only for a verified copier: its pool:owner is a registered Morph coin or a hosted
 * keeper (isVerifiedLineage in genomes.mjs; read only when there is a copy to tell). Same arguments as plan().
 */
export function planVerified(prev, report, getHooks, owners = [report?.owner], now = Date.now(), verify = isVerifiedLineage) {
  return plan(prev, report, getHooks, owners, now, { copyVerified: (r) => verify(r.pool, r.owner) });
}

const defaultLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * Does the url's host point only at public addresses right now? An IP is checked as is; a name is resolved (every
 * address) and refused if any answer is private, or if it doesn't resolve. Used when a hook is added and again on
 * every delivery (a name can be re-pointed at a private address after it was added).
 */
export async function publicAddress(url, lookupImpl = defaultLookup) {
  let host; try { host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ""); } catch { return false; }
  if (!host) return false;
  if (/^[\d.]+$/.test(host) || host.includes(":")) return !isPrivateIp(host);
  try {
    const a = await lookupImpl(host), list = Array.isArray(a) ? a : [a];
    return list.length > 0 && list.every((x) => { const ip = typeof x === "string" ? x : x?.address; return !!ip && !isPrivateIp(ip); });
  } catch { return false; }
}

/**
 * POST each job with fetch, 3 s timeout each and 3 s for all of them together (the DNS check included). Never throws;
 * redirects aren't followed (so a public URL can't bounce the request to a private one), and the url is checked again
 * and its host re-resolved first: if any address is private now, that delivery is skipped. Returns per-job { url, ok, status? }.
 */
export async function deliver(jobs, fetchImpl = globalThis.fetch, timeoutMs = 3000, lookupImpl = defaultLookup) {
  if (!jobs?.length || typeof fetchImpl !== "function") return [];
  const checked = new Map(); // host → Promise<bool>, one lookup per host per delivery round
  const isPublic = (url) => {
    let host = ""; try { host = new URL(url).hostname; } catch { return Promise.resolve(false); }
    if (!checked.has(host)) checked.set(host, publicAddress(url, lookupImpl));
    return checked.get(host);
  };
  const one = async (j) => {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      if (!validateHookUrl(j.url).ok || !(await isPublic(j.url))) return { url: j.url, ok: false, error: "not a public address" };
      const r = await fetchImpl(j.url, { method: "POST", redirect: "manual", signal: ac.signal,
        headers: { "content-type": "application/json", "user-agent": USER_AGENT }, body: JSON.stringify(j.payload) });
      return { url: j.url, ok: !!r?.ok, status: r?.status };
    } catch (e) { return { url: j.url, ok: false, error: String(e?.name || e) }; }
    finally { clearTimeout(t); }
  };
  let timer;
  const all = Promise.allSettled(jobs.slice(0, 20).map(one)).then((rs) => rs.map((x) => (x.status === "fulfilled" ? x.value : { ok: false })));
  const cap = new Promise((res) => { timer = setTimeout(() => res(jobs.map((j) => ({ url: j.url, ok: false, error: "timeout" }))), timeoutMs + 100); });
  try { return await Promise.race([all, cap]); } catch { return []; } finally { clearTimeout(timer); }
}
