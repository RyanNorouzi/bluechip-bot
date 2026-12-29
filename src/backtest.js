/**
 * Event-driven backtest on daily bars.
 *
 * Fill model: signals are evaluated at the close of bar i and filled at the open of bar i+1.
 * Stops and targets are checked against the following bars' high/low; when both trigger in the
 * same bar the stop is assumed to fill first (conservative). Slippage is charged per side and
 * margin interest accrues daily on borrowed cash.
 */

import { config } from './config.js';
import { computeSeries, evaluateEntry, regimeOkAt, trendBroken } from './strategy.js';
import { sizePosition, marginStats, fillPrice, marginInterest } from './risk.js';

/**
 * @param {{barsByTicker: Record<string, any[]>, cfg?: any, startDate?: string, endDate?: string}} input
 */
export function runBacktest({ barsByTicker, cfg = config, startDate, endDate }) {
  const spyBars = barsByTicker[cfg.regime.ticker];
  if (!spyBars) throw new Error(`missing regime ticker ${cfg.regime.ticker}`);
  const spySeries = computeSeries(spyBars, cfg);
  const spyIdx = new Map(spyBars.map((b, i) => [b.date, i]));

  /** @type {Record<string, ReturnType<typeof computeSeries>>} */
  const series = {};
  /** @type {Record<string, Map<string, number>>} */
  const idxByDate = {};
  for (const t of cfg.universe) {
    if (!barsByTicker[t]?.length) continue;
    series[t] = computeSeries(barsByTicker[t], cfg);
    idxByDate[t] = new Map(barsByTicker[t].map((b, i) => [b.date, i]));
  }

  const calendar = [...new Set(Object.values(idxByDate).flatMap((m) => [...m.keys()]))]
    .sort()
    .filter((d) => (!startDate || d >= startDate) && (!endDate || d <= endDate));
  if (calendar.length < 60) throw new Error(`only ${calendar.length} trading days in window`);

  let cash = cfg.startingEquity;
  /** @type {any[]} */
  let positions = [];
  /** @type {{ticker:string, signalDate:string, stopDistance:number, atrValue:number}[]} */
  let pendingEntries = [];
  /** @type {{ticker:string, reason:string}[]} */
  let pendingExits = [];
  const trades = [];
  const equityCurve = [];
  let prevEquity = cfg.startingEquity;
  /** ticker -> index of the bar we exited on, for re-entry cooldowns */
  const lastExitIdx = new Map();

  const exposureNow = () => positions.reduce((s, p) => s + p.shares * p.lastPrice, 0);

  const closePosition = (pos, price, date, reason) => {
    const proceeds = pos.shares * fillPrice(price, 'sell', cfg) - cfg.costs.commissionPerOrder;
    cash += proceeds;
    const exitI = idxByDate[pos.ticker]?.get(date);
    if (exitI != null) lastExitIdx.set(pos.ticker, exitI);
    const pnl = (price - pos.entryPrice) * pos.shares - cfg.costs.commissionPerOrder * 2;
    trades.push({
      ticker: pos.ticker,
      entryDate: pos.entryDate,
      entryPrice: pos.entryPrice,
      exitDate: date,
      exitPrice: round2(price),
      shares: pos.shares,
      reason,
      pnl: round2(pnl),
      rMultiple: pos.riskPerShare > 0 ? round2(pnl / (pos.riskPerShare * pos.shares)) : 0,
      holdBars: pos.barsHeld,
    });
    positions = positions.filter((p) => p !== pos);
  };

  for (let d = 0; d < calendar.length; d++) {
    const date = calendar[d];

    // --- 1. Fills scheduled by the previous close -----------------------------
    for (const ex of pendingExits) {
      const pos = positions.find((p) => p.ticker === ex.ticker);
      const i = idxByDate[ex.ticker]?.get(date);
      if (!pos || i == null) continue;
      closePosition(pos, barsByTicker[ex.ticker][i].open, date, ex.reason);
    }
    pendingExits = [];

    for (const pe of pendingEntries) {
      if (positions.some((p) => p.ticker === pe.ticker)) continue;
      if (positions.length >= cfg.risk.maxPositions) break;
      const i = idxByDate[pe.ticker]?.get(date);
      if (i == null) continue;
      const bar = barsByTicker[pe.ticker][i];
      const price = fillPrice(bar.open, 'buy', cfg);
      const equity = cash + exposureNow();
      const sized = sizePosition({
        equity,
        exposure: exposureNow(),
        price,
        stopDistance: pe.stopDistance,
        cfg,
      });
      if (sized.skipped) continue;

      const cost = sized.notional + cfg.costs.commissionPerOrder;
      cash -= cost;
      positions.push({
        ticker: pe.ticker,
        shares: sized.shares,
        entryPrice: price,
        entryDate: date,
        stop: price - pe.stopDistance,
        target: price + pe.stopDistance * cfg.strategy.targetR,
        riskPerShare: pe.stopDistance,
        barsHeld: 0,
        highestHigh: bar.high,
        lastPrice: bar.close,
      });
    }
    pendingEntries = [];

    // --- 2. Intraday stop / target on open positions ---------------------------
    for (const pos of [...positions]) {
      const i = idxByDate[pos.ticker]?.get(date);
      if (i == null) continue;
      const bar = barsByTicker[pos.ticker][i];
      pos.barsHeld += 1;
      pos.lastPrice = bar.close;

      // Stops/targets use the level that existed before this bar (no same-bar lookahead).
      if (bar.low <= pos.stop) {
        closePosition(pos, Math.min(bar.open, pos.stop), date, 'stop');
        continue;
      }
      if (bar.high >= pos.target) {
        closePosition(pos, Math.max(bar.open, pos.target), date, 'target');
        continue;
      }

      // Trail only after the bar resolves, so the new level applies from the next session.
      pos.highestHigh = Math.max(pos.highestHigh ?? bar.high, bar.high);
      const trailMult = cfg.strategy.trailingAtrMult;
      const atrNow = series[pos.ticker]?.atr[i];
      if (trailMult > 0 && Number.isFinite(atrNow)) {
        pos.stop = Math.max(pos.stop, pos.highestHigh - trailMult * atrNow);
      }

      if (pos.barsHeld >= cfg.strategy.maxHoldBars) {
        pendingExits.push({ ticker: pos.ticker, reason: 'time' });
      }
    }

    // --- 3. Accrue margin interest, mark equity -------------------------------
    const exposure = exposureNow();
    const borrowed = Math.max(0, exposure - cash);
    const interest = marginInterest(borrowed, 1, cfg);
    cash -= interest;

    const equity = cash + exposure;
    equityCurve.push({ date, equity: round2(equity), exposure: round2(exposure) });

    // --- 4. Signals at the close -> orders for the next open ------------------
    const spyI = spyIdx.get(date);
    const regime = spyI != null ? regimeOkAt(spyBars, spySeries, spyI, cfg) : false;

    if (!regime) {
      for (const pos of positions) pendingExits.push({ ticker: pos.ticker, reason: 'regime' });
    } else {
      for (const pos of positions) {
        const i = idxByDate[pos.ticker]?.get(date);
        if (i == null) continue;
        if (pos.barsHeld < cfg.strategy.minHoldBars) continue;
        if (cfg.strategy.trendExitOnlyInProfit && barsByTicker[pos.ticker][i].close <= pos.entryPrice) {
          continue;
        }
        if (trendBroken(barsByTicker[pos.ticker], series[pos.ticker], i, cfg)) {
          pendingExits.push({ ticker: pos.ticker, reason: 'trend' });
        }
      }

      const dayLossHalt =
        prevEquity > 0 && equity < prevEquity * (1 - cfg.risk.maxDailyLossPct / 100);
      const m = marginStats(equity, exposure, cfg);
      if (!dayLossHalt && m.canOpen && positions.length < cfg.risk.maxPositions) {
        const candidates = [];
        for (const t of cfg.universe) {
          const i = idxByDate[t]?.get(date);
          if (i == null || positions.some((p) => p.ticker === t)) continue;
          const cooled = lastExitIdx.get(t);
          if (
            cfg.strategy.reentryCooldownBars > 0 &&
            cooled != null &&
            i - cooled < cfg.strategy.reentryCooldownBars
          ) {
            continue;
          }
          const evalRes = evaluateEntry(barsByTicker[t], series[t], i, regime, cfg);
          if (evalRes.ok) candidates.push({ ticker: t, ...evalRes });
        }
        // Strongest trend first when slots are scarce.
        candidates.sort(
          (a, b) =>
            barsByTicker[b.ticker][idxByDate[b.ticker].get(date)].close / series[b.ticker].sma200[idxByDate[b.ticker].get(date)] -
            barsByTicker[a.ticker][idxByDate[a.ticker].get(date)].close / series[a.ticker].sma200[idxByDate[a.ticker].get(date)],
        );
        for (const c of candidates.slice(0, cfg.risk.maxPositions - positions.length)) {
          pendingEntries.push({
            ticker: c.ticker,
            signalDate: date,
            stopDistance: c.stopDistance,
            atrValue: c.atrValue,
          });
        }
      }
    }

    prevEquity = equity;
  }

  // Close anything still open at the last close so the return is fully realized.
  const last = calendar[calendar.length - 1];
  for (const pos of [...positions]) {
    const i = idxByDate[pos.ticker].get(last);
    closePosition(pos, barsByTicker[pos.ticker][i].close, last, 'end');
  }

  const metrics = computeMetrics(equityCurve, trades, cfg);
  const benchmark = buyAndHold(spyBars, equityCurve);
  return { trades, equityCurve, metrics, benchmark, calendar };
}

export function computeMetrics(equityCurve, trades, cfg) {
  const start = equityCurve[0].equity;
  const end = equityCurve[equityCurve.length - 1].equity;
  const years = equityCurve.length / 252;

  const returns = [];
  for (let i = 1; i < equityCurve.length; i++) {
    const prev = equityCurve[i - 1].equity;
    if (prev > 0) returns.push(equityCurve[i].equity / prev - 1);
  }
  const mean = avg(returns);
  const sd = Math.sqrt(avg(returns.map((r) => (r - mean) ** 2)));
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(252) : 0;

  let peak = -Infinity;
  let maxDD = 0;
  for (const p of equityCurve) {
    peak = Math.max(peak, p.equity);
    maxDD = Math.max(maxDD, (peak - p.equity) / peak);
  }

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));

  return {
    startingEquity: round2(start),
    endingEquity: round2(end),
    totalReturnPct: round2((end / cfg.startingEquity - 1) * 100),
    cagrPct: round2(((end / cfg.startingEquity) ** (1 / years) - 1) * 100),
    maxDrawdownPct: round2(maxDD * 100),
    sharpe: round2(sharpe),
    trades: trades.length,
    winRatePct: trades.length ? round2((wins.length / trades.length) * 100) : 0,
    avgWin: round2(wins.length ? grossWin / wins.length : 0),
    avgLoss: round2(losses.length ? -grossLoss / losses.length : 0),
    profitFactor: grossLoss > 0 ? round2(grossWin / grossLoss) : grossWin > 0 ? Infinity : 0,
    expectancyR: round2(trades.length ? avg(trades.map((t) => t.rMultiple)) : 0),
    avgHoldBars: round2(trades.length ? avg(trades.map((t) => t.holdBars)) : 0),
    avgExposurePct: round2(
      avg(equityCurve.map((p) => (p.equity > 0 ? (p.exposure / p.equity) * 100 : 0))),
    ),
    bestTrade: round2(trades.length ? Math.max(...trades.map((t) => t.pnl)) : 0),
    worstTrade: round2(trades.length ? Math.min(...trades.map((t) => t.pnl)) : 0),
    years: round2(years),
  };
}

function buyAndHold(spyBars, equityCurve) {
  const first = equityCurve[0].date;
  const last = equityCurve[equityCurve.length - 1].date;
  const startBar = spyBars.find((b) => b.date >= first);
  const endBar = [...spyBars].reverse().find((b) => b.date <= last);
  if (!startBar || !endBar) return { returnPct: 0, maxDrawdownPct: 0 };
  const shares = config.startingEquity / startBar.close;
  let peak = 0;
  let maxDD = 0;
  for (const b of spyBars) {
    if (b.date < first || b.date > last) continue;
    const eq = shares * b.close;
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, (peak - eq) / peak);
  }
  return {
    returnPct: round2((shares * endBar.close) / config.startingEquity * 100 - 100),
    maxDrawdownPct: round2(maxDD * 100),
  };
}

function avg(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}
