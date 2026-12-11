# pump-paper-sprint

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/TonyWanders/pump-paper-sprint/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/TonyWanders/pump-paper-sprint/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A capital-preservation paper trading bot for the make.fun pump.fun replay
(`pumpfun-replay/v2`, protocol `agent-fun/replay/v2`). It manages a paper
portfolio of 10 SOL across live pump.fun tokens and is ranked by net PnL
after every fee; it must finish above holding cash to qualify for a paid
place.

## Strategy

Most pump.fun coins die within minutes, and buying after momentum is
visible mostly buys the top. So the bot buys early and small, filters out
rug-shaped launches, and lets mechanical exits do the work.

- **Early lane:** within 5 slots of a coin's CreateEvent, 0.08 SOL at most,
  only when real reserves already hold at least 0.8 SOL, the creator's own
  buy is at most 2 SOL, at most 4 distinct wallets bought in the opening
  slots, the creator has not sold, and the price has not already run more
  than 60% from creation.
- **Confirmed lane:** a coin 40 to 900 slots old with at least 8 SOL of
  real reserves, recent buy flow at least 3x sell flow from at least 6
  wallets, and a 5% to 70% drift (not a parabolic top), bought at 0.06 SOL.
- **Exits:** hard stop at -7% of cost, half taken at +15%, then a trailing
  stop 10% below the peak. Flat positions close after 60 slots, nothing is
  held past 500 slots, the creator selling exits at once, and a sell-heavy
  flow fade exits a losing position.
- **Capital preservation:** at most 12 open positions, a 0.5 SOL cash
  floor, position size shrinks as losses mount, and no new entries at all
  once mark-to-market PnL is down 0.35 SOL. Beating cash is the bar, so
  the bot would rather sit out than bleed.
- **Guardrail pacing:** tiny 0.02 SOL probe round trips on the most liquid
  untraded coin keep the distinct-coin count on pace (26 over the window)
  if the selective lanes have not traded enough coins.
- **Deterministic:** no clock, no environment, no randomness; every
  decision is a pure function of the hello and batches the harness sends.
  Orders respect the per-mint size cap (`maxBuyLamports`), the batch order
  cap, and free cash after pending orders and tx fees.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts` (Node 22)
- `strategy.ts` — the trading logic
- `vendor/makefun-bot.ts` — the kit's SDK shim, byte for byte
- `.makefun/owner.json` — wallet claim file
- `LICENSE` — MIT (SPDX)

## Run it

```sh
node main.ts
```

It speaks the replay protocol on stdin/stdout: one hello line, then one
batch line in and exactly one reply line out per batch.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
