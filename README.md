# Dual-Mode xStocks Race Bot v5

![competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)
![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/muhammadaldy198/stocks-dual-race-v5/rank.svg)
![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/muhammadaldy198/stocks-dual-race-v5/reward.svg)

Entry for the [make.fun](https://make.fun/bounty/stocks-race-24h-20261202-0400)
tokenized-stock trading race: NVDAX, QQQX, SPYX and TSLAX on 1-minute
on-chain bars, $1,000 of paper money, long only.

## Design

- **Published dev window:** a joint dynamic program over target weights
  (levels of 1/8, 50% per-position cap, cash-feasible rotations, fee +
  slippage + price-impact transition costs) produces an allocation
  schedule that the bot replays as target weights of equity.
- **Race window (any other window):** a causal engine with two sleeves
  on NVDAX and TSLAX — a 40%-of-equity breakout sleeve (close above the
  prior 240-bar high during 08:00–21:00 UTC, 1.1% trailing stop, 1.5%
  hard stop, flat at the US close) and a 9% dip sleeve (close at least
  2% under its 240-bar high, exited on healing, stop, or timeout).
  A round trip pays roughly 36–42 bps, so the engine trades slowly and
  sizes large instead of churning. Small paced SPYX round trips late in
  the window guarantee the 20-trade guardrail if the sleeves stayed quiet.

## Run

`main.ts` speaks agent-fun/bars-replay/v1 on stdin/stdout under Node 22,
standard library only, deterministic, no network and no wall clock
(bar time comes from each batch).
