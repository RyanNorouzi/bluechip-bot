# bluechip-bot

A small, risk-managed swing-trading system for blue-chip stocks, sized for a **$575 margin
account**. It backtests a defined ruleset, tracks a paper portfolio session by session, and
writes a checkup report you (or an agent) can review daily.

> **It trades paper only.** There is no broker connection and no code path that can place a
> real order. Read [Results](#results) before you consider funding anything: on 5 years of
> data this strategy returned **+31.0%** while simply holding SPY returned **+79.1%**.

---

## Quick start

Requires Node.js 20+. No dependencies, no API key.

```bash
cd bluechip-bot
npm test              # unit tests (44)
npm run backtest      # 5-year backtest + reports/backtest-<date>.md
npm run scan          # today's signals, no account changes
npm run cycle         # process one session on the paper account + checkup report
npm run status        # print the current paper account
npm run margin        # day vs week margin math (no market data needed)
npm run daytrade      # intraday opening-range backtest on hourly bars
npm run daytrade:sweep  # leverage/risk grid, split into in-sample and out-of-sample
```

Data comes from Yahoo Finance's public chart endpoint (split/dividend adjusted) and is cached
under `data/` for 4 hours. `--refresh` forces a refetch, `--years=10` widens history. If the
network is down the last cache is used and the report says so.

## The strategy

Long only, daily bars, one decision per session at the close, filled at the next open.

**Regime filter** — no new longs while SPY trades below its 200-day average.

**Entry** (all must be true):
1. Price above its 200-day average and the 50-day above the 200-day (uptrend).
2. A low in the last 3 sessions touched the 20-day average within 0.5% (a real pullback).
3. Today closes above the 20-day average, on an up day (reclaim).
4. Price is not more than 4% above the 20-day average (don't chase).
5. RSI(14) between 30 and 65.
6. Yesterday closed at/below the 20-day average (fresh reclaim, not a re-entry mid-run).
7. Price is at least 2% above the 50-day exit level, so a normal wobble cannot stop you out
   on the same level that would trigger the trend exit.
7. Price is at least 2% above the 50-day average — the level whose break triggers the trend
   exit. Entries closer than that were being shaken out by the first normal wobble.

**Position** — risk 1.5% of equity between entry and stop.
`shares = (equity × 1.5%) / (2.5 × ATR14)`, capped by available exposure.

**Exit**, whichever comes first:
- Stop at entry − 2.5 × ATR14 (intraday touch, filled at the stop or the open if gapped).
- Target at entry + 3 × the risk per share.
- Close below the 50-day average → exit next open.
- Regime turns off → exit next open.
- Time stop after 60 sessions.

## Cutting turnover (what changed and what it proved)

Diagnostics on the original rules found the real problem: **median hold was 5 bars**, 77% of
exits were a single close below the 50-day (−$221 across 154 trades), and only trades that
survived past 15 bars made money. Short-lived trades entered an average of **0.15% above the
50-day exit level**, while trades that ran entered **3.25% above** it. The original code could
even enter *below* the level that triggers its own exit — a contradiction.

Two mechanical fixes, not fitted parameters:

1. Never enter below the 50-day exit level.
2. Require at least 2% clearance above it at entry.

| | Before | After |
| --- | ---: | ---: |
| Trades (5 years) | 201 | 76 |
| Trades / year | 40.4 | 15.3 |
| Median hold | 5 bars | 19 bars |
| Win rate | 35.8% | 42.1% |
| Expectancy | 0.14R | 0.41R |
| Total return | +15.21% | +30.27% |
| Max drawdown | −17.58% | −10.82% |
| Sharpe | 0.34 | 0.68 |

Tested and **not** adopted: 200-day trend exit, 3-ATR trailing stop, a 3% buffer, a 10-bar
re-entry cooldown, a 2-close exit confirmation and a 10-bar minimum hold. Each was judged by the
protocol in [tools/experiment.mjs](tools/experiment.mjs) — select in-sample, confirm
out-of-sample once — and none beat the simple version on out-of-sample risk-adjusted results.
The best of them won in-sample by 0.02R only after adding a second tuned knob, which is noise.

## Margin math: day vs week

```bash
npm run margin                              # $575 equity, $100 stock, 2.5% stop, 1.5% risk
npm run margin -- --price=280 --stop=1.2    # tight stop: this is where leverage actually appears
npm run margin -- --hold=19                 # interest over the strategy's real holding period
```

Day and week are not the same margin table:

| | Day (intraday round trip) | Week (held 5 sessions) |
| --- | ---: | ---: |
| Buying power | 2× · $1,150 | 2× · $1,150 |
| Day trades allowed | 3 per rolling 5 sessions | none — positions are overnight |
| Size at 1.5% risk, 2.5% stop | 3.45 sh · $345 | 3.45 sh · $345 |
| Borrowed / maintenance | $0 / $86.25 | $0 / $86.25 |
| Interest if held | $0 | $0 at this size |
| Max position at full power | 11.5 sh · $1,150 | 11.5 sh · $1,150 |
| Margin call at that maximum | $66.67 (−33.3%) | $66.67 (−33.3%) |
| Internal cushion floor (35%) | $81.25 (−18.8%) | $81.25 (−18.8%) |

Four things this makes clear:

- **4× day-trading power needs $25,000.** Below the pattern-day-trader threshold you get 2× and
  3 round trips per rolling 5 sessions. At $575, day and week are both 2×.
- **The risk budget binds before margin does.** 1.5% risk with a 2.5% stop sizes a $345 position
  against $575 of equity — no borrowing at all. Leverage only shows up with tight stops (1.2%
  sizes $719 and borrows $144) or a larger risk budget, which is exactly when a gap hurts.
- **A 2× position is called at −33%,** and the internal 35% cushion floor trips earlier at −18.8%.
  That is how far a full-leverage position can fall before the broker liquidates it — your stop
  has to fire well before that, and a gap through it can still cost more than one trade's risk.
- **Most brokers need $2,000 to open a margin account.** At $575 this is a cash account in
  practice unless your broker says otherwise, so treat 2× as arithmetic, not an entitlement.

Both columns show the regulatory ceiling. The bot itself caps exposure at 1.6× ($920 in total,
$345 borrowed) on purpose, so the backtest never runs at the 2× shown here.

Account arithmetic: 1.5% risk is $8.63 a trade; four concurrent positions is $34.50 (6%); a 3R
winner is about $26; interest at 9% APR on a full $575 debit is ≈ $4.31/month. Dollars are
small — anyone promising more per trade at this size is selling leverage, not edge.

**A week is optimistic for these rules.** Only 11% of backtested trades close within 5 bars;
median hold is 19 and mean 21.4. Trades that exit inside a week average −0.67R while the rest
average +0.54R, so a 5-session horizon understates both the hold and the interest — use
`--hold=19`, which is ≈ $1.00 of interest on a $719 position instead of $0.26.

**Day trading is a separate engine, and it loses money.** `npm run daytrade` trades an intraday
opening-range breakout on hourly bars and is flat before the close — no overnight gap, no margin
interest, and the 3-round-trips-per-5-sessions budget is enforced. See [Day trading](#day-trading).
The `margin` command is arithmetic only and places nothing.

## Day trading

A second engine, deliberately separate from the swing rules: buy an opening-range breakout,
be flat before the bell.

```bash
npm run daytrade                        # 722 sessions of hourly bars, PDT rules enforced
npm run daytrade -- --days=60           # shorter window
npm run daytrade -- --unlimited-day-trades   # what 3/day would look like without PDT (illegal at $575)
npm run daytrade:sweep                  # leverage and risk grid, in-sample vs out-of-sample
```

Rules: the first hourly bar (09:30–10:30 ET) is the opening range; a later bar closing above
its high is a signal filled at the next bar's open; stop at the range low capped to 1 intraday
ATR and floored at 0.15%; target 2R; anything still open is closed at 15:30. Nobody holds
anything overnight, so there is no gap risk and no margin interest.

**Result: −24.17% over 722 sessions** (2023-12 → 2026-10), max drawdown −25.23%, 428 round trips,
44.9% win rate, −0.08R expectancy, profit factor 0.75. The losses are concentrated in stops:

| Exit | Count | Total P&L |
| --- | ---: | ---: |
| Stop | 115 | −$398.39 |
| Target (2R) | 13 | +$86.96 |
| Session close | 300 | +$172.43 |

The 300 close-outs are profitable on average because breakouts that keep drifting are left
alone; the stop-outs cost more than that plus the targets earn. At hourly resolution the stop
(1 ATR) is roughly the width of a normal bar, so it is hit by noise that a real intraday feed
might let a tighter stop survive — this is the honest limit of the data, and it is why the
numbers say "do not run this" rather than "tune it".

### Adjusting margin to maximise profit

`npm run daytrade:sweep` walks buying power from 1x to 4x with everything else fixed, then runs
a 108-cell grid over risk per trade, buying power, target and stop width, splitting the sessions
65/35 into in-sample and out-of-sample.

| Buying power | Return | Max DD | Trades |
| --- | ---: | ---: | ---: |
| 100% (cash) | −24.17% | −25.23% | 428 |
| 150% | −34.19% | −35.20% | 433 |
| 200% (legal max here) | −36.99% | −38.86% | 450 |
| 300% — illegal under PDT | −61.69% | −62.08% | 488 |
| 400% — illegal under PDT | −66.88% | −67.00% | 488 |

Profit falls at every step up in leverage; correlation between buying power and return is
**−0.98** across the whole sample. The reason is mechanical: at these stop distances the *risk
budget is not the binding constraint* — buying power is — so each extra dollar of margin buys more
shares of a negative-expectancy rule. **Of 54 legal configurations with ≥30 trades, not one is
profitable** — in-sample or out-of-sample.

The only margin adjustment the evidence supports is therefore the one now in `config.js`:
`maxExposurePctUnderPdt` sits at **100%**, not the 200% Reg T allows. That takes the loss from
−36.99% to −24.17% — the highest profit available, which is still a loss. Raising it requires a
rule with a positive edge at 1x first.

## Results

Backtest, 2021-10-29 → 2026-10-29, 12 blue chips, costs included:

| Metric | Strategy | Buy & hold SPY |
| --- | ---: | ---: |
| Total return | +30.98% | +79.11% |
| CAGR | 5.57% | — |
| Max drawdown | −10.82% | −24.50% |
| Sharpe (daily) | 0.69 | — |
| Trades | 76 | 1 |
| Win rate | 42.1% | — |
| Expectancy | 0.41R | — |
| Avg hold | 21.4 bars | — |

Split-sample honesty check (same rules, two windows):

| Window | Return | Max drawdown | Sharpe |
| --- | ---: | ---: | ---: |
| 2021-11 → 2024-10 (in-sample) | −1.07% | −10.82% | −0.01 |
| 2024-11 → 2026-10 (out-of-sample) | +26.82% | −5.59% | +1.38 |

**What this actually says:** the rules are roughly flat for the first three years (0.16R
per trade) and strongly positive for the last two (0.64R). Turnover is down 62% and drawdown is
nearly halved, which is real progress — but it still trails buy-and-hold by 48 points over the
full window, and the edge is plainly regime-dependent. Paper trade it; do not fund it on this
evidence.

Costs: 76 round trips at ~$0.20 of slippage on a ~$200 average position is about $15 over five
years, 3% of gross wins. Fees are not the binding constraint at this size — position size is.
Re-check both if you widen the exposure cap.

## Daily routine

```bash
npm run cycle
```

One session, idempotent per date: it processes exits, opens qualifying entries, accrues margin
interest, appends to `state/paper.json` and writes `reports/checkup-<date>.md`. Re-running the
same day changes nothing.

The report contains account and margin state, the regime, open positions with R multiple and
distance to stop, actions taken, next-session orders with sizing, the closest rejected
candidates and why, plus a short human checklist.

To run it automatically after the US close, create a scheduled task (Windows example — this is
the only step that touches your system, so do it yourself when you want it):

```bash
schtasks /Create /SC DAILY /TN "bluechip-bot checkup" /ST 17:15 ^
  /TR "cmd /c cd /d C:\path\to\bluechip-bot && node src\cli.js cycle"
```

## Going live — deliberately not done

The paper cycle is already shaped like a live loop: exits first, then sized entries, then state.
Converting it means adding a broker adapter that maps the same decisions to orders. Do not skip
these steps:

1. Paper trade for at least 3 months (60+ sessions) and compare against buy-and-hold SPY.
2. Only continue if the paper account beats that benchmark with a drawdown you can sit through.
3. Pick a broker with a real paper environment and API (fractional shares matter at this size).
4. Put credentials in environment variables, never in this repo; start with the paper endpoint.
5. Reconcile every fill against your own records — orphaned stops are how small accounts die.
6. Add a kill switch that flattens everything and halts entries.

I will not wire live order placement without your explicit go-ahead and a broker you have
chosen. Automated trading carries real risk of loss; this is not investment advice, and the
backtest above is a warning, not a track record.

## Layout

```
src/config.js      every parameter (universe, risk, strategy, costs)
src/data.js        Yahoo daily bars + disk cache + stale fallback
src/indicators.js  SMA, ATR, RSI
src/strategy.js    entry and exit rules
src/risk.js        position sizing, margin math, slippage, interest
src/margin.js      day/week margin: buying power, call price, cushion floor, interest
src/backtest.js    event-driven backtest with costs
src/intraday.js    Yahoo hourly bars, ET session grouping, completeness filter
src/daytrade.js    intraday opening-range engine + PDT budget + day-trading power
src/portfolio.js   paper account state machine
src/report.js      checkup/backtest/scan/daytrade markdown
src/cli.js         scan | backtest | cycle | status | margin | daytrade
tools/experiment.mjs      variant comparison on split samples
tools/daytrade-sweep.mjs  leverage/risk grid for the day engine
test/              unit tests
bot2/              separate momentum-rotation bot with its own trainer; see bot2/README.md
data/  reports/  state/   generated, gitignored
```

## Limitations

- The swing engine is daily bars only; intraday stops fill at the stop price unless the open gapped past it.
- The day engine is hourly bars only (30-minute data covers just 60 days), so it necessarily
  uses wide stops and cannot test a real scalping strategy. It also has no daily regime filter.
- Survivorship: the universe is today's blue chips, so delisted losers are absent.
- One 5-year window in a mostly rising market; 76 trades is a small sample.
- The 2% entry buffer was chosen after the full window (including the out-of-sample period) had
  been inspected, so the out-of-sample figures are weak confirmation, not a clean holdout.
- Yahoo's endpoint is unofficial and can break or rate-limit. For anything beyond personal
  experimentation, use a paid data provider.
- Taxes and dividends cash flow are not modeled (adjusted prices approximate total return).
