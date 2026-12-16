// HookMiner: finds a CREATE2 salt so the hook address's low 14 bits equal EXACTLY the hook's permission flags.
// MorphHook = afterInitialize (1<<12) | beforeSwap (1<<7) = 0x1080.
// Usage (CLI): node scripts/hookminer.mjs <initCodeHash> [deployer] [startSalt]
//   deployer defaults to the deterministic CREATE2 deployer 0x4e59b44847b379578588920ca78fbf26c0b4956c.
// Pure computation: reads nothing, sends nothing.
import { keccak256, getBytes, hexlify, getAddress, AbiCoder, concat, zeroPadValue, toBeHex } from "ethers";
import { pathToFileURL } from "node:url";

export const CREATE2_DEPLOYER = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
export const AFTER_INITIALIZE_FLAG = 1n << 12n;
export const BEFORE_SWAP_FLAG = 1n << 7n;
export const MORPH_HOOK_FLAGS = AFTER_INITIALIZE_FLAG | BEFORE_SWAP_FLAG; // 0x1080
export const ALL_HOOK_MASK = (1n << 14n) - 1n;

/** bytecode ++ abi.encode(poolManager, admin, defaultFee, betaCap0, betaCap1) */
export function initCode(bytecode, { poolManager, admin, defaultFee, betaCap0, betaCap1 }) {
  if (!admin) throw new Error("admin (beta allow-list admin) is required");
  const args = AbiCoder.defaultAbiCoder().encode(["address", "address", "uint24", "uint256", "uint256"], [poolManager, admin, defaultFee, betaCap0, betaCap1]);
  return concat([bytecode, args]);
}
export function initCodeHash(bytecode, cfg) {
  return keccak256(initCode(bytecode, cfg));
}

export function create2Address(deployer, salt, codeHash) {
  const h = keccak256(concat(["0xff", deployer, zeroPadValue(salt, 32), codeHash]));
  return getAddress("0x" + h.slice(26));
}

export function hasExactFlags(address, flags = MORPH_HOOK_FLAGS) {
  return (BigInt(address) & ALL_HOOK_MASK) === flags;
}

/** Returns { salt (bytes32 hex), address }. Expected ~16k tries for 14 bits. */
export function mineSalt({ deployer = CREATE2_DEPLOYER, initCodeHash: codeHash, flags = MORPH_HOOK_FLAGS, start = 0n, maxTries = 5_000_000n }) {
  const buf = new Uint8Array(85);
  buf[0] = 0xff;
  buf.set(getBytes(deployer), 1);
  buf.set(getBytes(codeHash), 53);
  for (let i = 0n; i < maxTries; i++) {
    const salt = start + i;
    buf.set(getBytes(zeroPadValue(toBeHex(salt), 32)), 21);
    const h = keccak256(buf);
    const low = BigInt("0x" + h.slice(-4)) & ALL_HOOK_MASK; // last 2 bytes hold the low 14 bits
    if (low === flags) {
      const saltHex = zeroPadValue(toBeHex(salt), 32);
      return { salt: saltHex, address: getAddress("0x" + h.slice(26)), tries: Number(i + 1n) };
    }
  }
  throw new Error("no salt found");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [codeHash, deployer = CREATE2_DEPLOYER, start = "0"] = process.argv.slice(2);
  if (!codeHash) {
    console.error("usage: node scripts/hookminer.mjs <initCodeHash> [deployer] [startSalt]");
    process.exit(1);
  }
  const r = mineSalt({ deployer, initCodeHash: codeHash, start: BigInt(start) });
  console.log(JSON.stringify({ deployer, initCodeHash: hexlify(codeHash), ...r }, null, 2));
}
