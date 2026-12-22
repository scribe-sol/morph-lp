# When to put SOL into a DLMM pool after a pump.fun graduation

**Answer: don't, by default.** On the older half every wait, width, fee, Launch Armor and start condition tried averaged a loss against simply holding SOL; so did every setting checked on the held-out half. Waiting avoids most of the damage, mainly because the coin is already dead by then.

## Data
- Every graduation goes through pump.fun's public migration account. I listed its 28,155 successful transactions from about 3 to 24 days old and drew them in a seeded random order, so popularity and survival play no part.
- Of the first 895 drawn, 201 were full-size graduations into a SOL pool (30+ SOL at opening). Left out, all by facts known at graduation: 259 seeded with under 30 SOL (226 of them under 2 SOL), 70 paired with another coin, 365 not a migration or not readable.
- Candles (GeckoTerminal, 5 minutes, priced in SOL, 72 h) came for the first 96 in that order before the 25-minute download limit; 1 had none. **95 coins, Nov 29 to Dec 19, 2026.** Short of the 100 aimed for. 11 also have 1-minute candles.

## What price does after graduation
| Minutes after | Median price vs pool opening | Down over 50% | Median fall still to come (24 h) | Median volume, next hour |
|---|---|---|---|---|
| 0 | +27% (snipers' first trades) | 0% | -95% | 320 SOL |
| 5 | +34% | 28% | -92% | 200 SOL |
| 15 | -79% | 58% | -37% | 7 SOL |
| 30 | -92% | 65% | -9% | 0.2 SOL |
| 60 | -93% | 74% | -3% | 0.2 SOL |
| 360 | -93% | 83% | -1% | 0 SOL |

The typical coin crashes between minutes 5 and 30 and settles about 93% down within the hour, with almost no trading left.

## Method
- 5 SOL, SOL only, in its own new pool (bin step 100, we are the only LP), at the last price known at the start. Default Swarm bands 16/32/32, split 40/35/25. Re-deposit rules close to the keeper's (60% trigger, 8 a day plus 6 rescues, fee payback, no swaps). Costs: network fees, 0.0715 SOL per new bin array, 10% protocol share.
- Volume: **low** = only arbitrage, which trades our bins whenever PumpSwap's price is more than the fee away. **High** = also half of all PumpSwap volume is open to routing, split by depth; higher-fee pools keep less of it (1%: all, 2%: 35%, 3%: 15%, 5%: 3%; my assumption).
- Result = deposit value vs holding SOL, averaged over 24 h from start and until 72 h after graduation, low and high volume. A coin the rule never starts on counts as 0%.
- Start rules were picked on the older 48 coins by that score, among rules starting on at least 10% of coins; then width x fee x Launch Armor for the best rule. The newer 47 were judged once.

## Results on the 47 held-out coins (Dec 12 to 19)
| Setting | Started | Average, all coins (90% range) | Average when started | Median when started | Ahead of holding | Worst 10% |
|---|---|---|---|---|---|---|
| Never deposit | 0 | 0% | | | | |
| At once, defaults (1% fee, Armor 1.5x 6 h) | 47 | -81.5% (-86 to -76) | -81.5% | -90% | 4% | -95% |
| At once, 5% fee, Armor off | 47 | -71.3% (-80 to -61) | -71.3% | -85% | 6% | -92% |
| Wait 60 min, defaults | 47 | -23.2% (-31 to -16) | -23.2% | -4% | 4% | -93% |
| Wait 360 min, defaults | 47 | -17.7% (-25 to -12) | -17.7% | -4% | 0% | -89% |
| **Picked rule**: wait 360, 60-min swing under 15%, not over 30% below opening, 5% fee | 4 | -7.8% (-14 to -2) | **-92%** | -92% | 0% | -92% |

- SOL holders lose nothing, so these are also the shares of the deposit lost. Lost over half: at once 91% of coins; picked rule 4 of 4.
- On the older half: at once -78.2%, picked rule -4.0% over all coins, -32% on the 6 it started on.
- The -4% medians for waiting are just the cost of opening a pool on a dead coin.
- **Calm is a trap.** 8 of the 10 coins the rule started on stood at 200x to 6,000x their opening price with hardly any swing; 6 of those 8 then lost about 99% or more, usually in a single candle. That looks like supply held by few wallets.
- Width and Launch Armor: differences are noise. Fee: 5% beat 1% by about 5 points when starting at once on the older half; still a large loss.
- 2 or 20 SOL, no candle wicks, and all of PumpSwap's volume open to routing changed no conclusion. 1-minute and 5-minute candles agreed within 2 points (11 coins).

## Recommendation
Keep automatic starts off. The product follows this: a keeper made before graduation waits until its owner presses Start. The picked settings above (wait 6 hours, 30%, 15%) are not used anywhere; their value was that they almost never started, not that they started well. A longer wait clearly beats starting at once. The exact minutes and thresholds are not reliable: only 10 of 95 coins ever qualified.

## Limits
- Three weeks, one market mood, 95 coins. Averages describe the typical graduate, most of which look like dumps; a coin with a committed team may differ, but nothing tested here tells them apart beforehand.
- Volume reaching an own pool is modelled, not observed. A crash through the whole range costs far more than any fee income modelled.
- Not modelled: the hourly Swarm evolution, extra widening after many re-morphs, pump policy, other LPs, pool creation cost. Coins held at the end are valued at market price (selling them would be up to about 1 point worse on average).
- Before choosing, I saw the price table for the first 19 coins and a start-at-once check on 11 coins, which could include newer ones. The list of rules came from the brief and was not changed after that.

## Redo
`python -I 1_download.py 25` (cached, resumes), `node sim.mjs` (self-test), `node 2_price.mjs`, `node 3_choose.mjs`, `node 4_judge.mjs '<picked>'` (the exact argument is in redo.txt), `node 5_check1m.mjs`, `node 6_started.mjs`, `node 7_write.mjs`. Raw outputs: choose-out.txt, judge-out.txt, price-out.txt.
