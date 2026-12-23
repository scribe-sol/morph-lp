// The Morph Telegram bot (see netlify/lib/telegram.mjs).
// GET  /api/telegram          → { on, username }: whether the bot is set up, and its name for the "add to your group" button
// GET  /api/telegram?setup=1  → points the bot at this site (safe to call again: it always sets the same thing)
// POST /api/telegram          Telegram's updates: only with the secret Telegram was given at setup
import { getStore } from "@netlify/blobs";
import * as T from "../lib/telegram.mjs";
import { findCoin, locksOf } from "../lib/telegram-coin.mjs";

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const HELP = "Send <code>/morph</code> and your coin's address, and I'll post here when Morph reshapes its liquidity, adds creator fees, burns coin or locks liquidity.\n\n/status: how the pool is doing\n/stop: stop posting here";
const last = new Map(); // chat → when it last asked for something (best effort, per warm instance)

export function handler({ store = () => getStore({ name: "telegram", consistency: "strong" }), find = findCoin, locks = locksOf, swarm = () => getStore({ name: "swarm" }), fetcher = fetch } = {}) {
  const say = (chat, text, extra = {}) => T.call("sendMessage", { chat_id: chat, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra }, fetcher);
  async function setup() {
    const me = await T.call("getMe", {}, fetcher); if (!me.ok) return { on: false, why: me.why };
    const hook = await T.call("setWebhook", { url: `${process.env.URL || T.SITE}/api/telegram`, secret_token: T.hookSecret(), allowed_updates: ["message", "channel_post", "my_chat_member"], max_connections: 10 }, fetcher);
    if (!hook.ok) return { on: false, why: hook.why };
    await T.call("setMyCommands", { commands: [{ command: "morph", description: "Follow a coin: /morph and its address" }, { command: "status", description: "How the coin's Morph pool is doing" }, { command: "stop", description: "Stop posting in this chat" }] }, fetcher);
    await store().setJSON("me", { username: me.result.username });
    return { on: true, username: me.result.username };
  }
  // in a group only its admins may change what the bot posts; an admin posting as the group itself counts, and so does a channel post
  async function mayChange(m, isPost) {
    if (isPost || m.chat.type === "private" || m.sender_chat?.id === m.chat.id) return true;
    if (!m.from?.id || m.sender_chat) return false;
    const r = await T.call("getChatMember", { chat_id: m.chat.id, user_id: m.from.id }, fetcher);
    return r.ok && ["creator", "administrator"].includes(r.result?.status);
  }
  async function update(u) {
    const st = store();
    if (u.my_chat_member) {
      const { chat, new_chat_member: n, old_chat_member: o } = u.my_chat_member, inNow = (s) => ["member", "administrator"].includes(s);
      if (!inNow(n?.status)) return n?.status === "left" || n?.status === "kicked" ? T.unfollow(st, chat.id) : null;
      if (!inNow(o?.status) && chat.type !== "private") return say(chat.id, `🧬 <b>Morph is here.</b>\n${HELP}`);
      return null;
    }
    const m = u.message || u.channel_post, chat = m?.chat?.id; if (!chat || typeof m.text !== "string") return null;
    const [, cmd, at, arg] = /^\/(\w+)(?:@(\w+))?(?:\s+(\S+))?/.exec(m.text.trim()) || [];
    if (!cmd || !["start", "help", "morph", "status", "stop"].includes(cmd.toLowerCase())) return null;
    if (at && at.toLowerCase() !== ((await st.get("me", { type: "json" }).catch(() => null))?.username || "").toLowerCase()) return null; // another bot's command
    if (Date.now() - (last.get(chat) || 0) < 2000) return null;
    if (last.size > 5000) last.clear();
    last.set(chat, Date.now());
    const c = cmd.toLowerCase();
    if (c === "start" || c === "help") return say(chat, `🧬 <b>Morph</b>\n${HELP}`);
    const cur = await st.get(`chat/${chat}`, { type: "json" }).catch(() => null);
    if (c === "status") {
      if (!cur) return say(chat, `I'm not following a coin here yet.\n\n${HELP}`);
      const r = await swarm().get(`${cur.pool}:${cur.owner}`, { type: "json" }).catch(() => null);
      return say(chat, r ? T.statusText(cur, r) : "I couldn't read the pool just now. Try again in a minute.", r ? { reply_markup: T.button(cur) } : {});
    }
    if (!(await mayChange(m, !!u.channel_post))) return say(chat, "Only this group's admins can change that.");
    if (c === "stop") { await T.unfollow(st, chat); return say(chat, cur ? `Stopped. I won't post about ${T.esc(T.ticker(cur.symbol))} here anymore.` : "I wasn't posting anything here."); }
    if (!arg) return say(chat, HELP);
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(arg)) return say(chat, "That doesn't look like a coin address. Copy the coin's CA and send <code>/morph</code> followed by it.");
    let coin; try { coin = await find(arg); } catch { return say(chat, "I couldn't look that up just now. Try again in a minute."); }
    if (!coin) return say(chat, `I can't find a Morph keeper run by that coin's dev yet. Once it's running, send this again.\n\nSet one up: ${T.SITE}/app`);
    const known = await locks(coin.pool).catch(() => null);
    if (!known) return say(chat, "I couldn't look that up just now. Try again in a minute.");
    const f = await T.follow(st, chat, coin, T.baseOf(coin.report, known.filter((l) => l.dev === coin.dev)));
    return say(chat, `✅ <b>Following ${T.esc(T.ticker(f.symbol))}.</b>\nI'll post here when Morph reshapes its liquidity, adds creator fees, burns coin or locks liquidity.\n\n${T.statusText(f, coin.report)}`, { reply_markup: T.button(f) });
  }
  return async (req) => {
    if (req.method === "GET") {
      if (!T.token()) return json({ on: false });
      if (new URL(req.url).searchParams.get("setup")) return json(await setup());
      const me = await store().get("me", { type: "json" }).catch(() => null);
      return json({ on: !!me?.username, username: me?.username || null });
    }
    if (req.method !== "POST") return json({ error: "GET or POST" }, 405);
    if (!T.secretOk(req.headers.get("x-telegram-bot-api-secret-token"))) return json({ error: "not Telegram" }, 401);
    try { await update((await req.json()) || {}); } catch (e) { console.error("telegram update:", e?.message); }
    return json({ ok: true }); // always: Telegram would send a failed update again and again
  };
}
export default handler();
export const config = { path: "/api/telegram" };
