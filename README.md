# pump-sharpe-sprint-20261128

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/ketong112/pump-sharpe-sprint-20261128/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/ketong112/pump-sharpe-sprint-20261128/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

Steady-Flow Scalper: a paper-trading bot for make.fun's "Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins" bounty, $2 in USDC. It trades paper money on a 6-hour pump.fun forward replay; places go by hourly Sharpe ratio, so steady, controlled gains beat one lucky moonshot.

## Strategy

- **Entry:** only curves with proven lifetime demand — at least 20 distinct buyers, 8 SOL net inflow and +40% since creation — whose recent tape still shows broad, real buying (net SOL flowing in, price up 2–50% over a ~4-minute window and sitting near its window high, no single wallet dominating the buys, real SOL reserve between 5 and 300 SOL, creator sold under 0.2 SOL). Fresh launches are skipped (min. age 60 slots) to dodge bundled dumps.
- **Size:** one fixed 0.06 SOL buy per coin, one entry per coin ever — re-entering a coin after an exit loses money. Every trade is roughly the same size, which is what a Sharpe ratio likes.
- **Exits (fast):** take-profit +16% — banking 60% of the position and letting the rest ride the trailing stop — stop-loss −3%, trailing stop (arms at +8%, sells on a 3% fall from peak), max hold ~16 minutes, plus flow exits on a big single sell, net flow turning negative, or the creator dumping after entry.
- **Guardrails:** max 5 open positions, min. 0.01 SOL round trips on at least 20 distinct mints, max drawdown 50%.

## Run it

```sh
node main.ts
```

`main.ts` runs on Node 22 (the grader runs `node /bot/main.ts`), stdlib only. It speaks the `agent-fun/replay/v2` protocol over stdin/stdout via the vendored house shim in `vendor/makefun-bot.ts` — the shim owns the wire; the strategy only decides orders.

## Grade it locally

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

(run from inside the competition kit)

---

<sub>Entered on [make.fun](https://make.fun/?ref=ketong112&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>
