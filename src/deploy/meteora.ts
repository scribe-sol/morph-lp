import { createRequire } from "node:module";
import { Connection, Keypair, PublicKey, sendAndConfirmTransaction } from "@solana/web3.js";
import BN from "bn.js";
import { readFileSync } from "node:fs";
import { Shape } from "../core/genome.js";
import { amountsFor, planSegments } from "./plan.js";

// The DLMM SDK's ESM build has a broken directory import; its CommonJS build is fine.
const require = createRequire(import.meta.url);
const dlmmPkg = require("@meteora-ag/dlmm");
const DLMM = dlmmPkg.default ?? dlmmPkg;
const StrategyType: { Spot: number } = dlmmPkg.StrategyType;

/**
 * Deploy an evolved shape to a live Meteora DLMM pool.
 * Dry-run by default: it reads the pool and prints the exact positions it would open.
 * Pass live=true to sign and send (one Spot position per segment).
 */
export interface DeployArgs {
  rpc: string;
  pool: string;
  shape: Shape;
  budgetY: number; // in whole token-Y units (e.g. 2.5 SOL, or 500 USDC)
  keypairPath?: string;
  live?: boolean;
  maxSegments?: number;
  slippagePct?: number;
}

export async function deploy(a: DeployArgs) {
  const conn = new Connection(a.rpc, "confirmed");
  const dlmm = await DLMM.create(conn, new PublicKey(a.pool));
  const active = await dlmm.getActiveBin();
  const price = Number(active.pricePerToken); // token Y per token X
  const decX: number = dlmm.tokenX.mint.decimals;
  const decY: number = dlmm.tokenY.mint.decimals;
  const binStep: number = dlmm.lbPair.binStep;

  const plan = planSegments(a.shape, a.maxSegments ?? 6);
  const legs = amountsFor(plan, a.budgetY, price);

  console.log(`pool ${a.pool}  binStep ${binStep}bps  active bin ${active.binId}  price ${price}`);
  console.log(`shape fidelity with ${legs.length} positions: ${(plan.fidelity * 100).toFixed(1)}%`);
  for (const l of legs) {
    console.log(
      `  bins ${active.binId + l.fromOffset}..${active.binId + l.toOffset}  ` +
        `X ${l.amountX.toFixed(6)}  Y ${l.amountY.toFixed(6)}  (${(l.valueShare * 100).toFixed(1)}% of value)`,
    );
  }
  const totX = legs.reduce((s, l) => s + l.amountX, 0);
  const totY = legs.reduce((s, l) => s + l.amountY, 0);
  console.log(`needs  X ${totX.toFixed(6)}   Y ${totY.toFixed(6)}`);

  if (!a.live) {
    console.log("dry run — nothing sent. Re-run with --live to open these positions.");
    return { plan, legs, sent: [] as string[] };
  }
  if (!a.keypairPath) throw new Error("--keypair is required for --live");
  const user = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(a.keypairPath, "utf8"))));
  const toLamports = (v: number, d: number) => new BN(Math.floor(v * 10 ** d).toString());

  const sent: string[] = [];
  for (const l of legs) {
    const position = Keypair.generate();
    const tx = await dlmm.initializePositionAndAddLiquidityByStrategy({
      positionPubKey: position.publicKey,
      user: user.publicKey,
      totalXAmount: toLamports(l.amountX, decX),
      totalYAmount: toLamports(l.amountY, decY),
      strategy: {
        minBinId: active.binId + l.fromOffset,
        maxBinId: active.binId + l.toOffset,
        strategyType: StrategyType.Spot,
      },
      slippage: a.slippagePct ?? 1,
    });
    const sig = await sendAndConfirmTransaction(conn, tx, [user, position]);
    console.log(`  opened ${position.publicKey.toBase58()}  ${sig}`);
    sent.push(sig);
  }
  return { plan, legs, sent };
}
