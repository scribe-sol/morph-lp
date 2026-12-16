// Prints the CREATE2 deployment the owner would sign for MorphHook on a chain. Sends NOTHING, needs no key.
// Usage: node scripts/deploy-plan.mjs --poolManager 0x... --admin 0x<owner wallet> [--defaultFee 2500] [--cap0 1000000000000000000]
//        [--cap1 <raw units>] [--chainId 8453] [--deployer 0x4e59...]
// Output: { to: deployer, data: salt ++ initCode, value: 0, expectedHookAddress, ... }.
// The deterministic deployer (0x4e59b448...) must exist on the chain; it is present on Base, BNB Chain and most
// EVM chains. After deployment: check code at expectedHookAddress, then initialize pools via
// admin.setAllowedInitializer(ownerWallet, true) during the beta, then
// PoolManager.initialize(key{hooks: hook, fee: 0x800000 (dynamic)}, sqrtPriceX96) from the owner's wallet.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { concat, getAddress, isAddress } from "ethers";
import { CREATE2_DEPLOYER, initCode, initCodeHash, mineSalt, create2Address, hasExactFlags } from "./hookminer.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const art = JSON.parse(fs.readFileSync(path.join(root, "artifacts", "MorphHook.json"), "utf8"));

const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf("--" + k);
  return i >= 0 ? argv[i + 1] : d;
};
const poolManager = opt("poolManager");
if (!poolManager || !isAddress(poolManager)) {
  console.error("--poolManager <address> is required");
  process.exit(1);
}
const admin = opt("admin");
if (!admin || !isAddress(admin)) {
  console.error("--admin <address> is required (beta allow-list admin; can never touch funds)");
  process.exit(1);
}
const cfg = {
  poolManager: getAddress(poolManager),
  admin: getAddress(admin),
  defaultFee: Number(opt("defaultFee", "2500")),
  betaCap0: BigInt(opt("cap0", "1000000000000000000")), // 1 ETH (native side) by default
  betaCap1: BigInt(opt("cap1", (10n ** 27n).toString())), // 1e9 coins of 18 decimals by default
};
const deployer = getAddress(opt("deployer", CREATE2_DEPLOYER));
const codeHash = initCodeHash(art.bytecode, cfg);
const { salt, address, tries } = mineSalt({ deployer, initCodeHash: codeHash });
if (address !== create2Address(deployer, salt, codeHash) || !hasExactFlags(address)) throw new Error("miner self-check failed");

const plan = {
  chainId: opt("chainId", null),
  note: "Unsigned. The owner's wallet sends this; nothing is broadcast by this script.",
  constructor: { ...cfg, betaCap0: cfg.betaCap0.toString(), betaCap1: cfg.betaCap1.toString() },
  initCodeHash: codeHash,
  salt,
  saltTries: tries,
  expectedHookAddress: address,
  tx: { to: deployer, value: "0", data: concat([salt, initCode(art.bytecode, cfg)]) },
};
console.log(JSON.stringify(plan, null, 2));
