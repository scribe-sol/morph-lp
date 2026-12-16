// node --test test/webhooks.test.mjs — webhook events from report diffs, URL checks, filtering and bounded delivery (offline)
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffEvents, genomeCopied, validateHookUrl, isPrivateIp, parseHookBody, upsertHook, hooksFor, plan, planVerified, deliver, maskUrl, buildPayload, MAX_HOOKS,
  acceptAt, isHookBody, publicAddress, HOOK_KINDS } from "../netlify/lib/webhooks.mjs";

const addr = (c) => c.repeat(40).slice(0, 40);
const POOL = addr("A"), OWNER = addr("B"), PARENT_POOL = addr("C"), PARENT = addr("D"), DEV = addr("E");
const NOW = Date.parse("2026-12-16T12:00:00Z");
const base = (o = {}) => ({ pool: POOL, owner: OWNER, at: NOW - 60_000, generation: 5, quiet: { on: false, sleep: false },
  jarvis: { deaths: [{ at: NOW - 3600_000, generation: 3, agent: "flank" }], rollbacks: [] }, armor: { range: { outSince: null, episodes: 1 } }, ...o });

test("no events on a Swarm's first report", () => {
  assert.deepEqual(diffEvents(null, base()), []);
});

test("nothing changed → no events", () => {
  assert.deepEqual(diffEvents(base(), base({ at: NOW })), []);
});

test("generation, death, rollback, sleep, out-of-range", () => {
  const prev = base();
  const next = base({ at: NOW, generation: 6, quiet: { on: true, sleep: true, lastHour: 50, normal: 1000 },
    jarvis: { deaths: [...prev.jarvis.deaths, { at: NOW - 1000, generation: 5, agent: "scalper", oldWidth: 8, newWidth: 20, newborn: 2 }],
      rollbacks: [{ at: NOW - 500, generation: 5, restored: 2, widths: { scalper: 10 } }] },
    armor: { range: { outSince: NOW - 2000, episodes: 2, pct24h: 91 } } });
  const ev = diffEvents(prev, next);
  assert.deepEqual(ev.map((e) => e.event).sort(), ["death", "generation", "out-of-range", "rollback", "sleep"]);
  assert.equal(ev.find((e) => e.event === "death").data.agent, "scalper");
  assert.equal(ev.find((e) => e.event === "death").data.newWidth, 20);
  assert.equal(ev.find((e) => e.event === "generation").data.generation, 6);
  assert.equal(ev.find((e) => e.event === "rollback").data.restored, 2);
  assert.equal(ev.find((e) => e.event === "out-of-range").data.since, NOW - 2000);
});

test("wake; staying out of range doesn't repeat; an old death isn't news when Jarvis appears", () => {
  const prev = base({ quiet: { sleep: true }, armor: { range: { outSince: NOW - 9000 } } });
  const ev = diffEvents(prev, base({ at: NOW, quiet: { sleep: false }, armor: { range: { outSince: NOW - 9000 } } }));
  assert.deepEqual(ev.map((e) => e.event), ["wake"]);
  const noJarvis = base({ jarvis: undefined });
  assert.deepEqual(diffEvents(noJarvis, base({ at: NOW })), []); // the death from an hour ago is older than the last report
  // missing quiet/armor sections on either side → no sleep/wake/out-of-range guesses
  assert.deepEqual(diffEvents(base({ quiet: undefined, armor: undefined }), base({ at: NOW, quiet: { sleep: true }, armor: { range: { outSince: NOW } } })), []);
});

test("genome-copied goes to the parent's owner the first time seededFrom appears", () => {
  const seeded = base({ at: NOW, seededFrom: { id: `${PARENT_POOL}:${PARENT}`, name: "Gen 9", pool: PARENT_POOL, owner: PARENT } });
  const c = genomeCopied(base(), seeded);
  assert.equal(c.owner, PARENT); assert.equal(c.pool, PARENT_POOL);
  assert.deepEqual(c.data, { genome: `${PARENT_POOL}:${PARENT}`, name: "Gen 9", copiedOnPool: POOL, copiedBy: OWNER });
  assert.ok(genomeCopied(null, seeded), "first report with a seed counts");
  assert.equal(genomeCopied(seeded, { ...seeded, at: NOW + 1 }), null, "already had it");
  assert.equal(genomeCopied(base(), base({ seededFrom: { pool: POOL, owner: OWNER } })), null, "seeded from itself");
  assert.equal(genomeCopied(base(), base({ seededFrom: { name: "file only" } })), null, "no parent wallet");
});

test("URL checks: https, length, no localhost / private / link-local / mapped IPs", () => {
  assert.equal(validateHookUrl("https://example.com/hook?t=1").ok, true);
  assert.equal(validateHookUrl("https://8.8.8.8/x").ok, true);
  assert.equal(validateHookUrl("https://[2606:4700::1111]/").ok, true);
  for (const bad of ["http://example.com/", "ftp://example.com/", "https://localhost/", "https://foo.localhost/", "https://printer.local/",
    "https://127.0.0.1/", "https://10.1.2.3/", "https://172.16.0.1/", "https://172.31.255.255/", "https://192.168.1.1/", "https://169.254.169.254/latest",
    "https://100.64.0.1/", "https://0.0.0.0/", "https://2130706433/", "https://0x7f000001/", "https://[::1]/", "https://[::ffff:127.0.0.1]/",
    "https://[fd12::1]/", "https://[fe80::1]/", "https://user:pw@example.com/", "https://intranet/", "not a url", "",
    `https://example.com/${"a".repeat(300)}`]) {
    assert.equal(validateHookUrl(bad).ok, false, bad);
  }
  for (const bad of ["https://[::7f00:1]/", "https://[::ffff:0:7f00:1]/", "https://[2002:a9fe:a9fe::]/", "https://[100::1]/", "https://[2001::1]/",
    "https://[2001:db8::1]/", "https://[64:ff9b::7f00:1]/", "https://[::]/", "https://[3fff::1]/", "https://[ff02::1]/"]) assert.equal(validateHookUrl(bad).ok, false, bad);
  assert.equal(validateHookUrl("https://[2001:4860:4860::8888]/").ok, true);
  assert.equal(isPrivateIp("172.32.0.1"), false);
  assert.equal(isPrivateIp("1.1.1.1"), false);
  assert.equal(isPrivateIp("::ffff:8.8.8.8"), false);
});

test("IPv6: only 2000::/3, minus 6to4 / Teredo / IETF / documentation; mapped, compatible and translated forms judged by their IPv4", () => {
  for (const ip of ["::7f00:1", "::127.0.0.1", "::ffff:0:7f00:1", "::ffff:0:10.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:192.168.1.1",
    "2002:a9fe:a9fe::", "2002:808:808::1", "100::1", "2001::1", "2001:0:4136:e378::1", "2001:2::1", "2001:10::1", "2001:db8:85a3::8a2e:370:7334",
    "3fff:0abc::1", "fc00::1", "fe80::1%eth0", "ff02::1", "64:ff9b::808:808", "::", "::1", "1::2::3", "12345::1", "1:2:3:4:5:6:7:8:9", "::ffff:1.2.3.256", "4000::1"])
    assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ["2606:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001::1", "::ffff:8.8.8.8", "::ffff:808:808", "[2606:4700:4700::1001]", "3ffe::1", "2001:200::1"])
    assert.equal(isPrivateIp(ip), false, ip);
  assert.equal(isPrivateIp("example.com"), false, "names are resolved, not judged here");
});

test("publicAddress: IPs as is; names resolved, refused if any answer is private or none resolve", async () => {
  const dns = { "pub.com": ["93.184.216.34", "2606:2800::1"], "mixed.com": ["93.184.216.34", "10.0.0.5"], "rebind.com": [{ address: "::ffff:127.0.0.1", family: 6 }] };
  const look = async (h) => { if (!dns[h]) throw new Error("ENOTFOUND"); return dns[h].map((a) => (typeof a === "string" ? { address: a, family: a.includes(":") ? 6 : 4 } : a)); };
  assert.equal(await publicAddress("https://pub.com/x", look), true);
  assert.equal(await publicAddress("https://mixed.com/x", look), false);
  assert.equal(await publicAddress("https://rebind.com/x", look), false);
  assert.equal(await publicAddress("https://nxdomain.com/x", look), false);
  assert.equal(await publicAddress("https://8.8.8.8/x", look), true);
  assert.equal(await publicAddress("https://[::ffff:7f00:1]/x", look), false);
  assert.equal(await publicAddress("nope", look), false);
});

test("signed body checks: events subset, freshness, add vs remove can't be swapped", () => {
  const add = (o = {}) => JSON.stringify({ kind: "morph-webhook-add", owner: OWNER, url: "https://example.com/h", events: ["death", "sleep"], at: NOW, ...o });
  const ok = parseHookBody(add({ pool: POOL }), "add", NOW);
  assert.equal(ok.ok, true); assert.deepEqual(ok.events, ["death", "sleep"]); assert.equal(ok.pool, POOL);
  assert.equal(parseHookBody(add({ events: ["death", "rug"] }), "add", NOW).ok, false);
  assert.equal(parseHookBody(add({ events: [] }), "add", NOW).ok, false);
  assert.equal(parseHookBody(add({ at: NOW - 11 * 60_000 }), "add", NOW).ok, false);
  assert.equal(parseHookBody(add({ url: "https://192.168.0.2/" }), "add", NOW).ok, false);
  assert.equal(parseHookBody(add({ owner: "nope" }), "add", NOW).ok, false);
  assert.equal(parseHookBody(add(), "remove", NOW).ok, false, "an add body can't remove");
  const rm = JSON.stringify({ kind: "morph-webhook-remove", owner: OWNER, url: "https://example.com/h", at: NOW });
  assert.equal(parseHookBody(rm, "remove", NOW).ok, true);
  assert.equal(parseHookBody(rm, "add", NOW).ok, false, "a remove body can't add");
  assert.equal(parseHookBody("{bad", "add", NOW).ok, false);
});

test("kind is required and must match the op; a hook body is recognisable as one (never a report)", () => {
  const body = (o) => JSON.stringify({ owner: OWNER, url: "https://example.com/h", events: ["death"], pool: POOL, at: NOW, ...o });
  assert.equal(parseHookBody(body({}), "add", NOW).ok, false, "no kind");
  assert.match(parseHookBody(body({}), "add", NOW).why, /morph-webhook-add/);
  assert.equal(parseHookBody(body({ kind: "morph-webhook-remove" }), "add", NOW).ok, false);
  assert.equal(parseHookBody(body({ kind: "morph-webhook-add" }), "add", NOW).ok, true);
  assert.equal(parseHookBody(JSON.stringify({ kind: "morph-webhook-add", owner: OWNER, url: "https://example.com/h", at: NOW }), "remove", NOW).ok, false);
  assert.equal(parseHookBody(body({ kind: "morph-webhook-add" }), "nope", NOW).ok, false);
  assert.equal(isHookBody(JSON.parse(body({ kind: HOOK_KINDS.add }))), true);
  assert.equal(isHookBody({ pool: POOL, owner: OWNER, at: NOW, generation: 3 }), false);
});

test("replay: a request is taken only when its at is later than the last accepted one", () => {
  assert.equal(acceptAt(null, NOW).ok, true);
  assert.equal(acceptAt(NOW - 1, NOW).ok, true);
  assert.equal(acceptAt(NOW, NOW).ok, false, "the same body again");
  assert.equal(acceptAt(NOW, NOW - 5000).ok, false, "an older body (e.g. an add captured before a remove)");
  assert.equal(acceptAt(0, "x").ok, false);
});

test("at most 5 hooks per wallet; same url replaces", () => {
  let list = [];
  for (let i = 0; i < MAX_HOOKS; i++) list = upsertHook(list, { url: `https://e.com/${i}`, events: ["death"], at: 1 }).hooks;
  assert.equal(upsertHook(list, { url: "https://e.com/new", events: ["death"] }).ok, false);
  const re = upsertHook(list, { url: "https://e.com/2", events: ["sleep"], at: 2 });
  assert.equal(re.ok, true); assert.equal(re.hooks.length, MAX_HOOKS);
  assert.deepEqual(re.hooks.find((h) => h.url === "https://e.com/2").events, ["sleep"]);
  assert.equal(maskUrl("https://e.com/secret/token"), "https://e.com/…");
});

test("event filtering by event name and pool", () => {
  const hooks = [{ url: "https://a.com", events: ["death"] }, { url: "https://b.com", events: ["death"], pool: POOL }, { url: "https://c.com", events: ["death"], pool: PARENT_POOL }, { url: "https://d.com", events: ["sleep"] }];
  assert.deepEqual(hooksFor(hooks, "death", POOL).map((h) => h.url), ["https://a.com", "https://b.com"]);
  assert.deepEqual(hooksFor(null, "death", POOL), []);
});

test("plan: owner + hosted dev wallet hooks, genome-copied to the parent; payload shape", async () => {
  const store = { [OWNER]: [{ url: "https://o.com", events: ["generation"] }], [DEV]: [{ url: "https://dev.com", events: ["generation", "death"] }],
    [PARENT]: [{ url: "https://parent.com", events: ["genome-copied"] }] };
  const prev = base();
  const next = base({ at: NOW, generation: 6, seededFrom: { pool: PARENT_POOL, owner: PARENT, name: "P" } });
  const jobs = await plan(prev, next, async (o) => store[o] || [], [OWNER, DEV, null], NOW);
  assert.deepEqual(jobs.map((j) => j.url).sort(), ["https://dev.com", "https://o.com", "https://parent.com"]);
  const g = jobs.find((j) => j.url === "https://o.com").payload;
  assert.deepEqual(Object.keys(g), ["event", "pool", "owner", "at", "data"]);
  assert.equal(g.event, "generation"); assert.equal(g.pool, POOL); assert.equal(g.at, NOW);
  const c = jobs.find((j) => j.url === "https://parent.com").payload;
  assert.equal(c.event, "genome-copied"); assert.equal(c.owner, PARENT); assert.equal(c.pool, PARENT_POOL);
  // no events → hooks are never read
  let reads = 0;
  assert.deepEqual(await plan(prev, base({ at: NOW }), async () => { reads++; return []; }), []);
  assert.equal(reads, 0);
  assert.deepEqual(buildPayload("x", { pool: "p", owner: "o" }, null, 1), { event: "x", pool: "p", owner: "o", at: 1, data: {} });
});

test("genome-copied only for a verified copier when a check is given (planVerified)", async () => {
  const store = { [PARENT]: [{ url: "https://parent.com", events: ["genome-copied"] }] };
  const kid = base({ at: NOW, seededFrom: { pool: PARENT_POOL, owner: PARENT, name: "P" } });
  const asked = [];
  const yes = await planVerified(null, kid, async (o) => store[o] || [], [OWNER], NOW, async (p, o) => { asked.push(`${p}:${o}`); return true; });
  assert.deepEqual(yes.map((j) => j.url), ["https://parent.com"]);
  assert.deepEqual(asked, [`${POOL}:${OWNER}`], "the copier (not the parent) is checked");
  assert.deepEqual(await planVerified(null, kid, async (o) => store[o] || [], [OWNER], NOW, async () => false), []);
  assert.deepEqual(await planVerified(null, kid, async (o) => store[o] || [], [OWNER], NOW, async () => { throw new Error("blobs down"); }), []);
  // no copy → the check isn't even made
  let checks = 0;
  await planVerified(base(), base({ at: NOW, generation: 6 }), async () => [], [OWNER], NOW, async () => { checks++; return true; });
  assert.equal(checks, 0);
  // plan() without the option keeps the old behaviour
  assert.equal((await plan(null, kid, async (o) => store[o] || [], [OWNER], NOW)).length, 1);
});

test("deliver: re-resolves each host first and skips private answers (once per host)", async () => {
  const posted = [], looked = [];
  const look = async (h) => { looked.push(h); return h === "evil.com" ? [{ address: "169.254.169.254" }] : [{ address: "93.184.216.34" }]; };
  const res = await deliver([{ url: "https://good.com/a", payload: {} }, { url: "https://good.com/b", payload: {} }, { url: "https://evil.com/x", payload: {} },
    { url: "https://[::ffff:7f00:1]/x", payload: {} }, { url: "http://good.com/plain", payload: {} }], async (url) => { posted.push(url); return { ok: true, status: 200 }; }, 500, look);
  assert.deepEqual(res.map((r) => r.ok), [true, true, false, false, false]);
  assert.deepEqual(posted, ["https://good.com/a", "https://good.com/b"]);
  assert.deepEqual(looked.sort(), ["evil.com", "good.com"]);
  // a lookup that hangs is still bounded by the cap
  const t0 = Date.now();
  const hang = await deliver([{ url: "https://slowdns.com/", payload: {} }], async () => ({ ok: true }), 100, () => new Promise(() => {}));
  assert.ok(Date.now() - t0 < 1000); assert.equal(hang[0].ok, false);
});

test("deliver: POSTs JSON with a morph user agent, never throws, bounded by the timeout", async () => {
  const seen = [];
  const fake = async (url, init) => {
    seen.push({ url, init });
    if (url.includes("fail")) throw new Error("boom");
    if (url.includes("slow")) return new Promise((res, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    return { ok: true, status: 200 };
  };
  const t0 = Date.now();
  const pub = async () => [{ address: "93.184.216.34", family: 4 }]; // offline: every name resolves to a public address
  const res = await deliver([{ url: "https://ok.com", payload: { event: "death" } }, { url: "https://fail.com", payload: {} }, { url: "https://slow.com", payload: {} }], fake, 200, pub);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(res.map((r) => r.ok), [true, false, false]);
  const ok = seen.find((s) => s.url === "https://ok.com").init;
  assert.equal(ok.method, "POST"); assert.equal(ok.redirect, "manual");
  assert.match(ok.headers["user-agent"], /morph/); assert.equal(JSON.parse(ok.body).event, "death");
  // a fetch that never settles and ignores abort still can't hold it past the cap
  const t1 = Date.now();
  await deliver([{ url: "https://hang.com", payload: {} }], () => new Promise(() => {}), 100, pub);
  assert.ok(Date.now() - t1 < 1000);
  assert.deepEqual(await deliver([], fake), []);
});
