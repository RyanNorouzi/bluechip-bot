/**
 * Paper portfolio: the same rules as the backtest, applied one session at a time to a
 * persisted account. Fills here are estimates at the latest close (+/- slippage) because we
 * act after the session; a live broker would fill at the next open.
 *
 * Safety: this module never contacts a broker and never places an order.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config, paths } from './config.js';
import { computeSeries, evaluateEntry, regimeOkAt, trendBroken } from './strategy.js';
import { sizePosition, marginStats, fillPrice, marginInterest } from './risk.js';

const STATE_DIR = path.dirname(paths.state);

export function initState(cfg = config) {
  return {
    createdAt: new Date().toISOString(),
    startingEquity: cfg.startingEquity,
    cash: cfg.startingEquity,
    lastEquity: cfg.startingEquity,
    positions: [],
    trades: [],
    equityCurve: [],
    lastRun: null,
    lastSignalDate: null,
    lastInterestDate: null,
    dayTrades: 0,
    /** ticker -> date of last exit, for re-entry cooldowns */
    cooldowns: {},
  };
}

export function loadState(cfg = config) {
  try {
    const raw = fs.readFileSync(paths.state, 'utf8');
    const state = JSON.parse(raw);
    // Tolerate older files.
    return { ...initState(cfg), ...state };
  } catch {
    return initState(cfg);
  }
}

export function saveState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(paths.state, JSON.stringify(state, null, 2));
}

const exposureOf = (positions) =>
  positions.reduce((s, p) => s + p.shares * (p.lastPrice ?? p.entryPrice), 0);

const equityOf = (state) => state.cash + exposureOf(state.positions);

function round4(n) {
  return Math.round(n * 10_000) / 10_000;
}
function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Process one session: manage exits, open new entries, accrue interest, persist.
 * Idempotent per bar date — re-running on the same session changes nothing.
 *
 * @returns {{state:any, actions:string[], warnings:string[], candidates:any[],
 *            nearMisses:any[], lastDate:string, regime:boolean, stats:any}}
 */
export function runCycle({ barsByTicker, lastDate, cfg = config }) {
  const state = loadState(cfg);
  const actions = [];
  const warnings = [];
  const candidates = [];
  const nearMisses = [];

  const series = {};
  const idxByDate = {};
  for (const t of cfg.universe) {
    if (!barsByTicker[t]?.length) continue;
    series[t] = computeSeries(barsByTicker[t], cfg);
    idxByDate[t] = new Map(barsByTicker[t].map((b, i) => [b.date, i]));
  }
  const spyBars = barsByTicker[cfg.regime.ticker];
  const spySeries = computeSeries(spyBars, cfg);
  const spyI = new Map(spyBars.map((b, i) => [b.date, i])).get(lastDate);
  const regime = spyI != null ? regimeOkAt(spyBars, spySeries, spyI, cfg) : false;

  // --- exits ----------------------------------------------------------------
  for (const pos of [...state.positions]) {
    const i = idxByDate[pos.ticker]?.get(lastDate);
    if (i == null) {
      warnings.push(`${pos.ticker}: no bar for ${lastDate} — position marked at last known price`);
      continue;
    }
    if (pos.lastBarDate === lastDate) continue; // this session already handled
    const bar = barsByTicker[pos.ticker][i];

    let exitPrice = null;
    let reason = null;

    if (!regime) {
      exitPrice = bar.close;
      reason = 'regime';
    } else if (bar.low <= pos.stop) {
      exitPrice = Math.min(bar.open, pos.stop);
      reason = 'stop';
    } else if (bar.high >= pos.target) {
      exitPrice = Math.max(bar.open, pos.target);
      reason = 'target';
    } else if (
      (pos.barsHeld ?? 0) + 1 > cfg.strategy.minHoldBars &&
      (!cfg.strategy.trendExitOnlyInProfit || bar.close > pos.entryPrice) &&
      trendBroken(barsByTicker[pos.ticker], series[pos.ticker], i, cfg)
    ) {
      exitPrice = bar.close;
      reason = 'trend';
    } else if ((pos.barsHeld ?? 0) + 1 >= cfg.strategy.maxHoldBars) {
      exitPrice = bar.close;
      reason = 'time';
    }

    pos.barsHeld = (pos.barsHeld ?? 0) + 1;
    pos.lastBarDate = lastDate;

    // Trail only when the position survives the session.
    if (exitPrice == null && cfg.strategy.trailingAtrMult > 0) {
      pos.highestHigh = Math.max(pos.highestHigh ?? bar.high, bar.high);
      const atrNow = series[pos.ticker]?.atr[i];
      if (Number.isFinite(atrNow)) {
        pos.stop = Math.max(pos.stop, pos.highestHigh - cfg.strategy.trailingAtrMult * atrNow);
      }
    }

    if (exitPrice != null) {
      const fill = fillPrice(exitPrice, 'sell', cfg) - 0; // commission handled below
      const proceeds = pos.shares * fill - cfg.costs.commissionPerOrder;
      const pnl = (fill - pos.entryPrice) * pos.shares - cfg.costs.commissionPerOrder * 2;
      state.cash += proceeds;
      state.trades.push({
        ticker: pos.ticker,
        entryDate: pos.entryDate,
        entryPrice: round2(pos.entryPrice),
        exitDate: lastDate,
        exitPrice: round2(fill),
        shares: pos.shares,
        reason,
        pnl: round2(pnl),
        rMultiple:
          pos.riskPerShare > 0 ? round2(pnl / (pos.riskPerShare * pos.shares)) : 0,
        holdBars: pos.barsHeld,
      });
      state.positions = state.positions.filter((p) => p !== pos);
      state.cooldowns = { ...(state.cooldowns ?? {}), [pos.ticker]: lastDate };
      actions.push(
        `CLOSE ${pos.ticker} ${pos.shares} sh @ ~$${round2(fill)} (${reason}) ` +
          `→ ${pnl >= 0 ? '+' : ''}$${round2(pnl)}`,
      );
    } else {
      pos.lastPrice = bar.close;
      actions.push(`HOLD  ${pos.ticker} ${pos.shares} sh @ $${round2(bar.close)} (no exit trigger)`);
    }
  }

  // --- margin interest ------------------------------------------------------
  const exposureBefore = exposureOf(state.positions);
  const borrowed = Math.max(0, exposureBefore - state.cash);
  if (borrowed > 0 && state.lastInterestDate !== lastDate) {
    const interest = marginInterest(borrowed, 1, cfg);
    state.cash -= interest;
    actions.push(`INTEREST charged $${round2(interest)} on $${round2(borrowed)} borrowed`);
    state.lastInterestDate = lastDate;
  }

  // --- new entries ----------------------------------------------------------
  if (!regime) {
    warnings.push('Regime filter OFF: SPY below its 200-day average. No new longs.');
  } else if (state.lastSignalDate === lastDate) {
    actions.push(`No new entries: signals for ${lastDate} already processed.`);
  } else {
    const equity = equityOf(state);
    const m = marginStats(equity, exposureOf(state.positions), cfg);
    const slots = cfg.risk.maxPositions - state.positions.length;

    const evaluated = [];
    for (const t of cfg.universe) {
      const i = idxByDate[t]?.get(lastDate);
      if (i == null) continue;
      if (state.positions.some((p) => p.ticker === t)) continue;
      const cooldownDate = state.cooldowns?.[t];
      if (cfg.strategy.reentryCooldownBars > 0 && cooldownDate) {
        const exitI = idxByDate[t].get(cooldownDate);
        if (exitI != null && i - exitI < cfg.strategy.reentryCooldownBars) continue;
      }
      const res = evaluateEntry(barsByTicker[t], series[t], i, regime, cfg);
      evaluated.push({ ticker: t, price: barsByTicker[t][i].close, ...res });
    }

    const passing = evaluated.filter((e) => e.ok);
    const failing = evaluated
      .filter((e) => !e.ok && e.checks.some((c) => c.name !== 'regime' && c.name !== 'history'))
      .map((e) => ({
        ticker: e.ticker,
        price: e.price,
        failed: e.checks.filter((c) => !c.pass).map((c) => c.name),
      }))
      .sort((a, b) => a.failed.length - b.failed.length)
      .slice(0, 5);
    nearMisses.push(...failing);

    if (slots <= 0) {
      if (passing.length) warnings.push(`All ${cfg.risk.maxPositions} position slots are in use.`);
    } else if (!m.canOpen) {
      warnings.push(
        `Margin cushion ${m.cushionPct.toFixed(1)}% is below the ${cfg.risk.minCushionPct}% minimum — ` +
          'no new entries until equity recovers or exposure is reduced.',
      );
    } else {
      for (const c of passing) {
        const fill = fillPrice(c.price, 'buy', cfg);
        const sized = sizePosition({
          equity: equityOf(state),
          exposure: exposureOf(state.positions),
          price: fill,
          stopDistance: c.stopDistance,
          cfg,
        });
        candidates.push({
          ticker: c.ticker,
          price: c.price,
          stopDistance: c.stopDistance,
          stop: round2(fill - c.stopDistance),
          target: round2(fill + c.stopDistance * cfg.strategy.targetR),
          shares: sized.shares,
          notional: round2(sized.notional),
          skipped: sized.skipped,
          reason: sized.reason,
        });
        if (sized.skipped) continue;

        state.cash -= sized.notional + cfg.costs.commissionPerOrder;
        state.positions.push({
          ticker: c.ticker,
          shares: sized.shares,
          entryPrice: fill,
          entryDate: lastDate,
          stop: fill - c.stopDistance,
          target: fill + c.stopDistance * cfg.strategy.targetR,
          riskPerShare: c.stopDistance,
          barsHeld: 0,
          highestHigh: c.price,
          lastPrice: c.price,
          lastBarDate: lastDate,
        });
        actions.push(
          `BUY   ${c.ticker} ${sized.shares} sh @ ~$${round2(fill)} ` +
            `(stop $${round2(fill - c.stopDistance)}, target $${round2(fill + c.stopDistance * cfg.strategy.targetR)})`,
        );
      }
      if (!passing.length) actions.push('No entry signals at the close.');
    }
    state.lastSignalDate = lastDate;
  }

  // --- mark and persist -----------------------------------------------------
  for (const pos of state.positions) {
    const i = idxByDate[pos.ticker]?.get(lastDate);
    if (i != null) pos.lastPrice = barsByTicker[pos.ticker][i].close;
  }

  const equity = equityOf(state);
  if (!state.equityCurve.some((p) => p.date === lastDate)) {
    state.equityCurve.push({
      date: lastDate,
      equity: round2(equity),
      exposure: round2(exposureOf(state.positions)),
    });
  }
  state.lastEquity = round2(equity);
  state.lastRun = new Date().toISOString();
  saveState(state);

  const stats = {
    equity: round2(equity),
    cash: round2(state.cash),
    exposure: round2(exposureOf(state.positions)),
    ...marginStats(equity, exposureOf(state.positions), cfg),
    returnPct: round2((equity / state.startingEquity - 1) * 100),
    dayTrades: state.dayTrades ?? 0,
  };

  return { state, actions, warnings, candidates, nearMisses, lastDate, regime, stats };
}
