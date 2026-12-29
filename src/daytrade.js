/**
 * Day-trading backtest: opening-range breakout, flat before the bell.
 *
 * Rules, per ticker per session:
 *   1. The opening range is the first `openingBars` bars (default 1 → 09:30-10:30 ET).
 *   2. A later bar closing above the range high + buffer is a signal; entry fills at the
 *      next bar's open, same session.
 *   3. Stop at the range low (capped to `stopAtrMult` intraday ATRs, floored at `minStopPct`),
 *      target at `targetR` × stop distance.
 *   4. Anything still open is closed at the last bar's close. No position ever spans a session,
 *      so there is zero margin interest and no overnight gap risk.
 *
 * Ambiguity: hourly bars cannot say whether the low or the high came first inside a bar, so
 * when both stop and target are touched, the stop is assumed to have filled first. That is
 * deliberately conservative and applies to both engines.
 *
 * Account limits are enforced, not assumed: buying power is 2x below $25,000 (4x only for
 * pattern-day-trader accounts), and below $25,000 the account may complete only 3 day-trade
 * round trips in any rolling 5 sessions. That budget, not the entry signal, is what caps this
 * strategy at a $575 balance.
 */

import { config } from './config.js';
import { atr } from './indicators.js';
import { computeMetrics } from './backtest.js';
import { sizePosition, fillPrice } from './risk.js';

/**
 * Which exposure cap applies to a day trade at this equity level.
 * Also the source of the PDT round-trip budget.
 */
export function dayTradingRules(equity, cfg = config) {
  const dt = cfg.dayTrade;
  const pdtEligible = equity >= dt.pdtMinEquity;
  return {
    pdtEligible,
    maxExposurePct: pdtEligible ? dt.maxExposurePctPdt : dt.maxExposurePctUnderPdt,
    roundTripsPer5Sessions: pdtEligible ? null : dt.pdtRoundTripsPer5Sessions,
  };
}

/** Rolling count of completed round trips in the last `sessions` sessions, ending at `date`. */
export function roundTripsInWindow(tradeDates, calendar, date, sessions = 5) {
  const i = calendar.indexOf(date);
  if (i < 0) return 0;
  const window = new Set(calendar.slice(Math.max(0, i - sessions + 1), i + 1));
  return tradeDates.filter((d) => window.has(d)).length;
}

/**
 * First qualifying entry for one session, without executing it.
 * @returns {{signalBar:number, fillBar:number, orHigh:number, orLow:number, strength:number}|null}
 */
export function findSessionSignal(session, intradayAtr, i, cfg, equity) {
  const dt = cfg.dayTrade;
  const { bars } = session;
  const atrNow = intradayAtr[i];
  if (!Number.isFinite(atrNow) || atrNow <= 0) return null;

  const orBars = bars.slice(0, dt.openingBars);
  if (orBars.length < dt.openingBars || bars.length < dt.openingBars + 2) return null;
  const orHigh = Math.max(...orBars.map((b) => b.high));
  const orLow = Math.min(...orBars.map((b) => b.low));
  const trigger = orHigh * (1 + dt.breakoutBufferPct / 100);

  for (let k = dt.openingBars; k < bars.length - 1; k++) {
    if (bars[k].close <= trigger) continue;
    const fillBar = bars[k + 1];
    // A gap below the range low on the fill bar means the stop is already gone: no trade.
    const fillGuess = fillPrice(fillBar.open, 'buy', cfg);
    if (fillGuess <= orLow) continue;
    const stopDistance = stopDistanceFor({ entry: fillGuess, orLow, atrValue: atrNow, cfg });
    const shares = sizePosition({
      equity,
      exposure: 0,
      price: fillGuess,
      stopDistance,
      cfg: withDayExposureCap(cfg, equity),
    });
    if (shares.skipped) continue;
    return {
      signalBar: k,
      fillBar: k + 1,
      orHigh,
      orLow,
      strength: bars[k].close / orHigh - 1,
    };
  }
  return null;
}

/** Stop distance from the opening-range low, bounded by ATR and a minimum percentage. */
export function stopDistanceFor({ entry, orLow, atrValue, cfg }) {
  const dt = cfg.dayTrade;
  const minDist = (entry * dt.minStopPct) / 100;
  const atrDist = atrValue * dt.stopAtrMult;
  const rangeDist = entry - orLow;
  return Math.max(minDist, Math.min(rangeDist, atrDist));
}

function withDayExposureCap(cfg, equity) {
  const rules = dayTradingRules(equity, cfg);
  return { ...cfg, risk: { ...cfg.risk, maxExposurePct: rules.maxExposurePct } };
}

/**
 * @param {{sessionsByTicker: Record<string, {date:string,bars:any[]}[]>, cfg?: any,
 *          startDate?: string, endDate?: string}} input
 */
export function runDayBacktest({ sessionsByTicker, cfg = config, startDate, endDate }) {
  const tickers = cfg.universe.filter((t) => sessionsByTicker[t]?.length);
  if (!tickers.length) throw new Error('no intraday sessions loaded');

  /** Intraday ATR per ticker, continuous across sessions (bar time order). */
  const atrByTicker = {};
  /** "TICKER|date" -> session plus its offset into that ticker's flat bar series. */
  const sessionByKey = {};
  for (const t of tickers) {
    const sessions = sessionsByTicker[t];
    const flat = sessions.flatMap((s) => s.bars);
    atrByTicker[t] = atr(flat, cfg.strategy.atrPeriod);
    let offset = 0;
    for (const s of sessions) {
      sessionByKey[`${t}|${s.date}`] = { session: s, offset };
      offset += s.bars.length;
    }
  }

  const calendar = [
    ...new Set(tickers.flatMap((t) => sessionsByTicker[t].map((s) => s.date))),
  ]
    .sort()
    .filter((d) => (!startDate || d >= startDate) && (!endDate || d <= endDate));
  if (calendar.length < 20) throw new Error(`only ${calendar.length} sessions in window`);

  let cash = cfg.startingEquity;
  const trades = [];
  const equityCurve = [];
  const roundTripDates = [];
  let sessionsBlockedByPdt = 0;

  for (const date of calendar) {
    const equityAtOpen = cash;
    const rules = dayTradingRules(equityAtOpen, cfg);

    const pdtBlocked =
      cfg.dayTrade.enforcePdtLimit &&
      rules.roundTripsPer5Sessions != null &&
      roundTripsInWindow(roundTripDates, calendar, date, 5) >= rules.roundTripsPer5Sessions;
    if (pdtBlocked) sessionsBlockedByPdt += 1;

    if (!pdtBlocked) {
      // Collect one candidate per ticker, then rank by breakout strength.
      const candidates = [];
      for (const t of tickers) {
        const hit = sessionByKey[`${t}|${date}`];
        if (!hit) continue;
        const { session, offset } = hit;
        const signal = findSessionSignal(session, atrByTicker[t], offset, cfg, equityAtOpen);
        if (!signal) continue;
        candidates.push({ ticker: t, session, offset, ...signal });
      }
      candidates.sort((a, b) => b.strength - a.strength);

      let sessionExposure = 0;
      for (const c of candidates.slice(0, cfg.dayTrade.maxConcurrent)) {
        const trade = executeCandidate({
          candidate: c,
          atrSeries: atrByTicker[c.ticker],
          equity: equityAtOpen,
          exposure: sessionExposure,
          cfg,
        });
        if (!trade) continue;
        sessionExposure += trade.notional;
        cash += trade.pnl;
        trades.push(trade);
        roundTripDates.push(date);
      }
    }

    equityCurve.push({ date, equity: Math.round(cash * 100) / 100, exposure: 0 });
  }

  const metrics = computeMetrics(equityCurve, trades, cfg);
  const sessionsPerYear = 252;
  const metricsPlus = {
    ...metrics,
    roundTripsPerYear: Math.round((trades.length / (calendar.length / sessionsPerYear)) * 10) / 10,
    sessions: calendar.length,
    sessionsBlockedByPdt,
    /** Mean leverage used by day trades, as a multiple of equity. */
    avgNotionalPerTrade:
      trades.length > 0
        ? Math.round((trades.reduce((s, t) => s + t.notional, 0) / trades.length) * 100) / 100
        : 0,
  };

  return { trades, equityCurve, metrics: metricsPlus, calendar };
}

/** Simulate one candidate's day: entry at the fill bar's open, exit before the close. */
function executeCandidate({ candidate, atrSeries, equity, exposure, cfg }) {
  const { session, offset, fillBar, orLow, ticker, strength } = candidate;
  const dt = cfg.dayTrade;
  const bars = session.bars;

  const fillPriceValue = fillPrice(bars[fillBar].open, 'buy', cfg);
  const atrValue = atrSeries[offset + fillBar];
  if (!Number.isFinite(atrValue)) return null;
  const stopDistance = stopDistanceFor({ entry: fillPriceValue, orLow, atrValue, cfg });
  const target = fillPriceValue + stopDistance * dt.targetR;

  const sized = sizePosition({
    equity,
    exposure,
    price: fillPriceValue,
    stopDistance,
    cfg: withDayExposureCap(cfg, equity),
  });
  if (sized.skipped) return null;

  const stop = fillPriceValue - stopDistance;
  let exitPrice = bars[bars.length - 1].close;
  let reason = 'close';
  let exitBar = bars.length - 1;

  for (let k = fillBar; k < bars.length; k++) {
    if (bars[k].low <= stop) {
      exitPrice = Math.min(bars[k].open, stop);
      reason = 'stop';
      exitBar = k;
      break;
    }
    if (bars[k].high >= target) {
      exitPrice = Math.max(bars[k].open, target);
      reason = 'target';
      exitBar = k;
      break;
    }
  }

  const pnl =
    (exitPrice - fillPriceValue) * sized.shares - cfg.costs.commissionPerOrder * 2;
  return {
    ticker,
    entryDate: session.date,
    entryTime: bars[fillBar].time,
    entryPrice: round4(fillPriceValue),
    exitDate: session.date, // never overnight — asserted in tests
    exitTime: bars[exitBar].time,
    exitPrice: round4(exitPrice),
    shares: sized.shares,
    notional: round4(sized.notional),
    stop: round4(stop),
    target: round4(target),
    reason,
    strengthPct: Math.round(strength * 10_000) / 100,
    holdBars: exitBar - fillBar,
    pnl: round4(pnl),
    rMultiple: sized.shares > 0 ? round4(pnl / (stopDistance * sized.shares)) : 0,
  };
}

const round4 = (n) => Math.round(n * 10_000) / 10_000;
