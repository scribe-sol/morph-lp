// Morph Liquidity's private test mode: while the launchpad is closed, the wallets in MORPH_PAD_TEST_WALLETS (addresses with
// commas between) can launch from a page nobody is linked to. The server checks the wallet; the page's address only keeps
// it out of sight. Its name comes from the list and the stock key, so it isn't written anywhere:
//   npx tsx -e 'import("./netlify/lib/morphtest.mjs").then((m) => console.log(m.TEST_KEY))'   with both set as on Netlify
import { createHash } from "node:crypto";
export const TEST_WALLETS = [...new Set((process.env.MORPH_PAD_TEST_WALLETS || "").split(",").map((x) => x.trim()).filter((x) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x)))].sort();
/** The test pages are /<key>.html (launch) and /<key>-coin.html. "" when there is no test mode. */
export const TEST_KEY = TEST_WALLETS.length ? `t-${createHash("sha256").update(`${TEST_WALLETS}|${process.env.MORPH_STOCK_KEY || ""}`).digest("hex").slice(0, 24)}` : "";
/** The smallest raise a test launch may have, in SOL. Only ever lower than everyone's 20. */
const min = Number(process.env.MORPH_PAD_TEST_MIN_RAISE);
export const TEST_MIN_RAISE = min > 0 && min < 20 ? min : 20;
