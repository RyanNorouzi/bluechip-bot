/**
 * Strategy: long-only trend pullback on blue chips, evaluated on daily closes and filled at
 * the next open (no lookahead).
 *
 * Rationale: buying strong large caps during shallow pullbacks inside an uptrend gives a
 * defined stop (ATR-based) and a positive reward:risk, without needing intraday data or
 * day-trading (which a $575 margin account cannot legally do in the US).
 */

import { sma, atr, rsi } from './indicators.js';

/** Bars needed before any signal is trusted (200-day smooth + buffer). */
export const WARMUP = 210;

/** Precompute indicator arrays once per ticker. */
export function computeSeries(bars, cfg) {
  const closes = bars.map((b) => b.close);
  return {
    closes,
    sma20: sma(closes, cfg.strategy.smaPull),
    sma50: sma(closes, cfg.strategy.smaFast),
    sma200: sma(closes, cfg.strategy.smaSlow),
    atr: atr(bars, cfg.strategy.atrPeriod),
    rsi: rsi(closes, cfg.strategy.rsiPeriod),
  };
}

/** Regime state as of bar `i` of the index series: index above its 200-day average. */
export function regimeOkAt(spyBars, spySeries, i, cfg) {
  if (i < WARMUP || !Number.isFinite(spySeries.sma200[i])) return false;
  return spyBars[i].close > spySeries.sma200[i];
}

/**
 * Evaluate entry conditions at the close of bar `i`.
 * Returns every check so `scan` can explain *why* a candidate was rejected.
 * @returns {{ok:boolean, checks:{name:string,pass:boolean,detail:string}[], atrValue:number,
 *            stopDistance:number, stopPrice:number}}
 */
export function evaluateEntry(bars, series, i, regimeOk, cfg) {
  const st = cfg.strategy;
  const bar = bars[i];
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });

  const sma20 = series.sma20[i];
  const sma50 = series.sma50[i];
  const sma200 = series.sma200[i];
  const atrValue = series.atr[i];
  const rsiValue = series.rsi[i];

  const empty = { ok: false, checks, atrValue, stopDistance: 0, stopPrice: 0 };
  if (i < WARMUP || !Number.isFinite(sma200) || !Number.isFinite(atrValue)) {
    add('history', false, `needs ${WARMUP} bars, has ${i + 1}`);
    return empty;
  }

  add('regime', regimeOk, regimeOk ? 'SPY above 200-day' : 'SPY below 200-day — long entries paused');
  add(
    'trend',
    bar.close > sma200 && sma50 > sma200,
    `close ${fmt(bar.close)} vs 200d ${fmt(sma200)}, 50d ${fmt(sma50)}`,
  );

  let touched = false;
  let touchDetail = 'no pullback to the 20-day in lookback';
  for (let k = i - st.pullbackLookback + 1; k <= i; k++) {
    if (k < 0) continue;
    const limit = series.sma20[k] * (1 + st.pullbackTouchPct / 100);
    if (Number.isFinite(limit) && bars[k].low <= limit) {
      touched = true;
      touchDetail = `${bars[k].date} low ${fmt(bars[k].low)} touched 20d ${fmt(limit)}`;
      break;
    }
  }
  add('pullback', touched, touchDetail);

  add(
    'reclaim',
    bar.close > sma20 && bar.close > bar.open,
    `close ${fmt(bar.close)} vs 20d ${fmt(sma20)}, ${bar.close > bar.open ? 'up' : 'down'} day`,
  );

  const distToExit = ((bar.close - sma50) / sma50) * 100;
  add(
    'above-exit-level',
    distToExit >= (st.minEntryDistancePct ?? 0),
    `${distToExit.toFixed(2)}% above the 50-day (min ${st.minEntryDistancePct ?? 0}%)`,
  );

  const priorBelow = i > 0 && Number.isFinite(series.sma20[i - 1]) && bars[i - 1].close <= series.sma20[i - 1];
  add(
    'crossover',
    !st.requireCrossover || priorBelow,
    st.requireCrossover
      ? priorBelow
        ? 'first reclaim after closing below the 20-day'
        : 'already above the 20-day — not a fresh reclaim'
      : 'crossover requirement disabled',
  );

  const extPct = (bar.close / sma20 - 1) * 100;
  add(
    'not-extended',
    extPct <= st.maxExtensionPct,
    `${extPct.toFixed(2)}% above 20d (max ${st.maxExtensionPct}%)`,
  );

  add(
    'rsi',
    rsiValue >= st.rsiMin && rsiValue <= st.rsiMax,
    `RSI ${rsiValue.toFixed(1)} (want ${st.rsiMin}-${st.rsiMax})`,
  );

  const stopDistance = atrValue * st.stopAtrMult;
  return {
    ok: checks.every((c) => c.pass),
    checks,
    atrValue,
    stopDistance,
    stopPrice: bar.close - stopDistance,
  };
}

/**
 * Trend break: `exitConfirmBars` consecutive closes below the configured exit average.
 * Requiring confirmation filters the one-day dips that dominated the original exit reasons.
 */
export function trendBroken(bars, series, i, cfg) {
  const n = Math.max(1, cfg.strategy.exitConfirmBars ?? 1);
  if (i - n + 1 < 0) return false;
  for (let k = i - n + 1; k <= i; k++) {
    const s = cfg.strategy.trendExitSma >= 200 ? series.sma200[k] : series.sma50[k];
    if (!Number.isFinite(s) || bars[k].close >= s) return false;
  }
  return true;
}

function fmt(n) {
  return n.toFixed(2);
}
