// /telegram: the "add to your group" button, once the bot is set up (GET /api/telegram).
const $ = (id: string) => document.getElementById(id) as any;
fetch("/api/telegram").then((r) => r.json()).then((d) => {
  const ok = d?.on && /^\w{5,32}$/.test(d.username || "");
  $("note").textContent = ok ? `@${d.username}` : "The bot isn't switched on yet. Check back soon.";
  if (ok) { $("add").href = `https://t.me/${d.username}?startgroup=morph`; $("add").hidden = false; }
}).catch(() => { $("note").textContent = "Couldn't reach the bot just now. Refresh to try again."; });
