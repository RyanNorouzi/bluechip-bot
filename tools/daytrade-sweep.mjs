/**
 * Margin / leverage sweep for the day-trading engine.
 *
 * The question this answers: does raising leverage and risk per trade "induce higher profit",
 * or does it just amplify whatever the opening-range rule already does?
 *
 * Method, fixed before looking at any output:
 *   - Split the sessions by date: first 65% in-sample, last 35% out-of-sample.
 *   - Sweep 4x buying power × risk per trade × target × stop width, and report every cell.
 *   - A setting only counts as better if it wins in-sample AND survives out-of-sample.
 *     Any cell whose buying power exceeds 200% is marked ILLEGAL, because 4x intraday needs
 *     $25,000 of equity under Reg T and this account has $575.
 *
 * Run: npm run daytrade:sweep
 */

import { config, paths } from '../src/config.js';
import { loadIntradayUniverse } from '../src/intraday.js';
import { runDayBacktest } from '../src/daytrade.js';
import fs from 'node:fs';
import path from 'node:path';

const cfgFor = ({ riskPct, exposurePct, targetR, stopAtrMult }) => ({
  ...config,
  risk: { ...config.risk, riskPerTradePct: riskPct },
  dayTrade: {
    ...config.dayTrade,
    maxExposurePctUnderPdt: exposurePct,
    maxExposurePctPdt: Math.max(400, exposurePct),
    stopAtrMult,
    targetR,
  },
});

const money = (n) => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;
const pct = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;

async function main() {
  const { sessionsByTicker } = await loadIntradayUniverse({ cfg: config });
  const allDates = [
    ...new Set(Object.values(sessionsByTicker).flatMap((s) => s.map((x) => x.date))),
  ].sort();
  const splitIdx = Math.floor(allDates.length * 0.65);
  const splitDate = allDates[splitIdx];
  const inSampleEnd = allDates[splitIdx - 1];

  const run = (cfg, startDate, endDate) =>
    runDayBacktest({ sessionsByTicker, cfg, startDate, endDate }).metrics;

  console.log(`Sessions: ${allDates.length}  in-sample ${allDates[0]} → ${allDates[splitIdx - 1]}`);
  console.log(`Out-of-sample: ${splitDate} → ${allDates.at(-1)}`);
  console.log('');

  // --- Leverage ladder: rules held constant, only margin capacity changes ---------------
  console.log('LEVERAGE LADDER (target 2R, stop 1 ATR, 1.5% risk — only buying power changes)');
  console.log('buying power |  return  |  max DD  | trades | expectancy');
  const ladder = [];
  for (const exposurePct of [100, 150, 200, 300, 400]) {
    const cfg = cfgFor({ riskPct: 1.5, exposurePct, targetR: 2, stopAtrMult: 1 });
    const m = run(cfg);
    ladder.push({ exposurePct, ...m });
    console.log(
      `${String(exposurePct + '%').padStart(12)} | ${pct(m.totalReturnPct).padStart(8)} | ` +
        `${('-(' + m.maxDrawdownPct.toFixed(2) + '%)').padStart(8)} | ${String(m.trades).padStart(6)} | ` +
        `${m.expectancyR}R${exposurePct > 200 ? '   ILLEGAL under PDT' : ''}`,
    );
  }

  // Does profit actually track leverage, or does expectancy decide everything?
  const corr = pearson(
    ladder.map((l) => l.exposurePct),
    ladder.map((l) => l.totalReturnPct),
  );

  // --- Full grid -----------------------------------------------------------------------
  const grid = [];
  for (const riskPct of [1.5, 3, 6])
    for (const exposurePct of [100, 200, 300, 400])
      for (const targetR of [1, 2, 3])
        for (const stopAtrMult of [0.5, 1, 2]) {
          const cfg = cfgFor({ riskPct, exposurePct, targetR, stopAtrMult });
          const full = run(cfg);
          const is = run(cfg, undefined, inSampleEnd);
          const oos = run(cfg, splitDate);
          grid.push({ riskPct, exposurePct, targetR, stopAtrMult, full, is, oos });
        }

  const legal = grid.filter((g) => g.exposurePct <= 200);
  const byIs = [...legal].sort((a, b) => b.is.endingEquity - a.is.endingEquity);

  console.log('');
  console.log('TOP 8 BY IN-SAMPLE PROFIT (legal <= 2x only)');
  console.log('risk | power | tgt | stop |  IS ret | IS DD |  OOS ret | OOS DD | full ret | trades');
  for (const g of byIs.slice(0, 8)) {
    console.log(
      `${String(g.riskPct + '%').padStart(4)} | ${String(g.exposurePct + '%').padStart(5)} | ` +
        `${String(g.targetR).padStart(3)} | ${String(g.stopAtrMult).padStart(4)} | ` +
        `${pct(g.is.totalReturnPct).padStart(7)} | ${g.is.maxDrawdownPct.toFixed(2).padStart(6)} | ` +
        `${pct(g.oos.totalReturnPct).padStart(8)} | ${g.oos.maxDrawdownPct.toFixed(2).padStart(6)} | ` +
        `${pct(g.full.totalReturnPct).padStart(8)} | ${String(g.full.trades).padStart(6)}`,
    );
  }

  const viable = legal.filter((g) => g.full.trades >= 30);
  const profitable = viable.filter((g) => g.full.totalReturnPct > 0);
  const best = byIs[0];
  const bestIsProfit = best.is.endingEquity - config.startingEquity;

  console.log('');
  console.log('VERDICT');
  console.log(
    `  leverage→profit correlation (full sample): ${corr.toFixed(2)} ` +
      `(${corr > 0.7 ? 'leverage is the driver' : 'leverage is not the driver'})`,
  );
  console.log(`  configs with >=30 trades: ${viable.length}, of which profitable: ${profitable.length}`);
  console.log(
    `  best in-sample: risk ${best.riskPct}%, power ${best.exposurePct}%, ${best.targetR}R, ` +
      `stop ${best.stopAtrMult} ATR → IS ${money(best.is.endingEquity)} (${money(bestIsProfit)}), ` +
      `OOS ${money(best.oos.endingEquity)}`,
  );

  // --- Report --------------------------------------------------------------------------
  const lines = [];
  lines.push(`# Day-trading margin sweep — ${new Date().toISOString().slice(0, 10)}`, '');
  lines.push(`Sessions ${allDates[0]} → ${allDates.at(-1)}; in-sample ends ${splitDate}.`, '');
  lines.push('## Leverage ladder', '');
  lines.push('| Buying power | Return | Max DD | Trades | Expectancy | Legal? |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | --- |');
  for (const l of ladder) {
    lines.push(
      `| ${l.exposurePct}% | ${pct(l.totalReturnPct)} | -${l.maxDrawdownPct.toFixed(2)}% | ` +
        `${l.trades} | ${l.expectancyR}R | ${l.exposurePct > 200 ? 'no — 4x needs $25,000' : 'yes'} |`,
    );
  }
  lines.push('');
  lines.push(`Correlation between buying power and return: **${corr.toFixed(2)}**.`, '');
  lines.push('## Top cells by in-sample profit', '');
  lines.push('| Risk | Power | Target | Stop | IS | OOS | Full | Trades |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const g of byIs.slice(0, 10)) {
    lines.push(
      `| ${g.riskPct}% | ${g.exposurePct}% | ${g.targetR}R | ${g.stopAtrMult} ATR | ` +
        `${pct(g.is.totalReturnPct)} | ${pct(g.oos.totalReturnPct)} | ${pct(g.full.totalReturnPct)} | ${g.full.trades} |`,
    );
  }
  lines.push('');
  lines.push('## Verdict', '');
  lines.push(
    `- ${viable.length} configurations with ≥30 trades; **${profitable.length} profitable on the full sample**.`,
  );
  lines.push(
    `- Best in-sample cell: risk ${best.riskPct}%, buying power ${best.exposurePct}%, target ${best.targetR}R, ` +
      `stop ${best.stopAtrMult} ATR → in-sample ${money(best.is.endingEquity)}, out-of-sample ${money(best.oos.endingEquity)}.`,
  );
  lines.push(
    '- Cells above 200% buying power are illegal at $575 (Reg T reserves 4x intraday for accounts ≥ $25,000),',
  );
  lines.push('  so a "winner" that needs 4x is not available to this account at all.');
  lines.push('');
  lines.push('Settings are not adopted from this sweep unless they hold out-of-sample.');
  lines.push('');

  const out = path.join(paths.reports, `daytrade-sweep-${allDates.at(-1)}.md`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.join('\n'));
  console.log(`\nReport: ${out}`);
}

function pearson(xs, ys) {
  const n = xs.length;
  const mx = xs.reduce((s, x) => s + x, 0) / n;
  const my = ys.reduce((s, y) => s + y, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    dx += (xs[i] - mx) ** 2;
    dy += (ys[i] - my) ** 2;
  }
  return dx && dy ? num / Math.sqrt(dx * dy) : 0;
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  if (process.env.DEBUG) console.error(err.stack);
  process.exitCode = 1;
});
