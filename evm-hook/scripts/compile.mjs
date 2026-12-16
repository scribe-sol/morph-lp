// Compiles MorphHook + test contracts + the real Uniswap v4-core PoolManager and test routers with solc-js 0.8.26
// (evmVersion cancun, via-IR). Writes build/<Name>.json for every contract and artifacts/MorphHook.json (export).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { keccak256 } from "ethers";

const require = createRequire(import.meta.url);
const solc = require("solc");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nm = path.join(root, "node_modules");

const entry = [
  "contracts/MorphHook.sol",
  "contracts/test/TestTokens.sol",
  "contracts/test/ReentrantOwner.sol",
  "@uniswap/v4-core/src/PoolManager.sol",
  "@uniswap/v4-core/src/test/PoolSwapTest.sol",
  "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol",
];

function resolve(p) {
  if (p.startsWith("contracts/")) return path.join(root, p);
  if (p.startsWith("@uniswap/") || p.startsWith("solmate/")) return path.join(nm, p.startsWith("solmate/") ? "@uniswap/v4-core/lib/solmate/" + p.slice(8) : p);
  return null;
}
function findImports(p) {
  const f = resolve(p);
  if (f && fs.existsSync(f)) return { contents: fs.readFileSync(f, "utf8") };
  return { error: "not found: " + p };
}

const input = {
  language: "Solidity",
  sources: Object.fromEntries(entry.map((e) => [e, { content: fs.readFileSync(resolve(e), "utf8") }])),
  settings: {
    evmVersion: "cancun",
    viaIR: true,
    optimizer: { enabled: true, runs: 100 },
    metadata: { bytecodeHash: "none", appendCBOR: false }, // reproducible bytecode => stable init code hash
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
  },
};

if (solc.version().indexOf("0.8.26") !== 0) throw new Error("need solc 0.8.26, got " + solc.version());
const t0 = Date.now();
const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
const errors = (out.errors || []).filter((e) => e.severity === "error");
for (const e of out.errors || []) if (e.severity === "error" || process.env.VERBOSE) console.error(e.formattedMessage);
if (errors.length) process.exit(1);

fs.mkdirSync(path.join(root, "build"), { recursive: true });
fs.mkdirSync(path.join(root, "artifacts"), { recursive: true });
const wanted = new Set(["MorphHook", "TestERC20", "NoReturnERC20", "BlockableERC20", "ReentrantOwner", "PoolManager", "PoolSwapTest", "PoolModifyLiquidityTest"]);
for (const [file, cs] of Object.entries(out.contracts)) {
  for (const [name, c] of Object.entries(cs)) {
    if (!wanted.has(name) || !entry.includes(file)) continue;
    const art = { contractName: name, sourceName: file, abi: c.abi, bytecode: "0x" + c.evm.bytecode.object, deployedBytecode: "0x" + c.evm.deployedBytecode.object };
    fs.writeFileSync(path.join(root, "build", name + ".json"), JSON.stringify(art, null, 1));
    if (name === "MorphHook") {
      const size = c.evm.deployedBytecode.object.length / 2;
      fs.writeFileSync(
        path.join(root, "artifacts", "MorphHook.json"),
        JSON.stringify(
          {
            contractName: "MorphHook",
            compiler: { solc: solc.version(), evmVersion: "cancun", viaIR: true, optimizerRuns: input.settings.optimizer.runs, bytecodeHash: "none" },
            constructorArgs: ["address poolManager", "address admin", "uint24 defaultFee", "uint256 betaCap0", "uint256 betaCap1"],
            hookFlags: "0x1080",
            // init code = bytecode ++ abi.encode(constructor args); its hash depends on the args, so use
            // scripts/hookminer.mjs initCodeHash(bytecode, args). bytecodeHash is keccak256(bytecode) without args.
            initCodeHash: null,
            bytecodeHash: keccak256("0x" + c.evm.bytecode.object),
            deployedSize: size,
            abi: c.abi,
            bytecode: "0x" + c.evm.bytecode.object,
          },
          null,
          1,
        ),
      );
      console.log(`MorphHook runtime size ${size} bytes`);
    }
  }
}
console.log(`compiled in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
