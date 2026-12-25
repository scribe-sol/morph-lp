// Morph Perps' private mode: while /perps is closed, the page is served at an address nothing links to, and the API answers only
// with that address's key. Set MORPH_PERPS_TEST_KEY to any secret of 16 characters or more (build and functions). The address:
//   MORPH_PERPS_TEST_KEY=… npx tsx -e 'import("./netlify/lib/perpstest.mjs").then((m) => console.log(`/${m.PERPS_KEY}.html`))'
import { createHash } from "node:crypto";
const secret = (process.env.MORPH_PERPS_TEST_KEY || "").trim();
export const PERPS_OPEN = process.env.MORPH_PERPS_OPEN === "1";
/** "" when there is no private mode, or when /perps is open to everyone. */
export const PERPS_KEY = !PERPS_OPEN && secret.length >= 16 ? `t-${createHash("sha256").update(`perps|${secret}`).digest("hex").slice(0, 24)}` : "";
