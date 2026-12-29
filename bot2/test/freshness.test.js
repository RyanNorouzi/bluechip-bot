import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  freshness,
  freshnessLine,
  heartbeatLines,
  readHeartbeat,
  recordRun,
  writeHeartbeat,
  localDate,
} from '../src/freshness.js';

const genesis = (over = {}) => ({
  type: 'genesis',
  version: 1,
  loggedAt: '2022-01-03T22:00:00.000Z',
  startDate: '2022-01-03',
  startingEquity: 575,
  ...over,
});

const session = (date, over = {}) => ({
  type: 'session',
  version: 1,
  date,
  forward: true,
  equity: 575,
  cash: 575,
  exposure: 0,
  positions: [],
  orders: [],
  fills: [],
  closed: [],
  ...over,
});

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-fresh-')), 'hb.json');

/** Local wall-clock dates, so the verdict does not depend on the machine's zone. */
const at = (y, m, d, h = 22) => new Date(y, m - 1, d, h, 0, 0);

test('a log whose last session is the newest bar is current', () => {
  const f = freshness({
    calendar: ['2022-01-03', '2022-01-04'],
    records: [genesis(), session('2022-01-03'), session('2022-01-04')],
    heartbeat: { lastSuccessAt: at(2022, 1, 4).toISOString(), consecutiveFailures: 0 },
    schedule: { installed: true, detail: 'daily at 18:00 local' },
    now: at(2022, 1, 4),
  });
  assert.equal(f.state, 'current');
  assert.equal(f.ok, true);
  assert.equal(f.behindSessions, 0);
  assert.match(freshnessLine(f), /CURRENT/);
});

test("today's bar not being logged yet is 'behind', not a fault", () => {
  const f = freshness({
    calendar: ['2022-01-03', '2022-01-04'],
    records: [genesis(), session('2022-01-03')],
    now: at(2022, 1, 4, 17), // 17:00 local, before the evening run
  });
  assert.equal(f.state, 'behind');
  assert.equal(f.ok, false);
  assert.deepEqual(f.behind, ['2022-01-04']);
  assert.match(f.headline, /run is due/);
});

test('a bar that has sat unlogged for days is stalled, and says why', () => {
  const hb = recordRun(null, {
    outcome: 'failed',
    at: at(2022, 1, 6),
    frontier: '2022-01-04',
    error: 'Yahoo SPY: HTTP 503',
  });
  const f = freshness({
    calendar: ['2022-01-03', '2022-01-04'],
    records: [genesis(), session('2022-01-03')],
    heartbeat: hb,
    schedule: { installed: true, detail: 'daily at 18:00 local' },
    now: at(2022, 1, 6),
  });
  assert.equal(f.state, 'stalled');
  assert.equal(f.ok, false);
  assert.match(f.headline, /503/);
  assert.match(freshnessLine(f), /STALLED/);
});

test('a quiet feed is flagged even though the log is technically current', () => {
  const f = freshness({
    calendar: ['2022-01-03', '2022-01-04'],
    records: [genesis(), session('2022-01-03'), session('2022-01-04')],
    heartbeat: { frontier: '2022-01-04', frontierSince: '2022-01-04T23:00:00.000Z' },
    now: at(2022, 1, 20),
  });
  assert.equal(f.state, 'current');
  assert.equal(f.feedStale, true);
  assert.ok(f.frontierAgeDays >= 15);
  assert.match(f.headline, /check the feed/);
});

test('a broken chain outranks every other verdict', () => {
  const f = freshness({
    calendar: ['2022-01-04'],
    records: [genesis(), session('2022-01-04')],
    chainProblem: 'record 2 has changed since it was written',
    now: at(2022, 1, 4),
  });
  assert.equal(f.state, 'broken');
  assert.equal(f.ok, false);
});

test('no sessions means empty, not current', () => {
  const f = freshness({ calendar: ['2022-01-04'], records: [], now: at(2022, 1, 4) });
  assert.equal(f.state, 'empty');
  assert.equal(f.ok, false);
});

test('the heartbeat counts failures and clears them on success', () => {
  let hb = recordRun(null, { outcome: 'failed', at: at(2022, 1, 4), error: 'boom' });
  assert.equal(hb.consecutiveFailures, 1);
  assert.equal(hb.lastSuccessAt, null);
  assert.equal(hb.frontier, null);

  hb = recordRun(hb, { outcome: 'failed', at: at(2022, 1, 5), error: 'boom again' });
  assert.equal(hb.consecutiveFailures, 2);
  assert.equal(hb.history.length, 2);
  assert.equal(hb.history[0].error, 'boom again');

  hb = recordRun(hb, { outcome: 'appended', at: at(2022, 1, 6), frontier: '2022-01-06', appended: ['2022-01-06'] });
  assert.equal(hb.consecutiveFailures, 0);
  assert.equal(hb.lastError, null);
  assert.equal(hb.lastSuccessAt, at(2022, 1, 6).toISOString());
  assert.deepEqual(hb.lastAppended, ['2022-01-06']);
  assert.equal(hb.runs, 3);
});

test('frontierSince moves only when the frontier does', () => {
  let hb = recordRun(null, { outcome: 'current', at: at(2022, 1, 4), frontier: '2022-01-04' });
  const first = hb.frontierSince;
  assert.equal(first, at(2022, 1, 4).toISOString());

  hb = recordRun(hb, { outcome: 'current', at: at(2022, 1, 5), frontier: '2022-01-04' });
  assert.equal(hb.frontierSince, first, 'same frontier, same timestamp — a quiet feed stays visible');

  hb = recordRun(hb, { outcome: 'appended', at: at(2022, 1, 6), frontier: '2022-01-06', appended: ['2022-01-06'] });
  assert.equal(hb.frontierSince, at(2022, 1, 6).toISOString());
});

test('the engine fingerprint is carried between runs instead of being recomputed', () => {
  let hb = recordRun(null, { outcome: 'current', at: at(2022, 1, 4), engineHash: 'aaaa' });
  assert.equal(hb.engineHash, 'aaaa');
  hb = recordRun(hb, { outcome: 'current', at: at(2022, 1, 4) });
  assert.equal(hb.engineHash, 'aaaa', 'a caller that does not supply one does not erase it');
  hb = recordRun(hb, { outcome: 'current', at: at(2022, 1, 5), engineHash: 'bbbb' });
  assert.equal(hb.engineHash, 'bbbb', 'a changed fingerprint replaces it, so the warning fires once');
});

test('history is bounded', () => {
  let hb = null;
  for (let i = 0; i < 30; i++) hb = recordRun(hb, { outcome: 'current', at: at(2022, 1, 4), frontier: '2022-01-04' });
  assert.equal(hb.history.length, 20);
  assert.equal(hb.runs, 30);
});

test('the heartbeat survives a round trip and a corrupt file is not fatal', () => {
  const file = tmp();
  const hb = recordRun(null, { outcome: 'appended', at: at(2022, 1, 4), frontier: '2022-01-04', appended: ['2022-01-04'] });
  writeHeartbeat(file, hb);
  assert.deepEqual(readHeartbeat(file), hb);

  fs.writeFileSync(file, 'not json');
  assert.equal(readHeartbeat(file), null);
  assert.equal(readHeartbeat(path.join(path.dirname(file), 'missing.json')), null);
});

test('the offline summary names the failures and the last run', () => {
  const hb = recordRun(null, { outcome: 'failed', at: at(2022, 1, 4), error: 'HTTP 503' });
  const lines = heartbeatLines(hb, at(2022, 1, 4)).join('\n');
  assert.match(lines, /last attempt/);
  assert.match(lines, /FAILING/);
  assert.match(lines, /HTTP 503/);
  assert.match(heartbeatLines(null).join('\n'), /never/);
});

test('local date is the machine clock, not UTC', () => {
  assert.equal(localDate(new Date(2022, 0, 4, 23, 30)), '2022-01-04');
});
