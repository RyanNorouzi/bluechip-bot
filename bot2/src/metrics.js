/**
 * Performance statistics and the training objective for bot 2.
 */

const r2 = (n) => Math.round(n * 100) / 100;

const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

export function computeStats({ equityCurve, trades, cfg }) {
  const startEq = equityCurve[0]?.equity ?? cfg.startingEquity;
  const endEq = equityCurve[equityCurve.length - 1]?.equity ?? cfg.startingEquity;
  const years = Math.max(equityCurve.length / 252, 1 / 252);

  const rets = [];
  for (let i = 1; i < equityCurve.length; i++) {
    const prev = equityCurve[i - 1].equity;
    if (prev > 0) rets.push(equityCurve[i].equity / prev - 1);
  }
  const mean = avg(rets);
  const sd = Math.sqrt(avg(rets.map((r) => (r - mean) ** 2)));
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(252) : 0;

  let peak = -Infinity;
  let maxDD = 0;
  for (const p of equityCurve) {
    peak = Math.max(peak, p.equity);
    if (peak > 0) maxDD = Math.max(maxDD, (peak - p.equity) / peak);
  }

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));

  return {
    startingEquity: r2(startEq),
    endingEquity: r2(endEq),
    totalReturnPct: r2((endEq / cfg.startingEquity - 1) * 100),
    cagrPct: r2((((endEq / cfg.startingEquity) ** (1 / years)) - 1) * 100),
    maxDrawdownPct: r2(maxDD * 100),
    sharpe: r2(sharpe),
    trades: trades.length,
    winRatePct: trades.length ? r2((wins.length / trades.length) * 100) : 0,
    expectancyR: r2(trades.length ? avg(trades.map((t) => t.rMultiple)) : 0),
    profitFactor: grossLoss > 0 ? r2(grossWin / grossLoss) : grossWin > 0 ? Infinity : 0,
    avgHoldBars: r2(trades.length ? avg(trades.map((t) => t.holdBars)) : 0),
    avgExposurePct: r2(avg(equityCurve.map((p) => (p.equity > 0 ? (p.exposure / p.equity) * 100 : 0)))),
    bestTrade: r2(trades.length ? Math.max(...trades.map((t) => t.pnl)) : 0),
    worstTrade: r2(trades.length ? Math.min(...trades.map((t) => t.pnl)) : 0),
    years: r2(years),
  };
}

/** Buy-and-hold the benchmark over the same calendar, for an honest comparison. */
export function benchmarkStats({ benchBars, equityCurve, cfg }) {
  const first = equityCurve[0]?.date;
  const last = equityCurve[equityCurve.length - 1]?.date;
  if (!first || !last) return { returnPct: 0, maxDrawdownPct: 0 };
  const startBar = benchBars.find((b) => b.date >= first);
  const endBar = [...benchBars].reverse().find((b) => b.date <= last);
  if (!startBar || !endBar) return { returnPct: 0, maxDrawdownPct: 0 };

  const shares = cfg.startingEquity / startBar.close;
  let peak = 0;
  let maxDD = 0;
  for (const b of benchBars) {
    if (b.date < first || b.date > last) continue;
    const eq = shares * b.close;
    peak = Math.max(peak, eq);
    if (peak > 0) maxDD = Math.max(maxDD, (peak - eq) / peak);
  }
  return {
    returnPct: r2(((shares * endBar.close) / cfg.startingEquity - 1) * 100),
    maxDrawdownPct: r2(maxDD * 100),
  };
}

/**
 * Training objective. Return is what we are actually chasing, but a strategy that makes 30%
 * by risking a 40% hole is not "smart", so drawdown is penalised. Too few trades scores
 * badly: a lucky single trade is not a repeatable edge.
 */
export function scoreResult(stats, { minTrades = 6, ddPenalty = 0.4 } = {}) {
  if (stats.trades < minTrades) return -50 - (minTrades - stats.trades);
  return r2(stats.totalReturnPct - ddPenalty * stats.maxDrawdownPct);
}
