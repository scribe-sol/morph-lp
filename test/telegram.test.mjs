// The Telegram bot, against a pretend Telegram and a store in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as T from "../netlify/lib/telegram.mjs";
import { makeBot } from "../netlify/functions/telegram.mjs";

process.env.TELEGRAM_BOT_TOKEN = "123456:" + "x".repeat(35); // made up
const POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", DEV = "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX", MINT = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const LOCK = "9kVMVdG5LWyh7w6SCd16ZbhK9vMd2iaB8UPa6nA5dnWP", NOW = 1_798_050_000_000;
const report = (o = {}) => ({ pool: POOL, owner: DEV, at: NOW, armor: { truth: { cfSol: o.cf ?? 50, compoundedSol: o.lp ?? 8 } }, memory: { current: { at: o.shape ?? 1000 } }, lastStand: { totalCoin: 12_530_306, burns: o.burns || [] } });
const lock = (o = {}) => ({ address: LOCK, dev: DEV, coin: 4e6, sol: 0.75, unlockAt: Date.UTC(2027, 2, 23) / 1000, permanent: false, ...o });
function mem() {
  const m = new Map();
  return { m, get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : null), setJSON: async (k, v) => void m.set(k, structuredClone(v)), delete: async (k) => void m.delete(k),
    list: async ({ prefix = "" } = {}) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }) };
}
function telegram(answers = {}) {
  const calls = [];
  const fetcher = async (url, o) => { const method = url.split("/").pop(), body = JSON.parse(o.body); calls.push({ method, body }); const a = answers[method]?.(body) ?? { ok: true, result: { username: "MorphPoolBot" } }; return { status: a.ok ? 200 : a.error_code, json: async () => a }; };
  return { calls, fetcher, texts: () => calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text) };
}
const coin = (r = report()) => ({ pool: POOL, owner: DEV, dev: DEV, mint: MINT, symbol: "MORPH", report: r });
let chatNo = -1000;
function bot({ role = "administrator", find = async (m) => (m === MINT ? coin() : null), locks = async () => [], answers } = {}) {
  const store = mem(), tg = telegram({ getChatMember: () => ({ ok: true, result: { status: role } }), ...answers }), chat = --chatNo;
  const h = makeBot({ store: () => store, find, locks, swarm: () => ({ get: async () => report() }), fetcher: tg.fetcher });
  const post = (u, secret = T.hookSecret()) => h(new Request("https://x/api/telegram", { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(u) }));
  const send = (text, extra = {}) => post({ message: { chat: { id: chat, type: "supergroup" }, from: { id: 7 }, text, ...extra } });
  return { store, tg, chat, h, post, send };
}

test("an update without Telegram's secret is refused and does nothing", async () => {
  const b = bot();
  for (const s of ["", "nope", T.hookSecret("1:" + "y".repeat(35))]) assert.equal((await b.post({ message: { chat: { id: 1, type: "private" }, text: "/morph " + MINT } }, s)).status, 401);
  assert.equal(b.tg.calls.length, 0); assert.equal(b.store.m.size, 0);
});
test("without a token the bot is off", async () => {
  const t = process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_BOT_TOKEN;
  try {
    const b = bot();
    assert.deepEqual(await (await b.h(new Request("https://x/api/telegram?setup=1"))).json(), { on: false });
    assert.equal((await b.h(new Request("https://x/api/telegram", { method: "POST", body: "{}" }))).status, 401);
    assert.equal(await T.notify({ store: b.store, report: report(), fetcher: b.tg.fetcher }), 0);
    assert.equal(b.tg.calls.length, 0);
  } finally { process.env.TELEGRAM_BOT_TOKEN = t; }
});
test("setup points Telegram at this site with the secret, and never gives the token back", async () => {
  const b = bot(), r = await (await b.h(new Request("https://x/api/telegram?setup=1"))).text();
  const hook = b.tg.calls.find((c) => c.method === "setWebhook").body;
  assert.match(hook.url, /^https:\/\/.+\/api\/telegram$/); assert.equal(hook.secret_token, T.hookSecret());
  assert.ok(!r.includes("xxxx")); assert.deepEqual(JSON.parse(r), { on: true, username: "MorphPoolBot" });
  assert.deepEqual(await (await b.h(new Request("https://x/api/telegram"))).json(), { on: true, username: "MorphPoolBot" });
});
test("/morph follows a coin; only a group's admins may; /stop ends it", async () => {
  const b = bot();
  await b.send("/morph " + MINT);
  assert.match(b.tg.texts()[0], /Following \$MORPH/); assert.equal(b.store.m.get(`chat/${b.chat}`).pool, POOL);
  const m = bot({ role: "member" });
  await m.send("/morph " + MINT);
  assert.match(m.tg.texts()[0], /Only this group's admins/); assert.equal(m.store.m.size, 0);
  const a = bot({ role: "member" }); // an admin posting as the group itself is fine, someone posting as another channel isn't
  await a.send("/morph " + MINT, { sender_chat: { id: a.chat } }); assert.match(a.tg.texts()[0], /Following/);
  const o = bot(); await o.send("/morph " + MINT, { sender_chat: { id: 5 } }); assert.match(o.tg.texts()[0], /Only this group's admins/);
  await new Promise((r) => setTimeout(r, 2050));
  await b.send("/stop"); assert.match(b.tg.texts().at(-1), /Stopped/); assert.equal(b.store.m.size, 0);
});
test("bad address, unknown coin, a failed look-up and another bot's command", async () => {
  let b = bot(); await b.send("/morph hello"); assert.match(b.tg.texts()[0], /doesn't look like a coin address/);
  b = bot({ find: async () => null }); await b.send("/morph " + MINT); assert.match(b.tg.texts()[0], /can't find a Morph keeper/); assert.equal(b.store.m.size, 0);
  b = bot({ find: async () => { throw new Error("rpc"); } }); await b.send("/morph " + MINT); assert.match(b.tg.texts()[0], /Try again/);
  b = bot({ locks: async () => { throw new Error("rpc"); } }); await b.send("/morph " + MINT); assert.match(b.tg.texts()[0], /Try again/); assert.equal(b.store.m.size, 0);
  b = bot(); await b.send("/stop@OtherBot"); await b.send("gm"); await b.send("/price"); assert.equal(b.tg.calls.length, 0);
});
test("being removed from a group forgets it", async () => {
  const b = bot(); await b.send("/morph " + MINT);
  await b.post({ my_chat_member: { chat: { id: b.chat, type: "supergroup" }, old_chat_member: { status: "member" }, new_chat_member: { status: "kicked" } } });
  assert.equal(b.store.m.size, 0);
});
const following = async (base = T.baseOf(report())) => { const store = mem(); await T.follow(store, "-5", coin(), base); return store; };
test("a post says what changed, once; quiet reports post nothing", async () => {
  const store = await following(), tg = telegram(), go = (r, now = NOW) => T.notify({ store, report: r, fetcher: tg.fetcher, now });
  assert.equal(await go(report()), 0);
  assert.equal(await go(report({ cf: 50.4208, lp: 8.1334, shape: 2000 })), 1);
  assert.equal(tg.texts()[0], "🧬 Morph reshaped <b>$MORPH</b>'s liquidity\nMoved to fit where the price is now.\n💰 0.4208 SOL of creator fees added to the pool\n♻️ 0.1334 SOL of trading fees put back in");
  assert.equal(await go(report({ cf: 50.4208, lp: 8.1334, shape: 2000 }), NOW + 3_600_000), 0);
});
test("within 15 minutes nothing is posted, and the next post adds it all up", async () => {
  const store = await following(), tg = telegram(), go = (r, min) => T.notify({ store, report: r, fetcher: tg.fetcher, now: NOW + min * 60_000 });
  await go(report({ cf: 50.1 }), 0); await go(report({ cf: 50.2 }), 5); await go(report({ cf: 50.3 }), 10);
  assert.equal(tg.texts().length, 1);
  await go(report({ cf: 50.3 }), 16); assert.match(tg.texts()[1], /0\.2 SOL of creator fees/);
});
test("a failed send is tried again later; a chat that removed the bot is dropped; a moved group follows", async () => {
  let store = await following(), tg = telegram({ sendMessage: () => ({ ok: false, error_code: 429, description: "Too Many Requests" }) });
  assert.equal(await T.notify({ store, report: report({ cf: 51 }), fetcher: tg.fetcher, now: NOW }), 0);
  const ok = telegram(); await T.notify({ store, report: report({ cf: 51 }), fetcher: ok.fetcher, now: NOW + 60_000 }); assert.match(ok.texts()[0], /1 SOL of creator fees/);
  store = await following(); tg = telegram({ sendMessage: () => ({ ok: false, error_code: 403, description: "Forbidden: bot was kicked" }) });
  await T.notify({ store, report: report({ cf: 51 }), fetcher: tg.fetcher, now: NOW }); assert.deepEqual([...store.m.keys()], []);
  store = await following(); tg = telegram({ sendMessage: () => ({ ok: false, error_code: 400, description: "upgraded", parameters: { migrate_to_chat_id: -100 } }) });
  await T.notify({ store, report: report({ cf: 51 }), fetcher: tg.fetcher, now: NOW }); assert.ok(store.m.has("chat/-100") && !store.m.has("chat/-5"));
});
test("locks: only the dev's new ones, right away, once; an unreadable list says nothing", async () => {
  const store = await following(), tg = telegram(), other = lock({ address: MINT, dev: MINT });
  const go = (locksOf, min) => T.notify({ store, report: report({ cf: min ? 50.1 : 50 }), locksOf, fetcher: tg.fetcher, now: NOW + min * 60_000 });
  await go(async () => { throw new Error("rpc"); }, 0); assert.equal(tg.texts().length, 0);
  await go(async () => [other], 1); assert.equal(tg.texts().length, 1); assert.doesNotMatch(tg.texts()[0], /locked/);
  await go(async () => [other, lock()], 12); assert.equal(tg.texts().length, 2);
  assert.match(tg.texts()[1], /Liquidity locked for <b>\$MORPH<\/b>[\s\S]*4M \$MORPH \+ 0\.75 SOL, until March 23, 2027/);
  await go(async () => [other, lock()], 40); assert.equal(tg.texts().length, 2);
});
test("burns link to their transaction; counters that restart don't post; a ticker can't inject markup", async () => {
  const sig = "y7byHNHkx5pqNovqMH7tZEC4NhzLUUUnVxpt4UQvBn9hDHFrA1in6nLmpWDRsbAvRnsYPAuQnPuPMUNNR9teWeK", base = T.baseOf(report());
  assert.match(T.postText(coin(), T.news(base, report({ burns: [{ at: 5000, coin: 246_979, sig }] }))), /🔥 247K \$MORPH burned \(<a href="https:\/\/solscan\.io\/tx\/y7by/);
  assert.doesNotMatch(T.postText(coin(), T.news(base, report({ burns: [{ at: 5000, coin: 246_979, sig: '"><b>' }] }))), /href/);
  assert.equal(T.news(base, report({ cf: 0, lp: 0 })), null);
  assert.equal(T.ticker('<a href="x">'), "$ahrefx"); assert.equal(T.ticker(""), "this coin");
});
test("no function file exports `handler`: Netlify would take it for its old format and ignore config.path", async () => {
  const { readdirSync, readFileSync } = await import("node:fs"), dir = new URL("../netlify/functions/", import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".mjs"))) assert.doesNotMatch(readFileSync(new URL(f, dir), "utf8"), /export\s+(const|let|async function|function)\s+handler\b|export\s*\{[^}]*\bhandler\b/, f);
});
