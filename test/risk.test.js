import test from 'node:test';
import assert from 'node:assert/strict';
import { sizePosition, marginStats, fillPrice, marginInterest } from '../src/risk.js';
import { config } from '../src/config.js';

test('position size respects the risk budget', () => {
  const sized = sizePosition({
    equity: 575,
    exposure: 0,
    price: 100,
    stopDistance: 5,
    cfg: config,
  });
  // 1.5% of 575 = 8.625 risk / 5 per share = 1.725 shares
  assert.ok(Math.abs(sized.shares - 1.725) < 1e-6);
  assert.ok(Math.abs(sized.ordinaryRisk - 8.625) < 1e-6);
});

test('position size respects the exposure cap', () => {
  const sized = sizePosition({
    equity: 575,
    exposure: 900, // headroom = 920 - 900 = 20
    price: 100,
    stopDistance: 1,
    cfg: config,
  });
  assert.ok(sized.shares <= 0.2 + 1e-9);
  assert.ok(sized.notional <= 20 + 1e-9);
});

test('tiny notional is skipped rather than traded', () => {
  const sized = sizePosition({
    equity: 575,
    exposure: 910,
    price: 100,
    stopDistance: 1,
    cfg: config,
  });
  assert.equal(sized.skipped, true);
  assert.match(sized.reason, /minimum/);
});

test('invalid stop distance is rejected', () => {
  const sized = sizePosition({ equity: 575, exposure: 0, price: 100, stopDistance: 0, cfg: config });
  assert.equal(sized.skipped, true);
});

test('margin cushion blocks entries when equity is thin', () => {
  // 920 exposure at 575 equity: maintenance 230, cushion 345/575 = 60% -> ok
  const ok = marginStats(575, 920, config);
  assert.equal(ok.canOpen, true);
  // Large exposure relative to equity drives cushion below 35%
  const bad = marginStats(575, 3000, config);
  assert.equal(bad.canOpen, false);
  assert.ok(bad.cushionPct < config.risk.minCushionPct);
});

test('slippage moves fills against the trader', () => {
  const buy = fillPrice(100, 'buy', config);
  const sell = fillPrice(100, 'sell', config);
  assert.ok(buy > 100);
  assert.ok(sell < 100);
  assert.equal(buy, 100.05);
  assert.equal(sell, 99.95);
});

test('margin interest accrues only on borrowed cash', () => {
  assert.equal(marginInterest(0, 1, config), 0);
  const oneDay = marginInterest(1000, 1, config);
  assert.ok(Math.abs(oneDay - (1000 * 0.09) / 252) < 1e-9);
});
