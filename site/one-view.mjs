// /one's pure half: what the page offers for a record (GET /api/onedeposit?owner=) and the HTML of a running One Deposit.
// No DOM, so test/onedeposit-site.test.mjs runs it in Node.
import { KEEP_SOL, MIN_SOL, MAX_SOL, SIGN_WINDOW_MS, SLOTS, wanted } from "../netlify/lib/onedeposit.mjs";
import { plain } from "../netlify/lib/seeit.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`), num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const r3 = (v) => Math.round(num(v) * 1000) / 1000, sol = (v) => plain(Math.round(num(v) * 1e4) / 1e4), solscan = (kind, x, text) => (/^[1-9A-HJ-NP-Za-km-z]{32,100}$/.test(x || "") ? `<a href="https://solscan.io/${kind}/${x}" target="_blank" rel="noopener">${text}</a>` : "");
export const HAS_SOL = 0.05; // a keeper wallet with more than this was paid into
export const WALL_RENT = 0.18; // SOL set aside for each wall not open yet (guardian-src/onedeposit.mjs WALL_RENT; a test compares them)
/** Of `free` SOL in the keeper wallet with n walls open, what may go into walls (freeSol there). */
export const works = (free, n = 0) => Math.max(0, free - KEEP_SOL - WALL_RENT * Math.max(0, SLOTS - n));
/** What happens with `add` SOL, for the line under the amount. o: offer(), used: SOL in a ready keeper wallet already. */
export function splitText(o, add, { used = 0, view = null } = {}) {
  if (!o.form || !(add >= o.lo && add <= o.hi)) return "";
  const n = o.form === "more" ? (view?.walls?.length ?? 0) : 0, had = o.form === "more" ? num(view?.free) : used > HAS_SOL ? used : 0;
  if (n >= SLOTS) return "With three walls open, new SOL waits until one moves up or closes.";
  const all = o.form === "more" ? add : had + add, work = Math.round((works(had + add, n) - (o.form === "more" ? works(had, n) : 0)) * 100) / 100, aside = Math.round((all - work) * 100) / 100;
  return aside < 0.01 ? `${sol(all)} SOL: all of it can go into walls, ${had + add < 0.3 + KEEP_SOL ? "once there's enough for one" : "their rent is held aside already"}.`
    : `${sol(all)} SOL: about ${sol(work)} can work in the walls, about ${sol(aside)} is held aside for position rent and network fees. The rent comes back when you take everything out.`;
}

/**
 * info: GET /api/onedeposit (null: not read). mine: GET ?owner= (undefined: not read, null: no wallet connected).
 * holds: SOL in a "ready" or "withdrawn" keeper wallet (null: not read). → { form: "start" | "deposit" | "more" | null, lo, hi (SOL), off (why
 * the button is off, or null), text (what's going on), out (the "take everything out" button's text, or null) }
 */
export function offer({ info, mine, holds = null, now = Date.now() }) {
  const one = mine?.one, lo = MIN_SOL, hi = MAX_SOL, st = one?.status, none = { form: null, lo, hi, off: null, text: "", out: null };
  const shut = !info ? "Couldn't load One Deposit just now. Trying again." : !(mine ? mine.open : info.open) ? `One Deposit is being tested with a few wallets first. It opens soon.${mine ? "" : " Already in? Connect your wallet at the top."}`
    : !info.guardian ? "Morph's server isn't ready for One Deposit right now. Look again later." : null;
  if (mine === undefined) return { ...none, text: "Couldn't read your One Deposit just now. Trying again.", out: "Take everything out" };
  const start = { ...none, form: "start", off: shut || (!info.pools.length ? "The coins are being worked out. Look again in a few minutes." : mine?.full ? "Every place is taken right now. Look again later." : null) };
  if (!one) return start;
  const late = now - num(one.request?.at) > SIGN_WINDOW_MS, out = one.keeper ? "Take everything out" : null;
  if (st === "withdrawn") return { ...start, text: num(holds) > 0.01 ? `${sol(holds)} SOL is in your keeper wallet now. It came in after everything was sent back.` : one.note ? "" : "Everything was sent back to your wallet. You can start again.", out: out && "Take out anything left" };
  if (st === "failed") return { ...start, text: "This didn't go through.", out };
  if (st === "withdrawing") return { ...none, text: "Everything is on its way back to your wallet. This takes a few minutes. You can close this page.", out: "Ask again" };
  if (st === "creating") return late ? { ...start, text: "Your keeper wallet is taking longer than usual. No SOL was sent. You can press Start again.", out: "Take everything out" }
    : { ...none, text: "Making your keeper wallet. This takes about a minute. If you close this page, come back here to go on.", out: "Take everything out" };
  const used = st === "ready" ? num(holds) : Math.max(num(one.view?.putIn), 0), room = Math.floor((MAX_SOL - used) * 100) / 100;
  if (st === "ready") return used >= MIN_SOL ? { ...none, text: "Your SOL is in. Morph puts it to work within a few minutes. You can close this page.", out }
    : { ...none, form: "deposit", lo: used > HAS_SOL ? Math.max(0.1, Math.ceil((MIN_SOL - used) * 100) / 100) : lo, hi: used > HAS_SOL ? room : hi, off: shut || (mine.full ? "Every place is taken right now. Nothing was sent. Look again later." : null), text: used > HAS_SOL ? `Your keeper wallet holds ${sol(used)} SOL. It starts at ${MIN_SOL} SOL.` : "Your keeper wallet is ready. One step left: put in your SOL.", out };
  return room >= 0.1 && one.view ? { ...none, form: "more", lo: Math.max(0.1, Math.ceil((MIN_SOL - used) * 100) / 100), hi: room, off: shut, out } : { ...none, out };
}

/** What new SOL would go into today, in words. */
export function todayText(info) {
  const names = !info?.pools?.length ? [] : wanted(info.coins, info.pools).slice(0, SLOTS).map((w) => info.coins.find((c) => c.mint === w.mint)?.symbol);
  return !info ? "" : names.length ? `Today it would pick ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]}.` : "Today no coin looks good enough, so new SOL would wait in your keeper wallet.";
}

const ago = (at, now) => { const m = Math.max(0, Math.round((now - num(at)) / 60e3)); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
/** The running view. All of it comes from Morph Guardian's signed report (one.view), escaped here. */
export function oneHtml(one, now = Date.now()) {
  if (!one) return "";
  const v = one.view, walls = Array.isArray(v?.walls) ? v.walls : [], loose = (Array.isArray(v?.coins) ? v.coins : []).filter((c) => num(c.amount) > 0), moves = Array.isArray(v?.moves) ? [...v.moves].sort((a, b) => num(b.at) - num(a.at)).slice(0, 10) : [];
  const note = one.note || v?.note ? `<p class="notice">${esc(one.note || v.note)}</p>` : "", foot = one.keeper ? `<p class="small mute">${solscan("account", one.keeper, "Your keeper wallet on Solscan")}${v ? ` · last look ${ago(one.guardianAt, now)}` : ""}</p>` : "";
  if (one.status === "ready") return foot; // (nothing in it yet: the page says what's next)
  if (one.status === "withdrawn" || one.status === "creating") return note + (moves.length && one.status === "withdrawn" ? movesHtml(moves, now) : "") + foot;
  if (!v) return note + (one.status === "running" ? `<p class="mute">Morph is on it. The first numbers show here within a few minutes.</p>` : "") + foot;
  const wall = (w) => `<li class="card"><div class="wh"><b>${esc(w.symbol)}</b><span class="pill ${w.holds ? "pill-warn" : "pill-good"}">${w.holds ? "Waiting for the price to come back" : "All SOL, under the price"}</span></div>
    <dl><dt>SOL</dt><dd>${plain(r3(w.sol))}</dd>${num(w.coin) > 0 ? `<dt>${esc(w.symbol)} bought</dt><dd>${esc(plain(num(w.coin)))}</dd>` : ""}${num(w.since) ? `<dt>In since</dt><dd>${ago(w.since, now)}</dd>` : ""}</dl></li>`;
  // where it all is, adding up to the total: what a coin is worth isn't in the report by itself, so it's what the rest leaves
  const total = r3(v.total), inWalls = r3(walls.reduce((t, w) => t + r3(w.sol), 0)), wait = r3(works(num(v.free), walls.length)), coin = walls.some((w) => num(w.coin) > 0) || loose.length > 0;
  const rent = num(v.rent ?? 3 * 0.0574 * walls.length), coins = coin ? Math.max(0, r3(num(v.total) - num(v.free) - rent - inWalls)) : 0, aside = Math.max(0, r3(total - inWalls - wait - coins)), at = (name, x) => `<dt>${name}</dt><dd>${plain(x)} SOL</dd>`;
  return `${note}<div class="sums"><div><small>Total now</small><b>${plain(total)} SOL</b></div><div><small>Put in</small><b>${sol(v.putIn)} SOL</b></div></div>
    <dl class="where">${at("SOL in walls", inWalls)}${coin ? at("Coins, at today's price", coins) : ""}${at("SOL waiting", wait)}${at("Held aside for rent and fees", aside)}</dl>
    ${walls.length ? `<ul class="walls">${walls.map(wall).join("")}</ul>` : `<p class="mute">No coin is in right now. Your SOL waits in your keeper wallet.</p>`}${loose.length ? `<p class="small mute">Also in your keeper wallet: ${loose.map((c) => `${esc(plain(num(c.amount)))} ${esc(c.symbol)}`).join(", ")}</p>` : ""}${movesHtml(moves, now)}${foot}`;
}
const movesHtml = (moves, now) => (moves.length ? `<h3>Last moves</h3><ul class="moves">${moves.map((m) => `<li><span>${esc(m.text)}</span><small class="mute">${[ago(m.at, now), solscan("tx", m.sig, "Solscan")].filter(Boolean).join(" · ")}</small></li>`).join("")}</ul>` : "");
