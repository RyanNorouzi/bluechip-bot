/**
 * Basic margin arithmetic for two holding horizons.
 *
 *   day  — intraday round trip. Financed by day-trading buying power, no overnight
 *          maintenance charge. 4x is only available to pattern-day-trader accounts
 *          (equity >= $25,000); below that the allowance is 3 round trips per rolling
 *          5 sessions, so this is 2x the rest of the time.
 *   week — held overnight for up to ~5 sessions. Reg T: 2x at 50% initial margin,
 *          25% maintenance, interest on the debit balance.
 *
 * This module only does arithmetic. The trading engine is daily-bar, so it cannot place
 * an intraday round trip; see README "Day and week horizons".
 */

import { config } from './config.js';

export const REG_T = Object.freeze({
  overnightBuyingPowerMult: 2,
  dayBuyingPowerMultPdt: 4,
  maintenancePct: 25,
  /** Equity required before 4x intraday / unlimited day trades are allowed. */
  pdtMinEquity: 25_000,
  /** Day trades allowed per rolling 5 sessions while below the PDT threshold. */
  pdtRoundTripsPer5Sessions: 3,
  /** Typical broker minimum to open a margin account at all. */
  brokerMinEquity: 2_000,
});

/** Buying power, day-trade budget and eligibility for one horizon. */
export function horizonLimits(equity, horizon = 'week') {
  const day = horizon === 'day';
  const pdtEligible = equity >= REG_T.pdtMinEquity;
  const buyingPowerMult =
    day && pdtEligible ? REG_T.dayBuyingPowerMultPdt : REG_T.overnightBuyingPowerMult;

  return {
    horizon: day ? 'day' : 'week',
    buyingPowerMult,
    buyingPower: Math.max(0, equity) * buyingPowerMult,
    pdtEligible,
    /**
     * Day-trade budget. 0 = horizon does not day trade; null = no fixed cap because the
     * account is PDT-eligible and is limited by buying power instead.
     */
    roundTripsPer5Sessions: day ? (pdtEligible ? null : REG_T.pdtRoundTripsPer5Sessions) : 0,
    brokerMinimumMet: equity >= REG_T.brokerMinEquity,
  };
}

/**
 * Price at which the maintenance requirement equals account equity, i.e. the broker's
 * margin call. Long only: price falls, equity falls.
 */
export function callPriceFor({ loan, shares, maintenancePct = REG_T.maintenancePct }) {
  if (!(loan > 0) || !(shares > 0)) return null;
  const denominator = 1 - maintenancePct / 100;
  if (denominator <= 0) return null;
  return loan / (shares * denominator);
}

/** Price at which the internal cushion floor trips (earlier, and the one that matters). */
export function floorPriceFor({
  loan,
  shares,
  maintenancePct = REG_T.maintenancePct,
  cushionFloorPct = config.risk.minCushionPct,
}) {
  if (!(loan > 0) || !(shares > 0)) return null;
  const f = cushionFloorPct / 100;
  const denominator = 1 - maintenancePct / 100 - f;
  if (denominator <= 0) return null;
  return (loan * (1 - f)) / (shares * denominator);
}

/** Margin state of a single long position bought with `equity` of the account's cash. */
export function positionMargin({
  equity,
  entryPrice,
  shares,
  maintenancePct = REG_T.maintenancePct,
  cushionFloorPct = config.risk.minCushionPct,
}) {
  if (!(entryPrice > 0) || !(shares > 0)) return null;

  const notional = shares * entryPrice;
  const loan = Math.max(0, notional - equity);
  const maintenance = (maintenancePct / 100) * notional;
  const cushion = equity - maintenance;
  const callPrice = callPriceFor({ loan, shares, maintenancePct });
  const floorPrice = floorPriceFor({ loan, shares, maintenancePct, cushionFloorPct });

  return {
    notional,
    loan,
    maintenance,
    cushionPct: equity > 0 ? (cushion / equity) * 100 : 0,
    /** null when unleveraged: there is no margin call without borrowed money. */
    callPrice,
    floorPrice,
    callDropPct: callPrice ? (1 - callPrice / entryPrice) * 100 : null,
    floorDropPct: floorPrice ? (1 - floorPrice / entryPrice) * 100 : null,
  };
}

/**
 * Size one trade for a horizon: risk budget first, then the horizon's buying power.
 * Interest is charged on the debit balance only; a day trade is assumed closed same session.
 */
export function sizeForHorizon({
  equity,
  price,
  stopDistance,
  horizon = 'week',
  holdDays = 5,
  riskPct = config.risk.riskPerTradePct,
  cfg = config,
}) {
  const limits = horizonLimits(equity, horizon);
  if (!(price > 0) || !(stopDistance > 0) || !(equity > 0)) {
    return { ok: false, reason: 'invalid equity, price or stop distance', limits };
  }

  const riskDollars = (equity * riskPct) / 100;
  const sharesByRisk = riskDollars / stopDistance;
  const sharesByPower = limits.buyingPower / price;
  const shares = Math.floor(Math.min(sharesByRisk, sharesByPower) * 10_000) / 10_000;
  if (shares <= 0) return { ok: false, reason: 'no buying power', limits };

  const notional = shares * price;
  const margin = positionMargin({ equity, entryPrice: price, shares });
  const interest =
    horizon === 'day' ? 0 : margin.loan * (cfg.risk.marginAprPct / 100) * (holdDays / 252);
  const slippage = notional * (cfg.costs.slippageBps / 10_000) * 2;

  return {
    ok: true,
    limits,
    shares,
    notional,
    riskDollars,
    stopDistance,
    holdDays: horizon === 'day' ? 0 : holdDays,
    cappedBy: sharesByPower < sharesByRisk ? 'buying power' : 'risk',
    interest,
    slippage,
    ...margin,
  };
}

/**
 * Both horizons at once, plus the largest position each horizon could hold.
 * `stopPct` is the stop distance as a percent of price, which is what ATR gives you.
 */
export function marginTable({
  equity,
  price,
  stopPct = 2.5,
  riskPct = config.risk.riskPerTradePct,
  /** Sessions the week-horizon trade is assumed to stay open, for interest. */
  weekHoldDays = 5,
  cfg = config,
}) {
  const stopDistance = (price * stopPct) / 100;
  const build = (horizon, holdDays) => {
    const sized = sizeForHorizon({ equity, price, stopDistance, horizon, holdDays, riskPct, cfg });
    const limits = sized.limits;
    const maxShares = limits.buyingPower / price;
    const atLimit = positionMargin({ equity, entryPrice: price, shares: maxShares });
    return {
      ...sized,
      stopPct,
      maxShares,
      maxNotional: limits.buyingPower,
      maxAtLimit: atLimit,
    };
  };

  return {
    equity,
    price,
    stopPct,
    riskPct,
    day: build('day', 0),
    week: build('week', weekHoldDays),
  };
}
