#!/usr/bin/env node
/**
 * CLI entry point.
 *
 *   node src/cli.js cycle      # run one session on the paper account + write checkup report
 *   node src/cli.js backtest   # backtest the rules over the configured history
 *   node src/cli.js scan       # show today's signals without touching the account
 *   node src/cli.js status     # print the current paper account
 *   node src/cli.js margin     # day vs week margin math, no market data needed
 *   node src/cli.js daytrade   # intraday opening-range day trades on hourly bars
 *
 * Flags: --refresh (ignore the data cache), --years=N (history length for backtest/scan)
 *        --days=N (intraday history for daytrade, max 730)
 *        --unlimited-day-trades (ignore the PDT 3-per-5-sessions budget; needs $25k to be real)
 *        --equity=N --price=N --stop=N --risk=N (margin command)
 */

import { config, paths } from './config.js';
import { loadUniverse } from './data.js';
import { computeSeries, evaluateEntry, regimeOkAt } from './strategy.js';
import { runBacktest } from './backtest.js';
import { runCycle, loadState } from './portfolio.js';
import { renderCheckup, renderBacktest, renderScan, renderDaytrade, writeReport } from './report.js';
import { marginTable } from './margin.js';
import { loadIntradayUniverse } from './intraday.js';
import { runDayBacktest } from './daytrade.js';
import fs from 'node:fs';

const args = process.argv.slice(2);
const cmd = (args[0] ?? 'cycle').toLowerCase();
const flagSet = new Set(args.filter((a) => a.startsWith('--')));
const refresh = flagSet.has('--refresh');
const yearsArg = args.find((a) => a.startsWith('--years='));
const years = yearsArg ? Number(yearsArg.split('=')[1]) : config.data.years;
const cfg = { ...config, data: { ...config.data, years } };
const numFlag = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  const value = hit ? Number(hit.split('=')[1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const money = (n) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

function header(title) {
  console.log(`\n${title}\n${'─'.repeat(title.length)}`);
}

async function main() {
  if (!['cycle', 'backtest', 'scan', 'status', 'margin', 'daytrade'].includes(cmd)) {
    console.error(`Unknown command "${cmd}". Use: cycle | backtest | scan | status | margin | daytrade`);
    process.exitCode = 1;
    return;
  }

  if (cmd === 'margin') {
    const state = loadState(cfg);
    const equity = numFlag('equity', state.lastEquity ?? state.startingEquity ?? config.startingEquity);
    const price = numFlag('price', 100);
    const stopPct = numFlag('stop', 2.5);
    const riskPct = numFlag('risk', config.risk.riskPerTradePct);
    const weekHoldDays = numFlag('hold', 5);
    const t = marginTable({ equity, price, stopPct, riskPct, weekHoldDays, cfg });

    header(`Margin plan — $${equity.toFixed(2)} equity, $${price.toFixed(2)} stock, ${stopPct}% stop, ${riskPct}% risk`);

    const line = (label, value) => console.log(`  ${label.padEnd(30)} ${value}`);
    const pct = (n) => `${n.toFixed(1)}%`;
    const sh = (n) => `${Number(n.toFixed(4))} sh`;

    const block = (title, h) => {
      console.log(`\n${title}`);
      line('Buying power', `${h.limits.buyingPowerMult}x  ${money(h.limits.buyingPower)}`);
      if (h.limits.roundTripsPer5Sessions === 0) {
        line('Day trades allowed', 'n/a - positions are held overnight');
      } else if (h.limits.roundTripsPer5Sessions != null) {
        line('Day trades allowed', `${h.limits.roundTripsPer5Sessions} per 5 sessions (PDT needs $25,000)`);
      } else {
        line('Day trades allowed', 'unlimited within buying power (PDT)');
      }
      line(`Trade at ${riskPct}% risk`, `${sh(h.shares)}  ${money(h.notional)}  (${money(h.riskDollars)} at risk)`);
      line('  borrowed / maint. / cushion', `${money(h.loan)} / ${money(h.maintenance)} / ${pct(h.cushionPct)}`);
      if (h.interest > 0) line('  interest if held', `${money(h.interest)} over ${h.holdDays} sessions`);
      if (h.cappedBy === 'buying power') line('  capped by', 'buying power, not risk');
      const l = h.maxAtLimit;
      line('Max position at full power', `${sh(h.maxShares)}  ${money(h.maxNotional)}  (${money(l.loan)} borrowed)`);
      if (l.callPrice) {
        line('  margin call at', `${money(l.callPrice)}  (${pct(l.callDropPct)} down)`);
        line('  cushion floor at', `${money(l.floorPrice)}  (${pct(l.floorDropPct)} down)`);
      } else {
        line('  margin call', 'none — no borrowing at this size');
      }
    };

    block('DAY — intraday round trip', t.day);
    block(`WEEK — held up to ${weekHoldDays} sessions`, t.week);

    console.log('');
    if (!t.week.limits.brokerMinimumMet) {
      console.log('  Note: most brokers need $2,000 equity to open a margin account at all,');
      console.log('  so at this balance the leverage above is illustrative until you fund more.');
    }
    if (t.day.shares > 0 && t.week.shares > 0) {
      console.log(`  Note: the ${riskPct}% risk budget, not margin, is the binding limit on size here.`);
    }
    console.log('  Note: `npm run daytrade` backtests this on hourly bars; the daily engine still');
    console.log('  cannot place an intraday round trip.');
    return;
  }

  if (cmd === 'status') {
    const state = loadState(cfg);
    header(`Paper account (${state.createdAt.slice(0, 10)} → ${state.lastRun?.slice(0, 10) ?? 'never run'})`);
    console.log(`Equity:   ${money(state.lastEquity ?? state.startingEquity)}  (start ${money(state.startingEquity)})`);
    console.log(`Cash:     ${money(state.cash)}`);
    console.log(`Positions: ${state.positions.length}`);
    for (const p of state.positions) {
      const last = p.lastPrice ?? p.entryPrice;
      console.log(
        `  ${p.ticker.padEnd(5)} ${String(p.shares).padStart(9)} sh  entry ${money(p.entryPrice)}  ` +
          `last ${money(last)}  stop ${money(p.stop)}  ${p.barsHeld ?? 0}d`,
      );
    }
    console.log(`Closed trades: ${state.trades.length}`);
    return;
  }

  if (cmd === 'daytrade') {
    const daysFlag = numFlag('days', config.dayTrade.historyDays);
    const dayCfg = {
      ...cfg,
      dayTrade: {
        ...config.dayTrade,
        historyDays: daysFlag,
        enforcePdtLimit: !flagSet.has('--unlimited-day-trades'),
      },
    };

    header(`Loading intraday data (${dayCfg.dayTrade.interval}, ${dayCfg.universe.length} tickers)`);
    const { sessionsByTicker, stale, lastDate: intradayLast } = await loadIntradayUniverse({
      refresh,
      cfg: dayCfg,
    });
    if (stale.length) console.warn(`warning: stale cache used for ${stale.join(', ')}`);

    header('Running day-trading backtest');
    const { metrics, trades, equityCurve, calendar } = runDayBacktest({
      sessionsByTicker,
      cfg: dayCfg,
    });
    const md = renderDaytrade({ metrics, trades, equityCurve, calendar, cfg: dayCfg });
    const file = writeReport(`daytrade-${intradayLast}.md`, md);

    console.log(`Period:            ${calendar[0]} → ${calendar[calendar.length - 1]} (${metrics.sessions} sessions)`);
    console.log(`Ending equity:     ${money(metrics.endingEquity)} (start ${money(metrics.startingEquity)})`);
    console.log(`Total return:      ${metrics.totalReturnPct.toFixed(2)}%`);
    console.log(`Max drawdown:      -${metrics.maxDrawdownPct.toFixed(2)}%`);
    console.log(`Round trips:       ${metrics.trades}  (${metrics.roundTripsPerYear}/yr)  win rate ${metrics.winRatePct.toFixed(1)}%`);
    console.log(`Expectancy:        ${metrics.expectancyR}R   profit factor ${metrics.profitFactor}`);
    console.log(`Avg trade size:    ${money(metrics.avgNotionalPerTrade)}`);
    console.log(
      `PDT budget:        ${metrics.sessionsBlockedByPdt}/${metrics.sessions} sessions blocked` +
        `${dayCfg.dayTrade.enforcePdtLimit ? '' : ' (limit disabled — not legal under $25,000)'}`,
    );
    console.log(`\nReport: ${file}`);
    return;
  }

  header(`Loading market data (${cfg.universe.length} blue chips + ${cfg.regime.ticker})`);
  const { barsByTicker, stale, lastDate } = await loadUniverse({ refresh });
  if (stale.length) console.warn(`warning: stale cache used for ${stale.join(', ')}`);
  console.log(`Last session loaded: ${lastDate}`);

  if (cmd === 'scan') {
    const spyBars = barsByTicker[cfg.regime.ticker];
    const spySeries = computeSeries(spyBars, cfg);
    const spyI = new Map(spyBars.map((b, i) => [b.date, i])).get(lastDate);
    const regime = spyI != null && regimeOkAt(spyBars, spySeries, spyI, cfg);

    const rows = [];
    for (const t of cfg.universe) {
      const bars = barsByTicker[t];
      if (!bars?.length) continue;
      const series = computeSeries(bars, cfg);
      const i = new Map(bars.map((b, k) => [b.date, k])).get(lastDate);
      if (i == null) continue;
      const res = evaluateEntry(bars, series, i, regime, cfg);
      rows.push({ ticker: t, price: bars[i].close, rsi: series.rsi[i], ...res });
    }

    const md = renderScan({ rows, lastDate, regime });
    const file = writeReport(`scan-${lastDate}.md`, md);
    header(`Scan — ${lastDate} (regime ${regime ? 'ON' : 'OFF'})`);
    for (const r of rows) {
      const failed = r.checks.filter((c) => !c.pass).map((c) => c.name);
      const status = r.ok ? '  ** ENTRY **' : failed.length ? `  missing: ${failed.join(', ')}` : '';
      console.log(`${r.ticker.padEnd(5)} ${money(r.price).padStart(10)}${status}`);
    }
    console.log(`\nReport: ${file}`);
    return;
  }

  if (cmd === 'backtest') {
    header('Running backtest');
    const { metrics, benchmark, trades, equityCurve, calendar } = runBacktest({
      barsByTicker,
      cfg,
    });
    const md = renderBacktest({ metrics, benchmark, trades, equityCurve, calendar });
    const file = writeReport(`backtest-${lastDate}.md`, md);

    console.log(`Period:            ${calendar[0]} → ${calendar[calendar.length - 1]}`);
    console.log(`Ending equity:     ${money(metrics.endingEquity)} (start ${money(metrics.startingEquity)})`);
    console.log(`Total return:      ${metrics.totalReturnPct.toFixed(2)}%   (SPY buy & hold ${benchmark.returnPct.toFixed(2)}%)`);
    console.log(`CAGR:              ${metrics.cagrPct.toFixed(2)}%`);
    console.log(`Max drawdown:      -${metrics.maxDrawdownPct.toFixed(2)}%   (SPY -${benchmark.maxDrawdownPct.toFixed(2)}%)`);
    console.log(`Sharpe:            ${metrics.sharpe}`);
    console.log(`Trades:            ${metrics.trades}  win rate ${metrics.winRatePct.toFixed(1)}%  expectancy ${metrics.expectancyR}R`);
    console.log(`Avg hold:          ${metrics.avgHoldBars} bars   avg exposure ${metrics.avgExposurePct.toFixed(0)}%`);
    console.log(`\nReport: ${file}`);
    return;
  }

  // cycle (default)
  const result = runCycle({ barsByTicker, lastDate, cfg });
  const md = renderCheckup({ ...result, cfg });
  const file = writeReport(`checkup-${lastDate}.md`, md);

  header(`Checkup — ${lastDate}`);
  console.log(`Equity:      ${money(result.stats.equity)}   (${result.stats.returnPct >= 0 ? '+' : ''}${result.stats.returnPct.toFixed(2)}%)`);
  console.log(`Cash:        ${money(result.stats.cash)}`);
  console.log(`Exposure:    ${money(result.stats.exposure)}  (${(result.stats.exposure / Math.max(result.stats.equity, 1)).toFixed(2)}x)`);
  console.log(`Cushion:     ${result.stats.cushionPct.toFixed(1)}%`);
  console.log(`Positions:   ${result.state.positions.length}/${cfg.risk.maxPositions}`);
  if (result.actions.length) {
    console.log('\nActions:');
    for (const a of result.actions) console.log(`  ${a}`);
  }
  if (result.warnings.length) {
    console.log('\nWarnings:');
    for (const w of result.warnings) console.log(`  ! ${w}`);
  }
  console.log(`\nReport: ${file}`);
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  if (process.env.DEBUG) console.error(err.stack);
  process.exitCode = 1;
});
