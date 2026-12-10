# Pump.fun 6h Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Kopler12/kopler-pumpfun-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Kopler12/kopler-pumpfun-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for make.fun's **Pump.fun 6h Paper Sprint:
Free Entry Trading Bot Arena** — trade 10 SOL of paper money on a live
6-hour Pump.fun bonding-curve replay, ranked by net PnL. Paper money only;
no real funds are traded.

## Strategy: fresh momentum with tight exits

The bot watches every bonding curve's trade tape and only buys genuine,
accelerating buy pressure — never every new coin:

- **Entry.** A curve becomes a buy only on a strict signal: old enough to
  have shaken out bundled launches (200+ slots since its `CreateEvent`) and
  its recent tape shows at least 8 SOL of net inflow over a 60-slot window
  from at least 12 distinct buyers, price up 8–40% and sitting within 5% of
  its window high, with the newer half of the window bringing at least 1.5x
  the older half's net inflow. Real SOL reserves at entry must sit between
  10 and 40 SOL. Selectivity is the whole edge: loose momentum buys on this
  market are exit liquidity, so most curves are skipped.
- **Sizing.** First buy is small (0.1 SOL). The position is pyramided into
  strength only — each add-on (0.2 SOL, up to 0.5 SOL per coin) needs the
  price above the last buy's price, the position in profit, and net SOL still
  flowing in. False starts cost little; real runners get size.
- **Exits.** A position is sold whole on the first of: a 5% stop loss
  against cost, a 12% take-profit, a 10% trailing stop from its best close
  value (armed once it is up 3%), fading net flow, one very large single
  sell (a whale exit), or a 500-slot time limit — unless it is already up
  20%+, in which case the time limit lets it ride. Curves that complete are
  closed by the replay.
- **Risk.** At most 5 momentum positions open at once, total exposure capped
  at 5 SOL, every buy capped at 1% of the curve's real SOL reserve (the
  harness cap). Sells go out with wide slippage so an exit is never refused
  for the price moving in the 2-slot latency.
- **Guardrail pacing.** To stay above the minimum bar (a round trip of at
  least 0.01 SOL on at least 20 coins), the bot opens tiny 0.01 SOL probe
  round trips on liquid curves whenever its own fills or coins lag the pace
  over the 6-hour window.

## How it works

`main.ts` speaks the `agent-fun/replay/v2` protocol over stdin/stdout: the
harness sends `hello`, then one `batch` per slot (events, marks, fills,
account), and the bot replies with one `reply` per batch echoing its `seq`.
The wire shim is the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte
in `vendor/`; the strategy in `main.ts` keeps a rolling tape per curve,
tracks positions, pending orders and fills, and decides buys and sells from
the latest reserves. It is fully deterministic — no clock, no environment,
no randomness — so the two grading executions produce byte-identical action
logs.

## Run it

```sh
node main.ts   # Node 22+; the grader runs exactly this
```

Grade locally with the competition kit (needs Docker for the sandboxed
driver, or `--driver process` to run unisolated on your machine):

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Files

- `main.ts` — the bot (strategy + entrypoint)
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, vendored unchanged
- `LICENSE` — MIT

## License

MIT — see [LICENSE](LICENSE).
