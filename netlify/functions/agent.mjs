// The Morph agent's chat. See netlify/lib/agent.mjs for what it can do and how spending is held.
// GET  /api/agent                          { on, resting }
// POST /api/agent { messages, wallet? }    { reply, buttons } or { error, resting?, drop? }; from Morph's own pages only
import { getStore } from "@netlify/blobs";
import { siteBase, isAddress, makeLimiter } from "../lib/mcp.mjs";
import { AgentError, cleanChat, converse, dailyCap, dayKey, personOf, reserve, settle, RESERVE_USD } from "../lib/agent.mjs";

const MAX_BODY = 60_000;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export function makeAgent({ store = () => getStore({ name: "agent", consistency: "strong" }), ai = fetch, site = fetch, now = () => Date.now(), base = null, limiter = makeLimiter({ readPerMin: 8 }) } = {}) {
  return async (req, context) => {
    const key = process.env.Morphchatbot || process.env.OPENROUTER_API_KEY || ""; // Morphchatbot: the owner's key in Netlify. It comes first: Netlify fills OPENROUTER_API_KEY with its own gateway key, which OpenRouter refuses
    try {
      if (req.method === "GET") {
        if (!key) return json({ on: false, resting: false });
        const d = await store().get(dayKey(now()), { type: "json" }).catch(() => null);
        return json({ on: true, resting: (d?.usd || 0) + RESERVE_USD > dailyCap() });
      }
      if (req.method !== "POST") return json({ error: "Use the chat on the Morph site." }, 405);
      if (!key) return json({ error: "The agent isn't switched on yet." }, 503);
      if (req.headers.get("origin") !== new URL(req.url).origin) return json({ error: "Use the chat on the Morph site." }, 403);
      if (Number(req.headers.get("content-length")) > MAX_BODY) throw new AgentError(413, "This chat is too long. Start a new one.");
      const raw = await req.text(); if (raw.length > MAX_BODY) throw new AgentError(413, "This chat is too long. Start a new one.");
      let body; try { body = JSON.parse(raw); } catch { throw new AgentError(400, "That message couldn't be read."); }
      const chat = cleanChat(body?.messages), wallet = isAddress(body?.wallet) ? body.wallet : null;
      const day = dayKey(now()), ip = context?.ip || req.headers.get("x-nf-client-connection-ip") || "", person = personOf(ip, day, key);
      if (!limiter(person, "read")) throw new AgentError(429, "That's a lot of messages at once. Wait a minute and try again.");
      const s = store();
      await reserve(s, day, person, dailyCap()); // a store that can't be read or written throws here, before anything is spent
      const out = await converse({ chat, wallet, key, ai, ctx: { base: base || siteBase(req.url, { siteName: context?.site?.name || process.env.SITE_NAME || "", siteUrl: context?.site?.url || "" }), fetchFn: site, now } });
      // not settled = the reserve stays counted, so a failure here can only make the day's cap come sooner
      await settle(s, day, out.usd).catch(() => console.error("agent: couldn't settle", out.usd));
      if (out.error) throw out.error;
      return json({ reply: out.reply, buttons: out.buttons });
    } catch (e) {
      if (e instanceof AgentError) return json({ error: e.message, ...e.extra }, e.status);
      console.error("agent:", String(e?.message || e).slice(0, 200));
      return json({ error: "The agent couldn't answer just now. Try again in a moment." }, 500);
    }
  };
}
export default makeAgent();
export const config = { path: "/api/agent" };
