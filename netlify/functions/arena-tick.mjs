// Scheduled (every 10 minutes; no URL, so nobody outside Netlify can call it): runs the Arena (netlify/functions/arena.mjs)
// so the in-range streak tracker looks at every verified keeper's latest report often, and the live season's standing
// is kept, even when nobody opens /arena. Writes only what /api/arena writes. Moves nothing, signs nothing.
import { arenaFrom } from "./arena.mjs";

export default async () => {
  try { await arenaFrom(); } catch (e) { console.log("arena-tick:", String(e?.message ?? e).slice(0, 200)); }
};

export const config = { schedule: "*/10 * * * *" };
