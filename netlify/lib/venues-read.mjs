// The reads behind GET /api/venues (netlify/functions/venues.mjs): DexScreener, Raydium, Orca, Meteora and one batched
// Solana read, each with its own time limit, then netlify/lib/venues.mjs#summarizeVenues. Read-only. fetchFn and rpc are
// passed in so test/venues.test.mjs can run it on fixtures with no network.
import {
  SOL, USDC, USD1, DEX_API, isB58, marketsFromDex, raydiumUrl, raydiumPools, orcaUrl, orcaPools, decodeClmmPool, decodeWhirlpool,
  decodePumpCurve, decodeLaunchLab, pumpCurvePda, launchLabPoolPda, pumpSwapPoolPda, summarizeVenues, PROGRAM_OF,
} from "./venues.mjs";
import { meteoraSearchUrl, solPoolsOf } from "./livefind.mjs";

const timeoutSignal = (ms) => (typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);
async function getJson(fetchFn, url, ms) {
  const r = await fetchFn(url, { headers: { accept: "application/json" }, signal: timeoutSignal(ms) });
  if (!r || r.ok === false) throw new Error(`HTTP ${r?.status ?? "?"}`);
  return r.json();
}
const within = (p, ms) => new Promise((res) => { const t = setTimeout(() => res(null), ms); Promise.resolve(p).then((v) => { clearTimeout(t); res(v); }, () => { clearTimeout(t); res(null); }); });
const MAX_CHECK = 6; // Raydium CLMM / Orca pools read on-chain, and other markets whose venue is checked

/** SOL's USD price from DexScreener pairs quoted in SOL (priceUsd ÷ priceNative). */
export function solUsdFrom(pairs) {
  for (const p of Array.isArray(pairs) ? pairs : []) {
    if (p?.quoteToken?.address !== SOL) continue;
    const u = Number(p.priceUsd), n = Number(p.priceNative);
    if (u > 0 && n > 0 && Number.isFinite(u / n)) return u / n;
  }
  return null;
}

/**
 * Everything /api/venues answers for one coin. rpc(calls) → one result per call (netlify/lib/discover.mjs makeRpc).
 * registry() → Morph's coins list. Never throws for one source: what can't be read becomes a note.
 */
export async function readVenues({ mint, fetchFn = fetch, rpc = null, registry = null, now = Date.now(), ms = 3500 } = {}) {
  if (!isB58(mint)) throw new Error("invalid coin address");
  const notes = [];
  const own = (a) => (a && typeof a.owner === "string" ? a.owner : null);
  const readAccounts = async (keys) => {
    if (!rpc || !keys.length) return null;
    const [r] = (await within(Promise.resolve().then(() => rpc([{ method: "getMultipleAccounts", params: [keys, { encoding: "base64", commitment: "confirmed" }] }])), ms + 500)) || [null];
    return Array.isArray(r?.value) ? r.value : null;
  };
  // the launchpad accounts don't depend on any API answer: read alongside them. The mint (for decimals), the pump.fun
  // curve, the LaunchLab pool for SOL and for USD1, and the PumpSwap pool for each quote a pump curve can use.
  const curve = pumpCurvePda(mint), labs = [launchLabPoolPda(mint, SOL), launchLabPoolPda(mint, USD1)];
  const pswaps = Object.fromEntries([SOL, USDC, USD1].map((q) => [q, pumpSwapPoolPda(mint, q)]));
  const padKeys = [mint, curve, ...labs, ...Object.values(pswaps)];
  const [dexRaw, rayRaw, orcaRaw, metRaw, reg, padAccs] = await Promise.all([
    within(getJson(fetchFn, `${DEX_API}/tokens/v1/solana/${mint}`, ms), ms + 200),
    within(getJson(fetchFn, raydiumUrl(mint), ms), ms + 200),
    within(getJson(fetchFn, orcaUrl(mint), ms), ms + 200),
    within(getJson(fetchFn, meteoraSearchUrl(mint), ms), ms + 200),
    within(Promise.resolve().then(() => registry?.()), ms + 200),
    readAccounts(padKeys),
  ]);
  const dexPairs = Array.isArray(dexRaw) ? dexRaw : Array.isArray(dexRaw?.pairs) ? dexRaw.pairs : [];
  if (!dexRaw) notes.push("DexScreener didn't answer, so markets outside Raydium, Orca and Meteora may be missing.");
  if (!rayRaw) notes.push("Raydium's pool list didn't answer just now.");
  if (!orcaRaw) notes.push("Orca's pool list didn't answer just now.");
  const dex = marketsFromDex(mint, dexPairs), raydium = rayRaw ? raydiumPools(mint, rayRaw) : [], orca = orcaRaw ? orcaPools(mint, orcaRaw) : [];
  const meteora = metRaw ? solPoolsOf(mint, metRaw) : [];

  const chain = { read: !!padAccs, pumpCurve: null, launchLab: null, pumpSwapPool: false };
  let decimals = null;
  if (padAccs) {
    const at = (k) => padAccs[padKeys.indexOf(k)] || null;
    const mintAcc = at(mint);
    decimals = mintAcc && Array.isArray(mintAcc.data) ? (() => { try { const b = Buffer.from(mintAcc.data[0], "base64"); return b.length >= 45 ? b[44] : null; } catch { return null; } })() : null;
    if (own(at(curve)) === PROGRAM_OF.pumpfun) chain.pumpCurve = decodePumpCurve(at(curve).data);
    for (const lab of labs) {
      if (chain.launchLab || own(at(lab)) !== PROGRAM_OF.launchlab) continue;
      const d = decodeLaunchLab(at(lab).data); if (d && d.mintA === mint) chain.launchLab = d;
    }
    const q = chain.pumpCurve?.quoteMint || SOL;
    chain.pumpSwapPool = !!pswaps[q] && own(at(pswaps[q])) === PROGRAM_OF.pumpswap;
  }

  // then the pools whose venue or price matters: the top Raydium CLMM and Orca pools, and the deepest other markets
  const concentrated = [...raydium.filter((p) => p.venue === "raydium-clmm").slice(0, MAX_CHECK / 2), ...orca.slice(0, MAX_CHECK / 2)].map((p) => p.pool);
  const others = dex.filter((m) => !concentrated.includes(m.pool)).sort((a, b) => b.liquidityUsd - a.liquidityUsd).slice(0, MAX_CHECK).map((m) => m.pool);
  const keys = [...new Set([...concentrated, ...others])];
  const accs = await readAccounts(keys);
  const owners = new Map(), verified = new Map();
  if (accs) {
    keys.forEach((k, i) => {
      const a = accs[i] || null, o = own(a);
      if (!a) return;
      if (o) owners.set(k, o);
      if (o === PROGRAM_OF["raydium-clmm"]) { const d = decodeClmmPool(a.data); if (d) verified.set(k, d); }
      if (o === PROGRAM_OF.orca) {
        const d0 = decodeWhirlpool(a.data);
        if (d0) {
          const dA = d0.mintA === SOL ? 9 : d0.mintA === mint ? decimals : null, dB = d0.mintB === SOL ? 9 : d0.mintB === mint ? decimals : null;
          verified.set(k, dA != null && dB != null ? decodeWhirlpool(a.data, dA, dB) : d0);
        }
      }
    });
    // an API row whose account isn't owned by its venue's program is dropped (Solana answered for it)
    for (const p of [...raydium, ...orca]) {
      const want = PROGRAM_OF[p.venue], got = owners.get(p.pool);
      if (keys.includes(p.pool) && want && got !== want) p.drop = true;
    }
  }
  if (!padAccs && !accs) notes.push("Couldn't read Solana just now, so venues and graduation come from DexScreener's labels, and Raydium CLMM and Orca pools aren't listed.");
  else if (!accs && keys.length) notes.push("Couldn't read the pools on Solana just now, so Raydium CLMM and Orca pools aren't listed.");
  const morphPools = (Array.isArray(reg) ? reg : []).filter((r) => r && r.mint === mint && isB58(r.pool)).map((r) => ({ pool: r.pool }));
  const out = summarizeVenues({
    mint, dex, raydium: raydium.filter((p) => !p.drop), orca: orca.filter((p) => !p.drop), meteora, owners, verified, chain, morphPools,
    solUsd: solUsdFrom(dexPairs), now, requireVerified: true,
  });
  return { ...out, at: now, notes };
}
