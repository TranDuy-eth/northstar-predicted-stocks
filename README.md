# predicted-stocks-race-01 — Risk-Parity Multi-Horizon Trend Bot

[![make.fun · predicted-stocks-race-01](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/TranDuy-eth/northstar-predicted-stocks/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/TranDuy-eth/northstar-predicted-stocks/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)

Zero-dependency **Node 22** US equities trading bot targeting annualized **MPPM($\gamma=10$)** (`252` trading days/year) and low `max_drawdown` on `predicted.gg`.

## Strategy Architecture (`node/bot.mjs`)

- **Signal:** Multi-horizon risk-adjusted trend ensemble (`10d` 30% + `20d` 40% + `40d` 30%, normalized by 20-day realized volatility), filtered by strict uptrend (`price > SMA(20)`).
- **Universe:** 18 liquid, tradable US ETFs & mega-cap leaders (`SPY`, `QQQ`, `IWM`, `AAPL`, `MSFT`, `META`, `AMZN`, `GOOGL`, `NVDA`, `AMD`, `GLD`, `TLT`, `XLF`, `XLE`, `XLK`, `XLV`, `XLP`, `XLU`).
- **Portfolio Construction:** Top-5 ranked instruments sized via inverse-volatility risk parity (`targetDayVol = 0.60%`, `maxPos = 18%`, `grossCap = 85%`), holding USD cash when trends weaken (avoiding `SGOV`/`BIL` unadjusted ex-dividend mark drops and round-trip spread drag over short races).
- **Risk Controls & Execution:**
  - Queries `GET /v1/clock` every tick; places `market`/`day` orders during regular NYSE hours (`14:30–21:00 UTC`), skipping illiquid extended hours unless `ALLOW_EXTENDED_HOURS=1` (in which case passive whole-share `limit`/`day` orders with `extended_hours: true` and `<= 6 bps` bar-range guard are used).
  - Dynamically splits new entries into 3+ TWAP tranches (with a `19:30–20:55 UTC` `SPY`/`QQQ` micro-fill safeguard if still short) until live `window_fills >= 11` to reliably clear the `>= 10` fill hard gate across the single regular NYSE session.
  - Enforces `4%` rebalance deadband, `-1.2%` daily catastrophe circuit breaker, and `+0.80%` profit ratchet (halving new add exposure).
  - Recovers monotonic `mf1.<commit8>.<n>` sequence numbers from `GET /v1/orders?limit=500&after=<after>` (ascending cursor) and retries `503 signing_unavailable` idempotently.
  - Uses Yahoo Finance `v8/finance/chart` (`query1` with `query2` fallback, `includePrePost=true`) to avoid frozen `regularMarketPrice` during pre/after-hours.

## Backtest Summary (`backtest/results.tsv`)

Evaluated across **500 NYSE days** (`2024-12-23 -> 2026-12-21`, strict causal next-open execution), **128 NYSE days** (`60m/6mo`), and **20 NYSE days** (`15m/1mo`):

| Strategy | 2y MPPM(10) @1.5bp | 2y MPPM(10) @3.0bp | 2y MPPM(10) @6.0bp | 2y AnnRet | 2y Sharpe | 2y MaxDD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `SPY` Buy-and-Hold | `-0.079` | `-0.079` | `-0.079` | `+11.1%` | `0.64` | `19.0%` |
| `cand1_orb_vwap_proxy` | `-0.170` | `-0.191` | `-` | `-7.8%` | `-0.76` | `21.3%` |
| `cand2_rs_carry_sgov` | `+0.025` | `+0.014` | `-` | `+10.0%` | `1.27` | `5.7%` |
| **`iter06_rp_core_top5_h10_20_40`** | **`+0.057`** | **`+0.049`** | **`+0.032`** | **`+16.9%`** | **`1.46`** | **`10.0%`** |

- Cold-start 2-day rolling windows (`477`): `medMPPM = +0.053`, `meanMPPM = +0.003`, `pos = 52.4%`.
- `±15%` parameter plateau stability: **`13/13` variants strictly `MPPM(gamma=10) > 0`** at both `1.5 bp` and `3.0 bp`.

## Files

- `main.ts` — Deterministic offline sandbox entrypoint copying `./PREDICTED.json` -> `/output/PREDICTED.json`.
- `node/bind.mjs` — Bind-by-receipt helper placing the 24/7 resting `BTC-USD` `$1` limit buy and writing `PREDICTED.json`.
- `node/bot.mjs` — Live US equities bot (`asset_class: "stock"` only).
- `node/package.json` — Package scripts (`bind`, `bot`, `dry-run`, `backtest`).
- `backtest/sim-mppm.mjs` — Reproducible multi-horizon MPPM($\gamma=10$) backtester.
- `backtest/results.tsv` — Full experiment log across 3 candidates + 11 `autoresearch` iterations.
- `LICENSE` — MIT License.

## Usage

```bash
# 1. Bind agent (writes ../PREDICTED.json)
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... node bind.mjs

# 2. Dry-run verification (zero orders placed)
DRY_RUN=1 ONCE=1 RACE_COMMIT8=00000000 node bot.mjs

# 3. Run live bot during NYSE sessions (never commit keys)
CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs
```
