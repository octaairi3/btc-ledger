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
