# pump-fun-paper-bot-makefun

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ikbal1309/pump-fun-paper-bot-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ikbal1309/pump-fun-paper-bot-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Breakout Rider — a deterministic paper-trading bot for pump.fun bonding curves, built for make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty. It trades 10 SOL of paper money on a 6-hour replay of pump.fun chain data, ranked by net PnL after fees, slippage and price impact.

## Strategy

Buy only breakouts with a crowd behind them, in small fixed stakes, and get out fast when the story breaks:

- **Entry** — within 6 slots of a launch, only if the creator bought ≤0.5 SOL, has not sold, at most 2 other wallets bought in, little selling yet, real reserves 0.3–25 SOL, and the price has not already run more than +20% off its create price. One fixed stake of 0.08 SOL (capped at 1% of real reserves, minimum 0.005 SOL).
- **Sizing** — one buy per launch, no adds; at most 4 sniper positions at once, sized by the 1%-of-reserve cap.
- **Exits** — partial take-profit at +8% (sell half, guard the rest at breakeven), full take-profit at +20%, stop-loss −12% vs cost, trailing stop −6% from peak (armed at +6%), exit at once if the creator sells, and a 15-slot time limit. Curves that go stale (no trade for 60 slots) are exited too.
- **Guardrail probes** — tiny 0.02 SOL round trips on liquid curves keep the run above the competition's minimum bar (round trips ≥0.01 SOL on ≥20 coins) when real signals are scarce.

Fully deterministic: no clock, no randomness, no network. Two runs on the same data produce the same action log.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout (see `vendor/makefun-bot.ts`, the kit's SDK shim vendored byte for byte). To grade it on the dev window with the kit's local grader:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot .
```

## Layout

- `main.ts` — entrypoint: wires the strategy into the replay shim.
- `strategy.ts` — the whole strategy: signal, sizing, exits, probes.
- `vendor/makefun-bot.ts` — the kit's protocol shim, unchanged.

---

<sub>Entered on [make.fun](https://make.fun/?ref=1g1wfec7&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
