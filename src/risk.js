/**
 * Risk and margin arithmetic.
 *
 * Two independent limits apply to every position:
 *   1. Risk budget  — shares = (equity * riskPerTradePct) / stopDistance.
 *   2. Exposure cap — gross position value may not exceed maxExposurePct of equity
 *                     (the margin cap; 160 means 1.6x, not the full 2x Reg T allows).
 * A margin cushion check blocks new entries when the account drifts toward maintenance.
 */

export function marginStats(equity, exposure, cfg) {
  const maxExposure = (equity * cfg.risk.maxExposurePct) / 100;
  const maintenanceReq = (exposure * cfg.risk.maintenanceMarginPct) / 100;
  const cushion = equity - maintenanceReq;
  const cushionPct = equity > 0 ? (cushion / equity) * 100 : 0;
  return {
    maxExposure,
    headroom: maxExposure - exposure,
    maintenanceReq,
    cushion,
    cushionPct,
    /** Borrowed dollars against the position value. */
    marginLoan: Math.max(0, exposure - equity),
    canOpen: cushionPct >= cfg.risk.minCushionPct && equity > 0,
  };
}

/**
 * Size a long entry from the stop distance.
 * @returns {{shares:number, notional:number, ordinaryRisk:number, skipped:boolean, reason:string}}
 */
export function sizePosition({ equity, exposure, price, stopDistance, cfg }) {
  const skip = (reason) => ({ shares: 0, notional: 0, ordinaryRisk: 0, skipped: true, reason });

  if (!(price > 0) || !(stopDistance > 0)) return skip('invalid price or stop distance');
  if (equity <= 0) return skip('no equity');

  const m = marginStats(equity, exposure, cfg);
  if (!m.canOpen) return skip(`margin cushion ${m.cushionPct.toFixed(1)}% below minimum`);

  const riskDollars = (equity * cfg.risk.riskPerTradePct) / 100;
  const sharesByRisk = riskDollars / stopDistance;
  const sharesByExposure = m.headroom / price;
  const shares = Math.floor(Math.min(sharesByRisk, sharesByExposure) * 10_000) / 10_000;

  if (shares <= 0) return skip('no exposure headroom');
  const notional = shares * price;
  if (notional < cfg.risk.minNotional) {
    return skip(`notional $${notional.toFixed(2)} below $${cfg.risk.minNotional} minimum`);
  }

  return {
    shares,
    notional,
    ordinaryRisk: shares * stopDistance,
    skipped: false,
    reason: `risk ${(cfg.risk.riskPerTradePct).toFixed(1)}% = $${riskDollars.toFixed(2)}, ` +
      `stop ${stopDistance.toFixed(2)} away`,
  };
}

/** Apply per-side slippage to a fill price. side: 'buy' | 'sell'. */
export function fillPrice(price, side, cfg) {
  const slip = cfg.costs.slippageBps / 10_000;
  return side === 'buy' ? price * (1 + slip) : price * (1 - slip);
}

/** Margin interest owed for `days` calendar-free trading days on a borrowed balance. */
export function marginInterest(borrowed, tradingDays, cfg) {
  if (borrowed <= 0) return 0;
  return borrowed * (cfg.risk.marginAprPct / 100) * (tradingDays / 252);
}
