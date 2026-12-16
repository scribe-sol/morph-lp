// Hardhat is used only as an in-process Cancun EVM (EDR). Contracts are compiled by scripts/compile.mjs with
// solc-js (no compiler binary download), so `paths.sources` points at an empty folder.
module.exports = {
  paths: { sources: "./.hh-no-sources", cache: "./.hh-cache", artifacts: "./.hh-artifacts" },
  networks: {
    hardhat: {
      hardfork: "cancun",
      chainId: 31337,
      blockGasLimit: 60_000_000,
      initialBaseFeePerGas: 0,
      accounts: { count: 6, accountsBalance: "1000000000000000000000000" },
    },
  },
};
