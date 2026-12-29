import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateEntry, trendBroken, WARMUP } from '../src/strategy.js';
import { config } from '../src/config.js';

/** Build a bar series that satisfies every entry check except the distance filter. */
function craft({ price = 100, sma50 = 98.5, priorClose = 98 } = {}) {
  const bars = Array.from({ length: WARMUP + 1 }, () => ({
    date: '2020-01-01',
    open: price - 0.5,
    high: price + 0.5,
    low: price - 1,
    close: price,
    volume: 1_000_000,
  }));
  // Prior close below the 20-day so the "fresh reclaim" check passes.
  bars[WARMUP - 1].close = priorClose;
  const len = bars.length;
  const series = {
    closes: bars.map((b) => b.close),
    sma20: new Array(len).fill(99),
    sma50: new Array(len).fill(sma50),
    sma200: new Array(len).fill(90),
    atr: new Array(len).fill(2),
    rsi: new Array(len).fill(50),
  };
  return { bars, series };
}

const cfgWith = (over) => ({ ...config, strategy: { ...config.strategy, ...over } });

test('entry passes all checks when price clears the exit level by more than the buffer', () => {
  const { bars, series } = craft({ price: 100, sma50: 95 });
  const res = evaluateEntry(bars, series, WARMUP, true, cfgWith({ minEntryDistancePct: 2 }));
  assert.equal(res.ok, true);
  assert.ok(res.stopDistance > 0);
});

test('entry is rejected inside the 2% buffer above the 50-day exit level', () => {
  // (100 - 98.5) / 98.5 = 1.52%, inside the buffer
  const { bars, series } = craft({ price: 100, sma50: 98.5 });
  const res = evaluateEntry(bars, series, WARMUP, true, cfgWith({ minEntryDistancePct: 2 }));
  assert.equal(res.ok, false);
  const check = res.checks.find((c) => c.name === 'above-exit-level');
  assert.equal(check.pass, false);
});

test('the same setup passes when the buffer is disabled', () => {
  const { bars, series } = craft({ price: 100, sma50: 98.5 });
  const res = evaluateEntry(bars, series, WARMUP, true, cfgWith({ minEntryDistancePct: 0 }));
  assert.equal(res.ok, true);
});

test('regime off blocks every entry', () => {
  const { bars, series } = craft({ price: 100, sma50: 95 });
  const res = evaluateEntry(bars, series, WARMUP, false, cfgWith({}));
  assert.equal(res.ok, false);
  assert.equal(res.checks.find((c) => c.name === 'regime').pass, false);
});

test('trend exit needs one close below by default, two when confirmed', () => {
  const bars = Array.from({ length: 10 }, () => ({ open: 100, high: 101, low: 99, close: 100 }));
  const series = { sma50: new Array(10).fill(105), sma200: new Array(10).fill(105) };
  // Bar 9 closes far below the 50-day; bar 8 closes above it.
  bars[9].close = 99;
  bars[8].close = 106;

  assert.equal(trendBroken(bars, series, 9, cfgWith({ exitConfirmBars: 1 })), true);
  assert.equal(trendBroken(bars, series, 9, cfgWith({ exitConfirmBars: 2 })), false);

  bars[8].close = 98;
  assert.equal(trendBroken(bars, series, 9, cfgWith({ exitConfirmBars: 2 })), true);
});
