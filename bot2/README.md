# Bot 2 — momentum rotation

A second, separate trading bot. Bot 1 (`../src`) trades **one name at a time**: it waits for a
pullback to the 20-day average inside an uptrend and buys the reclaim. Bot 2 asks a different
question — *which four of twenty large caps have the strongest momentum right now* — and rotates
a basket, so it is always comparing names against each other instead of judging them one by one.

It has its own config, engine, parameter space, trainer, state file and reports. It shares only
the market-data fetcher and the indicator maths from the parent project.

> **Paper only.** No broker connection, no order path. Read [Results](#results) before believing
> anything: the number that matters is the rolling-origin one, and it is a lot smaller than the
> number the optimiser prints.

## Quick start

```bash
cd bluechip-bot/bot2
npm test           # 34 unit tests
npm run train      # train until profitable + robust, or out of budget; spends the holdout
npm run validate   # honest check: parameters fitted only on prior folds
npm run backtest   # current brain on the selection window + stored holdout
npm run signals    # today's ranked universe and the target basket
npm run status     # what the bot has learned so far
npm run paper      # append today's decision to the forward log (see below)
npm run sizing     # volatility-sizing research on folds only (does not touch the holdout)
npm run sizing:corr # correlation-sizing research on folds only
npm run audit      # multiple-comparison audit of every claim in this file (folds only)
```

## How it trades

Every session, re-ranked every `rebalanceDays` (10):

1. **Score** each name by a weighted blend of its 63/126/315-day returns, skipping the last 5
   sessions (12-1 momentum, to avoid buying a short-term spike).
2. **Eligibility:** score above zero, price above its own 100-day average, valid ATR.
3. **Hold the top `topK`** (4) by score; anything that drops out of the basket is sold.
4. **Risk:** 1.5% of equity per trade against a 2.5-ATR stop; target at 4R; no margin (100%
   exposure cap, ~$140 per position at $575).
5. **Correlation sizing — off by default.** When enabled (`corrLow` 0.25, `corrHigh` 0.55) the
   exposure cap is multiplied by `clamp((0.55 − corr) / (0.30), 0.5, 1)` on the universe's average
   pairwise 20-day correlation, and the weakest holding is sold (`corr` exit) to get back inside
   the cap. It ships off: the fold experiment that adopted it did not survive the audit below.
6. **No new risk while SPY is under its 100-day average**; a 16% drawdown from the equity high
   flattens everything until the drawdown halves.

## How it trains

`npm run train` runs coordinate sweeps: for each of the 14 parameters, try every value in its
grid, keep any improvement. The objective is compounded fold return minus 0.4 × average fold
drawdown, with a minimum trade count so one lucky trade cannot win.

Three windows keep it honest:

| Window | Period | Used for |
| --- | --- | --- |
| Warmup | 2020-10 → 2022-03 | indicators only, never scored |
| Selection | 2022-03 → 2025-10, seven 6-month folds | every parameter decision |
| Holdout | 2025-10 → 2026-10 | evaluated **once**, result stored |

Training stops as soon as the brain is profitable across the selection folds and ≥60% of folds
are profitable. The brain is saved to `state/brain.json`, so the loop resumes and keeps learning
across runs; after three stagnant generations it perturbs itself to escape a local optimum.

## Results

**The global fit — optimistic, do not quote it as performance**

One parameter set chosen using all seven folds scored **+75.06%** compounded, 5/7 folds
profitable, 106 trades, average fold drawdown 7.25%. The problem: that fit is allowed to choose
2025 parameters and then get credit for 2022. It is a search result, not a forecast.

**Rolling-origin — the honest number**

`npm run validate` re-fits parameters for each fold using only the folds before it, then trades
the unseen fold:

| Forward fold | Return | Max DD | Trades |
| --- | ---: | ---: | ---: |
| 2023-04 → 2023-09 | +14.79% | −7.42% | 19 |
| 2023-10 → 2024-03 | −2.44% | −8.96% | 16 |
| 2024-04 → 2024-09 | −8.87% | −17.16% | 11 |
| 2024-10 → 2025-03 | +5.85% | −4.60% | 15 |
| 2025-04 → 2025-09 | +0.92% | −3.94% | 11 |

**+9.02% compounded over 2.5 years, 3 of 5 folds profitable, worst drawdown −17.16%.** On $575
that is about $52, or roughly 3.5% a year. Correlation sizing was briefly on top of this and
lifted it to +15.15%; the audit below showed that gain was not distinguishable from noise, so
the rule is off and the number above is the shipped one.

**Holdout — one look, already spent**

| Metric | Bot 2 | SPY buy & hold |
| --- | ---: | ---: |
| Return 2025-10 → 2026-10 | **+0.67%** | +16.78% |
| Max drawdown | −14.90% | −8.88% |
| Trades | 49 | 1 |
| Win rate | 39% | — |
| Expectancy | 0.11R | — |
| Profit factor | 1.22 | — |

So: **it made more profit than loss**, on both honest measurements — by a hair in the holdout
year and by a modest margin over the rolling-origin folds. It does **not** beat buy-and-hold SPY,
and a 0.67% year with 49 trades is inside noise.

The audit below is the correct caveat on even that: with 2.46 years of forward folds and 646
fold-level evaluations behind the parameter search, a Sharpe of 0.32 is not distinguishable from
luck. Read this as *no evidence of a loss*, not as evidence of an edge.

## Sizing experiments — folds only

Both were tested on the five rolling-origin folds, with each fold's trained parameters held fixed
so that only sizing changed, and against a decision rule declared before the results: adopt only
if return beats flat, average fold drawdown is no worse than +1pp, and the variant wins ≥3 of 5
folds. The holdout was not touched by either.

### Volatility scaling — rejected

A name's allowance was multiplied by `clamp(25% / its own annualised vol, 0.5, 1.5)`, and five
variants were tried, including a wider 0.25–2× band. **Every one lost money against flat
sizing:**

| Variant | Return | Avg max DD | Folds won |
| --- | ---: | ---: | ---: |
| flat (baseline) | **+9.02%** | 8.42% | — |
| vol 20% · 0.5–1.5× | +1.97% | 7.70% | 3/5 |
| vol 25% · 0.5–1.5× | +0.35% | 8.87% | 1/5 |
| vol 30% · 0.5–1.5× | −1.45% | 9.99% | 2/5 |
| vol 25% · 0.25–2× | −2.99% | 9.02% | 1/5 |
| vol 35% · 0.25–2× | +0.49% | 10.75% | 1/5 |

The best case bought 0.7pp of average drawdown for 7pp of return. The reason is visible in the
per-name P&L: NVDA made +$325 and the rule would have cut it to 0.57×, while LLY lost $313 and
would only have been cut to 0.91×. Volatility does not separate the winners here — the entry
rules do — so scaling down high-vol names shrinks gains and losses together. Drawdown is driven
by names stopping out in the same weeks, which is correlation, and a per-name multiplier cannot
see it.

`volTargetPct` remains in the engine, off by default, with tests proving that off is exactly the
old behaviour. Details: `reports/bot2-sizing.md`, harness: `tools/vol-sizing.mjs`.

### Correlation scaling — withdrawn, off by default

Same folds, same frozen fold brains. Exposure is multiplied by
`clamp((0.55 − corr) / (0.30), 0.5, 1)` on the universe's average pairwise 20-day correlation —
which is the thing volatility scaling could not see. Median correlation over six years is 0.22,
but 0.46 in 2022, so the thresholds sit on the measured distribution rather than being guessed.

| Variant | Return | Avg max DD | Folds won | Active |
| --- | ---: | ---: | ---: | ---: |
| flat (baseline) | +9.02% | 8.42% | — | 0% |
| corr 0.30→0.60 · 0.5× | +11.81% | 8.33% | 2/5 | 4% |
| **corr 0.25→0.55 · 0.5×** | **+11.49%** | **8.17%** | **4/5** | 17% |
| corr 0.20→0.45 · 0.75× | +4.10% | 9.33% | 4/5 | 35% |
| corr 0.20→0.45 · 0.5× | −2.46% | 9.91% | 2/5 | 35% |
| corr 0.15→0.40 · 0.5× | +0.10% | 8.71% | 2/5 | 51% |
| corr 0.20→0.45 · 0.25× | −2.45% | 9.91% | 2/5 | 35% |

Only the 0.25→0.55 band cleared all three tests — tighter thresholds fire too often and cut good
exposure, looser ones barely change anything. Because picking the best of seven variants on five
folds is a good way to promote noise, the winner was then re-checked across correlation windows
it was never tuned on: **4 of 5 lookbacks (10/15/20/30/40 days) still beat flat**, from +8.91% to
+18.42%. Then the whole walk-forward was re-run with the rule on, including the parameter refit,
which lifted the headline to +15.15%. That re-check turned out to be worth far less than it
looked: those five windows correlate 0.96 day to day, so they are about 1.2 independent looks,
not five.

**Honest sizing of this result:** +2.5pp over 2.5 years on the frozen-brain test is roughly +$14
on $575, and drawdown moved by 0.25pp, which is noise.

**The audit kills it.** That paragraph was written before the multiple-comparison audit below,
and the audit does not support it: a timing placebo built from the *same* rule with the signal
shifted to the wrong dates beats flat 61% of the time and clears the entire adoption bar 40% of
the time, and the real rule sits at the 58th percentile of that placebo distribution (p = 0.42).
Signal-free constant caps spanning 0.70–1.00× produce +5.5% to +17.0% with no dose-response, so a
2.47pp difference is inside the scatter.

**So it is off.** `config.params` now ships `corrLow: 0`, `corrHigh: 0`, the stored brain was
updated to match, and `validate` was re-run under flat sizing (+9.02%, table above). The code
path stays — tested, documented, and re-runnable — because the idea is not disproven, just
unproven. To re-examine it, set both bounds; a rule with `corrLow` 0 is inert and the sizing
signature records both values. Details: `reports/bot2-corr-sizing.md` (original),
`reports/bot2-multiple-testing.md` (audit), harnesses: `tools/corr-sizing.mjs`,
`tools/mc-audit.mjs`.

## Audit — how much of this is search effort?

`npm run audit` asks the unflattering question: how much of what is claimed here could have been
produced by looking at the data 646 times? Folds only, frozen fold brains, holdout untouched.

| Finding | Raw evidence | Raw p | Family | Corrected | Survives? |
| --- | --- | ---: | ---: | --- | --- |
| Strategy has an edge | Sharpe 0.32 over 2.46y | 0.31 | 646 | DSR 0.004 | **no** |
| Volatility scaling hurts | 5/5 variants worse, with a mechanism | — | 5 | — | **yes** |
| Correlation sizing helps | +11.49% vs +9.02% | 0.42 | 7 | 0.98 | **no** |
| Result travels across windows | 4/5 windows better | — | 1.2 effective | — | **no** |

Three things the audit found that the individual reports missed:

1. **The adoption bar was too weak.** "Beats flat, drawdown within +1pp, wins 3 of 5 folds" is
   cleared by 40% of shifted-signal placebos. Declaring a bar is not the same as calibrating it
   against a null.
2. **The five window checks are worth about 1.2 looks, not 5.** Their daily returns correlate
   0.96, so they are one check wearing five hats.
3. **The result is path-dominated.** Signal-free constant scales between 0.70× and 1.00× return
   anything from +5.5% to +17.0%, non-monotonically, because a minority of 4R winners decides the
   year. Differences of a couple of points between sizing rules are reshuffling, not skill.

One claim does survive, and it is the negative one: rejecting volatility scaling is safe. Multiple
comparisons inflate false *adoptions*, not false rejections, and that rejection came with an
mechanism that predicted its own failure.

**Applied.** `corrLow: 0` and `corrHigh: 0` in `src/config.js`, the stored brain matched, and
`validate` re-run under flat sizing: **+9.02%** across the five forward folds, 3/5 profitable,
worst drawdown −17.16%, 380 evaluations. The holdout headline is unchanged at +0.67% and now
matches the shipped sizing policy again, so `status` reports it without a caveat.

## Forward paper log

Everything above is a backtest, and a backtest can be re-run with different parameters. The one
thing that cannot be re-run is a record written before the outcome existed: that is what
`state/paper-log.jsonl` is for.

```bash
npm run paper                 # extend the log to the latest close, then print it
npm run paper -- --status     # read the log only, no network
npm run paper -- --check      # is the log current? exit 0 if yes, 1 if not
npm run paper -- --tick       # one idempotent update — what the schedule runs
npm run paper -- --verify     # does today's data still reproduce the recorded decisions?
npm run paper -- --new        # archive the log and start a fresh one under a new policy
npm run schedule              # show the daily job
npm run schedule -- install   # register it
npm run schedule -- remove    # deregister it
npm run checkup               # is it current, and what needs attention? exit 1 if anything does
npm run checkup -- --json     # the same report as one JSON object, for an agent
npm run checkup -- --notify   # ...and notify you (desktop, plus any channel in .env)
npm run checkup -- --notify --dry-run   # what would be sent, without sending or recording it
npm run alert:test            # send a test alert through every configured channel
```

Each session record holds the full ranking (all 20 names: score, trend, eligibility), the basket
the ranking points at, what the account held, cash and equity, every fill of that day, every trade
that closed, and the orders queued for the next open. Prices are the engine's own fill model: next
open plus slippage, same commissions. There is no second implementation of the rules to drift.

What makes it evidence rather than a diary:

- **Append-only and hash-chained.** Every record carries `prev` (the previous record's hash) and
  its own `hash`, so editing a field, deleting a record or reordering the file breaks the chain
  and `--status` names the record that failed. The head is mirrored into `state/brain.json`, so a
  deleted *tail* is caught too — a chain alone cannot see its own missing end.
- **Frozen policy.** The genesis record pins hashes of the parameters and of the account
  configuration. Retrain the brain and `npm run paper` refuses to extend the log: appending would
  quietly turn a forward record into a backtest of whichever parameters came last.
- **`forward` is earned.** A session is marked `forward: true` only when no later session's bar
  existed at write time — the one case where its orders provably predate their fills. Sessions
  filled in after a gap are stored with `forward: false` and counted separately, because you were
  not there when they were decided.
- **The account continues; it is never re-derived.** Each run resumes from the last record's
  cash, holdings, rebalance clock, equity peak and queued orders. That is not a detail: an
  adjusted price series shifts every time a dividend goes ex, so a log rebuilt from today's prices
  would silently reshuffle every equity value behind it. Nothing already written is recomputed.
- **`--verify` asks the other question.** It replays from genesis and reports any date where the
  names bought and sold would differ today — a restatement big enough to change a decision, or an
  engine change. It compares names, not sizes, and writes nothing.

**It currently holds one session, the 2026-10-30 close: flat, regime off, nothing bought.** That is
a result, not a placeholder — the bot declined to open risk with SPY under its trend average, and
recorded that before the next open existed. Genuine forward evidence cannot be backfilled: the
holdout year is spent, so the frontier is the earliest honest start, and the count only grows.

Summary lands in `reports/bot2-forward.md`. It reports return, drawdown, closed trades and the
pre-registered count but deliberately **no Sharpe** — a ratio over a dozen sessions would invite
exactly the over-reading the audit above is about.

It also answers the question a return cannot: **how far ahead of or behind the index the account is
over its own window.** The `## Gap to SPY` section prices both sides from the same starting dollar —
the log's equity, and that money bought into SPY at the first session's close — so the cumulative
gap is one subtraction, and it is the same number as the separation of the two lines in the weekly
chart (`benchmark.js` `trackGap`). The index comes from the cached close in `data/SPY.json`, never
fetched: a session without a close makes the section read "not measured" with the reason, rather
than compare against a stale price.

**The terminal says it too**, because a manual run should not need the report open to know where the
account stands. `npm run paper` and `node src/cli.js paper --status` print one line in the summary's
own column — `vs SPY:   +8.00% same window · cumulative gap -8.87 pp over 5 weeks · behind 5 weeks
running` — from the same `trackGap` result the report is rendered from, so the two cannot disagree.
When the benchmark cannot be read the line says `not measured` and why; it is never dropped, since a
missing comparison reads like a week that matched the index. `renderGapLine` is tested directly in
`test/gap.test.js` — the flagged, unflagged and one-week forms, the column it sits in, and the two
not-measured states — so the terminal's wording is pinned rather than checked by eye. The whole
block is pinned too: `paper.js` `renderPaperSummary` returns the text and the CLI just prints it, so
`test/summary.test.js` can compare a full summary against its expected layout and catch a label that
grows a character and pushes its value out of column. Four states are pinned: a book with a position
and closed trades, a log with no sessions yet, a regime-off day where nothing was bought, and a quiet
regime-on day that says `none — no rotation due and no exit triggered`. The last two are separate
tests on purpose: `Next open: none` alone reads the same whether the filter stood the account down
or the book was simply checked and left alone, and those are very different things to wake up to.

```
## Gap to SPY

| | |
| --- | ---: |
| Bot, 2026-10-02 → 2026-10-30 | -0.87% |
| SPY, same window | +8.00% |
| **Cumulative gap** | **-8.87 pp** |
| Weekly checkpoints | 5 · flags after 3 behind |

Weekly closes: 10-02 -0.87 pp · 10-09 -2.87 pp · 10-16 -4.87 pp · 10-23 -6.87 pp · 10-30 -8.87 pp

> **Behind SPY 5 weeks running** — the cumulative gap has been negative at every weekly close since
> 2026-10-02, now -8.87 pp (worst -8.87 pp). A month of trailing a rising index is either sizing or
> the wrong names; read the positions and the regime line above before changing the policy.
```

**The streak counts weekly closes, not sessions.** Each checkpoint is the last close on or before
its seven-day cutoff walking back from the newest session — the same rule the digest uses for the
week it reports, so "behind for three weeks" means the three numbers three digests would have shown.
It is trailing only: one week ahead resets it, because a gap that closed is not a gap that is open.
**Three consecutive closes behind raises the flag**; a log younger than that cannot raise it however
red it is, since there is no run of weeks to claim yet, and the table says how many checkpoints
exist against the three needed.

## Runs itself

A log that depends on somebody remembering to run a command decays into a backtest with extra
steps, so `npm run schedule -- install` registers a daily job for this checkout:

| | |
| --- | --- |
| Windows | Task Scheduler task `Bot2-PaperLog`, least privilege, no elevation |
| macOS | LaunchAgent `com.bot2.paperlog` in `~/Library/LaunchAgents` |
| Linux | one `crontab` line marked `# bot2-paper-log` |

The job calls a generated launcher (`tools/paper-tick.cmd` / `.sh`), which `cd`s into the project
and runs one `paper --tick`, then `checkup --notify`. It exists because schedulers have no working
directory and each one quotes spaces differently; the registered command is always one path. Output
accumulates in `logs/paper-tick.log`. The tick runs first so the checkup sees the session it just
wrote; the tick's exit code is the one the task reports when both fail.

**The time is derived, not guessed.** `localRunTime` converts 16:00 New York plus a two-hour
settle allowance into this machine's own clock, so the job fires after the bar exists. It is
pinned at install time: if your zone's DST differs from New York's, re-run install after a clock
change and it re-pins.

**Idempotent by construction.** The tick appends whatever is missing and nothing else, so a late,
repeated or catch-up trigger costs a fetch. On Windows the task also sets `StartWhenAvailable`
and `IgnoreNew`: a run missed because the machine was asleep happens on wake, and two triggers
never overlap. A lock file covers the remaining race — a manual `npm run paper` during a tick
fails cleanly instead of appending a duplicate session.

### Staying current

Every run, successful or not, updates `state/paper-heartbeat.json`: attempts, outcome, the
frontier it saw, consecutive failures and the last error. `paper --check` combines that with live
data and answers in one line plus an exit code:

| State | Means | Worth acting on |
| --- | --- | --- |
| `current` | the newest logged session is the newest bar | no |
| `behind` | a newer bar exists, but only since today | no — that is tonight's run |
| `stalled` | a newer bar has been available since before today and nothing logged it | yes |
| `broken` | the chain does not verify | yes — the log itself is in question |

The split between `behind` and `stalled` is the point. Both mean "the log is not up to date"; only
the second means the machine, the network or the schedule is actually failing. The test is the
frontier's own date rather than wall-clock age, so a weekend or a market holiday cannot masquerade
as a fault. Failures name themselves: the tick exits non-zero, the scheduler records it, the
heartbeat keeps the error, and `reports/bot2-forward.md` opens with the verdict.

Two quieter failures are also covered. A feed that keeps returning the same last bar would leave
the log "current" forever, so `frontierSince` only moves when the frontier does and a frontier
older than six days is called out. A change to `src/engine.js` no longer moves the fingerprint
retroactively — it hashes engine code alone (parameters and account config already have their own
hashes) and is compared between runs, so it announces a real rule change once instead of nagging
about a comment edit forever.

Caveat on coverage: the Windows path is the one exercised here end to end — task registered,
trigger inspected, launcher run from an unrelated directory, exit codes 0 and 1 confirmed. The
cron and launchd paths are written and unit-tested as strings but have not been run on those
systems.

### Checkup — for whatever comes to look

`paper --check` answers one question with an exit code, which is right for a scheduler and too
little for a periodic review. `npm run checkup` gathers everything that can quietly go wrong
around the log and reduces it to ten checks with a severity each:

| Check | Asks |
| --- | --- |
| `chain` | do the records still hash to each other, head and all? |
| `freshness` | is the newest logged session the newest bar? |
| `schedule` | is a daily job registered, and when does it next fire? |
| `launcher` | does the script that job calls still exist? |
| `runs` | have runs been succeeding — and how long ago was the last one? |
| `policy` | does the brain still match the log's frozen policy? |
| `engine` | is this the same trading code as the last run? |
| `lock` | is a run in progress, or did one die holding the lock? |
| `feed` | is the frontier moving, or has the data gone quiet? |
| `coverage` | how much of the log is pre-registered rather than catch-up? |

Three levels, because most of what a checkup finds is not a fault. `ok` needs no decision, `note`
is true but nothing to do (a bar that arrived today and the nightly run has not fired yet), `warn`
means look soon, `fail` means the log's evidence is compromised now. The exit code is 1 only for
warn or fail, so a cron job or an agent can act on it without parsing anything — and `--json`
prints the whole report as one object with `verdict`, `counts`, `checks` and `actions` for the
ones that want to triage.

Two choices worth naming. **It reads and never writes** — no append, no heartbeat, no repair —
because a checkup that fixed things would hide the failure it exists to report; only the human
report file `reports/bot2-checkup.md` is written, and `--json` writes nothing at all. And **it will
not claim `current` from memory**: if the feed cannot be reached it says "not verified against the
feed" instead, because the heartbeat's last frontier is a recollection, not a reading.

Every `warn` and `fail` carries the command that fixes it, in the order the checks appear:

```
Bot 2 checkup — 2026-10-31 02:52Z
Verdict: HEALTHY

  ok   chain      2 record(s) verify, head da0ff42c6b33
  ok   freshness  current through 2026-10-30
  ok   schedule   daily job registered (daily at 18:00 local), next 2026-10-31 22:00Z
  ...
  note coverage   1 session(s): 1 forward, 0 catch-up — forward is the number that counts

Nothing to do.
```

### Getting told without asking

A report nobody opens is a log file with extra steps, so `--notify` notifies you when — and only
when — there is something to do. It is already part of the nightly job, so nothing new needs
scheduling.

Transport is the OS's own: a Windows toast via the WinRT API in PowerShell, `osascript` on macOS,
`notify-send` on Linux. No package, no account, no key, nothing leaves the machine. On Windows the
body is written to a temp XML file and shown by a temp script rather than passed on a command line,
because the finding text contains quotes, ampersands and paths and every escaping layer in between
is a bug waiting to happen; the temp files are removed afterwards, including when delivery fails.

**It does not nag.** A problem is identified by a signature — which checks, at which severity — not
by its wording, so a failure counter ticking up is the same thing still broken, not news. A new
signature notifies at once; the same one is silent until it has gone unaddressed for 24 hours
(`--repeat-hours=N` changes that); and a *worse* or *extra* finding is a new signature and notifies
immediately. Recovery is announced once, because otherwise silence is ambiguous — fixed, or
dead notifier?

**A failed delivery is not treated as delivered.** `state/checkup-alerts.json` records what you have
been told and whether it arrived. If PowerShell is blocked by policy, or `notify-send` is missing,
the run exits 1, the failure goes into the tick log, and the next run tries again — rather than
believing you were already informed. `--dry-run` prints what would be sent, sends nothing and
writes nothing, so you can check the shape without moving the clock on the real notification.

Alert state is the notifier's file, not the checkup's: `runCheckup` still writes nothing, which is
what keeps "a checkup cannot hide the failure it reports" testable.

```
Verdict: NEEDS ATTENTION (1 fail, 1 warn, 1 note)
...
Notification: sent via windows-toast — new problem: "no session since 2026-10-27 · +1 more"
  channels  desktop toast
```

### Off this machine

A toast needs you at that desktop, which is the one thing an 18:00 job cannot assume. So the
desktop is not the only transport: the same `--notify` also posts to whatever channels `bot2/.env`
configures, and the nightly job picks them up with no change to the schedule.

```bash
cp .env.example .env      # then fill in one of these
npm run alert:test        # sends a test; exits 1 unless it actually arrived
```

**One URL is the whole chat setup.** Slack, Discord, Google Chat, Teams and ntfy all accept a POST
to a URL they generate for you, so the provider is detected from the host rather than configured:

| `BOT2_ALERT_WEBHOOK` points at | what is sent |
| --- | --- |
| `hooks.slack.com` | `{"text": …}` |
| `discord.com/api/webhooks/…` | `{"content": …}` |
| `api.telegram.org/bot<token>/sendMessage?chat_id=…` | `{chat_id, text}` — the chat id is moved from the query string into the body |
| `chat.googleapis.com`, `*.webhook.office.com` | `{"text": …}` |
| `ntfy.sh/<topic>` | plain-text body with a `Title` header — the no-account option that pushes to a phone |
| anything else | the generic JSON `{source, title, text, at, verdict, problems[]}` |

Email is the general case rather than a product: `BOT2_ALERT_EMAIL_ENDPOINT` defaults to a
`{from,to,subject,text}` JSON API with a bearer key and can be pointed at any endpoint with that
shape, so the channel is not tied to an account created here. (The only email service in the
service index, Knock, orchestrates and still needs a sending provider connected — more moving
parts than one nightly alert is worth.)

**The URL is the credential.** A Slack or Discord webhook URL lets anyone holding it post into your
workspace, so it is never printed, never written to the alert state, and stripped out of error text
before it reaches a log — including a Telegram bot token, which is a path segment and would
otherwise leak in halves. What appears instead is a label with a fingerprint of the URL
(`Slack webhook #4f2a1c`), enough to tell two configurations apart and nothing more.

**Each transport succeeds or fails on its own.** One delivered channel counts as told — exit 0 —
because a working toast must not be reported as a failed alert. Every failed channel is still named
in the outcome and in `state/checkup-alerts.json`, because a channel that quietly rotted is how an
alert system dies while everyone assumes it is fine. `BOT2_ALERT_DESKTOP=0` switches the toast off
and leaves the remote channel to carry it alone.

**`.env` is read by the run, not just by the shell.** The scheduled launcher starts a bare `node`,
so a webhook exported in a terminal would be gone by 18:00; the file is what both a manual run and
the job agree on, and a variable already in the real environment still wins, so an explicit
override is never replaced by a stale file. `--notify-test` exists because a channel fails silently
in the wrong direction: a revoked webhook or a key with no credit looks exactly like a healthy one
until the night it is needed, and the probe loads no market data and writes no state.

```
Notification: sent via Slack webhook #4f2a1c — new problem: "no session since 2026-10-27"
  channel   Slack webhook #4f2a1c  ok (HTTP 200)
  channels  desktop toast + Slack webhook #4f2a1c
```

### The message that arrives anyway

Everything above is conditional, which leaves one gap: a bot whose channel, scheduler and feed all
rotted in the same week makes exactly the same silence as a bot trading perfectly. So once every
seven days the same `--notify` run also posts the forward log's performance — healthy or not.

```
Weekly digest: sent via Slack webhook #4f2a1c — "Bot 2 weekly — +6.32%"
  channel   Slack webhook #4f2a1c  ok (HTTP 200, curve attached)
  chart     480×160 PNG, 4 kB · attached to Slack webhook #4f2a1c
  vs        SPY line from the local cache — +3.05% over the log
  next      2026-11-08 18:00Z
```

```
Forward log, week to 2026-10-30
$611.32 · +6.32% this 7d · +4.10% forward
22 session(s), 22 forward / 0 catch-up · max DD 1.84%
3 closed · 67% win · +0.41R · +$12.90
100% invested · regime ON
vs SPY +3.71% this 7d · gap +2.61 pp · cumulative +6.10 pp over 5 weeks
Log CURRENT — current through 2026-10-30

Every check healthy — nothing needs doing.

reports/bot2-forward.md · npm run paper
```

It is short on purpose — equity, the week's change, the forward-only return, drawdown, trades,
exposure, and one line on whether anything needs doing. The week's change is measured from the last
session at or before `now − 7 days` in the log itself, not from a stored snapshot, so it cannot
drift away from the records the rest of the report reads.

**The curve goes with it.** The same message carries a 480×160 image of the whole forward log:
the starting equity as a dotted reference line, the reported week shaded, green above the start and
red below, area filled under the line. It answers the question the numbers cannot — drifting, flat,
or falling off a cliff — in the second before a lock-screen notification is dismissed.

**And the index behind it.** A bare +6.32% decides nothing: it is a good week or a bad one only
next to what else the same money could have owned. So the chart carries a thin slate line for SPY
over the same sessions, and the text states the gap in percentage points (`gap +2.61 pp`).

**The week alone cannot tell you whether it is a trend.** One week ahead of the index is an entry
that happened to work; five is a strategy. So the same line carries the cumulative gap and the
number of weekly closes it covers (`cumulative +6.10 pp over 5 weeks`), and when the run behind is
long enough to be a finding it says so — `· behind 4 weeks running` — the same streak, computed by
the same `trackGap` the forward report uses, so the phone and the report cannot disagree about how
long it has been going on. The week's gap and the cumulative one are one subtraction over two
anchors: nothing here is a second definition of the same word.

The line is **the same $575 in the index, not the index's price**: a $575 account cannot buy one
share of a $600 index, and a price axis would squash the bot's own line into a wiggle at the
bottom. Both series therefore start at the identical dollar and the distance between them *is* the
shortfall or the surplus, in the account's own units. It is drawn from the cache the nightly run
already wrote (`data/SPY.json`) and never fetched — the digest is unattended, and an unreachable
endpoint must cost a second line, never the message. If the cache does not cover every session the
log traded, the line is dropped whole rather than drawn over the gap, and `--json` carries the
reason (`chart.benchmark.unavailable`) rather than quietly implying a benchmark-free week.

The renderer is `src/curve.js`, and it is a PNG encoder over `zlib` and nothing else. No dependency,
no headless browser, no canvas: 1–6 kB per digest. That is not stubbornness for its own sake — the
project's `dependencies` block is empty on purpose, and a paper bot should not grow a package tree
to draw one line. Because the PNG is written by hand, the tests decode it (chunk CRCs, scanline
filters, then pixels) rather than trusting that it was produced.

**Not every channel can carry a file, and the digest says which.** Discord takes it as a multipart
upload beside the message, Telegram as a `sendPhoto` whose caption is the same text, email as a
base64 attachment (Resend-shaped by default), and a generic endpoint as a multipart field.
**A Slack, Google Chat or Teams incoming webhook accepts text only** — Slack needs a bot token and
`files.upload` — so those get the message and a line admitting the curve did not go; ntfy takes
attachments by URL rather than by upload. The picture that was actually sent is kept at
`reports/weekly-curve.png` (gitignored), and a failed send or a dry run leaves no file behind: a
chart nobody received is not a record.

**It rides on the nightly job.** There is no second schedule: the due check happens inside
`checkup --notify`, which the launcher already runs. **It never raises a desktop toast** — a weekly
heartbeat that opens a window on your desktop is a nuisance, so this one goes only to the remote
channels.

**The clock only moves on delivery.** `state/weekly-digest.json` records `lastSentAt` when a channel
accepted the message; a failed week leaves it alone and is retried the next night, exits 1, and
names every channel that refused. A digest that believes it was sent is the exact failure the
digest exists to catch. If no channel is configured nothing is sent *and nothing is recorded*, so a
machine that has always been desktop-only does not accumulate unread weeks and then fire a pile of
them the day a webhook is added.

The first run after this ships sends one immediately (there is no history yet); after that it is
weekly. `BOT2_WEEKLY=0` turns it off, `BOT2_WEEKLY_DAYS=N` changes the cadence, and both go in the
same `bot2/.env`. `npm run checkup -- --notify --dry-run` prints the message it would send and
touches neither the network nor the state file, which is the cheapest way to see the content before
committing to a channel.

## Verified

- 161 unit tests: momentum maths (including the skip window), next-open fills with slippage, stop
  fills vs gap-through fills, per-name exposure cap, regime block, drawdown breaker, metric
  reconciliation, objective penalties, the profitability gate, no fold overlaps the holdout,
  sizing behaviour (causal annualised volatility, calm names up-sized and wild names down-sized,
  correlation measured causally with no look-ahead, a correlated book cut to the scaled cap with
  `corr` exits, both rules byte-identical when switched off), that a stored holdout is only
  flagged stale when a trained parameter really changed, and the forward log itself (fills at the
  next open with slippage, policy freeze, chain tamper detection at the exact record, tail
  truncation via the anchor,  catch-up sessions marked `forward: false`, a restated bar caught by the replay check without
  touching the file, cash reconciling with the recorded fills, resuming reproducing an
  uninterrupted run, a live lock refusing a second writer while a stale one is cleared, and
  tracing proven not to change a single trade).
- Log upkeep: `current` / `behind` / `stalled` / `broken` decided from the frontier's date rather
  than wall-clock age (so a weekend is not a fault), a quiet feed flagged while the log is still
  technically current, failures counted and cleared across runs, `frontierSince` moving only with
  the frontier, the run-to-run engine fingerprint, and the heartbeat surviving a corrupt file.
- Scheduling: the run time lands on 18:00 New York whatever the local zone, the Windows task is
  generated with `StartWhenAvailable` and `IgnoreNew`, the cron line is single and marked, the
  launchd job does not fire on install, and the launcher `cd`s to the project first.
- Notification: notes never notify, the first problem is announced with its worst finding, the same
  problem is quiet on the next run and raised again after the window, a new or worse finding is
  news immediately, recovery is announced once and then not, a failed delivery is retried instead
  of counted as told, a problem that clears before it was ever delivered is closed silently, a dry
  run sends and records nothing, a corrupt state file is treated as no history, toast XML escapes
  `&` `<` `>` and quotes, the Windows plan runs a script file rather than a command line, the macOS
  and Linux plans use what those systems ship, an unsupported platform fails loudly, temp files are
  removed when delivery throws, long findings are clamped, and only delivered alerts are counted.
- Alert channels: the provider is read from the webhook host, a scheme `fetch` cannot use and a
  half-filled email config are reported instead of ignored, each service gets the payload it
  accepts (Telegram's chat id moved into the body, ntfy's raw text and `Title` header, the generic
  JSON), a Telegram URL without a chat id fails with an instruction and posts nothing, only a 2xx
  is a delivery, a failed channel does not stop the ones after it, a runtime with no `fetch` says
  so, a remote channel delivering while the toast fails still counts as told (and the reverse),
  nothing delivering is a failure that names every reason, the remote message carries each finding
  and its fix within 1400 characters, a throwing transport does not lose the toast, the desktop can
  be disabled, and no label or state file ever contains the webhook URL or key.
- Checkup: a healthy log reports healthy with no actions, all ten checks appear in a stable order,
  today's unlogged bar stays a note while a bar sitting for days is a failure, a broken chain fails
  once instead of cascading, an unregistered job and a missing launcher and a drifted brain are
  each caught with the right command, failed runs surface their error, a live lock is a note and a
  stale one a warning, a quiet feed and an unreachable one are distinguished, recent catch-up
  sessions are flagged while old ones are not, and the JSON round-trips with only the levels the
  exit code understands.
- Training, validation, backtest, signals and status all run against live Yahoo data
  (2020-10-29 → 2026-10-28).
- The schedule was registered on this machine and checked with the scheduler itself (task present,
  status Ready, next run 18:00), the launcher was run from an unrelated directory and appended to
  `logs/paper-tick.log`, and its exit code was confirmed to be 1 on a pinned-policy refusal and 0
  once the brain was restored.
- The notification path was exercised for real here: a synthetic failing report raised an actual
  Windows toast (`windows-toast`, delivered), an hour-later rerun of the same problem was
  suppressed as `quiet`, and the regenerated launcher ran tick + checkup from an unrelated
  directory and exited 0 with the paper log still at two records.
- The remote channel was exercised against a real HTTP receiver: `--notify-test` delivered its
  probe and exited 0, a genuine finding (an aged lock file) produced one POST carrying the finding
  and its fix command and exited 1, deleting the lock produced exactly one recovery POST and
  exited 0, and the serving side saw the payload shapes above. `.env` was proven to supply the
  channel to a bare `node` with none of the variables set, and an explicitly set variable was
  proven to win over the file. No URL or key appeared in `state/checkup-alerts.json` afterwards.
- Weekly digest: a healthy week still produces a message, an empty log says so instead of staying
  silent, the week is measured from the log's own equity a week back, the first run is always due
  while a corrupt or future-dated timestamp is owed rather than skipped, a second run the same week
  sends nothing, a failed send leaves `lastSentAt` alone and is retried the next night, a throwing
  transport is a failure rather than a crash, a dry run sends and writes nothing, no channel means
  no send and no recorded debt, the switch stops it, a typo in the interval falls back to seven
  days, and the state file holds labels only — never the URL.
- The digest was exercised through the real CLI against a local HTTP receiver: the first
  `checkup --notify` sent one POST carrying the performance block and exited 0, the immediately
  following run reported `not due until …` and sent nothing, and `--json` exposed the same status.
- The curve: the encoder's output is decoded in the tests — signature, every chunk CRC, every
  scanline filter byte, then pixels — so the colours, the left-to-right order of the log, the
  mid-frame flat week, the shaded week band, and the frame are asserted rather than assumed; a
  Discord upload's file part is compared byte for byte with the PNG, Telegram's caption is the
  message, the email attachment decodes back to the PNG, a Slack/Google Chat/Teams/ntfy channel
  keeps the text and records why the picture did not go, a 1.5 MB image is refused instead of
  posted, a filename with a newline in it cannot break the multipart header, and the state file
  keeps the chart's size, never its pixels.
- The chart reached a real receiver: `checkup --notify` through the CLI posted one
  `multipart/form-data` request of 1562 bytes, the file part held a complete PNG ending in `IEND`,
  the terminal printed `ok (HTTP 200, curve attached)` and `chart 480×160 PNG, 1 kB · attached to
  webhook #5ff042`, and the run exited 0.
- The benchmark: the alignment is pinned against a cache that starts before the log (the earlier
  bar must not set the origin), a single missing session date drops the whole line and names the
  date, a zero or absent starting equity is refused rather than divided by, and no configured
  cache directory means no disk access at all. On the chart, the index is asserted to be slate
  rather than green or red, to start at the same dollar as the account, to expand the frame when
  it runs further than the bot instead of being clipped, and to be absent entirely when its series
  is the wrong length. End to end through the CLI: one `multipart/form-data` POST of 1597 bytes
  whose text part carried `vs SPY +0.00% since start · gap +0.00 pp`, a complete PNG in the file
  part, `ok (HTTP 200, curve attached)` and `vs SPY line from the local cache — +0.00% over the
  log` in the terminal, and exit 0.
- The digest's gap line: the week's gap and the cumulative one are asserted together over a
  fixture whose arithmetic is done by hand (+10.00% this 7d against +2.00%, cumulative +12.78 pp
  over 2 weeks), a one-session log says `over 1 week` rather than a bare number or "1 weeks", five
  flat weekly closes against a rising index produce `cumulative -8.87 pp over 5 weeks · behind 5
  weeks running`, and the message still fits the 1200-character budget.
- The real digest was rendered from the shipped log and cache at one session: `vs SPY +0.00% since
  start · gap +0.00 pp · cumulative +0.00 pp over 1 week`, no flag, and `checkup --notify --dry-run`
  through the CLI still exits 0 with no channel configured (so nothing was sent or recorded).
- The gap: the tracker is asserted against money done by hand (SPY 500 → 520 is +4% on $575, the
  account at $610 is +6.09%, the gap is +2.09 pp and equals `botPct - benchPct` exactly), five
  weekly closes behind is flagged with the first of them as its start, two are not, one week ahead
  resets the streak, three sessions in three days are one weekly checkpoint rather than three, a
  series that does not line up with the log is refused, and the report renders the numbers, the
  flag, and an honest "not measured" with its reason when there is no benchmark at all.
- The gap was probed against the real log and cache as shipped: one session, `+0.00 pp` against SPY
  over the same window, `1 · flags after 3 behind`, no flag — and the section renders after the
  standings rather than being skipped.
- The terminal summary carries the same number: `paper --status` on the shipped log printed
  `vs SPY:   +0.00% same window · cumulative gap +0.00 pp over 1 week`, aligned with the `Equity:`
  and `Account:` values, and with `data/SPY.json` moved aside the same line read `not measured — no
  cached SPY bars at …` rather than vanishing. `paper --status` is the path that was exercised end
  to end; the manual run was left alone because it appends a session and this change is not worth
  touching the pre-registered log.
- The audit reproduces both headline fold numbers exactly (+9.02% flat, +11.49% correlation) before
  correcting anything, and is seeded, so its placebo distribution is reproducible.

## Limits — read these before trusting a dollar

- **The holdout has been used once.** It is stored in `state/brain.json` with the parameters it
  describes. Re-running it requires `--force-holdout`; changing the brain marks the stored result
  stale. There is no second clean year, so more tuning cannot be honestly validated — that needs
  more history or a longer forward log (`npm run paper`), not another generation. The forward log
  is the only evidence channel left, and it starts empty.
- **The stored holdout ran under flat sizing**, which is again what ships, so `status` no longer
  flags a sizing mismatch. Turn correlation sizing back on and it will flag one, correctly: the
  holdout was measured before that rule existed and is never re-validated for sizing.
- **The schedule only runs while you are signed in.** The Windows task uses an interactive token,
  which is the right trade for a desktop paper account (no stored password, no elevation) but it
  means a machine left logged out skips its runs. Those days are logged on wake and marked
  `forward: false`, so they can never be mistaken for pre-registered evidence — the count of
  genuinely forward sessions, not the count of sessions, is what matters.
- **The forward record is short.** 2.46 years of folds and five test folds cannot separate a
  Sharpe near 0.3 from the best of hundreds of parameter sets. Every p-value in the sizing
  experiments is a fold-level p-value on that same short sample; treat them as directional hints
  only.
- **Selection folds are independent accounts.** Each 6-month fold starts fresh at $575 rather
  than carrying positions across a boundary, so the compounded figure is slightly optimistic
  about continuity and slightly pessimistic about scale.
- **20 mega caps, six years, one mostly-rising market.** Momentum is crowded and regime-dependent;
  both losing rolling-origin folds came after choppy or falling tape.
- **Survivorship:** the universe is today's large caps, so delisted or demoted names are absent.
- **The gap is a comparison, not a verdict.** SPY is buy-and-hold over the same closes with no
  costs and no dividend timing, and a bot that trades can trail a rising index for months while
  doing exactly what it was built to do. Three weeks is a convention chosen so the flag is rare
  enough to read, not a threshold with statistics behind it: on a log this young it is a prompt to
  open the report, and the report's own numbers are the ones that matter.
- **The weekly digest is a heartbeat, not a track record.** It repeats numbers the log already
  holds; a run of green weeks describes a record being kept faithfully, not a strategy that works.
  With one or two sessions logged it says more about the plumbing than about the edge.
- **A notification is a nudge, not an audit channel.** A toast needs a signed-in desktop session,
  and Focus Assist or a notification policy can swallow it without an error. What was sent, and
  whether it arrived, is in `state/checkup-alerts.json` and the tick log; an agent should keep
  using `checkup --json` for the machine-readable answer, and `checkup` still exits 1 whenever
  something needs attention.
- **The curve is as informative as the log behind it.** With one session it is two points and a
  flat line — true, and worth nothing yet. It is also text-only on Slack, Google Chat, Teams and
  ntfy, because those webhooks cannot take an upload; if the picture matters, use Discord,
  Telegram or email. And it draws the whole log at 480 px wide, so beyond a few hundred sessions
  the fine structure is gone and a widening gap between two sessions is a week, not a day.
- **The SPY line is context, not a second strategy.** It is buy-and-hold over the same sessions —
  no costs, no dividends modelled beyond adjusted closes, no timing — so a gap in the bot's favour
  says the rotation out-earned holding the index over *these* sessions, which after a few weeks is
  a handful of decisions and not an edge. It also depends on a local cache: if the nightly run has
  not refreshed SPY since the last session, the line disappears rather than showing a stale one,
  and the digest is then one line shorter for a reason worth checking.
- **A channel is only proven as far as its last test.** Delivery is checked per channel, but a
  service that accepts the POST and then drops the message — a muted channel, a phone with the app
  uninstalled, a mail provider filing it as spam — cannot be detected from here. `npm run
  alert:test` proves the transport, not that you looked at it, and an unconfigured channel is the
  default: nothing leaves this machine until you set one.
- **Scale:** returns scale with the 1.5% risk setting. Raising risk raises both numbers and the
  drawdown; it does not create edge.
- Yahoo's endpoint is unofficial. Taxes and dividends are not modelled (adjusted prices
  approximate total return).
