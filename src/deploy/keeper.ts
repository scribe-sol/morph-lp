import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { decode, Genes } from "../core/genome.js";
import { planSegments } from "./plan.js";
// shared with the website's /api/rebalance, so both rebalance exactly the same way
// @ts-ignore plain JS module
import { buildRebalance, needsRebalance, positionsOf, summarize } from "../../netlify/lib/rebalance.mjs";

const require = createRequire(import.meta.url);
const dlmmPkg = require("@meteora-ag/dlmm");
const DLMM = dlmmPkg.default ?? dlmmPkg;

/**
 * The Morph keeper: watches your positions and rebalances them whenever price drifts
 * past the shape's trigger. It runs on your machine with your own keypair, so no
 * one else ever holds your keys. Dry-run unless live is set.
 *
 * Strategy comes from the keeper file the website downloads, or from a genome file
 * (morph evolve output) plus --pool.
 */
export interface KeeperArgs {
  rpc: string;
  strategyPath?: string;
  genomePath?: string;
  pool?: string;
  keypairPath: string;
  live: boolean;
  intervalSec: number;
  once: boolean;
  slippagePct?: number;
  maxRebalancesPerDay: number;
}

interface Strategy {
  pool: string;
  legs: { fromOffset: number; toOffset: number; xValueShare: number; yValueShare: number }[];
  trigger: number;
  positions?: string[];
  slippagePct?: number;
}

function loadStrategy(a: KeeperArgs): Strategy {
  if (a.strategyPath) {
    const s = JSON.parse(readFileSync(a.strategyPath, "utf8"));
    if (!s.pool || !Array.isArray(s.legs) || typeof s.trigger !== "number") throw new Error("keeper file is missing pool, legs or trigger");
    return { ...s, pool: a.pool ?? s.pool };
  }
  if (!a.genomePath || !a.pool) throw new Error("keep needs --strategy <keeper file>, or --genome <file> with --pool <addr>");
  const genes: Genes = JSON.parse(readFileSync(a.genomePath, "utf8")).genes;
  const shape = decode(genes);
  return { pool: a.pool, legs: planSegments(shape, 6).segments, trigger: shape.rebalanceTrigger };
}

const stamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);

export async function keep(a: KeeperArgs) {
  const st = loadStrategy(a);
  const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(a.keypairPath, "utf8"))));
  const conn = new Connection(a.rpc, "confirmed");
  const poolKey = new PublicKey(st.pool);
  let tracked = st.positions?.length ? [...st.positions] : undefined;
  const done: number[] = []; // timestamps of rebalances, for the daily cap
  console.log(`${stamp()}  keeper for pool ${st.pool}, wallet ${owner.publicKey.toBase58()}`);
  console.log(`  trigger ${(st.trigger * 100).toFixed(0)}% of half-width · every ${a.intervalSec}s · ${a.live ? "LIVE" : "dry run (add --live to act)"}`);

  for (;;) {
    try {
      const dlmm = await DLMM.create(conn, poolKey);
      const { activeBin, positions } = await positionsOf(dlmm, owner.publicKey, tracked);
      const sum = summarize(positions, activeBin.binId, dlmm.tokenX.mint.decimals, dlmm.tokenY.mint.decimals);
      if (!sum) console.log(`${stamp()}  no ${tracked ? "tracked " : ""}positions in this pool`);
      else {
        const trig = st.trigger * sum.halfWidth;
        const due = needsRebalance(sum, st.trigger);
        console.log(`${stamp()}  active ${activeBin.binId} · centre ${sum.center} · drift ${sum.drift} / trigger ${trig.toFixed(1)} bins · ${due ? "REBALANCE DUE" : "in shape"}`);
        const today = done.filter((t) => Date.now() - t < 86_400_000);
        if (due && today.length >= a.maxRebalancesPerDay) console.log(`  skipping: already rebalanced ${today.length}× in 24h (--max-per-day)`);
        else if (due) {
          const r = await buildRebalance({ conn, dlmm, owner: owner.publicKey, legs: st.legs, only: tracked, slippagePct: a.slippagePct ?? st.slippagePct ?? 1 });
          console.log(`  plan: ${r.kinds.join(" → ")}${r.swap ? `  (swap ${r.swap.direction} ${r.swap.in.toFixed(6)}, min out ${r.swap.minOut.toFixed(6)})` : ""}`);
          for (const o of r.opened) console.log(`    reopen bins ${o.fromBinId}..${o.toBinId}  X ${o.amountX.toFixed(6)}  Y ${o.amountY.toFixed(6)}`);
          if (a.live) {
            let ok = true;
            for (let i = 0; i < r.txs.length; i++) {
              const tx = r.txs[i];
              tx.partialSign(owner);
              try {
                const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
                const c = await conn.confirmTransaction({ signature: sig, blockhash: tx.recentBlockhash!, lastValidBlockHeight: tx.lastValidBlockHeight! }, "confirmed");
                if (c.value.err) throw new Error(JSON.stringify(c.value.err));
                console.log(`    ${r.kinds[i]} ✓ ${sig}`);
              } catch (e: any) { console.log(`    ${r.kinds[i]} ✗ ${e?.message ?? e}`); ok = false; break; }
            }
            done.push(Date.now());
            if (ok) { tracked = r.opened.map((o: any) => o.position); console.log(`  back in shape: ${tracked!.join(", ")}`); }
            else console.log("  stopped at the failed step; anything withdrawn is in your wallet. Will look again next round.");
          }
        }
      }
    } catch (e: any) { console.log(`${stamp()}  error: ${e?.message ?? e}`); }
    if (a.once) return;
    await new Promise((r) => setTimeout(r, a.intervalSec * 1000));
  }
}
