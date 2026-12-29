import test from 'node:test';
import assert from 'node:assert/strict';

import {
  dayTradingRules,
  roundTripsInWindow,
  stopDistanceFor,
  runDayBacktest,
} from '../src/daytrade.js';
import { groupSessions, etStamp, SESSION_LAST } from '../src/intraday.js';
import { config } from '../src/config.js';

const TIMES = ['09:30', '10:30', '11:30', '12:30', '13:30', '14:30', '15:30'];
let ts = 0;

/** Build one 7-bar session. `path` gives [open, high, low, close] per bar. */
function session(date, path) {
  return {
    date,
    bars: path.map(([open, high, low, close], i) => ({
      date,
      time: TIMES[i],
      ts: ts++,
      open,
      high,
      low,
      close,
      volume: 1_000_000,
    })),
  };
}

/**
 * Sessions where every bar is a calm 1-ATR bar around `base`, except whatever `override`
 * inserts for the given bar index. Keeps ATR finite and the opening range predictable.
 */
function calmSession(date, override = {}) {
  const path = TIMES.map((_, i) => {
    if (override[i]) return override[i];
    return [100, 100.5, 99.5, 100];
  });
  return session(date, path);
}

function dateSeq(n, startDay = 1) {
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(Date.UTC(2025, 0, startDay + i));
    return d.toISOString().slice(0, 10);
  });
}

function dayCfg(overrides = {}) {
  return {
    ...config,
    dayTrade: { ...config.dayTrade, ...overrides },
  };
}

test('dayTradingRules: cash-only buying power and a 3-round-trip budget below the PDT threshold', () => {
  const small = dayTradingRules(575, config);
  assert.equal(small.pdtEligible, false);
  // 200% is legal, but the sweep showed leverage only amplifies the loss, so the default is 100%.
  assert.equal(small.maxExposurePct, 100);
  assert.equal(small.roundTripsPer5Sessions, 3);
});

test('dayTradingRules honours a raised buying power cap', () => {
  const cfg = dayCfg({ maxExposurePctUnderPdt: 200 });
  assert.equal(dayTradingRules(575, cfg).maxExposurePct, 200);
});

test('dayTradingRules: 4x and no fixed budget at $25,000', () => {
  const big = dayTradingRules(25_000, config);
  assert.equal(big.pdtEligible, true);
  assert.equal(big.maxExposurePct, 400);
  assert.equal(big.roundTripsPer5Sessions, null);
});

test('roundTripsInWindow counts only the trailing five sessions', () => {
  const calendar = dateSeq(10);
  const dates = [calendar[0], calendar[1], calendar[2], calendar[7]];
  // Window ending on session 5 covers sessions 1-5, so the first three count and day 8 does not.
  assert.equal(roundTripsInWindow(dates, calendar, calendar[4], 5), 3);
  assert.equal(roundTripsInWindow(dates, calendar, calendar[9], 5), 1);
});

test('stopDistanceFor uses the opening-range low when it sits inside the ATR cap', () => {
  const cfg = dayCfg({ stopAtrMult: 5, minStopPct: 0.1 });
  assert.equal(stopDistanceFor({ entry: 100, orLow: 98, atrValue: 1, cfg }), 2);
});

test('stopDistanceFor caps a wide range at the ATR multiple', () => {
  const cfg = dayCfg({ stopAtrMult: 1, minStopPct: 0 });
  assert.equal(stopDistanceFor({ entry: 100, orLow: 90, atrValue: 1.5, cfg }), 1.5);
});

test('stopDistanceFor floors a hair-thin range at minStopPct', () => {
  const cfg = dayCfg({ stopAtrMult: 1, minStopPct: 0.5 });
  const d = stopDistanceFor({ entry: 100, orLow: 99.98, atrValue: 2, cfg });
  assert.equal(d, 0.5);
});

test('etStamp keys bars to the ET session date, not the UTC one', () => {
  // 2025-01-15 14:30Z is 09:30 ET.
  assert.deepEqual(etStamp(Date.UTC(2025, 0, 15, 14, 30) / 1000), { date: '2025-01-15', time: '09:30' });
  // 2025-01-15 20:00Z is 15:00 ET — same session, even though UTC has not rolled over.
  assert.deepEqual(etStamp(Date.UTC(2025, 0, 15, 20, 0) / 1000), { date: '2025-01-15', time: '15:00' });
});

test('groupSessions drops incomplete sessions and keeps complete ones', () => {
  const complete = session('2025-01-02', TIMES.map(() => [100, 100.5, 99.5, 100]));
  const partial = session('2025-01-03', [[100, 100.5, 99.5, 100], [100, 100.5, 99.5, 100]]);
  const sessions = groupSessions([...partial.bars, ...complete.bars]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].date, '2025-01-02');
  assert.equal(sessions[0].bars.at(-1).time, SESSION_LAST);
});

test('no trade is ever opened when the opening range is never broken', () => {
  const dates = dateSeq(25);
  const sessionsByTicker = { AAPL: dates.map((d) => calmSession(d)) };
  const { trades } = runDayBacktest({ sessionsByTicker, cfg: dayCfg() });
  assert.equal(trades.length, 0);
});

test('a breakout trades only within its own session', () => {
  const dates = dateSeq(25);
  const sessionsByTicker = {
    AAPL: dates.map((d, i) =>
      i === 0
        ? calmSession(d)
        : session(d, [
            [100, 100.5, 99.5, 100],
            [100, 103.5, 100, 103], // closes above the 100.5 opening-range high
            [103, 109, 102.9, 108], // target (2R above entry) is reachable here
            [108, 108.5, 107.5, 108],
            [108, 108.5, 107.5, 108],
            [108, 108.5, 107.5, 108],
            [108, 108.5, 107.5, 108],
          ]),
    ),
  };
  const { trades } = runDayBacktest({ sessionsByTicker, cfg: dayCfg() });
  assert.ok(trades.length > 0);
  for (const t of trades) {
    assert.equal(t.entryDate, t.exitDate, `${t.ticker} ${t.entryDate} held overnight`);
    assert.ok(t.holdBars >= 0);
  }
  assert.ok(trades.some((t) => t.reason === 'target'));
});

test('when a bar touches both stop and target, the stop is assumed first', () => {
  const dates = dateSeq(25);
  const sessionsByTicker = {
    AAPL: dates.map((d, i) =>
      i === 0
        ? calmSession(d)
        : session(d, [
            [100, 100.5, 99.5, 100],
            [100, 103.5, 100, 103], // signal
            [103, 106, 101, 104], // entry at the open, then low 101 <= stop 102 and high 106 >= target
            [104, 104.5, 103.5, 104],
            [104, 104.5, 103.5, 104],
            [104, 104.5, 103.5, 104],
            [104, 104.5, 103.5, 104],
          ]),
    ),
  };
  const { trades } = runDayBacktest({ sessionsByTicker, cfg: dayCfg() });
  assert.ok(trades.length > 0);
  assert.equal(trades[0].reason, 'stop');
  assert.ok(trades[0].rMultiple <= 0);
});

test('anything still open is closed at the session close', () => {
  const dates = dateSeq(25);
  const sessionsByTicker = {
    AAPL: dates.map((d, i) =>
      i === 0
        ? calmSession(d)
        : session(d, [
            [100, 100.5, 99.5, 100],
            [100, 103.5, 100, 103], // signal
            [103, 103.4, 102.9, 103.2], // drifts, never reaches stop or target
            [103.2, 103.5, 103, 103.3],
            [103.3, 103.6, 103.1, 103.4],
            [103.4, 103.7, 103.2, 103.5],
            [103.5, 103.9, 103.3, 103.8],
          ]),
    ),
  };
  const { trades } = runDayBacktest({ sessionsByTicker, cfg: dayCfg() });
  assert.ok(trades.length > 0);
  assert.equal(trades[0].reason, 'close');
  assert.equal(trades[0].exitTime, SESSION_LAST);
});

test('the PDT budget is never exceeded in any rolling five sessions', () => {
  const dates = dateSeq(25);
  const sessionsByTicker = {
    AAPL: dates.map((d) => {
      const path = TIMES.map(() => [100, 100.5, 99.5, 100]);
      path[1] = [100, 103.5, 100, 103];
      path[2] = [103, 109, 102.9, 108];
      return session(d, path);
    }),
  };
  const { trades, metrics } = runDayBacktest({
    sessionsByTicker,
    cfg: dayCfg({ maxConcurrent: 1, enforcePdtLimit: true }),
  });

  assert.ok(trades.length > 0);
  assert.ok(metrics.sessionsBlockedByPdt > 0, 'the budget should block some sessions');
  for (const date of dates) {
    const window = dates.slice(Math.max(0, dates.indexOf(date) - 4), dates.indexOf(date) + 1);
    const count = trades.filter((t) => window.includes(t.entryDate)).length;
    assert.ok(count <= 3, `${count} round trips in the 5 sessions ending ${date}`);
  }
});

test('disabling the PDT budget admits more round trips', () => {
  const dates = dateSeq(25);
  const sessionsByTicker = {
    AAPL: dates.map((d) => {
      const path = TIMES.map(() => [100, 100.5, 99.5, 100]);
      path[1] = [100, 103.5, 100, 103];
      path[2] = [103, 109, 102.9, 108];
      return session(d, path);
    }),
  };
  const limited = runDayBacktest({ sessionsByTicker, cfg: dayCfg({ maxConcurrent: 1 }) });
  const free = runDayBacktest({
    sessionsByTicker,
    cfg: dayCfg({ maxConcurrent: 1, enforcePdtLimit: false }),
  });
  assert.ok(free.trades.length > limited.trades.length);
  assert.equal(limited.metrics.sessionsBlockedByPdt > 0, true);
});

test('equity moves only by trade P&L — no interest is charged on intraday borrowing', () => {
  const dates = dateSeq(25);
  const sessionsByTicker = {
    AAPL: dates.map((d) => {
      const path = TIMES.map(() => [100, 100.5, 99.5, 100]);
      path[1] = [100, 103.5, 100, 103];
      path[2] = [103, 109, 102.9, 108];
      return session(d, path);
    }),
  };
  const { trades, metrics } = runDayBacktest({ sessionsByTicker, cfg: dayCfg({ maxConcurrent: 1 }) });
  const pnl = trades.reduce((s, t) => s + t.pnl, 0);
  // A 9% APR on the borrowed half of $1,150 for one session would remove about $0.41 per trade,
  // so any leakage here would show up as a multi-dollar gap over the run.
  assert.ok(Math.abs(metrics.endingEquity - (config.startingEquity + pnl)) < 0.02);
});

test('sizing respects the day-trading buying power cap', () => {
  const dates = dateSeq(25);
  const sessionsByTicker = {
    AAPL: dates.map((d) => {
      const path = TIMES.map(() => [100, 100.5, 99.5, 100]);
      path[1] = [100, 103.5, 100, 103];
      path[2] = [103, 109, 102.9, 108];
      return session(d, path);
    }),
  };
  const { trades } = runDayBacktest({ sessionsByTicker, cfg: dayCfg({ maxConcurrent: 1 }) });
  for (const t of trades) {
    assert.ok(
      t.notional <= config.startingEquity * (config.dayTrade.maxExposurePctUnderPdt / 100) + 1e-6,
      `notional ${t.notional} exceeded the cap`,
    );
  }
});
