<p align="center"><img src="site/logo.png" width="420" alt="Morph"></p>

<h3 align="center">Liquidity that evolves its own shape.</h3>

Morph puts liquidity into a Meteora DLMM pool for any Solana coin, shaped around how that coin actually
trades, and keeps it in shape as the price moves. Instead of picking Spot, Curve or Bid-Ask by hand, it
breeds shapes: it generates candidates, scores them against the coin's trading, keeps the winners and repeats.

Site: [morphliquidity.fun](https://morphliquidity.fun). Docs: [morphliquidity.fun/docs](https://morphliquidity.fun/docs).

## What's live

- **App (`/app`).** Paste a coin or pool. Morph reads the coin (holders, authorities, volume, swings), checks
  whether the fees are likely to cover the costs, evolves a shape in your browser and deploys it from your wallet.
- **Run it here (`/run`).** A hosted keeper, no download. Morph Guardian runs it on Morph's server from a keeper
  wallet made for you at Turnkey. Your Phantom wallet is the root of that wallet, and a Turnkey policy only lets
  Guardian make Morph moves and send funds back to you.
- **Self-run keeper (`/keeper`).** Download a ready-to-run keeper for your coin. It re-morphs your liquidity 24/7
  from your own computer, and your key never leaves it.
- **Guardian on your positions (`/me`).** Watches your positions and pulls the liquidity back to your wallet if
  the coin dumps fast. It can't send funds anywhere else.
- **Swarm.** Inside the keeper, a small group of agents (Scalper, Flank, Backstop) share the pool and evolve;
  Jarvis, the leader, keeps the fittest ones and retires the ones that keep failing. Agents, Jarvis and the
  keeper's memory all score shapes on value against just holding what went in.
- **Genomes (`/genomes`).** Shape genomes from live Swarms, ranked by value against holding and fees per SOL.
  Download one or seed your own Swarm from it.
- **Discover (`/discover`).** Busy Solana coins with a Meteora pool, run through plain-word checks, with a fee
  estimate for 1 SOL.
- **Live and Truth Cards (`/live`).** The Morph pool on-chain: its shape around the price, positions and fees.
  The Truth Card compares the liquidity's value now, plus anything taken out, with simply holding what went in,
  after network fees. Losses show too.
- **Stats (`/stats`, `/metrics`).** Every keeper added up (fees, what price moves took, value against holding),
  with each number linked to Solana, plus the backtest on coins the engine never trained on. Project stats
  (`/api/project-stats`) give each number with its definition, time window and sample size, and keep the
  project's own keepers apart from users'. What users put in and took out is read from chain history by a
  scheduled deposit backfill (`netlify/functions/backfill-deposits.mjs`).
- **Also:** My positions (`/me`), coins on Morph (`/coins`), re-morph replay (`/replay`), Liquidity Bond (`/bond`,
  an immutable lock program on mainnet), launch a coin (`/launch`), referrals (`/refer`).
- **Morph on EVM (`/evm`).** Morph shapes on Uniswap v3 / PancakeSwap v3. The **Morph Hook**, a Uniswap v4 hook
  with a dynamic fee and an evolving shape, is built and tested on local chains but **not deployed**.

You sign everything in your own wallet. Morph never holds your funds or keys, except with Run it here, as
described above.

## How the engine works

1. **Genome to shape.** Each candidate is 15 numbers: three bell-like kernels, a floor, a half-width and a
   rebalance trigger. Spot, Curve and Bid-Ask are single points in this space and seed the first generation.
2. **Fitness.** A bin-level DLMM simulator (`src/core/sim.ts`) runs the shape through the market: fees, swaps
   across bins (where impermanent loss comes from) and rebalance costs. Score is the edge over holding 50/50,
   minus a penalty for how much that edge swings.
3. **Evolution** (`src/core/evolve.ts`). Tournament selection, crossover, shrinking mutation, elitism. Seeded,
   so runs repeat exactly.
4. **No grading its own homework.** Shapes train on one set of markets and are reported on a held-out set
   (with real data: train on the older 70%, test on the newest 30%).
5. **Deploy** (`src/deploy/`). The winning curve is cut into up to 6 Spot positions that stack into the shape.

## Repo layout

```
src/            engine: genome, simulator, evolution, presets, deploy plan, CLI (npm run morph)
site/           website pages (*.html + *.ts, bundled by site/build.ts into site/dist)
site/wallet.ts  wallet connect; site/wallet-core.mjs holds the shared sign/send code
netlify/        serverless functions (netlify/functions) and their shared code (netlify/lib)
keeper-src/     the Solana keeper (Swarm, Jarvis, Armor, re-morph cost gate, Truth Card...)
keeper-evm/     the EVM keeper (Uniswap v3 shapes and the Morph Hook keeper)
guardian-src/   Morph Guardian, the hosted keeper and dump protection
bond/           Liquidity Bond (Anchor program, Rust tests)
evm-hook/       Morph Hook (Solidity, Hardhat tests, compiled artifact)
scripts/        one-off tools (candle fetch, stats posts, devnet checks)
test/           tests for all of the above
```

## Build and test

Node 22 (20+ works).

```bash
npm install       # no lockfile yet; Netlify and CI install the same way
npm test          # the full suite
npm run site      # builds the site, keeper, guardian and functions into site/dist and netlify/dist-functions
npm run morph -- evolve                      # evolve on synthetic markets
npm run morph -- evolve --pool <POOL_ADDR>   # evolve on a real pool's candles
```

GitHub Actions runs `npm test` and `npm run site` on every push and pull request to `main`
(`.github/workflows/test.yml`). The Bond (`bond/`) and the Hook (`evm-hook/`) have their own test suites.

Deploying the site: connect the repo in Netlify (settings come from `netlify.toml`) and set `SOLANA_RPC_URL`
to a paid RPC. Preview locally with `npx netlify dev`.

## Roadmap

The first roadmap (Armor, Instinct, Trust, Species, Migration) is done. **Roadmap 2** is next:
Phase 6 **Arena**, Phase 7 **Proof**, Phase 8 **Atlas**, Phase 9 **Reach**. It's posted on
[@morphliquidity](https://x.com/morphliquidity).

## Security

- The code, the Liquidity Bond program and the Morph Hook are **AI-reviewed and tested, not externally audited**.
- The keeper checks every transaction before signing it (`keeper-src/txguard.mjs`): it only signs Morph's own
  moves and only sends funds back to the owner.
- The Bond is deployed immutable: nobody, including this repo, can change it.
- The engine's simulator is a model, not a replay of Meteora's on-chain math. LPing can lose money,
  and the Truth Card shows it when it does. Only put in what you can afford to lose.
- Never commit key files. Report a security problem privately to the maintainers rather than in a public issue.

MIT
