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

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const owner = pubkey(b.publicKey, "wallet"), mintA = pubkey(b.mint, "mint");
  const devBuy = Math.max(0, Math.min(50, Number(b.devBuySol) || 0));
  const conn = await connection();

  const meta = await storeMeta(b, mintA.toBase58(), "https://raydium.io/launchpad");

  const raydium = await Raydium.load({ connection: conn, owner, cluster: "mainnet", disableLoadToken: true, disableFeatureCheck: true, blockhashCommitment: "confirmed" });
  const configId = getPdaLaunchpadConfigId(LAUNCHPAD_PROGRAM, pubkey(WSOL, "sol"), 0, 0).publicKey;
  const acct = await conn.getAccountInfo(configId);
  if (!acct) throw new HttpError(502, "LaunchLab SOL config not found");
  const configInfo = LaunchpadConfig.decode(acct.data);

  const { transactions, extInfo } = await raydium.launchpad.createLaunchpad({
    programId: LAUNCHPAD_PROGRAM,
    mintA, decimals: 6, name: meta.name, symbol: meta.symbol, uri: meta.uri,
    migrateType: "cpmm", // graduates into a Raydium CPMM pool, where creator fees exist
    configId, configInfo, mintBDecimals: 9,
    slippage: new BN(100), // 1%
    buyAmount: new BN(Math.round(devBuy * 1e9)),
    createOnly: devBuy <= 0,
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
    return { simulate: sims, mint: mintA.toBase58(), pool: extInfo?.address?.poolId?.toBase58?.() };
  }
  return { txs, mint: mintA.toBase58(), pool: extInfo?.address?.poolId?.toBase58?.(), metadataUri: meta.uri };
});

export const config = { path: "/api/launchlab-create" };
