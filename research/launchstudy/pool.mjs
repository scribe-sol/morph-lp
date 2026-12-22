// spread jobs over worker threads (at most half the cores)
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { cpus } from "node:os";
import { load, cells } from "./lib.mjs";
/** jobs: [{rule,cfg,opt}]; which: "old" | "new" | "all". Returns per job, per coin results. */
export async function results(jobs, which) {
  const n = Math.max(1, Math.min(8, Math.floor(cpus().length / 2)));
  const parts = await Promise.all(Array.from({ length: n }, (_, i) => new Promise((ok, no) => { const w = new Worker(new URL(import.meta.url), { workerData: { jobs, which, i, n } }); w.on("message", ok); w.on("error", no); })));
  const total = Math.max(...parts.flat().map((x) => x.ci)) + 1, out = jobs.map(() => Array(total));
  for (const p of parts) for (const x of p) x.res.forEach((r, j) => (out[j][x.ci] = r));
  return out;
}
export function half(which) { const { coins } = load(), m = Math.ceil(coins.length / 2); return which === "old" ? coins.slice(0, m) : which === "new" ? coins.slice(m) : coins; }
if (!isMainThread) { const { jobs, which, i, n } = workerData; parentPort.postMessage(half(which).map((c, ci) => ({ c, ci })).filter((x) => x.ci % n === i).map(({ c, ci }) => ({ ci, res: jobs.map((j) => cells(c, j.rule, j.cfg, j.opt)) }))); }
