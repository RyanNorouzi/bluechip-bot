import test from 'node:test';
import assert from 'node:assert/strict';

import { alignBenchmark, trackGap } from '../src/benchmark.js';
import { paperStats, renderPaperSummary } from '../src/paper.js';

/**
 * The summary is the thing a human actually reads, and its layout is held together by literal
 * padding — `Equity:`, `Account:`, the gap line and the `  hold` rows. Nothing else in the suite
 * would notice a label that grew a character and pushed its value out of column, so this pins the
 * whole block as one string.
 */

const cfg = { startingEquity: 575, benchmark: 'SPY', universe: ['XOM', 'CVX'], risk: {} };

const genesis = {
  type: 'genesis',
  version: 1,
  loggedAt: '2026-10-01T22:00:00.000Z',
  startDate: '2026-10-02',
  startingEquity: 575,
  paramsHash: 'f9693ae69759aced',
  configHash: '515590a628a704ab',
  hash: '0'.repeat(64),
};

const DATES = ['2026-10-09', '2026-10-16', '2026-10-23', '2026-10-30'];
const EQUITY = [576.2, 583.4, 579.1, 591.65];

const positions = [{ ticker: 'XOM', shares: 1, entryPrice: 186.59, lastPrice: 191.2, stop: 171.5, barsHeld: 12 }];
const closed = [
  { ticker: 'AAPL', pnl: 12.5, rMultiple: 1.4 },
  { ticker: 'KO', pnl: -4.25, rMultiple: -0.6 },
];

/** Four weekly sessions; only the last carries a book, the trades, and the order for tomorrow. */
const sessions = DATES.map((date, i) => ({
  type: 'session',
  version: 1,
  date,
  forward: true,
  equity: EQUITY[i],
  cash: i === DATES.length - 1 ? 434.15 : EQUITY[i],
  exposure: i === DATES.length - 1 ? 157.5 : 0,
  positions: i === DATES.length - 1 ? positions : [],
  orders: i === DATES.length - 1 ? [{ side: 'buy', ticker: 'CVX', reason: 'rotation' }] : [],
  fills: i === DATES.length - 1 ? [{ side: 'buy' }] : [],
  closed: i === DATES.length - 1 ? closed : [],
  regime: 'on',
  basket: i === DATES.length - 1 ? ['XOM', 'CVX'] : [],
  hash: String(i + 1).repeat(64),
}));

const bars = DATES.map((date, i) => ({ date, close: [500, 505, 512, 518][i] }));

test('the terminal summary renders as one block, with every column where it belongs', () => {
  const records = [genesis, ...sessions];
  const gap = trackGap({ sessions, base: 575, bench: alignBenchmark({ sessions, base: 575, bars }) });

  const text = renderPaperSummary({
    records,
    stats: paperStats(records, cfg),
    file: 'state/paper-log.jsonl',
    warnings: ['SPY cache is 2 sessions behind the log'],
    gap,
  });

  assert.equal(
    text,
    [
      'Log:      state/paper-log.jsonl  (5 records, head 444444444444)',
      'Genesis:  2026-10-01 at 2026-10-02, params f9693ae69759aced, config 515590a628a704ab',
      'Sessions: 4 (4 forward, 0 catch-up)  2026-10-09 → 2026-10-30',
      'Equity:   $591.65  +2.90% since genesis  (forward-only +2.90%)  max DD −0.74%',
      'Account:  $434.15 cash, $157.50 exposure (27%), regime ON',
      'vs SPY:   +3.60% same window · cumulative gap -0.70 pp over 4 weeks',
      'Closed:   2 trades, win 50%, +0.40R expectancy, $8.25 realised',
      '  hold    XOM            1 sh  entry $186.59  last $191.20  stop $171.50  12 bars',
      'Basket:   XOM, CVX',
      'Next open: buy CVX (rotation)',
      '',
      'WARNING: SPY cache is 2 sessions behind the log',
    ].join('\n'),
  );
});

const position = { ticker: 'XOM', shares: 1, entryPrice: 186.59, lastPrice: 189.9, stop: 171.5, barsHeld: 10 };

/** A session on a single day, so a one-week log can be described without four weeks of history. */
const flat = (over = {}) => ({
  type: 'session',
  version: 1,
  date: '2026-10-30',
  forward: true,
  equity: 575,
  cash: 575,
  exposure: 0,
  positions: [],
  orders: [],
  fills: [],
  closed: [],
  regime: 'on',
  basket: ['XOM', 'CVX', 'LLY', 'AAPL'],
  hash: 'a'.repeat(64),
  ...over,
});

test('an empty log states where it starts and stops, without inventing a table of zeros', () => {
  // The state right after `paper --new`: the genesis record exists, no session follows it yet.
  const text = renderPaperSummary({
    records: [genesis],
    stats: paperStats([genesis], cfg),
    file: 'state/paper-log.jsonl',
  });

  assert.equal(
    text,
    [
      'Log:      state/paper-log.jsonl  (1 records, head 000000000000)',
      'Genesis:  2026-10-01 at 2026-10-02, params f9693ae69759aced, config 515590a628a704ab',
      '',
      'No sessions logged yet — the next run after a close records the first one.',
    ].join('\n'),
  );

  // No `Equity: $575.00 +0.00%` in between: a return that has not happened yet is not a result.
  assert.doesNotMatch(text, /Equity:/);
  assert.doesNotMatch(text, /vs SPY:/);
});

test('a regime-off log says why nothing was bought instead of looking like a quiet day', () => {
  const session = flat({ regime: 'off' });
  const records = [genesis, session];
  const gap = trackGap({
    sessions: [session],
    base: 575,
    bench: alignBenchmark({ sessions: [session], base: 575, bars: [{ date: '2026-10-30', close: 518 }] }),
  });

  const text = renderPaperSummary({
    records,
    stats: paperStats(records, cfg),
    file: 'state/paper-log.jsonl',
    gap,
  });

  assert.equal(
    text,
    [
      'Log:      state/paper-log.jsonl  (2 records, head aaaaaaaaaaaa)',
      'Genesis:  2026-10-01 at 2026-10-02, params f9693ae69759aced, config 515590a628a704ab',
      'Sessions: 1 (1 forward, 0 catch-up)  2026-10-30 → 2026-10-30',
      'Equity:   $575.00  +0.00% since genesis  (forward-only +0.00%)  max DD −0.00%',
      'Account:  $575.00 cash, $0.00 exposure (0%), regime OFF',
      'vs SPY:   +0.00% same window · cumulative gap +0.00 pp over 1 week',
      'Basket:   XOM, CVX, LLY, AAPL',
      'Next open: none — regime off, so the basket was not bought',
    ].join('\n'),
  );
});

test('a quiet regime-on day says the book was checked and nothing was due', () => {
  // Holding one name, no rotation due, no exit triggered — the ordinary case, and the one where a
  // bare "Next open: none" would be indistinguishable from the regime having stood the account down.
  const held = (over) => flat({ cash: 391.3, exposure: 189.9, positions: [position], basket: ['XOM', 'CVX'], ...over });
  const first = held({ date: '2026-10-23', equity: 578.3, exposure: 187, positions: [{ ...position, lastPrice: 187, barsHeld: 5 }], hash: 'b'.repeat(64) });
  const last = held({ date: '2026-10-30', equity: 581.2, hash: 'c'.repeat(64) });
  const records = [genesis, first, last];

  const gap = trackGap({
    sessions: [first, last],
    base: 575,
    bench: alignBenchmark({
      sessions: [first, last],
      base: 575,
      bars: [
        { date: '2026-10-23', close: 505 },
        { date: '2026-10-30', close: 512 },
      ],
    }),
  });

  const text = renderPaperSummary({
    records,
    stats: paperStats(records, cfg),
    file: 'state/paper-log.jsonl',
    gap,
  });

  assert.equal(
    text,
    [
      'Log:      state/paper-log.jsonl  (3 records, head cccccccccccc)',
      'Genesis:  2026-10-01 at 2026-10-02, params f9693ae69759aced, config 515590a628a704ab',
      'Sessions: 2 (2 forward, 0 catch-up)  2026-10-23 → 2026-10-30',
      'Equity:   $581.20  +1.08% since genesis  (forward-only +1.08%)  max DD −0.00%',
      'Account:  $391.30 cash, $189.90 exposure (33%), regime ON',
      'vs SPY:   +1.39% same window · cumulative gap -0.31 pp over 2 weeks',
      '  hold    XOM            1 sh  entry $186.59  last $189.90  stop $171.50  10 bars',
      'Basket:   XOM, CVX',
      'Next open: none — no rotation due and no exit triggered',
    ].join('\n'),
  );

  // One week behind is not a trend: the flag needs three, so the line carries no `behind` clause.
  assert.equal(gap.streak.weeks, 1);
  assert.equal(gap.flagged, false);
  assert.doesNotMatch(text, /behind \d+ weeks running/);
});
