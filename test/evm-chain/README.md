# Local EVM test chain for the Morph EVM keeper

Real Uniswap v3 contracts (from npm) on a local ganache node, plus a v2 pair for a "graduated Four.meme" style coin.

    npm i ganache ethers@6 @uniswap/v3-core @uniswap/v3-periphery @uniswap/v2-core @uniswap/v2-periphery
    node chain.mjs            # starts the node on :8545, deploys WETH9, factory, position manager, router, a test coin + 1% pool
    node fourmeme.mjs         # adds a coin that only trades in a v2 pair
    node ../evm-api.mjs       # serves the site's real /api/evm/pool and /api/evm/build against the local chain on :8791
    node trade.mjs buy 1 3    # swaps through the pool (moves price, pays fees)

Then point a keeper folder at it with `"chain": "local"`, `"localChain": { "id": 31337, "rpc": "http://127.0.0.1:8545", "npm": "<from chain.json>" }`
and `"site": "http://127.0.0.1:8791"`, and run `MORPH_KEEPER_DIR=<folder> node keeper-evm/entry.mjs`.
The test mnemonic and keys are public test values; never use them for real funds.
