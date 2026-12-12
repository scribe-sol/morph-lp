<p align="center"><img src="site/logo.png" width="420" alt="Morph"></p>

<h3 align="center">Liquidity that evolves its own shape.</h3>

Morph doesn't pick from Meteora's preset strategies. It **breeds** liquidity
distributions: it generates candidate shapes, scores them against market activity,
mutates the winners and repeats. The champion gets deployed to a Meteora DLMM pool.

Meteora already supports custom liquidity shapes. What Morph adds is *finding* them
automatically through evolutionary optimization, instead of a human choosing Spot, Curve or Bid-Ask.

## How it works

**1. Genome → shape.** Each individual is 15 numbers that decode into a liquidity curve over bins:

```
w(x) = floor + Σ_k a_k · exp( −|(x − μ_k) / σ_k|^p_k )        x = bin offset / R
```

That's three generalized-Gaussian kernels (spiky when p<2, a bell at p=2, a flat-top block when p≫2), plus
a baseline floor, a half-width R (5–69 bins), and a rebalance trigger. Spot, Curve and Bid-Ask are
single points in this space, so they seed generation 0 and act as the baseline.

**2. Fitness = a bin-level DLMM simulator** (`src/core/sim.ts`):
- constant-sum bins: X sits above the active bin, Y below, and crossing a bin swaps at that bin's price (that's where impermanent loss comes from)
- fees: each step's volume is filled by the liquidity it crosses, so the position earns its share of that liquidity (other LPs are the pool's real per-bin depth when one is loaded, or a modelled bell otherwise)
- base fee plus a volatility fee
- rebalances when drift passes the trigger, paying swap fee, slippage and tx cost

Score = average edge over a 50/50 HODL − `risk` × standard deviation of that edge across many markets.

**3. Evolution** (`src/core/evolve.ts`): tournament selection, BLX-α crossover, mutation that
shrinks over the run, elitism, and random immigrants to keep diversity. Runs are seeded, so they're reproducible.

**4. No grading its own homework.** Shapes train on one set of markets and get reported on a
**held-out** set. Synthetic markets come in mirrored pairs (every path plus its price-inverted twin),
so a shape can't win by luckily betting on direction. It has to beat IL with fees. With real data
it trains on the older 70% of history and tests on the newest 30%.

**5. Deploy** (`src/deploy/`): the champion is cut into ≤6 contiguous segments (chosen by dynamic
programming to minimize error). Each segment becomes one Meteora **Spot** position, and stacked together
they trace the evolved curve. Fidelity is usually 94–99%.

## Quick start

```bash
npm install
npm test                                   # 8 invariant tests (IL, lossless round-trip, fees, plan…)
npm run morph -- baseline                  # score Meteora presets
npm run morph -- evolve                    # evolve on synthetic regimes → runs/best.json
npm run morph -- evolve --pool <POOL_ADDR> # evolve on real candles from GeckoTerminal
npm run morph -- plan                      # see the Meteora positions it would open
npm run morph -- deploy --pool <DLMM_POOL> --budget 2 --rpc <RPC_URL>          # dry run
npm run morph -- deploy --pool <DLMM_POOL> --budget 2 --rpc <RPC_URL> \
                        --keypair ~/.config/solana/id.json --live              # sends txs
npm run morph -- keep --strategy morph-keeper.json --keypair keeper.json \
                      --rpc <RPC_URL> [--live]                               # auto-rebalance keeper
npm run site                               # builds the website into site/dist
```

Flags: `--gens --pop --paths --seed --risk --bin-step (bps) --fee (%) --share (your share of pool TVL)`.

## Results (synthetic markets, 60 held-out paths)

| run | Morph evolved | best preset (picked with hindsight) |
|---|---|---|
| risk 0.5, seed 11 | score **−0.78%**, edge −0.05%, σ 1.46%, worst −3.32% | bidAsk ±69: score −2.03%, edge +0.20%, σ 4.46%, worst −7.74% |
| risk 0 (max edge) | edge **+0.75%**, σ 6.41%, worst −12.24% | bidAsk ±69: edge +0.59%, σ 6.79%, worst −13.72% |

Read this honestly. In clean synthetic markets the presets' best width is already close to optimal on raw
edge, so Morph lands close to it while choosing **blind**, whereas the preset row is the best of 15 chosen after
seeing the test data. Where Morph pulls ahead is risk-adjusted: the same edge (both within a quarter point of holding), a third
of the volatility, and less than half the worst case. Real pools, with their skew, volume bursts and lopsided LP depth, are where shape search should matter more.
That's the next thing to measure, with `--pool`.

## Website (site/ + netlify/)

A full site for Netlify: a landing page (`/`), the app (`/app`) and docs (`/docs`).

- **App:** paste any Meteora DLMM pool and it pulls live parameters from Meteora plus about a week of 5-minute candles from GeckoTerminal. Evolution runs in a Web Worker in the browser, and the leaderboard compares the champion with the presets. Connect Phantom, Solflare or Backpack, review the positions, and sign.
- **Server functions** (`netlify/functions`): `/api/pool` reads the pool, `/api/build` builds one Spot-position tx per segment (pre-signed only by the new position's key), and `/api/send` relays wallet-signed txs. The server never holds user funds or keys.
- **Rebalancing:** `/api/positions` reads a wallet's positions and their drift, and `/api/rebalance` builds withdraw → swap → reopen for the wallet to sign. The app's "Keep it in shape" panel runs it on demand, or automatically while the page is open.
- **Keeper:** `morph keep` runs the same rebalance logic (`netlify/lib/rebalance.mjs`) unattended, signing with your own keypair.
- `/api/gt/*` is a fallback proxy for GeckoTerminal (the app calls it directly first) so the browser doesn't hit CORS issues.

Deploy: connect the repo in Netlify (the build settings come from `netlify.toml`). Set the env var
`SOLANA_RPC_URL` to a paid RPC (Helius, Triton…), because the public endpoint rate-limits hard. To preview locally: `npx netlify dev`.

## Layout

```
src/core/      genome, market generator, DLMM simulator, evolution loop, presets
src/data/      GeckoTerminal candle fetcher + CSV loader
src/deploy/    shape → Meteora positions (plan.ts), live execution (meteora.ts), keeper (keeper.ts)
src/cli.ts     morph command
site/          website: landing, app, docs, worker (npm run site → site/dist)
netlify/       serverless functions: pool info, tx builder, tx relay
test/          invariants
```

## Status / caveats

- Prototype. The simulator is a model, not a replay of Meteora's on-chain math, and fees are approximated per bin.
- `deploy --live` builds and sends one `initializePositionAndAddLiquidityByStrategy` (Spot) tx per segment with
  `@meteora-ag/dlmm` 1.9.x. It hasn't been run against mainnet yet, so try a tiny budget first.
- Not financial advice. LPing can lose money.

## Roadmap

- continuous mode: re-evolve on fresh candles and swap in a new shape when the champion changes by enough
- a shape library per token / market regime

MIT
