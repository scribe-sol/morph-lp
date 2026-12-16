// Morph EVM Keeper: re-morphs your Morph liquidity on BNB Chain (PancakeSwap v3) or Robinhood Chain (Uniswap v3)
// 24/7 from your own PC, with the same Swarm (Scalper / Flank / Backstop) and Jarvis as the Solana keeper.
// Your private key stays on this computer: Morph's site only reads the chain and builds the transactions; this
// program checks every transaction (guard.mjs), signs it here and sends it to the chain itself.
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet, JsonRpcProvider, Contract, formatUnits, parseUnits, getAddress } from "ethers";
import { initialGenome, evolve, report } from "../keeper-src/swarm.mjs";
import { jarvisOpts, review as jarvisReview, jarvisReport, describe as describeJarvis } from "../keeper-src/jarvis.mjs";
import { checkTx } from "./guard.mjs";
import { segmentsOf, agentOfRange, intervalWidths } from "./shape.mjs";
import { runHook, HOOK_CHAINS } from "./hook.mjs";

// The chains and DEX contracts this keeper will sign for. The site cannot change these.
export const CHAINS = {
  robinhood: { id: 4663, name: "Robinhood Chain", native: "ETH", rpc: "https://rpc.mainnet.chain.robinhood.com", explorer: "https://robinhoodchain.blockscout.com/tx/",
    dexes: { uniswap: { name: "Uniswap v3", npm: "0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3" } } },
  bsc: { id: 56, name: "BNB Chain", native: "BNB", rpc: "https://bsc-dataseed.bnbchain.org", explorer: "https://bscscan.com/tx/",
    dexes: { pancake: { name: "PancakeSwap v3", npm: "0x46A15B0b27311cedF172AB29E4f4766fbE7F4364" }, uniswap: { name: "Uniswap v3", npm: "0x7b8A01B39D58278b5DE7e48c8449c9f4F5170613" } } },
};

const DIR = process.env.MORPH_KEEPER_DIR || dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(join(DIR, "settings.json"), "utf8"));
const SITE = (cfg.site || "https://morphliquidity.fun").replace(/\/$/, "");
const LOG = join(DIR, "keeper-log.txt"), STATE = join(DIR, "state.json"), REPORT = join(DIR, "report.json");
const loadState = () => { try { return JSON.parse(readFileSync(STATE, "utf8")); } catch { return {}; } };
const saveState = (s) => { try { writeFileSync(STATE, JSON.stringify(s, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2)); } catch {} };
const say = (m) => { const line = `${new Date().toLocaleString()}  ${m}`; console.log(line); try { appendFileSync(LOG, line + "\n"); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// "mode": "hook" drives a Morph Hook vault on Uniswap v4 (hook.mjs); anything else is the v3 / PancakeSwap keeper below
const HOOK = cfg.mode === "hook";

// local test chain: only when settings say chain "local" (never used for real money)
if (!HOOK && cfg.chain === "local" && cfg.localChain) CHAINS.local = { id: cfg.localChain.id, name: "Local test chain", native: "ETH", rpc: cfg.localChain.rpc, explorer: "", dexes: { uniswap: { name: "Uniswap v3 (local)", npm: cfg.localChain.npm } } };
if (HOOK && cfg.chain === "local" && cfg.localChain) HOOK_CHAINS.local = { id: cfg.localChain.id, name: "Local test chain", native: "ETH", rpc: cfg.localChain.rpc, explorer: "" };
const chain = HOOK ? HOOK_CHAINS[cfg.chain] : CHAINS[cfg.chain];
if (!chain) throw new Error(`settings.json "chain" must be ${Object.keys(HOOK ? HOOK_CHAINS : CHAINS).join(" or ")}`);
const dexKey = HOOK ? null : cfg.dex || Object.keys(chain.dexes)[0], dex = HOOK ? null : chain.dexes[dexKey];
if (!HOOK && !dex) throw new Error(`settings.json "dex" must be ${Object.keys(chain.dexes).join(" or ")} on ${chain.name}`);
const COIN = HOOK ? null : getAddress(cfg.coin);

function loadKey() {
  const p = join(DIR, "evm-key.txt");
  if (!existsSync(p)) throw new Error("evm-key.txt is missing. Paste your wallet's private key into evm-key.txt (see README).");
  const raw = readFileSync(p, "utf8").trim();
  if (!raw || raw.startsWith("PASTE")) throw new Error("evm-key.txt is empty. Paste your wallet's private key into it (see README).");
  return raw.startsWith("0x") ? raw : "0x" + raw;
}

async function api(path, body) {
  const r = await fetch(SITE + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b;
}

async function main() {
  const provider = new JsonRpcProvider(cfg.rpc || chain.rpc, chain.id, { staticNetwork: true });
  const wallet = new Wallet(loadKey(), provider);
  const me = wallet.address;
  if (cfg.wallet && getAddress(cfg.wallet) !== me) throw new Error(`evm-key.txt is the key for ${me}, but this keeper is set up for ${cfg.wallet}. Paste that wallet's key.`);
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== chain.id) throw new Error(`the RPC is on chain ${net.chainId}, not ${chain.name} (${chain.id})`);
  const coinC = new Contract(COIN, ["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"], provider);
  const coinDec = Number(await coinC.decimals());
  const trigger = Number(cfg.trigger) || 0.6, every = Math.max(Number(cfg.minCheckSeconds) || 30, Number(cfg.checkEverySeconds) || 60), cap = Number(cfg.maxReMorphsPerDay) || 24;
  const binPct = Number(cfg.binPct) || 1, reserve = Number(cfg.gasReserve ?? 0.01), slip = Number(cfg.slippagePct) || 1;
  const swarmOn = cfg.swarm?.enabled !== false, swarmMinutes = Math.max(Number(cfg.minGenerationMinutes) || 15, Number(cfg.swarm?.generationMinutes) || 60);
  const jOpt = jarvisOpts(cfg);
  say(`Morph EVM Keeper running for ${me} on ${chain.name} (${dex.name}).`);
  say(`Coin ${COIN}. Checks every ${every}s; re-morphs when price drifts ${Math.round(trigger * 100)}% of the way to the shape's edge. Leave this window open.`);

  let state = loadState();
  if (swarmOn && !state.swarm) { state.swarm = initialGenome(); saveState(state); say("Swarm started: Scalper 40%, Flank 35%, Backstop 25%."); }
  const done = (state.done || []).filter((t) => t > Date.now() - 86_400_000);
  const q = `/api/evm/pool?chain=${cfg.chain}&dex=${dexKey}&coin=${COIN}&owner=${me}${cfg.pool ? `&pool=${cfg.pool}` : ""}`;
  const balances = async () => ({ native: Number(formatUnits(await provider.getBalance(me), 18)), coin: Number(formatUnits(await coinC.balanceOf(me), coinDec)) });

  async function send(tx, ctx, label) {
    const v = checkTx(tx, ctx);
    if (!v.ok) throw new Error(`refusing to sign (${label}): ${v.why}`);
    const req = { to: tx.to, data: tx.data, value: BigInt(tx.value || 0), chainId: chain.id };
    const est = await provider.estimateGas({ ...req, from: me });
    const sent = await wallet.sendTransaction({ ...req, gasLimit: (est * 16n) / 10n + 50_000n });
    const rc = await sent.wait(1);
    if (rc.status !== 1) throw new Error(`${label} failed on-chain: ${sent.hash}`);
    say(`  ${label} done  ${chain.explorer}${sent.hash}`);
    return rc;
  }

  // put the Swarm's shape into the pool with `native` + `coin`
  async function deploy(pool, native, coin, why) {
    const st = pool.pool, g = state.swarm || initialGenome();
    const { segments, widths } = segmentsOf(g, st.tickSpacing, { binPct, native: native * 0.995, coin: coin * 0.995, coinDecimals: coinDec });
    if (!segments.length) throw new Error("nothing to deploy");
    say(`Deploying the Swarm (${why}): ${native.toFixed(4)} ${chain.native} below price, ${Math.round(coin).toLocaleString()} coin above, ${segments.length} positions. Scalper ${widths.scalper}, Flank ${widths.flank}, Backstop ${widths.backstop} intervals.`);
    const b = await api("/api/evm/build", { chain: cfg.chain, dex: dexKey, coin: COIN, pool: st.address, owner: me, action: "deploy", slippagePct: slip, segments: segments.map(({ from, to, amount }) => ({ from, to, amount })) });
    if (b.chainId !== chain.id) throw new Error("site built for the wrong chain");
    // the guard allows exactly what this keeper planned: the sum of its own segment amounts
    const sum = (side, d) => segments.filter((s) => s.side === side).reduce((t, s) => t + parseUnits(s.amount, d), 0n);
    const ctx = { me, npm: dex.npm, coin: COIN, weth: pool.native.wrapped, maxValue: sum("native", 18), maxApprove: sum("coin", coinDec) };
    for (const t of b.txs) await send(t, ctx, t.label?.startsWith("Allow") ? "approve" : "deploy");
    const centre = Math.floor(st.tick / st.tickSpacing) * st.tickSpacing + st.tickSpacing / 2;
    state = { ...state, centreTick: centre, tickSpacing: st.tickSpacing, liveIntervals: widths, native, coin, seen: {} };
    done.push(Date.now()); state.done = done; saveState(state);
  }

  // pull every Morph position (fees collected) back to the wallet; returns what came back
  async function removeAll(pool) {
    const before = await balances();
    const b = await api("/api/evm/build", { chain: cfg.chain, dex: dexKey, coin: COIN, pool: pool.pool.address, owner: me, action: "remove" });
    if (b.chainId !== chain.id) throw new Error("site built for the wrong chain");
    const ctx = { me, npm: dex.npm, coin: COIN, weth: pool.native.wrapped, maxValue: 0n, maxApprove: 0n };
    for (const t of b.txs) await send(t, ctx, "remove");
    const after = await balances();
    return { native: Math.max(0, after.native - before.native), coin: Math.max(0, after.coin - before.coin), wallet: after };
  }

  // credit each agent with the fees its positions earned since the last look (valued in native)
  function credit(pool) {
    const g = state.swarm; if (!g || state.centreTick == null) return 0;
    const w = state.liveIntervals || intervalWidths(g.widths, pool.pool.tickSpacing, binPct);
    const seen = state.seen || {}; let added = 0;
    for (const p of pool.positions) {
      const v = (p.feesNative || 0) + (p.feesCoin || 0) * pool.pool.price, prev = seen[p.tokenId] || 0;
      if (v > prev) { const a = agentOfRange(p, state.centreTick, pool.pool.tickSpacing, w); g.fees[a] += v - prev; g.total[a] += v - prev; added += v - prev; }
      seen[p.tokenId] = Math.max(prev, v);
    }
    state.seen = seen; return added;
  }

  let lastReport = 0;
  const publish = (pool) => {
    if (!state.swarm) return;
    const r = report(state.swarm, { pool: pool?.pool?.address, owner: me, minutes: swarmMinutes, jarvis: jOpt.enabled !== false ? jarvisReport(state.jarvis) : null });
    try { writeFileSync(REPORT, JSON.stringify({ chain: cfg.chain, chainId: chain.id, dex: dexKey, coin: COIN, native: chain.native, ...r }, null, 2)); } catch {}
    lastReport = Date.now();
  };

  for (;;) {
    try {
      const pool = await api(q);
      if (!pool.pool) {
        // e.g. a graduated Four.meme coin: it trades in a v2 pair. With createPool on, open a v3 pool at the v2 price,
        // but only after the v2 price held steady between two looks (so a momentary spike can't set the starting price).
        if (pool.canCreate && cfg.createPool === true) {
          const prev = state.v2Seen, now = { at: Date.now(), price: pool.v2.price };
          state.v2Seen = now; saveState(state);
          const steady = prev && now.at - prev.at >= 20_000 && now.at - prev.at < 10 * 60_000 && Math.abs(now.price / prev.price - 1) < 0.01;
          if (!steady) { say(`No ${dex.name} pool yet; the coin trades in a v2 pair at ${pool.v2.price.toPrecision(6)} ${chain.native}. Checking the price holds steady before opening one...`); await sleep(Math.max(every, 25) * 1000); continue; }
          const fee = Number(cfg.poolFee) || 10000;
          say(`Opening a ${fee / 10000}% ${dex.name} pool at the v2 price (${pool.v2.price.toPrecision(6)} ${chain.native} per coin)...`);
          const b = await api("/api/evm/build", { chain: cfg.chain, dex: dexKey, coin: COIN, owner: me, action: "create", fee });
          if (b.chainId !== chain.id) throw new Error("site built for the wrong chain");
          if (Math.abs(b.price / now.price - 1) > 0.01) throw new Error("v2 price moved while building; trying again");
          for (const t of b.txs) await send(t, { me, npm: dex.npm, coin: COIN, weth: pool.native.wrapped, maxValue: 0n, maxApprove: 0n, allowCreate: true }, "open pool");
          continue;
        }
        say(`No ${dex.name} pool for this coin against ${chain.native} yet${pool.canCreate ? ' (it has a v2 pair: set "createPool": true in settings.json to let Morph open one)' : ""}. Waiting.`);
        await sleep(every * 1000); continue;
      }
      const st = pool.pool;
      // never put liquidity in at a price that's off from the coin's main v2 market
      const maxDev = Number(cfg.maxV2Deviation ?? 0.02);
      if (pool.v2 && Math.abs(st.price / pool.v2.price - 1) > maxDev) {
        say(`The v3 price (${st.price.toPrecision(6)}) is ${(Math.abs(st.price / pool.v2.price - 1) * 100).toFixed(1)}% off the v2 price (${pool.v2.price.toPrecision(6)}). Not deploying or re-morphing until they line up.`);
        await sleep(every * 1000); continue;
      }
      if (!pool.positions.length) {
        // nothing in the pool: first deploy from the budget in settings, or put back what the last re-morph pulled
        const bal = await balances();
        const wantN = state.native ?? Number(cfg.budget?.native || 0), wantC = state.coin ?? Number(cfg.budget?.coin || 0);
        const n = Math.max(0, Math.min(wantN, bal.native - reserve)), c = Math.max(0, Math.min(wantC, bal.coin));
        if (n <= 0 && c <= 0) { say(`No Morph positions and no budget to deploy (wallet ${bal.native.toFixed(4)} ${chain.native}, ${Math.round(bal.coin).toLocaleString()} coin). Set "budget" in settings.json. Waiting.`); await sleep(every * 1000); continue; }
        if (done.length >= cap) { say(`Hit ${cap} re-morphs today. Waiting.`); await sleep(every * 1000); continue; }
        await deploy(pool, n, c, state.native != null ? "putting it back" : "first deploy");
        continue;
      }
      if (state.centreTick == null) {
        // positions made elsewhere (e.g. the Morph app): adopt them, centred on their middle
        const lo = Math.min(...pool.positions.map((p) => p.tickLower)), hi = Math.max(...pool.positions.map((p) => p.tickUpper));
        state.centreTick = (lo + hi) / 2; state.tickSpacing = st.tickSpacing;
        state.native = pool.positions.reduce((t, p) => t + p.native, 0); state.coin = pool.positions.reduce((t, p) => t + p.coin, 0);
        say(`Adopted ${pool.positions.length} existing positions: ${state.native.toFixed(4)} ${chain.native} + ${Math.round(state.coin).toLocaleString()} coin.`);
        saveState(state);
      }
      const added = credit(pool);
      const w = state.liveIntervals || intervalWidths((state.swarm || initialGenome()).widths, st.tickSpacing, binPct);
      const half = w.scalper + w.flank + w.backstop;
      const drift = (st.tick - state.centreTick) / st.tickSpacing; // in intervals
      const drifted = Math.abs(drift) >= trigger * half;
      let swarmDue = false;
      if (swarmOn && state.swarm) {
        const ev = evolve(state.swarm, swarmMinutes);
        if (ev) {
          const a = ev.entry.weightsAfter, f = ev.entry.fees;
          say(`Swarm evolved to generation ${state.swarm.generation}. Fees last generation: Scalper ${f.scalper.toFixed(6)}, Flank ${f.flank.toFixed(6)}, Backstop ${f.backstop.toFixed(6)} ${chain.native}. New split: Scalper ${Math.round(a.scalper * 100)}%, Flank ${Math.round(a.flank * 100)}%, Backstop ${Math.round(a.backstop * 100)}%.`);
          if (ev.moved > 0.08) swarmDue = true;
          if (jOpt.enabled !== false) {
            const jr = jarvisReview(state.swarm, state.jarvis, jOpt);
            state.jarvis = jr.j;
            for (const act of jr.acts) say(describeJarvis(act).replace(/ SOL\//g, ` ${chain.native}/`));
            if (jr.acts.length) swarmDue = true;
          }
          // a width change only matters once it's in the pool
          const nw = intervalWidths(state.swarm.widths, st.tickSpacing, binPct);
          if (nw.scalper !== w.scalper || nw.flank !== w.flank || nw.backstop !== w.backstop) swarmDue = true;
          if (swarmDue) state.swarmPending = true;
          publish(pool);
        }
        if (state.swarmPending) swarmDue = true;
      }
      saveState(state);
      if (added > 0) say(`Fees since last look: ${added.toFixed(6)} ${chain.native}. Price drift ${drift.toFixed(1)} of ${half} intervals.`);
      if ((drifted || swarmDue) && done.length < cap) {
        say(drifted ? `Price drifted ${Math.abs(drift).toFixed(1)} intervals (edge at ${half}). Re-morphing...` : "The Swarm's genome changed. Re-morphing...");
        const back = await removeAll(pool);
        say(`  pulled ${back.native.toFixed(4)} ${chain.native} + ${Math.round(back.coin).toLocaleString()} coin (fees included).`);
        const fresh = await api(q);
        const n = Math.max(0, Math.min(back.native, back.wallet.native - reserve)), c = Math.max(0, Math.min(back.coin, back.wallet.coin));
        state.native = n; state.coin = c; state.swarmPending = false; saveState(state);
        await deploy(fresh, n, c, drifted ? "price moved" : "evolved");
        say("Re-morphed.");
      } else if ((drifted || swarmDue) && done.length >= cap) say(`Wants to re-morph but hit ${cap} today. Waiting.`);
      if (Date.now() - lastReport > 5 * 60_000) publish(pool);
    } catch (e) { say(`Check failed: ${e.message}. Trying again next round.`); }
    await sleep(every * 1000);
  }
}

// Morph Hook mode: the keeper wallet only reshapes and sets the fee of a vault inside the hook (guard.mjs checkHookTx)
async function mainHook() {
  const provider = new JsonRpcProvider(cfg.rpc || chain.rpc, chain.id, { staticNetwork: true });
  const wallet = new Wallet(loadKey(), provider);
  if (cfg.wallet && getAddress(cfg.wallet) !== wallet.address) throw new Error(`evm-key.txt is the key for ${wallet.address}, but this keeper is set up for ${cfg.wallet}. Paste that wallet's key.`);
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== chain.id) throw new Error(`the RPC is on chain ${net.chainId}, not ${chain.name} (${chain.id})`);
  await runHook({ cfg, provider, wallet, chain, say, loadState, saveState,
    writeReport: (r) => { try { writeFileSync(REPORT, JSON.stringify(r, null, 2)); } catch {} } });
}

(HOOK ? mainHook() : main()).catch((e) => { say(`Stopped: ${e.message}`); process.exit(1); });
