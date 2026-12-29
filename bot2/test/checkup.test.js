import test from 'node:test';
import assert from 'node:assert/strict';

import { LEVELS, runCheckup, renderCheckup, renderCheckupMarkdown } from '../src/checkup.js';
import { engineFingerprint, policyHashes } from '../src/paper.js';

/**
 * The checkup's job is to be honest about degrees: "a bar arrived today and the run has not fired
 * yet" is not a fault, "the chain does not verify" is. These tests are mostly about that line.
 */

const cfg = {
  startingEquity: 575,
  benchmark: 'SPY',
  universe: ['AAA', 'BBB', 'CCC'],
  risk: { riskPerTrade: 0.015, maxPositions: 3 },
  costs: { commission: 1, slippageBps: 5 },
};

const PARAMS = { topK: 3, momWindow: 126, skipWindow: 5, smaTrend: 200 };
const HASHES = policyHashes({ params: PARAMS, cfg });

const genesis = (over = {}) => ({
  type: 'genesis',
  version: 1,
  loggedAt: '2022-01-03T22:00:00.000Z',
  startDate: '2022-01-03',
  startingEquity: 575,
  paramsHash: HASHES.paramsHash,
  configHash: HASHES.configHash,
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

/** Local wall clock, so the verdicts do not depend on the machine's zone. */
const at = (y, m, d, h = 22) => new Date(y, m - 1, d, h, 0, 0);

const base = (over = {}) => ({
  records: [genesis(), session('2022-01-06'), session('2022-01-07')],
  calendar: ['2022-01-05', '2022-01-06', '2022-01-07'],
  heartbeat: {
    lastSuccessAt: at(2022, 1, 7, 18).toISOString(),
    lastOutcome: 'current',
    consecutiveFailures: 0,
    engineHash: engineFingerprint(),
  },
  schedule: { installed: true, detail: 'daily at 18:00 local', nextRun: '2022-01-10T22:00:00.000Z' },
  launcher: { file: 'tools/paper-tick.cmd', exists: true },
  lock: null,
  brain: { params: PARAMS },
  cfg,
  paths: { log: 'state/paper-log.jsonl', tickLog: 'logs/paper-tick.log' },
  now: at(2022, 1, 7),
  ...over,
});

const ids = (r) => r.checks.map((c) => c.id);
const check = (r, id) => r.checks.find((c) => c.id === id);
const actions = (r) => r.actions.map((a) => a.action);

test('a current log on a working schedule is healthy, with nothing to do', () => {
  const r = runCheckup(base());
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'healthy');
  assert.equal(r.counts.fail, 0);
  assert.equal(r.counts.warn, 0);
  assert.equal(check(r, 'freshness').level, 'ok');
  assert.deepEqual(r.actions, []);
  assert.match(renderCheckup(r), /Nothing to do\./);
});

test('every check reports, in a stable order, even when all is well', () => {
  const r = runCheckup(base());
  assert.deepEqual(ids(r), [
    'chain',
    'freshness',
    'schedule',
    'launcher',
    'runs',
    'policy',
    'engine',
    'lock',
    'feed',
    'coverage',
  ]);
});

test("today's bar awaiting the nightly run is a note, not a fault", () => {
  // The bar for the 8th exists, and it is still the 8th: the scheduled run has not fired yet.
  const r = runCheckup(
    base({ calendar: ['2022-01-05', '2022-01-06', '2022-01-07', '2022-01-08'], now: at(2022, 1, 8, 9) }),
  );
  assert.equal(r.freshness.state, 'behind');
  assert.equal(check(r, 'freshness').level, 'note');
  assert.equal(r.ok, true, 'a pending nightly run is not something to act on');
  assert.equal(r.counts.warn, 0);
});

test('a bar that has been sitting there for days is a failure with an action', () => {
  const r = runCheckup(
    base({ calendar: ['2022-01-05', '2022-01-06', '2022-01-07', '2022-01-10'], now: at(2022, 1, 12) }),
  );
  assert.equal(r.freshness.state, 'stalled');
  assert.equal(check(r, 'freshness').level, 'fail');
  assert.equal(r.ok, false);
  assert.ok(actions(r).some((a) => a.startsWith('npm run paper')));
});

test('a broken chain fails once, and freshness declines to guess', () => {
  const r = runCheckup(base({ chainProblem: 'record 1 has changed since it was written' }));
  assert.equal(check(r, 'chain').level, 'fail');
  assert.equal(check(r, 'freshness').level, 'note');
  assert.match(check(r, 'freshness').message, /skipped/);
  assert.equal(r.counts.fail, 1);
});

test('an unregistered job is a warning that names the command', () => {
  const r = runCheckup(base({ schedule: { installed: false, detail: null, nextRun: null } }));
  assert.equal(check(r, 'schedule').level, 'warn');
  assert.equal(r.ok, false);
  assert.ok(actions(r).includes('npm run schedule -- install'));
});

test('a registered job pointing at a missing launcher is a failure', () => {
  const r = runCheckup(base({ launcher: { file: 'tools/paper-tick.cmd', exists: false } }));
  assert.equal(check(r, 'launcher').level, 'fail');
  assert.match(check(r, 'launcher').message, /every scheduled run will fail/);
  assert.ok(actions(r).includes('npm run schedule -- install'));
});

test('consecutive failed runs are reported with the error and the tick log', () => {
  const r = runCheckup(
    base({
      heartbeat: {
        lastSuccessAt: null,
        lastOutcome: 'failed',
        consecutiveFailures: 3,
        lastError: 'state/paper-log.jsonl is held by another run',
        engineHash: engineFingerprint(),
      },
    }),
  );
  assert.equal(check(r, 'runs').level, 'warn');
  assert.match(check(r, 'runs').message, /3 run\(s\) failed in a row/);
  assert.match(check(r, 'runs').message, /held by another run/);
  assert.ok(actions(r).some((a) => a.includes('paper-tick.log')));
});

test('a run that has never succeeded is a warning, not silence', () => {
  const r = runCheckup(base({ heartbeat: null }));
  assert.equal(check(r, 'runs').level, 'warn');
  assert.match(check(r, 'runs').message, /nothing has executed the tick/);
});

test('a brain that drifted from the frozen policy is a failure before the tick finds out', () => {
  const r = runCheckup(base({ brain: { params: { ...PARAMS, topK: 4 } } }));
  assert.equal(check(r, 'policy').level, 'fail');
  assert.match(check(r, 'policy').message, /parameters changed/);
  assert.ok(actions(r).some((a) => a.includes('--new')));
});

test('a changed account config is reported too, not just the parameters', () => {
  const r = runCheckup(base({ cfg: { ...cfg, startingEquity: 1000 } }));
  assert.equal(check(r, 'policy').level, 'fail');
  assert.match(check(r, 'policy').message, /account config changed/);
});

test('a changed engine is a warning, because records either side came from different rules', () => {
  const r = runCheckup(
    base({ heartbeat: { ...base().heartbeat, engineHash: 'deadbeefdeadbeef' } }),
  );
  assert.equal(check(r, 'engine').level, 'warn');
  assert.match(check(r, 'engine').message, /deadbeefdeadbeef → /);
});

test('a run in progress is a note; a lock left by a dead run is a warning', () => {
  const live = runCheckup(base({ lock: { file: 'state/paper-log.jsonl.lock', ageMs: 4_000 } }));
  assert.equal(check(live, 'lock').level, 'note');
  assert.equal(live.ok, true);

  const dead = runCheckup(base({ lock: { file: 'state/paper-log.jsonl.lock', ageMs: 90 * 60_000 } }));
  assert.equal(check(dead, 'lock').level, 'warn');
  assert.ok(actions(dead).some((a) => a.startsWith('delete ')));
});

test('a quiet feed is caught even though the log looks current', () => {
  const r = runCheckup(
    base({ calendar: ['2022-01-05', '2022-01-06', '2022-01-07'], now: at(2022, 1, 20) }),
  );
  assert.equal(check(r, 'feed').level, 'warn');
  assert.match(check(r, 'feed').message, /frontier has not moved since 2022-01-07/);
});

test('an unreachable feed is reported as such, and current is not claimed', () => {
  const r = runCheckup(base({ calendar: [], dataError: 'Yahoo SPY: fetch failed' }));
  assert.equal(check(r, 'feed').level, 'warn');
  assert.equal(check(r, 'freshness').level, 'warn');
  assert.match(check(r, 'freshness').message, /not verified against the feed/);
  assert.equal(r.ok, false);
});

test('prices served from an old cache are flagged without blaming the log', () => {
  const r = runCheckup(base({ staleTickers: ['AAA', 'BBB'] }));
  assert.equal(check(r, 'feed').level, 'warn');
  assert.match(check(r, 'feed').message, /2 name\(s\) came from an old cache/);
  assert.equal(check(r, 'freshness').level, 'ok', 'a cache fallback still answers the freshness question');
});

test('recent catch-up sessions weaken the evidence and are called out', () => {
  const r = runCheckup(
    base({
      records: [
        genesis(),
        session('2022-01-04'),
        session('2022-01-05'),
        session('2022-01-06', { forward: false }),
        session('2022-01-07', { forward: false }),
      ],
    }),
  );
  assert.equal(check(r, 'coverage').level, 'warn');
  assert.match(check(r, 'coverage').message, /2 of the last 4 were written after the fact/);
});

test('an old catch-up inside a mostly forward log stays a note', () => {
  const r = runCheckup(
    base({
      records: [
        genesis(),
        session('2022-01-03', { forward: false }),
        session('2022-01-04'),
        session('2022-01-05'),
        session('2022-01-06'),
        session('2022-01-07'),
        session('2022-01-08'),
        session('2022-01-09'),
      ],
      calendar: ['2022-01-07', '2022-01-08', '2022-01-09'],
      now: at(2022, 1, 9),
    }),
  );
  assert.equal(check(r, 'coverage').level, 'note');
  assert.equal(r.ok, true);
});

test('an empty log is a failure with the command that opens it', () => {
  const r = runCheckup(base({ records: [], calendar: [] }));
  assert.equal(check(r, 'chain').level, 'fail');
  assert.ok(actions(r).includes('npm run paper'));
});

test('the report carries the account without inventing evidence from it', () => {
  const r = runCheckup(base({ records: [genesis(), session('2022-01-06', { equity: 600 }), session('2022-01-07', { equity: 640 })] }));
  assert.equal(r.account.sessions, 2);
  assert.equal(r.account.forward, 2);
  assert.equal(r.account.equity, 640);
  assert.ok(Math.abs(r.account.returnPct - (640 / 575 - 1) * 100) < 1e-9);
});

test('json output round-trips, and every level is one the exit code understands', () => {
  const r = runCheckup(base({ schedule: { installed: false, detail: null, nextRun: null } }));
  const parsed = JSON.parse(JSON.stringify(r));
  assert.deepEqual(parsed, r);
  for (const c of r.checks) assert.ok(c.level in LEVELS, `${c.id} has an unknown level`);
  assert.equal(parsed.verdict, 'needs attention');
});

test('the markdown report lists every check and every action', () => {
  const r = runCheckup(base({ schedule: { installed: false, detail: null, nextRun: null } }));
  const md = renderCheckupMarkdown(r);
  for (const c of r.checks) assert.ok(md.includes(`\`${c.id}\``), `${c.id} missing from the report`);
  assert.ok(md.includes('npm run schedule -- install'));
  assert.match(md, /needs attention/i);
});

test('a healthy report says so instead of listing fixes', () => {
  const md = renderCheckupMarkdown(runCheckup(base()));
  assert.match(md, /Nothing — the log is current\./);
  assert.doesNotMatch(renderCheckup(runCheckup(base())), /Needs attention:/);
});
