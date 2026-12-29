import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REG_T,
  horizonLimits,
  positionMargin,
  sizeForHorizon,
  marginTable,
} from '../src/margin.js';
import { config } from '../src/config.js';

/** Account equity after a move to `price`, for a long bought at `entry`. */
const equityAt = (price, entry, shares, equity0) =>
  equity0 + shares * (price - entry);
const maintenanceAt = (price, shares) => shares * price * (REG_T.maintenancePct / 100);

test('a $575 account gets 2x and 3 day trades, not PDT status', () => {
  const day = horizonLimits(575, 'day');
  assert.equal(day.buyingPowerMult, 2);
  assert.equal(day.buyingPower, 1150);
  assert.equal(day.pdtEligible, false);
  assert.equal(day.roundTripsPer5Sessions, 3);
  assert.equal(day.brokerMinimumMet, false);
});

test('PDT accounts get 4x intraday and no fixed round-trip cap', () => {
  const day = horizonLimits(30_000, 'day');
  assert.equal(day.buyingPowerMult, 4);
  assert.equal(day.buyingPower, 120_000);
  assert.equal(day.roundTripsPer5Sessions, null); // null = unlimited, not "none"
});

test('overnight is 2x regardless of account size', () => {
  assert.equal(horizonLimits(575, 'week').buyingPowerMult, 2);
  assert.equal(horizonLimits(50_000, 'week').buyingPowerMult, 2);
  assert.equal(horizonLimits(50_000, 'week').roundTripsPer5Sessions, 0);
});

test('margin call price is where equity equals maintenance', () => {
  const m = positionMargin({ equity: 575, entryPrice: 100, shares: 11.5 });
  assert.equal(m.loan, 575);
  assert.ok(Math.abs(m.callPrice - 100 / 1.5) < 1e-9);

  // Independent check: at the call price, equity and maintenance must be equal.
  const eq = equityAt(m.callPrice, 100, 11.5, 575);
  assert.ok(Math.abs(eq - maintenanceAt(m.callPrice, 11.5)) < 1e-6);
});

test('cushion floor price reproduces the configured cushion', () => {
  const m = positionMargin({ equity: 575, entryPrice: 100, shares: 11.5 });
  const eq = equityAt(m.floorPrice, 100, 11.5, 575);
  const cushionPct = ((eq - maintenanceAt(m.floorPrice, 11.5)) / eq) * 100;
  assert.ok(Math.abs(cushionPct - config.risk.minCushionPct) < 1e-6);
});

test('unleveraged positions have no margin call', () => {
  const m = positionMargin({ equity: 575, entryPrice: 100, shares: 3 });
  assert.equal(m.loan, 0);
  assert.equal(m.callPrice, null);
  assert.equal(m.floorPrice, null);
});

test('risk budget sets size when the stop is wide', () => {
  const s = sizeForHorizon({
    equity: 575, price: 100, stopDistance: 2.5, horizon: 'week',
  });
  assert.equal(s.cappedBy, 'risk');
  assert.ok(Math.abs(s.shares - 3.45) < 1e-9);
  assert.ok(Math.abs(s.notional - 345) < 1e-9);
  assert.equal(s.loan, 0);
});

test('buying power caps size when the stop is very tight', () => {
  const s = sizeForHorizon({
    equity: 575, price: 100, stopDistance: 0.05, horizon: 'week',
  });
  assert.equal(s.cappedBy, 'buying power');
  assert.equal(s.notional, 1150);
  assert.equal(s.loan, 575);
});

test('day trades pay no interest, week trades pay five sessions of it', () => {
  const args = { equity: 575, price: 10, stopDistance: 0.1 };
  assert.equal(sizeForHorizon({ ...args, horizon: 'day' }).interest, 0);

  const week = sizeForHorizon({ ...args, horizon: 'week' });
  // 1% stop on $575 equity = $8.63 risk, / $0.10 = 86.25 shares = $862.50 notional.
  assert.ok(Math.abs(week.notional - 862.5) < 1e-9);
  assert.ok(Math.abs(week.loan - 287.5) < 1e-9);
  const expected = week.loan * (config.risk.marginAprPct / 100) * (5 / 252);
  assert.ok(Math.abs(week.interest - expected) < 1e-9);
});

test('margin table prices both horizons from one call', () => {
  const t = marginTable({ equity: 575, price: 100 });
  assert.equal(t.day.holdDays, 0);
  assert.equal(t.week.holdDays, 5);
  assert.equal(t.day.limits.buyingPower, 1150);
  assert.equal(t.week.maxNotional, 1150);
  // At full buying power the call is a third below entry for 2x.
  assert.ok(Math.abs(t.day.maxAtLimit.callDropPct - 33.3333) < 1e-3);
});
