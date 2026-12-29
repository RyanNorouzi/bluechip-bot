import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { alignBenchmark, loadBenchmark, readCachedBars } from '../src/benchmark.js';

/**
 * The benchmark is the one number on the digest that does not come from the log, so it carries the
 * risk of being compared against the wrong thing: a different window, a stale cache, a price
 * mistaken for a return. These tests pin the alignment — same money, same dates, or nothing.
 */

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-bench-'));

function cache(dir, bars, ticker = 'SPY') {
  fs.writeFileSync(
    path.join(dir, `${ticker}.json`),
    JSON.stringify({ ticker, years: 6, fetchedAt: 1_793_548_733_768, bars }),
  );
  return dir;
}

const s = (date) => ({ type: 'session', date, forward: true, equity: 575 });

test('the cache is read as-is, and a missing or broken file is a reason rather than a throw', () => {
  const dir = cache(tmpDir(), [
    { date: '2026-10-29', close: 500 },
    { date: '2026-10-30', close: 510 },
  ]);
  const ok = readCachedBars({ cacheDir: dir });
  assert.equal(ok.ok, true);
  assert.equal(ok.bars.length, 2);
  assert.equal(ok.fetchedAt, 1_793_548_733_768, 'the cache timestamp travels with the bars');

  const none = readCachedBars({ cacheDir: path.join(dir, 'nope') });
  assert.equal(none.ok, false);
  assert.match(none.reason, /no cached SPY bars/);

  const broken = tmpDir();
  fs.writeFileSync(path.join(broken, 'SPY.json'), '{not json');
  assert.equal(readCachedBars({ cacheDir: broken }).ok, false);

  const empty = cache(tmpDir(), []);
  assert.match(readCachedBars({ cacheDir: empty }).reason, /no bars/);
});

test('the benchmark is the same money in the index, anchored at the first session', () => {
  const bars = [
    // Deliberately before the log: a bar the account never held must not set the origin.
    { date: '2026-10-01', close: 400 },
    { date: '2026-10-28', close: 500 },
    { date: '2026-10-29', close: 505 },
    { date: '2026-10-30', close: 510 },
  ];
  const sessions = [s('2026-10-28'), s('2026-10-29'), s('2026-10-30')];
  const bench = alignBenchmark({ sessions, base: 575, bars });

  assert.equal(bench.ok, true);
  assert.deepEqual(bench.points, [575, 575, 580.75, 586.5], 'point 0 is the base, then $575 of SPY');
  assert.equal(bench.from, '2026-10-28');
  assert.equal(bench.to, '2026-10-30');
  assert.ok(Math.abs(bench.returnPct - 2) < 1e-9, '586.50 → +2% over the log, not from the 400 bar');
});

test('one date without a close drops the whole line instead of stretching over the gap', () => {
  const bars = [
    { date: '2026-10-28', close: 500 },
    { date: '2026-10-30', close: 510 },
  ];
  const bench = alignBenchmark({ sessions: [s('2026-10-28'), s('2026-10-29'), s('2026-10-30')], base: 575, bars });
  assert.equal(bench.ok, false);
  assert.match(bench.reason, /2026-10-29/, 'the missing date is named');
  assert.equal(bench.points, undefined, 'and nothing half-drawn is handed back');

  const noFirst = alignBenchmark({ sessions: [s('2026-10-01')], base: 575, bars });
  assert.equal(noFirst.ok, false);
  assert.match(noFirst.reason, /no SPY close on 2026-10-01/);
});

test('nonsense inputs are refused, not compared', () => {
  const bars = [{ date: '2026-10-28', close: 500 }];
  assert.equal(alignBenchmark({ sessions: [s('2026-10-28')], base: 0, bars }).ok, false);
  assert.equal(alignBenchmark({ sessions: [s('2026-10-28')], base: NaN, bars }).ok, false);
  assert.match(alignBenchmark({ sessions: [], base: 575, bars }).reason, /no sessions/);
  assert.match(alignBenchmark({ sessions: [s('2026-10-28')], base: 575, bars: [] }).reason, /no cached bars/);

  const zero = alignBenchmark({ sessions: [s('2026-10-28')], base: 575, bars: [{ date: '2026-10-28', close: 0 }] });
  assert.equal(zero.ok, false, 'a zero close cannot be divided by');
});

test('no cache directory configured means no line, and no disk access', () => {
  const bench = loadBenchmark({ sessions: [s('2026-10-28')], base: 575 });
  assert.equal(bench.ok, false);
  assert.match(bench.reason, /no cache directory/);

  const dir = cache(tmpDir(), [{ date: '2026-10-28', close: 500 }]);
  const loaded = loadBenchmark({ sessions: [s('2026-10-28')], base: 575, cacheDir: dir });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.points[0], 575);
});
