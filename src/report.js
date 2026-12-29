/**
 * Markdown report rendering for checkups and backtests.
 */

import fs from 'node:fs';
import path from 'node:path';
import { paths } from './config.js';

const money = (n) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
const pct = (n, d = 2) => `${n >= 0 ? '' : ''}${n.toFixed(d)}%`;
const signed = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}`;

export function renderCheckup({ state, actions, warnings, candidates, nearMisses, lastDate, regime, stats, cfg }) {
  const lines = [];
  const positions = state.positions ?? [];
  const equity = stats.equity;
  const totalPnl = equity - state.startingEquity;

  lines.push(`# Daily checkup — ${lastDate}`, '');
  lines.push(`Generated ${new Date().toISOString().replace('T', ' ').slice(0, 16)}`);
  lines.push('');
  lines.push('## Account');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| --- | --- |');
  lines.push(`| Equity | ${money(equity)} |`);
  lines.push(`| Starting equity | ${money(state.startingEquity)} |`);
  lines.push(`| Total P&L | ${money(totalPnl)} (${pct(stats.returnPct)}) |`);
  lines.push(`| Cash | ${money(stats.cash)} |`);
  lines.push(`| Position value (exposure) | ${money(stats.exposure)} |`);
  lines.push(`| Leverage used | ${(stats.exposure / Math.max(equity, 1)).toFixed(2)}x of ${(cfg.risk.maxExposurePct / 100).toFixed(1)}x cap |`);
  lines.push(`| Margin loan | ${money(stats.marginLoan)} |`);
  lines.push(`| Maintenance requirement | ${money(stats.maintenanceReq)} |`);
  lines.push(`| Margin cushion | ${stats.cushionPct.toFixed(1)}% (min ${cfg.risk.minCushionPct}%) |`);
  lines.push(`| Day trades used (PDT limit 3/5 days) | ${stats.dayTrades ?? 0} |`);
  lines.push('');

  lines.push('## Market regime');
  lines.push('');
  lines.push(
    regime
      ? 'SPY is **above** its 200-day average — long entries allowed.'
      : 'SPY is **below** its 200-day average — long entries paused, existing positions exit on the next trigger.',
  );
  lines.push('');

  lines.push(`## Open positions (${positions.length}/${cfg.risk.maxPositions})`);
  lines.push('');
  if (!positions.length) {
    lines.push('_Flat. No capital at risk._');
  } else {
    lines.push('| Ticker | Shares | Entry | Last | Stop | Target | R now | P&L | Held |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const p of positions) {
      const last = p.lastPrice ?? p.entryPrice;
      const r = p.riskPerShare > 0 ? (last - p.entryPrice) / p.riskPerShare : 0;
      const pnl = (last - p.entryPrice) * p.shares;
      const pnlPct = (last / p.entryPrice - 1) * 100;
      lines.push(
        `| ${p.ticker} | ${p.shares} | ${money(p.entryPrice)} | ${money(last)} | ` +
          `${money(p.stop)} | ${money(p.target)} | ${signed(r)}R | ` +
          `${money(pnl)} (${pct(pnlPct)}) | ${p.barsHeld ?? 0}d |`,
      );
    }
    lines.push('');
    lines.push('Stops are hard: a close below the stop level means exit at the next open at the latest.');
  }
  lines.push('');

  lines.push('## Actions taken');
  lines.push('');
  if (!actions.length) lines.push('_None._');
  else for (const a of actions) lines.push(`- ${a}`);
  lines.push('');

  if (warnings.length) {
    lines.push('## Warnings');
    lines.push('');
    for (const w of warnings) lines.push(`- ${w}`);
    lines.push('');
  }

  lines.push('## Orders for the next session');
  lines.push('');
  const live = candidates.filter((c) => !c.skipped);
  if (!live.length) {
    lines.push('_No new entries._');
    if (nearMisses.length) {
      lines.push('', 'Closest watchlist candidates (did not pass all filters):', '');
      lines.push('| Ticker | Price | Missing checks |');
      lines.push('| --- | ---: | --- |');
      for (const n of nearMisses) {
        lines.push(`| ${n.ticker} | ${money(n.price)} | ${n.failed.join(', ')} |`);
      }
    }
  } else {
    lines.push('| Ticker | Shares | Est. fill | Notional | Stop | Target | Risk |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const c of live) {
      const risk = (c.stop ? Math.abs(c.price - c.stop) : 0) * c.shares;
      lines.push(
        `| ${c.ticker} | ${c.shares} | ${money(c.price)} | ${money(c.notional)} | ` +
          `${money(c.stop)} | ${money(c.target)} | ${money(risk)} |`,
      );
    }
    lines.push('', 'These are paper fills taken at the latest close. A live broker would fill at the next open.');
  }
  const skipped = candidates.filter((c) => c.skipped);
  if (skipped.length) {
    lines.push('', 'Skipped (sizing):');
    for (const s of skipped) lines.push(`- ${s.ticker}: ${s.reason}`);
  }
  lines.push('');

  lines.push('## Checklist for the human');
  lines.push('');
  lines.push('- [ ] Confirm the data date above is the last completed session, not a partial one.');
  lines.push('- [ ] Verify every open position still has a resting stop at the broker (if trading live).');
  lines.push('- [ ] Confirm margin cushion stays above the minimum and no leverage creep.');
  lines.push('- [ ] Note any position within 1 ATR of its stop.');
  lines.push('');

  return lines.join('\n');
}

export function writeReport(name, markdown) {
  fs.mkdirSync(paths.reports, { recursive: true });
  const file = path.join(paths.reports, name);
  fs.writeFileSync(file, markdown);
  return file;
}

export function renderBacktest({ metrics, benchmark, trades, equityCurve, calendar }) {
  const lines = [];
  lines.push('# Backtest results', '');
  lines.push(`Period: ${calendar[0]} → ${calendar[calendar.length - 1]} (${metrics.years} years)`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Metric | Strategy | Buy & hold SPY |');
  lines.push('| --- | ---: | ---: |');
  lines.push(`| Total return | ${pct(metrics.totalReturnPct)} | ${pct(benchmark.returnPct)} |`);
  lines.push(`| CAGR | ${pct(metrics.cagrPct)} | — |`);
  lines.push(`| Max drawdown | ${pct(-metrics.maxDrawdownPct)} | ${pct(-benchmark.maxDrawdownPct)} |`);
  lines.push(`| Sharpe (daily, rf=0) | ${metrics.sharpe} | — |`);
  lines.push(`| Trades | ${metrics.trades} | 1 |`);
  lines.push(`| Win rate | ${pct(metrics.winRatePct)} | — |`);
  lines.push(`| Profit factor | ${metrics.profitFactor} | — |`);
  lines.push(`| Expectancy | ${metrics.expectancyR}R | — |`);
  lines.push(`| Avg hold | ${metrics.avgHoldBars} bars | — |`);
  lines.push(`| Avg exposure | ${pct(metrics.avgExposurePct)} of equity | 100% |`);
  lines.push('');
  lines.push(`Ending equity: ${money(metrics.endingEquity)} from ${money(metrics.startingEquity)}.`);
  lines.push('');

  lines.push('## Trades');
  lines.push('');
  if (!trades.length) lines.push('_No trades._');
  else {
    lines.push('| # | Ticker | Entry | Exit | Shares | Reason | P&L | R | Held |');
    lines.push('| ---: | --- | --- | --- | ---: | --- | ---: | ---: | ---: |');
    trades.forEach((t, k) => {
      lines.push(
        `| ${k + 1} | ${t.ticker} | ${t.entryDate} @ ${money(t.entryPrice)} | ` +
          `${t.exitDate} @ ${money(t.exitPrice)} | ${t.shares} | ${t.reason} | ` +
          `${money(t.pnl)} | ${signed(t.rMultiple)} | ${t.holdBars} |`,
      );
    });
  }
  lines.push('');
  lines.push('## Cost assumptions');
  lines.push('');
  lines.push('- Fills at the next open after a signal (no lookahead).');
  lines.push('- 5 bps slippage per side, $0 commission (verify your broker).');
  lines.push('- 9% APR margin interest on borrowed cash, accrued per session.');
  lines.push('- Stops assumed to fill before targets when both are touched in one session.');
  lines.push('- Adjusted prices (splits + dividends), so returns are total-return-ish.');
  lines.push('');
  lines.push('## Reading this honestly');
  lines.push('');
  lines.push('- A 5-year window on 12 mega-caps during a bull market flatters trend strategies.');
  lines.push('- Small sample: dozens of trades, not thousands. Treat the edge as unproven.');
  lines.push('- Real results differ: gaps, halts, dividends timing, borrow cost changes, taxes.');
  lines.push('- If max drawdown exceeds your tolerance, lower `riskPerTradePct` before trading live.');
  lines.push('');
  return lines.join('\n');
}

export function renderScan({ rows, lastDate, regime }) {
  const lines = [];
  lines.push(`# Scan — ${lastDate}`);
  lines.push('');
  lines.push(`Regime: ${regime ? 'ON (SPY above 200-day)' : 'OFF (SPY below 200-day)'}`);
  lines.push('');
  if (!rows.length) lines.push('_No data._');
  else {
    lines.push('| Ticker | Close | Trend | Pullback | Reclaim | Extended | RSI | Signal |');
    lines.push('| --- | ---: | --- | --- | --- | --- | ---: | --- |');
    for (const r of rows) {
      const get = (n) => r.checks.find((c) => c.name === n);
      const mark = (n) => (get(n)?.pass ? 'ok' : 'no');
      lines.push(
        `| ${r.ticker} | ${money(r.price)} | ${mark('trend')} | ${mark('pullback')} | ` +
          `${mark('reclaim')} | ${mark('not-extended')} | ${Number.isFinite(r.rsi) ? r.rsi.toFixed(1) : '—'} | ` +
          `${r.ok ? '**ENTRY**' : get('history')?.pass === false ? 'thin history' : '—'} |`,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Day-trading report. Leads with the account constraints, because at $575 the PDT round-trip
 * budget and 2x day-trading power — not the entry rule — decide how much can be traded.
 */
export function renderDaytrade({ metrics, trades, calendar, cfg }) {
  const dt = cfg.dayTrade;
  const lines = [];
  const byReason = trades.reduce((acc, t) => {
    acc[t.reason] = (acc[t.reason] ?? 0) + 1;
    return acc;
  }, {});
  const pdtBlockedPct = (metrics.sessionsBlockedByPdt / metrics.sessions) * 100;

  lines.push(`# Day-trading backtest — ${calendar[0]} → ${calendar[calendar.length - 1]}`);
  lines.push('');
  lines.push(`Generated ${new Date().toISOString().replace('T', ' ').slice(0, 16)}`);
  lines.push('');
  lines.push(`Intraday bars: **${dt.interval}** (${metrics.sessions} complete sessions).`);
  lines.push('');

  lines.push('## Result');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| --- | --- |');
  lines.push(`| Ending equity | ${money(metrics.endingEquity)} (start ${money(metrics.startingEquity)}) |`);
  lines.push(`| Total return | ${pct(metrics.totalReturnPct)} |`);
  lines.push(`| Max drawdown | -${metrics.maxDrawdownPct.toFixed(2)}% |`);
  lines.push(`| Round trips | ${metrics.trades} (${metrics.roundTripsPerYear}/year) |`);
  lines.push(`| Win rate | ${metrics.winRatePct.toFixed(1)}% |`);
  lines.push(`| Expectancy | ${signed(metrics.expectancyR)}R |`);
  lines.push(`| Profit factor | ${metrics.profitFactor} |`);
  lines.push(`| Avg exposure per trade | ${money(metrics.avgNotionalPerTrade)} |`);
  lines.push(`| Sessions blocked by PDT budget | ${metrics.sessionsBlockedByPdt} of ${metrics.sessions} (${pdtBlockedPct.toFixed(0)}%) |`);
  lines.push('');

  lines.push('## Exits');
  lines.push('');
  if (!trades.length) lines.push('_No trades._');
  else {
    lines.push('| Reason | Count | Total P&L |');
    lines.push('| --- | ---: | ---: |');
    for (const reason of Object.keys(byReason)) {
      const subset = trades.filter((t) => t.reason === reason);
      const pnl = subset.reduce((s, t) => s + t.pnl, 0);
      lines.push(`| ${reason} | ${subset.length} | ${money(pnl)} |`);
    }
  }
  lines.push('');

  lines.push('## Rules tested');
  lines.push('');
  lines.push(`- Opening range: first ${dt.openingBars} bar(s); entry on a close ${dt.breakoutBufferPct}% above it, filled at the next bar's open.`);
  lines.push(`- Stop: opening-range low, capped at ${dt.stopAtrMult} intraday ATR and floored at ${dt.minStopPct}% of price.`);
  lines.push(`- Target: ${dt.targetR}R. Flat at the last bar's close — no overnight exposure.`);
  lines.push(`- Buying power: ${dt.maxExposurePctUnderPdt}% of equity below $${dt.pdtMinEquity.toLocaleString('en-US')}, ${dt.maxExposurePctPdt}% above.`);
  lines.push(`- Day-trade budget: ${dt.pdtRoundTripsPer5Sessions} round trips per rolling 5 sessions below the PDT threshold.`);
  lines.push('');

  lines.push('## Limitations');
  lines.push('');
  lines.push('- Hourly bars resolve 7 points per session, so intrabar path is unknown; when stop and target are both touched the stop is assumed first.');
  lines.push(`- ${dt.interval} is the finest resolution with a multi-year window (30m is limited to 60 days), so this cannot test a true scalping strategy.`);
  lines.push('- Same-bar fills are all modelled at bar opens/closes; real intraday slippage on breakouts is worse than 5 bps.');
  lines.push('- No daily regime filter: intraday trades are flat by the close, so index trend matters less, but it is still a missing filter.');
  lines.push('');
  return lines.join('\n');
}
