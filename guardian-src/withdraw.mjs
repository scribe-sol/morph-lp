// A hosted withdrawal, in order (guardian-src/hosted.mjs withdrawAll wires the real chain reads and Turnkey signing in):
//   1. the Sniper's limit orders (only a keeper wallet made with limitOrders: true can have any): each cancelled and
//      closed, so its SOL / coin and the order's rent come back into the keeper wallet;
//   2. DLMM Pro positions (only a keeper wallet made with dlmmPro: true): fees claimed, liquidity withdrawn, closed,
//      back into the keeper wallet;
//   3. the DLMM positions (as before);
//   4. the coin home to the owner;
//   5. for such a wallet, the orders and DLMM Pro positions read once more while the SOL is still in the keeper wallet
//      (one the keeper sent just before it was stopped could land late): anything found is closed and its coin sent
//      home too, so nothing is left behind with no SOL to pay for closing it;
//   6. the SOL home (sendSolHome), then the final checks. After that a last read only logs.
// Steps 1 and 2 read the chain again afterwards (several reads a moment apart: right after a send a lagging node can
// still show what was just closed) and stop the withdrawal if one of the keeper's OWN orders or positions is still open,
// so nothing is swept home while its funds sit there. Anyone can make an order or position owned by the keeper wallet,
// so ones the keeper didn't make (not in its own state) are tried, at most MAX_FOREIGN of them, and on failure only
// logged and left: they can't hold the owner's funds, and they must never block a withdrawal.
// Pure wiring: every chain read, build and send comes in through `io`, so the order is tested with mocks
// (test/hosted-atlas.test.mjs).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const MAX_FOREIGN = 10;

/**
 * Close everything `list()` returns, then read until the keeper's own ones are all gone.
 *   what      plain name for the log and errors ("limit orders", "DLMM Pro positions")
 *   list      () → current open items, each { id, own } (fresh chain read each call)
 *   closeTxs  (item) → transactions that close it, in order (built fresh, unsigned)
 *   send      (tx) → signature once confirmed without an error; throws otherwise
 * Returns how many transactions it sent. Throws if one of the keeper's own items fails or is still open after the reads.
 */
export async function clearOpen({ what, list, closeTxs, send, log = () => {}, wait = sleep, reads = 6, gapMs = 2000, left = new Set() }) {
  let items = await list();
  if (!items.some((x) => !left.has(x.id))) return 0;
  // left: ones the keeper didn't make that couldn't be closed (or weren't tried), shared between passes: left alone
  let sent = 0, foreign = 0;
  log(`hosted: ${items.length} open ${what} to close first`);
  for (const it of items) {
    if (left.has(it.id)) continue;
    if (!it.own && ++foreign > MAX_FOREIGN) { left.add(it.id); continue; }
    try {
      for (const tx of await closeTxs(it)) { const sig = await send(tx); sent++; log(`hosted: closed ${what.replace(/s$/, "")} ${sig}`); }
    } catch (e) {
      if (it.own) throw e;
      left.add(it.id);
      log(`hosted: left one of the ${what} the keeper didn't make (${String(it.id).slice(0, 4)}…): ${String(e?.message || e).slice(0, 120)}`);
    }
  }
  if (foreign > MAX_FOREIGN) log(`hosted: left ${foreign - MAX_FOREIGN} more ${what} the keeper didn't make`);
  for (let i = 0; i < reads; i++) {
    await wait(gapMs);
    items = (await list()).filter((x) => !left.has(x.id));
    if (!items.some((x) => x.own)) return sent;
  }
  throw new Error(`${items.filter((x) => x.own).length} ${what} still open after closing; nothing was sent home yet`);
}

/**
 * The whole withdrawal. rec: the guardian's record (limitOrders / dlmmPro only when the wallet was made with them).
 * io: { listOrders, cancelOrderTxs, listPro, closeProTxs, closePositions, tokensHome, solHome, finalCheck, send, log, wait }
 */
export async function withdrawSequence(rec, io) {
  const log = io.log || (() => {}), wait = io.wait || sleep;
  const lo = rec.limitOrders === true, pro = rec.dlmmPro === true;
  const leftOrders = new Set(), leftPro = new Set();
  const clear = async () => {
    let n = 0;
    if (lo) n += await clearOpen({ what: "limit orders", list: io.listOrders, closeTxs: io.cancelOrderTxs, send: io.send, log, wait, left: leftOrders });
    if (pro) n += await clearOpen({ what: "DLMM Pro positions", list: io.listPro, closeTxs: io.closeProTxs, send: io.send, log, wait, left: leftPro });
    return n;
  };
  await clear();
  await io.closePositions();
  await io.tokensHome();
  // once more while the SOL is still here to pay for it: anything that landed late is closed and its coin sent home
  if ((lo || pro) && (await clear()) > 0) await io.tokensHome();
  await io.solHome();
  await io.finalCheck();
  // after the SOL is home nothing more can be closed from here: only said, for a person to look at
  if (lo) { const o = (await io.listOrders()).filter((x) => x.own); if (o.length) log(`hosted: ${o.length} limit order(s) showed up after the SOL was sent home`); }
  if (pro) { const p = (await io.listPro()).filter((x) => x.own); if (p.length) log(`hosted: ${p.length} DLMM Pro position(s) showed up after the SOL was sent home`); }
}
