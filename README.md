# Second-Wind Rider — Pump.fun 6H Paper Trading Sprint

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/foraiag/pump-paper-sprint-tidy/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/foraiag/pump-paper-sprint-tidy/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Competition: https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`), ranked by net PnL over a 6-hour pump.fun replay
window with 10 SOL of paper capital. No real funds, keys, wallets, or
network access are used; orders go only to the replay harness.

## Strategy

Two entry sleeves share one mechanical risk engine:

1. **Deep-reserve runup** — the coin has already multiplied ~2.4× from its
   first trade, holds a deep real SOL reserve (toward completion), fresh
   net inflow from several distinct buyers is still arriving, price sits
   near its peak, and the creator has not sold recently. Ride strength
   that has proven it can absorb size instead of sniping noise.
2. **Second push** — after a tight sideways consolidation, a broad-based
   burst (many buyers, no dominant wallet, buys dominating volume) breaks
   the range high. Buy the confirmation, not the first spike.

Entries are staged in tranches with tight 300 bps buy slippage (a rejected
fill is a free option against chasing), adds only into positions already
up ≥20%, capped per coin and in total exposure. Exits: −10% stop, 42%
trailing stop armed after +12%, max-hold and stale-tape stops, and an
immediate exit if the creator sells. If the pace of distinct coins traded
projects below the 20-coin round-trip guardrail, a tiny 0.02 SOL qualifier
probe in a liquid, non-crashing curve keeps the guardrail reachable.

Everything is a pure function of the batch stream — no clock, randomness,
environment, or I/O — so the two graded executions match byte for byte.

## Layout

- `main.ts` — entrypoint (`node main.ts`)
- `strategy.ts` — the strategy
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte
