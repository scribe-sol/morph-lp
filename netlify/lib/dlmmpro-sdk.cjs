// Meteora DLMM Pro SDK (@meteora-ag/dlmm-pro-sdk), loaded through CommonJS like dlmm-sdk.cjs so the bundler picks the
// CJS build and inlines it. Pinned at 0.2.0: the program on chain now (SDK 0.2.0, Dec 18 2026) wants pool_authority in
// add_liquidity*, expand_position, refresh_fees_and_rewards, remove_position (and more); 0.1.4's account order is
// refused on chain (AccountOwnedByWrongProgram on "position").
module.exports = require("@meteora-ag/dlmm-pro-sdk");
