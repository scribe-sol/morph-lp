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
export const STONK_QUOTES = {
  SOL: WSOL,
  SPYx: "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W",
};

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

  const { transactions, extInfo } = await raydium.launchpad.createLaunchpad({
    programId: LAUNCHPAD_PROGRAM,
    mintA, decimals: 6, name: meta.name, symbol: meta.symbol, uri: meta.uri,
    migrateType: "cpmm", // graduates into a Raydium CPMM pool, where creator fees exist
    configId, configInfo, mintBDecimals: quoteDecimals,
    slippage: new BN(100), // 1%
    // a first buy is only offered in SOL; coins quoted in a stock token launch without one
    buyAmount: new BN(quoteMint === WSOL ? Math.round(devBuy * 1e9) : 0),
    createOnly: devBuy <= 0 || quoteMint !== WSOL,
    ...(PLATFORMS[platform] ? { platformId: pubkey(PLATFORMS[platform], "platform") } : {}),
    creatorFeeOn: CpmmCreatorFeeOn.OnlyTokenB, // creator fees paid in SOL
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
    return { simulate: sims, mint: mintA.toBase58(), pool: extInfo?.address?.poolId?.toBase58?.(), platform, quote: quoteMint, configId: configId.toBase58() };
  }
  return { txs, platform, quote: quoteMint, mint: mintA.toBase58(), pool: extInfo?.address?.poolId?.toBase58?.(), metadataUri: meta.uri };
});

export const config = { path: "/api/launchlab-create" };
