# Bot 2: momentum rotation

This bot ranks twenty large US stocks by recent strength, holds the top four and re-ranks every ten sessions. It shares only the price downloader and indicator math with the main project.

> **Paper only.** On the one year it had never seen, it made **+0.67%** while SPY made **+16.78%**. I found no evidence that it has an edge.

## Run

| Command | What it does |
| --- | --- |
| `npm test` | Unit tests |
| `npm run train` | Searches for good settings and saves them |
| `npm run validate` | Tests settings chosen only from earlier data |
| `npm run backtest` | Runs the current settings |
| `npm run signals` | Today's ranking and the basket it points to |
| `npm run paper` | Adds today's decision to the paper log |
| `npm run checkup` | Says whether the log is current and what needs attention |
| `npm run audit` | Checks how much of the result could be luck |
| `npm run schedule -- install` | Sets up a daily run. `remove` takes it away |

## The rules

- **Score:** a blend of 63, 126 and 315 day returns, skipping the last five sessions.
- **Eligible:** positive score, and price above its own 100-day average.
- **Risk:** 1.5% of the account per trade, a stop at 2.5 ATR, a target at four times the risk, and no borrowing.
- **Safety:** no new trades while SPY is under its 100-day average. A 16% drop from the account's high sells everything.

## Results

| Test | Return | What it means |
| --- | ---: | --- |
| Best settings on the training data | +75.06% | Too optimistic. The settings were picked using the same data |
| Settings picked only from earlier data | +9.02% over 2.5 years | 3 of 5 periods made money. Worst drawdown 17.16% |
| Final year, looked at once | +0.67% | SPY made +16.78% |

The search tried hundreds of settings, so `npm run audit` asks how often luck alone would look this good. The strategy's edge did not survive that check. An idea for sizing positions by correlation didn't either, so it is turned off. Sizing by volatility made results worse in all five versions I tried.

## The paper log

A backtest can be rerun until it looks good. A decision written down before the outcome can't. `npm run paper` saves each session's ranking, holdings and orders.

- Each record is chained to the one before it, so an edited or deleted record is detected.
- The settings are locked when the log starts. Retraining means starting a new log.
- Sessions filled in late are marked, and counted separately.
- `npm run paper -- --verify` replays the log and reports any decision that would differ today.

## Alerts

The daily run can tell you when something needs attention. It uses desktop notifications, and can also post to Slack, Discord, Teams, Google Chat, Telegram, ntfy or email. Copy `.env.example` to `.env`, fill in one, then test it:

```
npm run alert:test
```

A webhook address works like a password, so the bot never prints it or writes it to a log.

## Limits

- The final year has been used, so more tuning can't be checked fairly without new data.
- The stock list is today's large companies, so ones that failed are missing.
- The scheduled run needs you to be signed in to Windows. Missed days are filled in later and marked.
- Yahoo's data is unofficial, and taxes aren't modeled.
