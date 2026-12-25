// Coins the owner has taken off the site (a stolen name, an illegal picture): MORPH_PAD_HIDDEN, coin addresses with commas between.
// A details link's own id (the part after /api/meta/) works too. The coin itself stays on Solana; Morph stops showing it and
// stops serving its picture and details. Changing the list needs a redeploy, which also empties the site's cache.
import { HttpError } from "./dlmm.mjs";
export const HIDDEN = new Set((process.env.MORPH_PAD_HIDDEN || "").split(/[\s,]+/).filter(Boolean));
export const mustShow = (mint) => { if (HIDDEN.has(mint)) throw new HttpError(410, "This coin isn't shown on Morph."); };
