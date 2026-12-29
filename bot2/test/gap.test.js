import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_FLAG_WEEKS, alignBenchmark, trackGap } from '../src/benchmark.js';
import { paperStats, renderForwardReport, renderGapLine } from '../src/paper.js';

/**
 * The gap is the one number in the forward report that is not derived from the log, and the one
 * claim that can be wrong in an expensive way: "behind the index for a month" turns a strategy
 * decision into a reaction. So these tests pin three things — the subtraction uses one starting
 * dollar for both sides, the streak counts weekly closes rather than sessions, and a log too short
 * to have a month of history cannot be accused of having one.
 */

const cfg = { startingEquity: 575, benchmark: 'SPY', universe: ['AAA', 'BBB'], risk: {} };

const genesis = {
  type: 'genesis',
  version: 1,
  loggedAt: '2026-10-01T22:00:00.000Z',
  startDate: '2026-10-02',
  startingEquity: 575,
  paramsHash: 'p1',
  configHash: 'c1',
  engineHash: 'e1',
  hash: '0'.repeat(64),
};

const session = (date, equity, over = {}) => ({
  type: 'session',
  version: 1,
  date,
  forward: true,
  equity,
  cash: equity,
  exposure: 0,
  positions: [],
  orders: [],
  fills: [],
  closed: [],
  regime: 'on',
  basket: [],
  hash: 'a'.repeat(64),
  ...over,
});

/** Weekly closes; a 1% rise is `spy(500, 1.01)` per week. */
function bars(entries) {
  return Object.entries(entries).map(([date, close]) => ({ date, close }));
}

const series = (dates, equity) => dates.map((d) => session(d, equity));

const WEEKLY = ['2026-10-02', '2026-10-09', '2026-10-16', '2026-10-23', '2026-10-30'];

test('the gap is one subtraction, so the report and the chart cannot disagree', () => {
  // $575 of SPY from the first session's close, and an account that made a little more.
  const bench = alignBenchmark({
    sessions: series(WEEKLY, 575),
    base: 575,
    bars: bars({ '2026-10-02': 500, '2026-10-09': 505, '2026-10-16': 510, '2026-10-23': 515, '2026-10-30': 520 }),
  });
  const gap = trackGap({
    sessions: [580, 585, 590, 600, 610].map((e, i) => session(WEEKLY[i], e)),
    base: 575,
    bench,
  });

  assert.equal(gap.ok, true);
  assert.ok(Math.abs(gap.botPct - (610 / 575 - 1) * 100) < 1e-9);
  assert.ok(Math.abs(gap.benchPct - 4) < 1e-9, 'SPY 500 → 520 is +4% over the same window');
  assert.ok(
    Math.abs(gap.gapPp - (gap.botPct - gap.benchPct)) < 1e-9,
    'the gap is the difference of the two percentages, not a separately rounded ratio',
  );
  assert.ok(Math.abs(gap.gapPp - ((610 - 598) / 575) * 100) < 1e-9, 'and it equals the dollars per base');
  assert.equal(gap.from, '2026-10-02');
  assert.equal(gap.to, '2026-10-30');
  assert.equal(gap.weeks, 5);
  assert.equal(gap.streak.weeks, 0, 'ahead every week is no streak');
  assert.equal(gap.flagged, false);
});

test('a run of weekly closes behind the index is flagged, and the streak names where it began', () => {
  const bench = alignBenchmark({
    sessions: series(WEEKLY, 575),
    base: 575,
    bars: bars({ '2026-10-02': 500, '2026-10-09': 510, '2026-10-16': 520, '2026-10-23': 530, '2026-10-30': 540 }),
  });
  const gap = trackGap({ sessions: series(WEEKLY, 570), base: 575, bench });

  assert.ok(gap.gapPp < 0);
  assert.equal(gap.weeks, 5);
  assert.equal(gap.streak.weeks, 5);
  assert.equal(gap.streak.since, '2026-10-02', 'the streak starts at the oldest checkpoint, not today');
  assert.ok(
    Math.abs(gap.streak.worstPp - Math.min(...gap.weekly.map((p) => p.gapPp))) < 1e-9,
    'the worst week is reported, not the latest',
  );
  assert.equal(gap.flagged, true, `${DEFAULT_FLAG_WEEKS} weeks behind is a pattern`);
});

test('a log too young to have a month of history is not accused of trailing for one', () => {
  const bench = alignBenchmark({
    sessions: series(WEEKLY.slice(-2), 575),
    base: 575,
    bars: bars({ '2026-10-23': 500, '2026-10-30': 520 }),
  });
  const gap = trackGap({ sessions: series(WEEKLY.slice(-2), 570), base: 575, bench });

  assert.equal(gap.weeks, 2);
  assert.equal(gap.streak.weeks, 2);
  assert.equal(gap.flagged, false, 'two closes behind is not "several weeks"');

  // Even one session can be behind; it still cannot be behind for weeks.
  const one = trackGap({
    sessions: [session('2026-10-30', 550)],
    base: 575,
    bench: alignBenchmark({ sessions: [session('2026-10-30', 550)], base: 575, bars: bars({ '2026-10-30': 500 }) }),
  });
  assert.ok(one.gapPp < -4, 'the edge is behind on the day');
  assert.equal(one.weeks, 1);
  assert.equal(one.flagged, false);
});

test('the streak is trailing only: one week ahead resets it', () => {
  const bench = alignBenchmark({
    sessions: series(WEEKLY, 575),
    base: 575,
    bars: bars({ '2026-10-02': 500, '2026-10-09': 510, '2026-10-16': 520, '2026-10-23': 530, '2026-10-30': 540 }),
  });

  // Behind for four weeks, ahead on the last one: the gap has closed, so nothing is flagged.
  const recovered = trackGap({
    sessions: [session(WEEKLY[0], 570), session(WEEKLY[1], 575), session(WEEKLY[2], 580), session(WEEKLY[3], 585), session(WEEKLY[4], 640)],
    base: 575,
    bench,
  });
  assert.ok(recovered.weekly[4].gapPp > 0);
  assert.equal(recovered.streak.weeks, 0);
  assert.equal(recovered.flagged, false);

  // Ahead early, behind at the last two: a streak of two, which is not yet the flag.
  const late = trackGap({
    sessions: [session(WEEKLY[0], 640), session(WEEKLY[1], 640), session(WEEKLY[2], 640), session(WEEKLY[3], 605), session(WEEKLY[4], 600)],
    base: 575,
    bench,
  });
  assert.equal(late.streak.weeks, 2);
  assert.equal(late.streak.since, '2026-10-23');
  assert.equal(late.flagged, false);
});

test('checkpoints are weekly, and a gap in the log does not invent weeks', () => {
  // A log shorter than a week has one close to look back at, not two.
  const short = ['2026-10-28', '2026-10-29', '2026-10-30'];
  const bench = alignBenchmark({
    sessions: series(short, 575),
    base: 575,
    bars: bars({ '2026-10-28': 500, '2026-10-29': 505, '2026-10-30': 510 }),
  });
  assert.equal(trackGap({ sessions: series(short, 575), base: 575, bench }).weeks, 1);

  // Five weeks of calendar with two closes in it is two weeks of history, not five.
  const sparse = ['2026-10-01', '2026-10-30'];
  const gappy = alignBenchmark({
    sessions: series(sparse, 575),
    base: 575,
    bars: bars({ '2026-10-01': 500, '2026-10-30': 510 }),
  });
  const gap = trackGap({ sessions: series(sparse, 575), base: 575, bench: gappy });
  assert.equal(gap.weeks, 2);
  assert.deepEqual(
    gap.weekly.map((p) => p.date),
    ['2026-10-01', '2026-10-30'],
    'oldest first, one per week, at the last close on or before each cutoff',
  );
});

test('a series that does not line up with the log is refused, not compared', () => {
  const bench = alignBenchmark({
    sessions: series(WEEKLY, 575),
    base: 575,
    bars: bars({ '2026-10-02': 500, '2026-10-09': 505, '2026-10-16': 510, '2026-10-23': 515, '2026-10-30': 520 }),
  });
  const logged = series(WEEKLY, 575);

  const short = trackGap({ sessions: logged, base: 575, bench: { ...bench, points: bench.points.slice(0, 3) } });
  assert.equal(short.ok, false);
  assert.match(short.reason, /does not line up/);

  assert.match(trackGap({ sessions: logged, base: 575, bench: null }).reason, /no benchmark/);
  assert.match(trackGap({ sessions: logged, base: 575, bench: { ok: false, ticker: 'SPY', reason: 'no cached bars' } }).reason, /no cached bars/);
  assert.match(trackGap({ sessions: [], base: 575, bench }).reason, /no sessions/);
  assert.equal(trackGap({ sessions: logged, base: 0, bench }).ok, false);
});

test('the forward report states the gap, and flags a month behind the index', () => {
  const records = [genesis, ...WEEKLY.map((d) => session(d, 570))];
  const bench = alignBenchmark({
    sessions: series(WEEKLY, 575),
    base: 575,
    bars: bars({ '2026-10-02': 500, '2026-10-09': 510, '2026-10-16': 520, '2026-10-23': 530, '2026-10-30': 540 }),
  });
  const gap = trackGap({ sessions: series(WEEKLY, 570), base: 575, bench });
  const md = renderForwardReport({ stats: paperStats(records, cfg), records, file: 'state/paper-log.jsonl', gap });

  assert.match(md, /## Gap to SPY/);
  assert.match(md, new RegExp(`\\| Bot, ${gap.from} → ${gap.to} \\| -0\\.87% \\|`));
  assert.match(md, /\| SPY, same window \| \+8\.00% \|/);
  assert.match(md, /\*\*Cumulative gap\*\* \| \*\*-8\.87 pp\*\*/);
  assert.match(md, /Weekly closes: 10-02 -0\.87 pp · 10-09 -2\.87 pp/);
  assert.match(md, /\*\*Behind SPY 5 weeks running\*\*/);
  assert.match(md, /since 2026-10-02/);
  assert.match(md, /flags after 3 behind/);
});

test('an ahead-of-index log carries the numbers without the flag', () => {
  const rising = [600, 620, 640, 660, 680];
  const records = [genesis, ...rising.map((e, i) => session(WEEKLY[i], e))];
  const bench = alignBenchmark({
    sessions: series(WEEKLY, 575),
    base: 575,
    bars: bars({ '2026-10-02': 500, '2026-10-09': 505, '2026-10-16': 510, '2026-10-23': 515, '2026-10-30': 520 }),
  });
  const gap = trackGap({ sessions: rising.map((e, i) => session(WEEKLY[i], e)), base: 575, bench });
  const md = renderForwardReport({ stats: paperStats(records, cfg), records, file: 'log.jsonl', gap });

  assert.match(md, /\*\*Cumulative gap\*\* \| \*\*\+14\.26 pp\*\*/);
  assert.doesNotMatch(md, /Behind SPY/, 'nothing is flagged for a log that is ahead');
});

test('the terminal line says the same gap the report does', () => {
  const bench = alignBenchmark({
    sessions: series(WEEKLY, 575),
    base: 575,
    bars: bars({ '2026-10-02': 500, '2026-10-09': 510, '2026-10-16': 520, '2026-10-23': 530, '2026-10-30': 540 }),
  });
  const gap = trackGap({ sessions: series(WEEKLY, 570), base: 575, bench });
  const line = renderGapLine(gap);

  assert.equal(
    line,
    'vs SPY:   +8.00% same window · cumulative gap -8.87 pp over 5 weeks · behind 5 weeks running',
  );
  // The label column is the summary's, so the value lands under `Equity:` and `Account:`.
  assert.equal(line.indexOf('+8.00'), 'Equity:   '.length, 'value starts in the shared column');
  // Whatever the report says the gap is, the line says — they format one `trackGap` result.
  assert.ok(line.includes(`${signOf(gap.gapPp)} pp`));
});

test('the terminal line drops the streak when there is not one, and counts one week as a week', () => {
  const rising = [600, 620, 640, 660, 680];
  const bench = alignBenchmark({
    sessions: series(WEEKLY, 575),
    base: 575,
    bars: bars({ '2026-10-02': 500, '2026-10-09': 505, '2026-10-16': 510, '2026-10-23': 515, '2026-10-30': 520 }),
  });
  const ahead = trackGap({ sessions: rising.map((e, i) => session(WEEKLY[i], e)), base: 575, bench });
  const line = renderGapLine(ahead);
  assert.match(line, /\+4\.00% same window/, 'SPY 500 → 520 over the same window');
  assert.match(line, /over 5 weeks/);
  assert.doesNotMatch(line, /behind/, 'ahead of the index is not a streak to report');

  // One close is "1 week", not "1 weeks" and not a bare number that reads like a record.
  const one = trackGap({
    sessions: [session('2026-10-30', 550)],
    base: 575,
    bench: alignBenchmark({ sessions: [session('2026-10-30', 550)], base: 575, bars: bars({ '2026-10-30': 500 }) }),
  });
  assert.match(renderGapLine(one), /cumulative gap -[\d.]+ pp over 1 week$/);
});

test('a gap that could not be measured is printed with its reason, never skipped', () => {
  // A missing cache, a stale cache and an unpriced session all come through as `ok: false`.
  assert.equal(
    renderGapLine({ ok: false, ticker: 'SPY', reason: 'no cached bars at data/SPY.json' }),
    'vs SPY:   not measured — no cached bars at data/SPY.json',
  );
  // And a report rendered before any comparison was attempted still says so, in its own column.
  assert.equal(renderGapLine(null), 'vs SPY:   not measured — no sessions to compare yet');
  // `undefined` (no gap passed at all) is the same state, not a crash.
  assert.match(renderGapLine(undefined), /not measured — no sessions to compare yet/);
});

/** The line's own `+1.23` / `-1.23` form, so the assertion does not re-round the number itself. */
function signOf(n) {
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}`;
}

test('a report with no benchmark says so instead of dropping the section', () => {
  const records = [genesis, session('2026-10-30', 575)];
  const stats = paperStats(records, cfg);

  const refused = renderForwardReport({
    stats,
    records,
    file: 'log.jsonl',
    gap: trackGap({ sessions: [session('2026-10-30', 575)], base: 575, bench: null }),
  });
  assert.match(refused, /## Gap to SPY/);
  assert.match(refused, /Not measured — no benchmark\./);
  assert.doesNotMatch(refused, /Cumulative gap/);

  const absent = renderForwardReport({ stats, records, file: 'log.jsonl' });
  assert.match(absent, /Not measured — the comparison was never attempted/);
});
