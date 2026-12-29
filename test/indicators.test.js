import test from 'node:test';
import assert from 'node:assert/strict';
import { sma, atr, rsi } from '../src/indicators.js';

test('sma warms up with NaN and averages the window', () => {
  const out = sma([1, 2, 3, 4, 5], 3);
  assert.ok(Number.isNaN(out[0]));
  assert.ok(Number.isNaN(out[1]));
  assert.equal(out[2], 2);
  assert.equal(out[4], 4);
});

test('atr equals the average true range of a flat series', () => {
  const bars = Array.from({ length: 5 }, () => ({ open: 10, high: 11, low: 9, close: 10 }));
  const out = atr(bars, 3);
  assert.ok(Number.isNaN(out[1]));
  assert.equal(out[2], 2); // high-low = 2 every bar
});

test('atr accounts for gaps against the prior close', () => {
  const bars = [
    { open: 10, high: 10, low: 10, close: 10 },
    { open: 14, high: 15, low: 13, close: 14 }, // true range 5 (gap), not 2
  ];
  const out = atr(bars, 1);
  assert.equal(out[1], 5);
});

test('rsi is 100 for a monotonically rising series and 0 for falling', () => {
  const up = Array.from({ length: 30 }, (_, i) => 100 + i);
  const down = Array.from({ length: 30 }, (_, i) => 100 - i);
  assert.equal(rsi(up, 14)[29], 100);
  assert.equal(rsi(down, 14)[29], 0);
});

test('rsi stays within bounds on noisy data', () => {
  const closes = [10, 11, 10.5, 12, 11.2, 13, 12.4, 14, 13.1, 15, 14.2, 16, 15.1, 17, 16.3, 18];
  const out = rsi(closes, 14);
  const last = out[out.length - 1];
  assert.ok(last > 0 && last <= 100);
});
