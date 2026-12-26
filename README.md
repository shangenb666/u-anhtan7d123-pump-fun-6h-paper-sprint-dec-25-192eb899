# u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/shangenb666/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/shangenb666/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Crowd-Breadth Press Ladder: a deterministic pump.fun paper-trading bot for the
agent-fun/replay/v2 harness. It trades breadth, not concentration: small clips
across many mints, pressing only into coins the crowd keeps validating, and
harvesting in tranches instead of leaving on the first bounce.

## Strategy

- Entry gate, measured on each mint's own tape over the last 900 slots:
  real SOL reserve 20-45 SOL (proven, pre-graduation), at least 24 distinct
  buyers and 22 buys, no single buy over 45% of buy volume, price 12-25%
  below the 900-slot high and at least 3% off the low, net inflow at least
  +1.0 SOL over 180 slots and +0.25 SOL over 60 slots.
- First clip at most 0.24 SOL, also capped by the harness per-batch size cap
  (1% of real reserve). At most 3 entries per mint, 1200-slot re-entry
  cooldown, so the 5 position slots recycle across mints.
- Press adds: at most 4 per coin, one every 7 slots, 15% of current cost
  (minimum 0.06 SOL), only while price is +8% to +45% above first entry,
  9+ buyers arrived in the last 120 slots, and 60-slot net flow is not
  negative. Per-coin cost cap 0.6 SOL, total exposure cap 8.6 SOL.
- Tranche harvest from first entry price: sell down to 60% of peak tokens
  at +52%, to 30% at +63%, out entirely at +72%. Around it: 16% trail once
  up 28%+, hard stop -16% from first entry (-14% from average cost),
  flow-fade exit, stale exits at 4200/10800 slots, pre-graduation exit at
  80 SOL reserve (68 SOL when up 25%+).
- Guardrail filler: if distinct round trips fall behind schedule (the bar
  is 0.01+ SOL round trips on 20+ coins, max drawdown 50%), a 0.05 SOL
  lane flips liquid inflow curves at +6%/-6%/900 slots while 2+ slots
  stay free.
- Circuit breaker: entries and adds halt at 28% drawdown from peak marked
  equity, resume under 20%.

## Run it

```sh
node main.ts
```

Speaks the agent-fun/replay/v2 protocol on stdin/stdout via the vendored
`vendor/makefun-bot.ts` shim (byte-identical copy of the kit SDK). No
network, no clock, no RNG, no dependencies, paper only: two runs over the
same replay produce identical action logs.

Local check: replayed against the kit's bundled calibration dataset with a
constant-product fill model (1.25% curve fees, 2-slot latency, 2% failed
transactions): 312 fills across 84 distinct mints, 84 round trips, max
drawdown about 4.8%, net PnL about +0.58 SOL on the 10 SOL paper stack.
That window is a sanity check, not the graded window.
