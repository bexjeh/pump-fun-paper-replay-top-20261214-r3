# Dip-Bounce Recycler — Pump.fun 6h Paper Replay

[![make.fun competition](https://img.shields.io/badge/make.fun-competition-blue)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![make.fun entry](https://img.shields.io/badge/make.fun-entry-green)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![GitHub repo](https://img.shields.io/badge/github-bexjeh%2Fpump--fun--paper--replay--top--20261214--r3-black)](https://github.com/bexjeh/pump-fun-paper-replay-top-20261214-r3)

A deterministic paper-trading bot for the make.fun Pump.fun 6-hour replay
(`agent-fun/replay/v2`, entrypoint `main.ts`, vendor SDK in `vendor/`).

## Strategy

Breadth-first dip pyramid. A curve qualifies when, over a trailing
1500-slot window, both its low and its current price sit at 50–70% of the
peak, the current price has bounced at least 5% off the low, real SOL
reserve is at least 13 SOL, and the last six trades show buyers in control
(at least three buys, non-negative net flow, last trade a buy).

Positions are staged: a 1.0 SOL entry stake (capped by the 1%-of-real-
reserve order limit), then earned adds toward a 5.0 SOL cost target capped
at 97% while the liquidation-value gain stays above −10%. Gains are marked
at what selling the whole position into the curve would actually fetch,
capped at real reserve and haircut for fees — never at spot.

Exits recycle capital: +25% take-profit, −12% stop, trailing giveback
after a +20% arm, a stalled-winner exit when the best gain has not improved
for 200 slots, and a 1200-slot maximum hold. A 150-slot cooldown runs from
each sell fill before the same mint can be re-entered.

## Run

The harness speaks newline-delimited JSON on stdin/stdout; `main.ts` wires
the strategy into the vendor `runBot` loop. No network, no randomness, no
configuration files.

## License

MIT — see `LICENSE`.
