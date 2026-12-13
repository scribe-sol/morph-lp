// Local stand-in for morphliquidity.fun's EVM endpoints, pointed at a local test chain (test/evm chain.json).
// Runs the real /api/evm/pool and /api/evm/build code with an extra "local" chain. Test use only.
import http from "node:http";
import { readFileSync } from "node:fs";
import { CHAINS } from "../netlify/lib/evm.mjs";
import pool from "../netlify/functions/evm-pool.mjs";
import build from "../netlify/functions/evm-build.mjs";
const C = JSON.parse(readFileSync(process.argv[2] || "/home/claude/evmtest/chain.json", "utf8"));
CHAINS.local = { id: C.chainId, name: "Local test chain", native: "ETH", explorer: "", rpcs: [C.rpc], dexes: { uniswap: { name: "Uniswap v3 (local)", npm: C.npm, fees: [10000], ...(C.v2Factory ? { v2Factory: C.v2Factory } : {}) } } };
const routes = { "/api/evm/pool": pool, "/api/evm/build": build };
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://127.0.0.1:8791"), h = routes[u.pathname];
  if (!h) { res.writeHead(404); return res.end("{}"); }
  let body = ""; for await (const ch of req) body += ch;
  const r = await h(new Request(u, { method: req.method, headers: { "content-type": "application/json" }, body: req.method === "POST" ? body : undefined }));
  res.writeHead(r.status, { "content-type": "application/json" }); res.end(await r.text());
}).listen(8791, () => console.log("evm api on 8791"));
