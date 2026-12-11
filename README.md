# Pump.fun Paper Sprint — launch-lottery bot

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/daviddika/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/daviddika/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the `pumpfun-replay/v2` harness
(10 SOL paper capital, ranked by net PnL over a 6h forward replay). The
grader runs it as `node /bot/main.ts`. Paper money only — no real funds
are traded.

## Strategy

**The edge is being early, not being right.** On the kit's dev window a
coin's whole moonshot can happen inside a single slot — one completer ran
from 0.04 to 85 SOL of real reserves in 16 trades in one slot — so a bot
that fills two slots after it decides can never chase a run that has
already started. The only way to be aboard is to buy at the launch itself,
before the run, and then let winners ride: 35 of 1222 dev coins completed
the curve, with a median 11.3x peak from the 1 SOL reserve mark.

So the bot buys a tiny ticket (about 0.01 SOL, sized down further by the
harness's 1%-of-reserve cap while reserves are small) in nearly every fresh
launch within 10 slots of creation, skipping only launches where the
creator has already sold or bought more than 2.5 SOL. It cuts losers at a
25% stop loss, exits at once if the creator sells, banks half at +50%,
and lets the rest ride a trailing stop with no short holding cap, so a
completer can pay for dozens of small stops. Buys carry a 1500 bps
slippage cap, so a fill is refused when the price has already jumped away
in the two-slot latency instead of buying the top.

Momentum, breakout, dip-buying and persistent-coin variants were all tried
on the dev window first and lost more: buying after a run-up buys the top
of a burst that mean-reverts, and buying dips buys coins that keep
bleeding. The launch lottery lost the least, with by far the smallest
drawdown.

No order is ever split (every extra order pays another 105,000-lamport
tx fee). No clock, no randomness, no network: every decision is a pure
function of the event stream, so two runs produce byte-identical action
logs.

## Dev-window grade (kit's `grade-local`, process driver, 24h frozen window)

| | net PnL | fills | coins | trips | wins | max drawdown |
|---|---|---|---|---|---|---|
| This bot | **−0.122 SOL** | 444 | 211 | 211 | 42 (19.9%) | 1.51% |
| At 2× fees | −0.218 SOL | 444 | 211 | — | — | — |
| Equal-weight baseline | −0.019 SOL | 5 | 5 | 5 | 0 | 0.93% |
| Hold-cash baseline | 0 SOL | 0 | 0 | 0 | 0 | 0% |

Return −1.22%; 90% interval −0.199…−0.043 SOL. Top 3 coins made 15% of
the gains; without them net PnL is −0.15 SOL. Guardrails met: 172 coins
hold a round trip of at least 0.01 SOL (20 required), drawdown 1.51%
(limit 50%). The grader executed the bot twice and the L1 regrade
reproduced the action log byte for byte (fully deterministic). Fees:
0.049 SOL curve + 0.049 SOL tx.

Practice slices of the same data (6h windows, the final phase's length):
−0.049, −0.050, −0.071 and −0.033 SOL — the loss is small and stable
across windows rather than concentrated in one bad stretch.

## Honest caveats

- The dev window is 24h of November data; the final window is an unseen
  6h. This bot is slightly negative on dev, so it only wins a paid place
  if the final window is kinder — e.g. more slow multi-slot runners that
  the trailing stop can ride. Its downside is tightly capped (1.5%
  drawdown on dev), but its upside rides on a handful of coins.
- The edge is fee-sensitive: at 2× fees the dev net PnL falls to
  −0.218 SOL. A single coordinated dump can still cost a full stop loss —
  the stops only fire after a gap-down, they cannot prevent one.
- The bot never sells short, never uses leverage, respects the 5-position,
  1%-of-reserve, and 16-orders-per-batch caps.

## Layout

- `main.ts` — entrypoint: `runBot(createStrategy(DEFAULT_PARAMS))`.
- `strategy.ts` — the whole strategy (launch lottery; deterministic).
- `vendor/makefun-bot.ts` — the kit's SDK shim, byte-identical.
- `LICENSE` — MIT.
