# Strategy

Slow trend-following on BTC-quoted 15-minute candles, built for a score of
`final BTC x (1 - worst drawdown)`: the drawdown term makes downside
protection worth more than extra upside, so every parameter below was chosen
for robustness across regimes rather than for the best practice-window score.

## Rules

- Per asset (ETH, SOL, RAY vs BTC): EMA(8) and EMA(64) on closes.
- **Enter** long with 25% of total holdings when EMA8 > EMA64 x 1.004, after a
  64-step warmup, only while total exposure is under 70% of equity and the
  equity drawdown from its running peak is under 3%.
- **Exit** the whole position when EMA8 < EMA64 x 0.996 and the position is at
  least 8 steps old (the minimum hold stops fee churn in sideways chop), or
  immediately when equity drawdown reaches 5%.
- **One-trade fallback:** if nothing has filled by step 200, buy 20% and
  sell it again after 2 steps unless the trend is up — the rules require at
  least one filled trade to take a prize. The fallback counts as done only
  once its buy fills, so a buy rejected over a candle gap is retried on the
  next line; its 2-step exit applies only to that position, never to a
  later trend position.

## Why these parameters

A sweep of 63 configurations (EMA pairs x bands x sizes) was scored on the
practice window, its two halves, its four quarters, and a time-reversed copy
of the window as a downtrend proxy. Fast configurations win the rising
practice window but bleed in the reversed one; the chosen configuration
(8/64, 25%, band 0.004, drawdown guard 3%/5%) was the most robust in a
follow-up regime sweep (practice halves, reversed and trend-flipped
proxies, 18 joint block-bootstrap regimes): practice score 1.017,
reversed 0.972, trend-flipped 0.944, synthetic-regime mean 0.895 vs
0.883 for the earlier 8/48 guard-4%/7% set, 9 trades, max practice
drawdown 1.78%. It beat the earlier set on every window except the
second practice half, where it tied. Perturbing
the EMA lengths by +/-50% keeps the worst window at or above 0.981, so the
parameters are not knife-edge. The drawdown guard never binds on the practice
window (max drawdown ~2%); it is pure tail insurance for the unseen final
window and costs nothing when it does not fire.

## Bookkeeping

The bot mirrors the replay's integer ledger exactly (pBTC and 10^-12 units,
BigInt arithmetic): orders fill at the next candle's open only when the next
line closes exactly one step later, buy spend is `floor(E * pct / 100)`, and
the 0.3% fee is taken from the spend on buys and from the proceeds on sells.
It is deterministic — no clock, no randomness, no network — so two runs over
the same candles produce identical decisions.

## v3 (2026-12-09): trend-gated mean reversion

The optional causal-family test from the 7 Dec hold decision: short-horizon
mean reversion on the BTC-quoted ratio, gated by the standing EMA8/EMA64
uptrend (buy a >=0.6% dip below EMA16 only while EMA8 > EMA64*1.004; exit
when the close reverts to EMA16 or the trend turns down; 35% sizing, 4-step
minimum hold, same 70% exposure cap and 3%/5% drawdown guard). Same
8-window protocol (full, halves, quarters, time-reversed) plus trend-flip
and 18 joint block-bootstrap regimes, same engine that reproduces the
standing bot's practice score exactly:

| bot | full | reversed | flip | min-half | synth mean / p10 |
|---|---|---|---|---|---|
| standing f8/s64 trend | 1.0173 | 0.9715 | 0.9440 | 0.9806 | 0.895 / 0.864 |
| v3 trend-gated MR | 1.0148 | 0.9946 | 0.9916 | 0.9989 | 0.974 / 0.927 |

v3 passes the hold decision's resubmit gates (reversed >= 0.985, min-half
>= 0.981, practice full >= 1.013) and beats the standing bot on every
worst-window measure; a 27-variant perturbation sweep around it keeps
reversed >= 0.992 and min-half >= 0.984 throughout. Pure (ungated) mean
reversion failed the gates (full <= 0.997). Practice full is not the
objective — the dev leaderboard's top is hindsight-fitted to this window —
the final window is future streaming candles, where the worst-window
profile is what transfers.
