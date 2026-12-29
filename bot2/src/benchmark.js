/**
 * Bot 2 — the benchmark line behind the weekly digest.
 *
 * A forward return of +1.2% is either good news or a bad week, and nothing in the digest alone can
 * say which. The index over the same sessions is the cheapest possible context, and it is context
 * rather than a claim: it does not feed a signal, change a position, or enter any statistic the
 * reports quote.
 *
 * Three rules keep it honest:
 *
 *   1. **Dollars, not prices.** A $575 account cannot buy one share of a $600 index, and an index
 *      price axis would flatten the bot's own line into a wiggle at the bottom. So the benchmark is
 *      the same money held in the index: `base × close / close_at_start`. Both lines then start at
 *      the same dollar and the gap between them *is* the shortfall or the surplus, in the account's
 *      own units.
 *   2. **The same window or nothing.** Every date the log traded must have a close, and the line is
 *      anchored at the first session's close — the moment the account actually started risking
 *      money. A series missing a date would silently claim the bot was flat over a stretch where
 *      the index moved, so it is dropped instead, with the reason kept for `--json`.
 *   3. **Offline, always.** This reads the bot's own price cache (`data/SPY.json`, written by
 *      `loadBars`), never the network. The digest runs unattended on a schedule; a message that
 *      waits on Yahoo, or fails because Yahoo is down, is a worse tell than a chart without a
 *      second line. A stale cache shows up as a missing date and is refused by rule 2.
 */

import fs from 'node:fs';
import path from 'node:path';

/** The cache file the bot's own `loadBars` writes, read without fetching anything. */
export function readCachedBars({ ticker = 'SPY', cacheDir = 'data' } = {}) {
  const file = path.join(cacheDir, `${ticker}.json`);
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    const bars = Array.isArray(json?.bars) ? json.bars : null;
    if (!bars?.length) return { ok: false, ticker, reason: `no bars in ${file}` };
    return { ok: true, ticker, bars, fetchedAt: json.fetchedAt ?? null, file };
  } catch {
    return { ok: false, ticker, reason: `no cached ${ticker} bars at ${file}` };
  }
}

/**
 * Turn closes into the same account's money.
 *
 * `sessions` are the log's session records in order; the returned array lines up index-for-index
 * with the chart's point list, whose index 0 is the starting equity rather than a session.
 */
export function alignBenchmark({ sessions = [], base, bars = null, ticker = 'SPY' } = {}) {
  if (!Number.isFinite(base) || base <= 0) return { ok: false, ticker, reason: 'no usable starting equity' };
  if (!sessions.length) return { ok: false, ticker, reason: 'no sessions to compare' };
  if (!bars?.length) return { ok: false, ticker, reason: 'no cached bars' };

  const closeOn = new Map();
  for (const b of bars) if (b?.date && Number.isFinite(b.close)) closeOn.set(b.date, b.close);

  const firstClose = closeOn.get(sessions[0].date);
  if (!Number.isFinite(firstClose) || firstClose <= 0) {
    return { ok: false, ticker, reason: `no ${ticker} close on ${sessions[0].date}` };
  }

  const missing = sessions.filter((s) => !Number.isFinite(closeOn.get(s.date)));
  if (missing.length) {
    const shown = missing.slice(0, 3).map((s) => s.date).join(', ');
    return {
      ok: false,
      ticker,
      reason: `no ${ticker} close for ${missing.length} session(s): ${shown}${missing.length > 3 ? '…' : ''}`,
    };
  }

  const points = [base, ...sessions.map((s) => (base * closeOn.get(s.date)) / firstClose)];
  const last = points[points.length - 1];
  return {
    ok: true,
    ticker,
    points,
    from: sessions[0].date,
    to: sessions[sessions.length - 1].date,
    /** Return over the whole log, from the first session's close. */
    returnPct: (last / base - 1) * 100,
    firstClose,
    lastClose: closeOn.get(sessions[sessions.length - 1].date),
  };
}

/** One call for the digest: read the cache, align, and keep the reason when it cannot. */
export function loadBenchmark({ sessions = [], base, ticker = 'SPY', cacheDir = null } = {}) {
  if (!cacheDir) return { ok: false, ticker, reason: 'no cache directory configured' };
  const cached = readCachedBars({ ticker, cacheDir });
  if (!cached.ok) return { ok: false, ticker, reason: cached.reason };
  return alignBenchmark({ sessions, base, bars: cached.bars, ticker });
}

/**
 * How many weekly closes behind the index counts as "this is a pattern, not a week".
 *
 * Three, because the daily chart already shows the last few sessions and a single week of trailing a
 * rising tape is noise: momentum rotates into names a day or two late all the time. Three weekly
 * checkpoints is the shortest run that is a trend rather than an entry.
 */
export const DEFAULT_FLAG_WEEKS = 3;

const DAY_MS = 86_400_000;
const shiftDays = (day, n) =>
  new Date(Date.parse(`${String(day).slice(0, 10)}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * The cumulative gap to the index, and whether it has been negative for long enough to matter.
 *
 * The number has to be the one the chart draws, or the report and the picture would disagree: both
 * lines start at the same dollar (`base`), so the gap at a session is
 * `(equity - benchmark_point) / base` — a subtraction of two equities, not of two returns rounded
 * separately. `bench.points` already lines up index-for-index with the sessions, point 0 being the
 * starting equity, which is why the length check below is a refusal and not a warning.
 *
 * The streak is sampled weekly, walking back from the last session to the last close at or before
 * each seven-day cutoff — the same rule `weekly.js` uses for the week it reports, so "behind for
 * three weeks" means the three numbers a reader would have seen in three digests. It counts
 * *trailing* checkpoints only: one week ahead resets it, because a gap that has closed is not a gap
 * that is still open.
 *
 * A young log can show a negative gap and still not be flagged: with two sessions there are two
 * weekly checkpoints, and `weeks >= flagWeeks` is a claim about history the log does not have yet.
 */
export function trackGap({
  sessions = [],
  base,
  bench = null,
  intervalDays = 7,
  flagWeeks = DEFAULT_FLAG_WEEKS,
} = {}) {
  const ticker = bench?.ticker ?? 'SPY';
  if (!Number.isFinite(base) || base <= 0) return { ok: false, ticker, reason: 'no usable starting equity' };
  if (!sessions.length) return { ok: false, ticker, reason: 'no sessions to compare' };
  if (!bench?.ok) return { ok: false, ticker, reason: bench?.reason ?? 'no benchmark' };
  if (bench.points?.length !== sessions.length + 1) {
    return { ok: false, ticker, reason: 'the benchmark line does not line up with the log' };
  }

  const daily = sessions.map((s, i) => ({
    date: String(s.date).slice(0, 10),
    gapPp: ((s.equity - bench.points[i + 1]) / base) * 100,
  }));

  const end = daily[daily.length - 1].date;
  const weekly = [];
  for (let k = 0; ; k++) {
    const cutoff = shiftDays(end, -k * intervalDays);
    let idx = -1;
    for (let i = daily.length - 1; i >= 0; i--) {
      if (daily[i].date <= cutoff) {
        idx = i;
        break;
      }
    }
    if (idx < 0) break;
    // Two cutoffs can land on the same close when the log is thinner than a week; that is one week.
    if (weekly.length && weekly[weekly.length - 1].date === daily[idx].date) break;
    weekly.push(daily[idx]);
    if (idx === 0) break;
  }
  weekly.reverse();

  const last = daily[daily.length - 1];
  let streak = 0;
  for (let i = weekly.length - 1; i >= 0; i--) {
    if (weekly[i].gapPp < 0) streak += 1;
    else break;
  }
  const trailing = weekly.slice(weekly.length - streak);

  return {
    ok: true,
    ticker,
    base,
    from: daily[0].date,
    to: last.date,
    /** Both percentages are from the same `base`, which is what makes the subtraction legitimate. */
    botPct: (sessions[sessions.length - 1].equity / base - 1) * 100,
    benchPct: (bench.points[bench.points.length - 1] / base - 1) * 100,
    gapPp: last.gapPp,
    /** Oldest first: one entry per week of the log, at the last close on or before its cutoff. */
    weekly,
    weeks: weekly.length,
    flagWeeks,
    streak: {
      weeks: streak,
      since: streak ? trailing[0].date : null,
      worstPp: streak ? Math.min(...trailing.map((p) => p.gapPp)) : null,
    },
    flagged: streak >= flagWeeks,
  };
}
