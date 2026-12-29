import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { config } from '../src/config.js';
import { runBot2 } from '../src/engine.js';
import {
  advancePaperLog,
  paperStats,
  readLog,
  replayCheck,
  verifyLog,
  hashRecord,
  policyHashes,
} from '../src/paper.js';

const BASE = '2022-01-03';

/** Weekday bars whose open equals the close (so a fill price can only come from the right bar). */
function barsFromCloses(closes, { start = BASE } = {}) {
  const bars = [];
  let d = new Date(`${start}T00:00:00Z`);
  let k = 0;
  while (k < closes.length) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) {
      const close = closes[k];
      bars.push({
        date: d.toISOString().slice(0, 10),
        open: close,
        high: close * 1.004,
        low: close * 0.996,
        close,
        volume: 1_000_000,
      });
      k += 1;
    }
    d = new Date(d.getTime() + 86_400_000);
  }
  return bars;
}

const geom = (n, start, ret) => Array.from({ length: n }, (_, i) => start * (1 + ret) ** i);

function tinyCfg() {
  return {
    ...config,
    startingEquity: 575,
    universe: ['AAA', 'BBB'],
    benchmark: 'SPY',
  };
}

const fastParams = (over = {}) => ({
  ...config.params,
  lookbackFast: 5,
  lookbackMid: 10,
  lookbackSlow: 20,
  skipRecent: 0,
  wFast: 1,
  wMid: 1,
  wSlow: 1,
  rebalanceDays: 5,
  topK: 1,
  stopAtrMult: 5,
  targetR: 0,
  trendSma: 50,
  ddBrakePct: 40,
  maxHoldDays: 0,
  ...over,
});

/** AAA is the strong name, BBB lags, SPY sets the regime. */
function market(n) {
  return {
    SPY: barsFromCloses(geom(n, 400, 0.0015)),
    AAA: barsFromCloses(geom(n, 100, 0.004)),
    BBB: barsFromCloses(geom(n, 80, 0.0005)),
  };
}

const tmpLog = () =>
  path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-paper-')), 'paper-log.jsonl');

const advance = (barsByTicker, { file, params = fastParams(), since = null, anchor = null } = {}) =>
  advancePaperLog({ barsByTicker, params, cfg: tinyCfg(), file, since, anchor });

test('the first run starts the log at the frontier and records a prediction, not a fill', () => {
  const file = tmpLog();
  const bars = market(80);
  const run = advance(bars, { file });

  assert.equal(run.records[0].type, 'genesis');
  assert.equal(run.records[0].startDate, run.sessions[0].date, 'genesis pins the first session');
  assert.equal(run.appended.length, 2, 'genesis + one session');

  const session = run.appended[1];
  assert.equal(session.forward, true, 'nothing after the frontier existed, so this is pre-registered');
  assert.deepEqual(session.fills, [], 'no bar after the decision, so nothing could have filled');
  assert.ok(session.orders.length > 0, 'the order for the next open is on the record');
  assert.equal(session.orders[0].side, 'buy');
  assert.deepEqual(
    session.signals.map((s) => s.ticker).sort(),
    ['AAA', 'BBB'],
    'every name in the universe is ranked, not just the picks',
  );
  assert.deepEqual(session.basket, ['AAA'], 'the strongest eligible name is the basket');

  // The account has not been marked yet: it is still the starting equity.
  assert.equal(session.equity, 575);
});

test('fills settle at the next open with slippage, and the order was already on the record', () => {
  const file = tmpLog();
  const first = advance(market(80), { file });
  const decidedOn = first.sessions[0].date;
  const ordered = first.appended[1].orders[0];

  const bars = market(81);
  const next = advance(bars, { file });
  const rec = next.appended.find((r) => r.type === 'session');

  assert.ok(rec, 'a second session was appended');
  const fill = rec.fills.find((f) => f.side === 'buy');
  assert.ok(fill, 'the queued order filled');
  assert.equal(fill.ticker, ordered.ticker);

  const bar = bars[fill.ticker].find((b) => b.date === rec.date);
  const expected = Math.round(bar.open * (1 + config.costs.slippageBps / 10_000) * 10_000) / 10_000;
  assert.equal(fill.price, expected, 'filled at the next open plus slippage');

  // Not the previous close, which is what a lookahead bug would use.
  const priorBar = bars[fill.ticker].find((b) => b.date === decidedOn);
  assert.notEqual(fill.price, Math.round(priorBar.close * 10_000) / 10_000);

  assert.equal(rec.forward, true);
});

test('the log refuses to extend after the policy changes', () => {
  const file = tmpLog();
  advance(market(80), { file });

  assert.throws(
    () => advance(market(81), { file, params: fastParams({ topK: 2 }) }),
    /pinned to parameters/,
  );

  const cfgChanged = { ...tinyCfg(), startingEquity: 1000 };
  assert.throws(
    () => advancePaperLog({ barsByTicker: market(81), params: fastParams(), cfg: cfgChanged, file }),
    /different account configuration/,
  );
});

test('an edited record breaks the chain at exactly that record', () => {
  const file = tmpLog();
  advance(market(80), { file });
  const records = readLog(file);

  const ok = verifyLog(records);
  assert.equal(ok.ok, true);

  const tampered = JSON.parse(JSON.stringify(records));
  tampered[1].equity = 9999;
  const check = verifyLog(tampered);
  assert.equal(check.ok, false);
  assert.equal(check.index, 1);
  assert.match(check.problem, /changed since it was written/);
});

test('a deleted tail is caught by the anchor kept outside the log', () => {
  const file = tmpLog();
  advance(market(80), { file });
  advance(market(81), { file });
  const records = readLog(file);
  const head = records[records.length - 1].hash;

  const truncated = records.slice(0, -1);
  assert.equal(verifyLog(truncated).ok, true, 'a chain alone cannot see its own missing tail');

  const check = verifyLog(truncated, { anchor: { length: records.length, head } });
  assert.equal(check.ok, false);
  assert.match(check.problem, /records are missing/);

  const rewritten = records.map((r, i) => (i === records.length - 1 ? { ...r, hash: 'f'.repeat(64) } : r));
  assert.equal(verifyLog(rewritten, { anchor: { length: records.length, head } }).ok, false);
});

test('sessions written late are kept but marked as catch-up, not as forward evidence', () => {
  const file = tmpLog();
  const run = advance(market(80), { file, since: '2022-02-01' });

  const sessions = run.records.filter((r) => r.type === 'session');
  assert.ok(sessions.length > 10, 'the log was filled in from an earlier date');

  const forward = sessions.filter((s) => s.forward);
  assert.equal(forward.length, 1, 'only the frontier session predates its own outcome');
  assert.equal(forward[0].date, run.frontier);
  assert.ok(sessions.slice(0, -1).every((s) => s.forward === false));

  const stats = paperStats(run.records, tinyCfg());
  assert.equal(stats.forward, 1);
  assert.equal(stats.catchUp, sessions.length - 1);
});

test('resuming continues the logged account instead of re-deriving it', () => {
  const file = tmpLog();
  advance(market(80), { file });
  advance(market(81), { file });
  const run = advance(market(82), { file });

  const sessions = run.records.filter((r) => r.type === 'session');
  assert.equal(sessions.length, 3);
  assert.deepEqual(
    sessions.map((s) => s.session),
    [0, 1, 2],
    'the rebalance clock keeps running across runs',
  );

  // An uninterrupted run over the same window is the control: the log must match it.
  const control = runBot2({
    barsByTicker: market(82),
    params: fastParams(),
    cfg: tinyCfg(),
    startDate: sessions[0].date,
    minSessions: 1,
  });
  assert.equal(control.equityCurve.length, 3);
  sessions.forEach((s, i) => {
    assert.ok(
      Math.abs(s.equity - control.equityCurve[i].equity) < 0.05,
      `${s.date}: logged ${s.equity} vs uninterrupted ${control.equityCurve[i].equity}`,
    );
  });
});

test('cash on the log reconciles with the fills it records', () => {
  const file = tmpLog();
  const run = advance(market(85), { file, since: '2022-02-01' });
  const sessions = run.records.filter((r) => r.type === 'session');

  let cash = run.genesis.startingEquity;
  for (const s of sessions) {
    for (const f of s.fills) {
      cash += f.side === 'sell' ? f.value : -f.value;
      cash -= config.costs.commissionPerOrder;
    }
    assert.ok(
      Math.abs(cash - s.cash) < 0.02,
      `${s.date}: reconciled ${cash.toFixed(2)} vs logged ${s.cash}`,
    );
    cash = s.cash;
  }
  assert.ok(sessions.some((s) => s.fills.length > 0), 'the window actually traded');
});

test('the replay check reports sessions whose decisions no longer reproduce', () => {
  const file = tmpLog();
  advance(market(80), { file, since: '2022-02-01' });

  const clean = replayCheck({ barsByTicker: market(80), params: fastParams(), cfg: tinyCfg(), file });
  assert.ok(clean.checked > 10);
  assert.deepEqual(clean.differences, [], 'the recorded decisions reproduce exactly');

  // A restatement large enough to change which name wins the ranking.
  const revised = market(80);
  revised.AAA[79].close *= 0.5;
  const dirty = replayCheck({ barsByTicker: revised, params: fastParams(), cfg: tinyCfg(), file });
  assert.ok(dirty.differences.length > 0);
  assert.ok(dirty.differences.some((d) => d.logged !== d.replayed));
});

test('a second run on the same close appends nothing', () => {
  const file = tmpLog();
  advance(market(80), { file });
  const run = advance(market(80), { file });
  assert.equal(run.appended.length, 0);
  assert.equal(run.current, true);
  assert.equal(readLog(file).length, 2);
});

test('tracing changes nothing about the trading result', () => {
  const bars = market(120);
  const plain = runBot2({ barsByTicker: bars, params: fastParams(), cfg: tinyCfg() });
  const traced = runBot2({ barsByTicker: bars, params: fastParams(), cfg: tinyCfg(), trace: true });

  assert.equal(plain.sessions, null);
  assert.equal(traced.sessions.length, plain.equityCurve.length);
  assert.deepEqual(traced.equityCurve, plain.equityCurve);
  assert.deepEqual(traced.trades, plain.trades);
});

test('every record chains to the one before it', () => {
  const file = tmpLog();
  const run = advance(market(85), { file, since: '2022-02-01' });
  let prev = null;
  for (const rec of readLog(file)) {
    assert.equal(rec.prev ?? null, prev);
    assert.equal(hashRecord(rec), rec.hash);
    prev = rec.hash;
  }
  assert.equal(verifyLog(readLog(file)).head, run.records[run.records.length - 1].hash);
});

test('two runs cannot extend the same log at once', () => {
  const file = tmpLog();
  advance(market(80), { file });

  // A live lock means another writer is mid-append; the loser must not append a duplicate.
  fs.writeFileSync(`${file}.lock`, '1234');
  assert.throws(() => advance(market(81), { file }), /held by another run/);
  assert.equal(readLog(file).length, 2, 'nothing was written');

  // A lock left by a crashed run is stale after a while and must not block the log forever.
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(`${file}.lock`, old, old);
  const run = advance(market(81), { file });
  assert.equal(run.appended.length, 1);
  assert.equal(fs.existsSync(`${file}.lock`), false, 'the lock is released');
});

test('the policy hashes cover the account setup as well as the parameters', () => {
  const a = policyHashes({ params: fastParams(), cfg: tinyCfg() });
  const b = policyHashes({ params: fastParams({ topK: 3 }), cfg: tinyCfg() });
  const c = policyHashes({ params: fastParams(), cfg: { ...tinyCfg(), costs: { ...config.costs, slippageBps: 10 } } });
  assert.notEqual(a.paramsHash, b.paramsHash);
  assert.notEqual(a.configHash, c.configHash);
  assert.equal(a.paramsHash.length, 16);
});
