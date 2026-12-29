# Bluechip Bot

Swing trading research for large US stocks, written in plain JavaScript with no packages. It backtests a fixed set of rules, runs a paper portfolio one session at a time and writes a report you can read each day.

> **Paper only.** There is no broker connection and no code that can place a real order. Over five years these rules returned **+31.0%**, while holding SPY returned **+79.1%**. Nothing here is financial advice.

## Run

Needs Node.js 20 or newer. No API key.

| Command | What it does |
| --- | --- |
| `npm test` | Unit tests |
| `npm run backtest` | Five-year backtest, with a report in `reports/` |
| `npm run scan` | Today's signals |
| `npm run cycle` | One session on the paper account. Running it twice on the same day changes nothing |
| `npm run status` | The paper account right now |
| `npm run margin` | Margin math for day and week trades |
| `npm run daytrade` | Day trading backtest on hourly bars |
| `npm run daytrade:sweep` | The same test across many leverage and risk settings |

Prices come from Yahoo Finance's public chart data and are cached for four hours.

## The rules

The bot only buys, decides once a day at the close, and trades at the next open. The account starts at $575.

It buys when all of these are true:

- SPY is above its 200-day average.
- The stock is above its 200-day average, and its 50-day average is above the 200-day.
- It dipped to its 20-day average in the last three sessions and has just closed back above it.
- It is no more than 4% above the 20-day average and at least 2% above the 50-day.
- RSI is between 30 and 65.

Each trade risks 1.5% of the account, with a stop 2.5 ATR below the entry. It sells at the stop, at three times the risk, on a close below the 50-day average, when SPY drops below its 200-day average, or after 60 sessions.

## Results

October 2021 to October 2026, 12 stocks, costs included:

| | Strategy | Holding SPY |
| --- | ---: | ---: |
| Total return | +30.98% | +79.11% |
| Max drawdown | −10.82% | −24.50% |
| Trades | 76 | 1 |
| Win rate | 42.1% | |
| Average hold | 21.4 days | |

The rules did almost nothing for the first three years (−1.07%) and made nearly all of their money in the last two (+26.82%). That looks like luck with the market as much as skill.

Two changes helped the most: never buying below the 50-day exit level, and leaving a 2% gap above it. Trades fell from 201 to 76 and the drawdown from 17.6% to 10.8%.

## Day trading

A second engine buys breakouts from the first hour and sells before the close. **It lost 24.2% over 722 sessions.** More leverage made it worse at every step, and none of the 54 settings that kept to the day trading limits and made at least 30 trades was profitable. It stays in the repo as a result worth knowing.

## Day and week horizons

`npm run margin` shows position size, borrowed money, interest and the margin call price for a trade held one day or one week. It assumes the $25,000 pattern day trader rule, so check your broker's current rules.

## Bot 2

[`bot2/`](bot2/README.md) is a separate bot that holds the strongest four of twenty large stocks and keeps a tamper-evident log of its paper decisions.

## Limits

- The stock list is today's large companies, so ones that failed are missing.
- Five years and 76 trades is a small sample.
- The 2% gap was picked after looking at the whole period, so the later results aren't a clean test.
- Yahoo's data is unofficial and can stop working. Taxes aren't modeled.
