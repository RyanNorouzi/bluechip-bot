import test from 'node:test';
import assert from 'node:assert/strict';

import { config } from '../src/config.js';
import { buildSeries, buildCorrSeries, runBot2 } from '../src/engine.js';
import { computeStats, scoreResult } from '../src/metrics.js';
import { splitWindows, isProfitable, paramsEqual } from '../src/trainer.js';

const BASE = '2022-01-03';

/** Weekday bars whose open/high/low are derived from a close series (no intraday intro). */
function barsFromCloses(closes, { start = BASE, bandPct = 0.4 } = {}) {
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
        high: close * (1 + bandPct / 100),
        low: close * (1 - bandPct / 100),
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

function tinyCfg(over = {}) {
  return {
    ...config,
    startingEquity: 575,
    universe: ['AAA'],
    benchmark: 'SPY',
    ...over,
    risk: { ...config.risk, ...(over.risk ?? {}) },
    costs: { ...config.costs, ...(over.costs ?? {}) },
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
  topK: 2,
  stopAtrMult: 2.5,
  targetR: 0,
  trendSma: 50,
  ddBrakePct: 40,
  maxHoldDays: 0,
  ...over,
});

test('momentum score is the weighted blend of the skipped-horizon returns', () => {
  const closes = geom(60, 100, 0.01);
  const bars = barsFromCloses(closes);
  const series = buildSeries(bars, fastParams({ lookbackFast: 10, lookbackMid: 0, lookbackSlow: 0, wFast: 1, wMid: 0, wSlow: 0 }));

  const i = 40;
  assert.ok(Number.isFinite(series.mom[i]));
  assert.ok(Math.abs(series.mom[i] - (1.01 ** 10 - 1)) < 1e-9, `got ${series.mom[i]}`);
  // Warmup must be NaN, not a short-window value that leaks a different horizon.
  assert.ok(Number.isNaN(series.mom[5]));
});

test('skipRecent removes the most recent sessions from the lookback', () => {
  const closes = geom(80, 100, 0.01);
  closes[75] = closes[74] * 1.5; // a spike that a skip should ignore
  const bars = barsFromCloses(closes);
  const p = fastParams({ lookbackFast: 10, lookbackMid: 0, lookbackSlow: 0, wFast: 1, wMid: 0, wSlow: 0, skipRecent: 5 });
  const series = buildSeries(bars, p);
  const i = 79;
  const expected = closes[i - 5] / closes[i - 5 - 10] - 1;
  assert.ok(Math.abs(series.mom[i] - expected) < 1e-9);
});

test('entries fill at the next open with slippage, never at the signal close', () => {
  const closes = geom(120, 100, 0.004);
  const bars = barsFromCloses(closes);
  const cfg = tinyCfg();
  const params = fastParams({ topK: 1 });

  const { trades, calendar } = runBot2({
    barsByTicker: { AAA: bars, SPY: barsFromCloses(geom(120, 400, 0.001)) },
    params,
    cfg,
  });

  assert.ok(trades.length >= 1, 'expected a position');
  const first = trades[0];
  assert.ok(first.entryDate > calendar[0], 'entry cannot be on the signal bar');
  const entryBar = bars.find((b) => b.date === first.entryDate);
  assert.ok(Math.abs(first.entryPrice - entryBar.open * 1.0005) < 1e-3, 'fill must include 5bps slippage');
});

test('a hard stop fills at the stop level when the bar trades through it', () => {
  const closes = geom(100, 100, 0.004);
  const bars = barsFromCloses(closes);
  const i = 70; // well after the 50-bar trend warmup, so a position is open
  const prev = bars[i - 1].close;
  // Opens flat, then sells off hard intrabar: the stop, not the open, is the fill.
  Object.assign(bars[i], { open: prev, high: prev, low: prev * 0.8, close: prev * 0.9 });
  for (let k = i + 1; k < bars.length; k++) {
    const c = prev * 0.9 * 1.002 ** (k - i);
    Object.assign(bars[k], { open: c, high: c * 1.004, low: c * 0.996, close: c });
  }

  const { trades } = runBot2({
    barsByTicker: { AAA: bars, SPY: barsFromCloses(geom(100, 400, 0.001)) },
    params: fastParams({ topK: 1, ddBrakePct: 90 }),
    cfg: tinyCfg(),
  });

  const stopped = trades.find((t) => t.reason === 'stop');
  assert.ok(stopped, 'expected a stop exit');
  assert.ok(stopped.pnl < 0);
  assert.ok(
    stopped.rMultiple <= -0.8 && stopped.rMultiple >= -1.3,
    `loss should be about -1R, got ${stopped.rMultiple}R`,
  );
});

test('a gap through the stop fills at the open and can lose more than 1R', () => {
  const closes = geom(100, 100, 0.004);
  const i = 70;
  closes[i] = closes[i - 1] * 0.75;
  for (let k = i + 1; k < closes.length; k++) closes[k] = closes[i] * 1.002 ** (k - i);

  const { trades } = runBot2({
    barsByTicker: { AAA: barsFromCloses(closes), SPY: barsFromCloses(geom(100, 400, 0.001)) },
    params: fastParams({ topK: 1, ddBrakePct: 90 }),
    cfg: tinyCfg(),
  });

  const stopped = trades.find((t) => t.reason === 'stop');
  assert.ok(stopped, 'expected a stop exit');
  assert.ok(stopped.rMultiple < -1.5, 'gap risk must show up as a worse-than-1R loss');
});

test('position sizing respects both the risk budget and the per-name exposure cap', () => {
  const closes = geom(120, 100, 0.004);
  const bars = barsFromCloses(closes);
  const cfg = tinyCfg();
  const params = fastParams({ topK: 1 });
  const { trades } = runBot2({
    barsByTicker: { AAA: bars, SPY: barsFromCloses(geom(120, 400, 0.001)) },
    params,
    cfg,
  });

  const t = trades[0];
  const notional = t.shares * t.entryPrice;
  assert.ok(notional <= (cfg.startingEquity / params.topK) * 1.001, `notional ${notional} exceeded per-name cap`);
  assert.ok(notional >= cfg.risk.minNotional, 'a position smaller than the minimum should have been skipped');
  assert.ok(t.shares > 0);
});

test('no new risk while the benchmark is below its trend average', () => {
  const spyDown = geom(160, 500, -0.002);
  const up = geom(160, 100, 0.004);
  const { trades } = runBot2({
    barsByTicker: { AAA: barsFromCloses(up), SPY: barsFromCloses(spyDown) },
    params: fastParams(),
    cfg: tinyCfg(),
  });
  assert.equal(trades.length, 0);
});

test('the drawdown breaker flattens the account after a crash', () => {
  const closes = geom(70, 100, 0.01);
  const crash = 60;
  closes[crash] = closes[crash - 1] * 0.7;
  for (let k = crash + 1; k < closes.length; k++) closes[k] = closes[crash] * 0.999 ** (k - crash);

  const { equityCurve, trades } = runBot2({
    barsByTicker: { AAA: barsFromCloses(closes), SPY: barsFromCloses(geom(70, 400, 0.002)) },
    params: fastParams({ topK: 1, ddBrakePct: 10, stopAtrMult: 20 }),
    cfg: tinyCfg(),
  });

  assert.ok(trades.some((t) => t.reason === 'brake' || t.reason === 'stop'), 'expected a protective exit');
  const after = equityCurve.slice(crash + 2);
  assert.ok(after.every((p) => p.exposure === 0 || p.exposure < 1), 'breaker must leave the account flat');
});

test('statistics reconcile with the equity curve and trades', () => {
  const closes = geom(120, 100, 0.004);
  const res = runBot2({
    barsByTicker: { AAA: barsFromCloses(closes), SPY: barsFromCloses(geom(120, 400, 0.001)) },
    params: fastParams(),
    cfg: tinyCfg(),
  });
  const stats = computeStats({ equityCurve: res.equityCurve, trades: res.trades, cfg: tinyCfg() });
  assert.equal(stats.trades, res.trades.length);
  assert.ok(stats.maxDrawdownPct >= 0);
  assert.ok(stats.totalReturnPct > -100);
  const realized = res.trades.reduce((s, t) => s + t.pnl, 0);
  assert.ok(Math.abs(stats.endingEquity - (575 + realized)) < 5, 'equity should equal cash plus realized P&L when flat');
});

test('the objective punishes thin samples and deep drawdowns', () => {
  assert.ok(scoreResult({ totalReturnPct: 40, maxDrawdownPct: 5, trades: 2 }, { minTrades: 6 }) < -40);
  const shallow = scoreResult({ totalReturnPct: 20, maxDrawdownPct: 5, trades: 20 }, { minTrades: 6 });
  const deep = scoreResult({ totalReturnPct: 20, maxDrawdownPct: 25, trades: 20 }, { minTrades: 6 });
  assert.ok(shallow > deep);
});

test('the profitability gate requires positive return and most folds profitable', () => {
  const good = { compoundedPct: 8, trades: 30, positiveFolds: 4, foldsTotal: 5 };
  const thin = { compoundedPct: 8, trades: 3, positiveFolds: 5, foldsTotal: 5 };
  const lumpy = { compoundedPct: 8, trades: 30, positiveFolds: 1, foldsTotal: 5 };
  const losing = { compoundedPct: -2, trades: 30, positiveFolds: 5, foldsTotal: 5 };
  assert.equal(isProfitable(good), true);
  assert.equal(isProfitable(thin), false);
  assert.equal(isProfitable(lumpy), false);
  assert.equal(isProfitable(losing), false);
});

test('the selection folds never touch the holdout window', () => {
  const calendar = barsFromCloses(geom(1300, 100, 0.0005)).map((b) => b.date);
  const w = splitWindows(calendar, config);

  assert.ok(w.folds.length >= 3);
  assert.ok(w.warmupStart < w.selectionStart);
  assert.ok(w.holdout.start > w.selectionStart);
  for (const f of w.folds) {
    assert.ok(f.start <= f.end);
    assert.ok(f.end < w.holdout.start, `fold ${f.start} → ${f.end} overlaps the holdout`);
  }
  for (let i = 1; i < w.folds.length; i++) {
    assert.ok(w.folds[i].start > w.folds[i - 1].end, 'folds must not overlap each other');
  }
  const holdoutSessions = calendar.filter((d) => d >= w.holdout.start).length;
  assert.ok(holdoutSessions >= 200 && holdoutSessions <= 300, `holdout has ${holdoutSessions} sessions`);
});

/* ---------------------------------- sizing: volatility scaling ---------------------------------- */

const wobble = (n, start, drift, amp) =>
  Array.from({ length: n }, (_, i) => start * (1 + drift) ** i * (1 + (i % 2 ? amp : -amp)));

test('realised volatility is causal and annualised', () => {
  const closes = geom(80, 100, 0.01);
  const series = buildSeries(barsFromCloses(closes), fastParams());
  assert.ok(Number.isNaN(series.vol[10]), 'warmup must be NaN');
  assert.ok(series.vol[79] < 0.001, 'a steady +1%/day series has almost no volatility');

  const noisy = wobble(80, 100, 0.004, 0.02);
  const noisyVol = buildSeries(barsFromCloses(noisy), fastParams()).vol[79];
  assert.ok(noisyVol > 0.2 && noisyVol < 0.7, `annualised vol should be plausible, got ${noisyVol}`);
});

test('with volTargetPct = 0 sizing is identical to the unscaled engine', () => {
  const closes = wobble(140, 100, 0.004, 0.01);
  const barsByTicker = { AAA: barsFromCloses(closes), SPY: barsFromCloses(geom(140, 400, 0.001)) };
  const run = (over) =>
    runBot2({ barsByTicker, params: fastParams({ topK: 2, ...over }), cfg: tinyCfg() });

  const off = run({ volTargetPct: 0, volMinScale: 0.1, volMaxScale: 9 });
  const plain = run({ volTargetPct: 0, volMinScale: 0.5, volMaxScale: 1.5 });
  assert.deepEqual(off.trades, plain.trades, 'scaling off must be inert regardless of its bounds');
});

test('calm names get a bigger slice and wild names a smaller one', () => {
  // Risk budget set high on purpose so the per-name exposure cap is what binds in both cases:
  // then any difference in notional is the volatility multiplier and nothing else.
  const cfg = tinyCfg({ risk: { riskPerTradePct: 50 } });
  const run = (closes, over) =>
    runBot2({
      barsByTicker: { AAA: barsFromCloses(closes), SPY: barsFromCloses(geom(150, 400, 0.001)) },
      params: fastParams({ topK: 2, ddBrakePct: 90, stopAtrMult: 20, ...over }),
      cfg,
    }).trades[0];

  const calm = wobble(150, 100, 0.004, 0.002);
  const wild = wobble(150, 100, 0.004, 0.02);
  const scaled = { volTargetPct: 25, volMinScale: 0.5, volMaxScale: 1.5 };

  const calmFlat = run(calm, { volTargetPct: 0 });
  const calmScaled = run(calm, scaled);
  const wildFlat = run(wild, { volTargetPct: 0 });
  const wildScaled = run(wild, scaled);

  const notional = (t) => t.shares * t.entryPrice;
  assert.ok(
    notional(calmScaled) > notional(calmFlat) * 1.2,
    `calm name should be up-sized: ${notional(calmScaled)} vs ${notional(calmFlat)}`,
  );
  assert.ok(
    notional(wildScaled) < notional(wildFlat) * 0.9,
    `wild name should be down-sized: ${notional(wildScaled)} vs ${notional(wildFlat)}`,
  );
});

test('volatility scaling never breaks the gross exposure cap', () => {
  const cfg = tinyCfg({ universe: ['AAA', 'BBB', 'CCC', 'DDD'] });
  const barsByTicker = {
    AAA: barsFromCloses(wobble(160, 100, 0.005, 0.002)),
    BBB: barsFromCloses(wobble(160, 60, 0.005, 0.01)),
    CCC: barsFromCloses(wobble(160, 30, 0.005, 0.02)),
    DDD: barsFromCloses(wobble(160, 20, 0.005, 0.04)),
    SPY: barsFromCloses(geom(160, 400, 0.002)),
  };
  const { equityCurve } = runBot2({
    barsByTicker,
    params: fastParams({ topK: 4, volTargetPct: 25, volMinScale: 0.5, volMaxScale: 1.5 }),
    cfg,
  });
  for (const p of equityCurve) {
    assert.ok(
      p.exposure <= p.equity * (cfg.risk.maxExposurePct / 100) + 1,
      `${p.date}: exposure ${p.exposure} exceeded ${cfg.risk.maxExposurePct}% of ${p.equity}`,
    );
  }
});

test('a stored holdout is stale only when a trained parameter actually changed', () => {
  const defaults = { ...config.params };
  // Keys added after the holdout was written must not manufacture a staleness warning.
  assert.equal(paramsEqual({ topK: 4 }, defaults), true);
  assert.equal(paramsEqual({ ...defaults, volTargetPct: undefined }, defaults), true);
  // A genuinely different trained value does.
  assert.equal(paramsEqual({ ...defaults, topK: 3 }, defaults), false);
});

/* ------------------------------- sizing: correlation scaling ------------------------------- */

const prepOf = (closesByTicker) =>
  Object.fromEntries(Object.entries(closesByTicker).map(([t, c]) => [t, { bars: barsFromCloses(c) }]));

const coMoving = (n) => geom(n, 100, 0.004);

test('universe correlation is causal, bounded, and sees co-movement', () => {
  const n = 120;
  const same = { AAA: coMoving(n), BBB: coMoving(n), CCC: coMoving(n), DDD: coMoving(n) };
  const calendar = barsFromCloses(coMoving(n)).map((b) => b.date);
  const corr = buildCorrSeries({ tickers: ['AAA', 'BBB', 'CCC', 'DDD'], prep: prepOf(same), calendar });

  const c = corr.get(calendar[60]);
  assert.ok(Number.isFinite(c) && c > 0.95 && c <= 1, `identical paths should be almost perfectly correlated, got ${c}`);
  assert.ok(!corr.has(calendar[19]), 'no value before the window is full');

  // Truncating the future must not change a past reading: no look-ahead.
  const truncated = { AAA: coMoving(61), BBB: coMoving(61), CCC: coMoving(61), DDD: coMoving(61) };
  const calShort = barsFromCloses(coMoving(61)).map((b) => b.date);
  const corrShort = buildCorrSeries({ tickers: ['AAA', 'BBB', 'CCC', 'DDD'], prep: prepOf(truncated), calendar: calShort });
  const sameDay = calShort[calShort.length - 1];
  assert.equal(corr.get(sameDay), corrShort.get(sameDay), 'a past correlation must not depend on later bars');
});

test('with correlation sizing off the engine is unchanged', () => {
  const closes = wobble(140, 100, 0.004, 0.01);
  const barsByTicker = { AAA: barsFromCloses(closes), SPY: barsFromCloses(geom(140, 400, 0.001)) };
  const run = (over) => runBot2({ barsByTicker, params: fastParams({ topK: 2, ...over }), cfg: tinyCfg() });

  const off = run({ corrLow: 0, corrHigh: 0.9, corrMinScale: 0.1 });
  const plain = run({ corrLow: 0, corrHigh: 0 });
  assert.deepEqual(off.trades, plain.trades, 'corrLow = 0 must be inert');
});

test('a correlated book is cut to the scaled exposure cap', () => {
  const n = 200;
  const barsByTicker = {
    AAA: barsFromCloses(coMoving(n)),
    BBB: barsFromCloses(geom(n, 60, 0.004)),
    CCC: barsFromCloses(geom(n, 30, 0.004)),
    DDD: barsFromCloses(geom(n, 20, 0.004)),
    SPY: barsFromCloses(geom(n, 400, 0.002)),
  };
  const cfg = tinyCfg({ universe: ['AAA', 'BBB', 'CCC', 'DDD'] });
  const params = fastParams({ topK: 4, ddBrakePct: 90, corrLow: 0, corrHigh: 0 });

  const flat = runBot2({ barsByTicker, params, cfg });
  const scaled = runBot2({
    barsByTicker,
    params: { ...params, corrLow: 0.2, corrHigh: 0.4, corrMinScale: 0.5 },
    cfg,
  });

  const peakExposure = (res) => Math.max(...res.equityCurve.map((p) => p.exposure / p.equity));
  assert.ok(peakExposure(flat) > 0.8, `flat book should be nearly fully invested, got ${peakExposure(flat)}`);
  assert.ok(
    peakExposure(scaled) < peakExposure(flat) * 0.75,
    `correlated book should be cut: ${peakExposure(scaled)} vs ${peakExposure(flat)}`,
  );
  assert.ok(scaled.trades.some((t) => t.reason === 'corr'), 'expected at least one correlation trim');
  assert.ok(scaled.trades.length >= flat.trades.length);
});

test('an injected correlation series overrides the computed one', () => {
  // The audit harness shifts the correlation signal in time to build its placebo. That is only a
  // valid test if the engine really uses the injected series and not its own.
  const n = 200;
  const barsByTicker = {
    AAA: barsFromCloses(geom(n, 100, 0.004)),
    BBB: barsFromCloses(geom(n, 60, 0.004)),
    CCC: barsFromCloses(geom(n, 30, 0.004)),
    SPY: barsFromCloses(geom(n, 400, 0.002)),
  };
  const cfg = tinyCfg({ universe: ['AAA', 'BBB', 'CCC'] });
  const params = fastParams({ topK: 3, ddBrakePct: 90, corrLow: 0.2, corrHigh: 0.4, corrMinScale: 0.5 });
  const calendar = barsByTicker.SPY.map((b) => b.date);

  // corr >= corrHigh everywhere: the rule must sit on its floor.
  const hot = new Map(calendar.map((d) => [d, 0.9]));
  const floored = runBot2({ barsByTicker, params, cfg, corrOverride: hot });
  assert.ok(floored.equityCurve.every((p) => p.corrScale === 0.5), 'hot override should clamp to the floor');

  // corr <= corrLow everywhere: the scale is 1, i.e. no sizing change.
  const cold = new Map(calendar.map((d) => [d, 0.0]));
  const inert = runBot2({ barsByTicker, params, cfg, corrOverride: cold });
  assert.ok(inert.equityCurve.every((p) => p.corrScale === 1), 'cold override should disable scaling');

  // A scale of 1 is NOT byte-identical to switching the rule off, and this asserts the known
  // reason rather than pretending otherwise: the trim path is gated on the rule being enabled,
  // not on the cap actually being reduced, so at scale 1 the book still gets trimmed whenever
  // exposure drifts a cent over the full cap. Only switching the rule off is exactly inert.
  const flat = runBot2({ barsByTicker, params: { ...params, corrLow: 0, corrHigh: 0 }, cfg });
  const differs = inert.equityCurve.some((p, i) => p.equity !== flat.equityCurve[i].equity);
  if (differs) {
    assert.ok(
      inert.trades.some((t) => t.reason === 'corr'),
      'any divergence at scale 1 must come from the trim path, never from sizing',
    );
  }
});
