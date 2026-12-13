// POST /api/launchlab-create
// { publicKey, mint, name, symbol, description?, twitter?, telegram?, website?, image (data URL), devBuySol }
// Launches a coin on Raydium LaunchLab (SOL bonding curve, graduates to a Raydium CPMM pool with creator fees in SOL).
// Stores the metadata on this site, then builds the unsigned LaunchLab transaction(s) with Raydium's SDK.
// The browser signs with the new mint keypair and the user's wallet; nothing is signed here.
import BN from "bn.js";
import { Raydium, TxVersion, LAUNCHPAD_PROGRAM, getPdaLaunchpadConfigId, LaunchpadConfig, CpmmCreatorFeeOn } from "@raydium-io/raydium-sdk-v2";
import { connection, handle, HttpError, pubkey } from "../lib/dlmm.mjs";
import { storeMeta } from "../lib/meta.mjs";

const WSOL = "So11111111111111111111111111111111111111112";
// Launchpads built on LaunchLab. StonkFun's standard-launch platform config (no transfer fee); its coins can be
// quoted in tokenized stocks (xStocks) or SOL.
const PLATFORMS = { launchlab: null, stonkfun: "4E876qZTE9FJMrBzgVtBrSrzz2TLivB5Y5QXPjB4gZL7" };
// Stock-token quotes (SPYx etc.) need StonkFun's own per-asset configs, which Raydium's API doesn't list yet:
// SOL-quoted StonkFun launches for now.
export const STONK_QUOTES = { SOL: WSOL };

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const owner = pubkey(b.publicKey, "wallet"), mintA = pubkey(b.mint, "mint");
  const devBuy = Math.max(0, Math.min(50, Number(b.devBuySol) || 0));
  const conn = await connection();

  const platform = b.platform === "stonkfun" ? "stonkfun" : "launchlab";
  const quoteMint = platform === "stonkfun" ? (STONK_QUOTES[b.quote] || WSOL) : WSOL;
  const meta = await storeMeta(b, mintA.toBase58(), platform === "stonkfun" ? "https://stonkfun.xyz" : "https://raydium.io/launchpad");

  const raydium = await Raydium.load({ connection: conn, owner, cluster: "mainnet", disableLoadToken: true, disableFeatureCheck: true, blockhashCommitment: "confirmed" });
  let configId = getPdaLaunchpadConfigId(LAUNCHPAD_PROGRAM, pubkey(quoteMint, "quote"), 0, 0).publicKey;
  let acct = await conn.getAccountInfo(configId);
  if (!acct && quoteMint !== WSOL) {
    // find the LaunchLab config for this quote asset from Raydium's list
    const cfgs = await raydium.api.fetchLaunchConfigs().catch(() => []);
    const c = cfgs.find((x) => x.key?.mintB === quoteMint);
    if (c) { configId = pubkey(c.key.pubKey, "config"); acct = await conn.getAccountInfo(configId); }
  }
  if (!acct) throw new HttpError(502, `No LaunchLab config found for that quote asset`);
  const configInfo = LaunchpadConfig.decode(acct.data);
  const qi = quoteMint === WSOL ? null : await conn.getParsedAccountInfo(pubkey(quoteMint, "quote"));
  const quoteDecimals = quoteMint === WSOL ? 9 : qi?.value?.data?.parsed?.info?.decimals ?? 9;

  // A platform can restrict launch params with a curve rule (StonkFun does). Pick the first rule group a plain
  // SPL-token launch (no transfer fee) can satisfy, and set supply / sell amount / fundraising / migration from it.
  let ruled = {}, ruleInfo = null;
  if (PLATFORMS[platform]) {
    const rule = await raydium.launchpad.getRpcPlatformCurveRule({ platformId: pubkey(PLATFORMS[platform], "platform"), configId }).catch(() => undefined);
    if (rule) {
      const F = { 1: "migrateType", 2: "creatorFeeOn", 3: "supply", 4: "totalSellA", 5: "totalFundRaisingB", 6: "totalLockedAmount", 9: "tokenProgram", 10: "transferFee", 13: "sellRate", 17: "fundRate", 18: "time" };
      ruleInfo = rule.groups.map((g) => g.constraints.map((c) => `${F[c.field] ?? c.field}${["=", ">=", "<=", "!="][c.op]}${c.value.toString()}`).join(" "));
      for (const g of rule.groups) {
        const want = {}; let ok = true;
        const now = Math.floor(Date.now() / 1000);
        for (const c of g.constraints) {
          const v = BigInt(c.value.toString());
          if (c.field === 9 && c.op === 0) want.token2022 = v === 1n; // the coin must be a Token-2022 mint (or must not)
          if (c.field === 10 && c.op === 0 && v !== 0n) ok = false; // needs a transfer fee
          if (c.field === 18 && ((c.op === 1 && BigInt(now) < v) || (c.op === 2 && BigInt(now) > v))) ok = false;
          if (c.field === 10 && c.op !== 0) ok = false; // we launch without a transfer fee
          if (c.op === 0 && [1, 2, 3, 4, 5, 6].includes(c.field)) want[F[c.field]] = v;
          if (c.op === 1 && [3, 4, 5].includes(c.field) && want[F[c.field]] === undefined) want[F[c.field]] = v; // at least the minimum
        }
        if (!ok) continue;
        ruled = want; break;
      }
    }
  }

  const { transactions, extInfo } = await raydium.launchpad.createLaunchpad({
    programId: LAUNCHPAD_PROGRAM,
    mintA, decimals: 6, name: meta.name, symbol: meta.symbol, uri: meta.uri,
    migrateType: ruled.migrateType === 0n ? "amm" : "cpmm", // graduates into a Raydium CPMM pool, where creator fees exist
    ...(ruled.supply ? { supply: new BN(ruled.supply.toString()) } : {}),
    ...(ruled.totalSellA ? { totalSellA: new BN(ruled.totalSellA.toString()) } : {}),
    ...(ruled.totalFundRaisingB ? { totalFundRaisingB: new BN(ruled.totalFundRaisingB.toString()) } : {}),
    ...(ruled.totalLockedAmount !== undefined ? { totalLockedAmount: new BN(ruled.totalLockedAmount.toString()) } : {}),
    configId, configInfo, mintBDecimals: quoteDecimals,
    slippage: new BN(100), // 1%
    // a first buy is only offered in SOL; coins quoted in a stock token launch without one
    buyAmount: new BN(quoteMint === WSOL ? Math.round(devBuy * 1e9) : 0),
    createOnly: devBuy <= 0 || quoteMint !== WSOL,
    ...(PLATFORMS[platform] ? { platformId: pubkey(PLATFORMS[platform], "platform") } : {}),
    ...(ruled.token2022 ? { token2022: true } : {}), // Token-2022 coin without a transfer fee (see site/build.ts)
    creatorFeeOn: ruled.creatorFeeOn === 1n ? CpmmCreatorFeeOn.BothToken : CpmmCreatorFeeOn.OnlyTokenB, // creator fees in the quote token
    txVersion: TxVersion.V0,
    feePayer: owner,
  });
  const txs = transactions.map((t) => Buffer.from(t.serialize()).toString("base64"));
  if (b.simulate) {
    // dry run without signatures, so the launch can be checked before anyone signs
    const sims = [];
    for (const t of transactions) {
      const r = await conn.simulateTransaction(t, { sigVerify: false, replaceRecentBlockhash: true });
      sims.push({ err: r.value.err, units: r.value.unitsConsumed, logs: (r.value.logs || []).slice(-8) });
    }
    return { simulate: sims, mint: mintA.toBase58(), pool: extInfo?.address?.poolId?.toBase58?.(), platform, quote: quoteMint, configId: configId.toBase58(), rule: ruleInfo, used: Object.fromEntries(Object.entries(ruled).map(([k, v]) => [k, String(v)])) };
  }
  return { txs, platform, quote: quoteMint, mint: mintA.toBase58(), pool: extInfo?.address?.poolId?.toBase58?.(), metadataUri: meta.uri };
});

export const config = { path: "/api/launchlab-create" };
