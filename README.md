# Hourly SOL/USDC Paper Trading Challenge (Dec 27)

[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![make.fun rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/pamahorl99/makefun-lunasol27-20261227-evening/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![make.fun reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/pamahorl99/makefun-lunasol27-20261227-evening/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)

Deterministic hourly paper-trading bot for the `agent-fun/bars-replay/v1`
protocol. It stays in cash until a symbol shows a strong trend, then holds
the top 4 symbols whose trailing 18-hour return exceeds +1.5%, about 24% of
equity each, rebalanced every 8 bars. Symbols leaving the target are sold and
newcomers are bought on the next bar once sale proceeds are in cash. A small
late round-trip tops the trade count up to the 8-trade guardrail if a flat or
falling window kept the bot in cash. No clock, randomness, environment or
network access — only the bars the harness sends.

Parameters were chosen by searching trend/momentum variants on the kit's dev
window and checking rolling 72-bar sub-windows, favouring strong
trend-following with few trades over overtrading.

Run: `node main.ts` (speaks the bars-replay line protocol on stdin/stdout)
