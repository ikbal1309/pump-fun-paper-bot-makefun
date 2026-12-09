# pump-fun-paper-bot-makefun

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ikbal1309/pump-fun-paper-bot-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ikbal1309/pump-fun-paper-bot-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Pullback Rebound — a deterministic paper-trading bot for pump.fun bonding curves, built for make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty. It trades 10 SOL of paper money on a 6-hour replay of pump.fun chain data, ranked by net PnL after fees, slippage and price impact.

## Strategy

Wait for a bonding curve to prove real organic liquidity, pull back sharply as early profit-takers exit, and then print a confirmed whale-sized rebound buy with net-positive slot flow:

- **Entry** — track each curve's peak price and real SOL reserve watermark. Enter once per coin when peak real reserves reached ≥12 SOL, current real reserves are 5–76 SOL, price has pulled back 16%–38% from peak within 100 slots, and the current slot prints a single buy ≥1.85 SOL with net-positive slot flow (`buySol > sellSol`) ending on a buy. Buy slippage is capped at 1000 bps (10%) to reject latency chases at zero fee cost.
- **Sizing** — reserve-depth sizing up to 0.15 SOL per entry (bounded by the harness 1%-of-real-reserve cap, minimum 0.02 SOL to eliminate tiny fee-dragged fills and clear the 0.01 SOL round-trip minimum), with at most 5 concurrent positions.
- **Exits** — full take-profit at +45%, stop-loss at −17% vs net cost basis (including tx fees), trailing stop −7% from peak net value (armed at +12%), immediate exit if the creator sells while the position is held, 100-slot max hold time, and 40-slot stale-curve exit.
- **Guardrail pacing** — if qualifying round trips lag behind a 24-coin / 6-hour pace, the bot temporarily enables relaxed pullback criteria (≥60% of peak threshold, ≥50% of bounce-buy size) at a small 0.025 SOL stake so quiet windows still clear the 20-coin minimum bar without blind random probes.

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
