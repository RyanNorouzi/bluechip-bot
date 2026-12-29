// Research harness: does a lower-turnover variant beat the previous rules out-of-sample?
//
// Protocol (declared before results were inspected):
//   1. Compare variants in-sample only (2021-11 .. 2024-10).
//   2. A variant qualifies if trades/year drop >= 30%, return AND expectancy beat the
//      reference variant, and max drawdown is no worse than reference + 2pp.
//   3. Evaluate the qualifying variant on the out-of-sample window once; adopt only if its
//      OOS expectancy holds up, drawdown stays within +2pp, and turnover still drops >= 30%.
//
// Variants override config explicitly so this file does not depend on current defaults.
// NOTE: the out-of-sample window was already observed in earlier iterations, so treat its
// result as weak confirmation rather than a clean holdout.

import { loadUniverse } from '../src/data.js';
import { runBacktest } from '../src/backtest.js';
import { config } from '../src/config.js';

const u = await loadUniverse({});

const OFF = { minEntryDistancePct: -100, reentryCooldownBars: 0, exitConfirmBars: 1, minHoldBars: 0, trendExitOnlyInProfit: false };

const variants = {
  'P0 original (entries allowed below exit level)': { ...OFF },
  'P1 no entries below exit level': { ...OFF, minEntryDistancePct: 0 },
  'P2 + 2% buffer (adopted)': { ...OFF, minEntryDistancePct: 2 },
  'F3 3% buffer': { ...OFF, minEntryDistancePct: 3 },
  'F4 2% + cooldown 10': { ...OFF, minEntryDistancePct: 2, reentryCooldownBars: 10 },
  'F5 2% + exit confirm 2': { ...OFF, minEntryDistancePct: 2, exitConfirmBars: 2 },
  'F6 2% + min hold 10': { ...OFF, minEntryDistancePct: 2, minHoldBars: 10 },
};

const windows = {
  IN: { startDate: '2021-11-01', endDate: '2024-10-25' },
  OUT: { startDate: '2024-10-28', endDate: '2026-10-28' },
};

const pad = (s, n) => String(s).padEnd(n);
const r = (n, d = 2) => (Number.isFinite(n) ? n.toFixed(d) : '—');

function run(label, over, w) {
  const cfg = { ...config, strategy: { ...config.strategy, ...over } };
  const res = runBacktest({ barsByTicker: u.barsByTicker, cfg, ...w });
  const years = res.calendar.length / 252;
  return {
    label,
    perYear: res.metrics.trades / years,
    hold: res.metrics.avgHoldBars,
    ret: res.metrics.totalReturnPct,
    dd: res.metrics.maxDrawdownPct,
    sharpe: res.metrics.sharpe,
    trades: res.metrics.trades,
    win: res.metrics.winRatePct,
    exp: res.metrics.expectancyR,
  };
}

function table(rows) {
  console.log(
    pad('variant', 46) + pad('trd/yr', 8) + pad('hold', 7) + pad('ret%', 8) +
      pad('maxDD%', 8) + pad('sharpe', 8) + pad('win%', 7) + pad('expR', 7),
  );
  for (const x of rows) {
    console.log(
      pad(x.label, 46) + pad(r(x.perYear, 1), 8) + pad(r(x.hold, 1), 7) + pad(r(x.ret), 8) +
        pad(r(x.dd), 8) + pad(r(x.sharpe), 8) + pad(r(x.win, 1), 7) + pad(r(x.exp), 7),
    );
  }
}

const isRows = Object.entries(variants).map(([label, over]) => run(label, over, windows.IN));
console.log('\n=== IN-SAMPLE 2021-11 .. 2024-10 (selection window) ===');
table(isRows);

const ref = isRows[0]; // P0 original, the rules shipped before this change
const qualified = isRows.slice(1).filter(
  (x) => x.perYear <= ref.perYear * 0.7 && x.ret > ref.ret && x.exp > ref.exp && x.dd <= ref.dd + 2,
);
console.log(
  `\nqualifying vs P0 (>=30% fewer trades, better return+expectancy, DD within +2pp): ` +
    `${qualified.length ? qualified.map((q) => q.label).join(', ') : 'none'}`,
);

const oosRows = Object.entries(variants).map(([label, over]) => run(label, over, windows.OUT));
console.log('\n=== OUT-OF-SAMPLE 2024-10 .. 2026-10 (confirmation only) ===');
table(oosRows);

const pick = qualified.sort((a, b) => b.exp - a.exp)[0];
const baseOut = oosRows[0];
if (!pick) {
  console.log('\nVerdict: no lower-turnover variant cleared the bar. Keep previous rules.');
} else {
  const out = oosRows.find((x) => x.label === pick.label);
  const pass = out.exp >= baseOut.exp && out.dd <= baseOut.dd + 2 && out.perYear <= baseOut.perYear * 0.7;
  console.log(`\nSelected on in-sample expectancy: ${pick.label}`);
  console.log(
    `OOS: return ${r(out.ret)}% vs ${r(baseOut.ret)}% | expectancy ${r(out.exp)}R vs ${r(baseOut.exp)}R | ` +
      `trades/yr ${r(out.perYear, 1)} vs ${r(baseOut.perYear, 1)} | DD ${r(out.dd)}% vs ${r(baseOut.dd)}%`,
  );
  console.log(pass ? 'OOS confirmation: PASS' : 'OOS confirmation: FAIL — do not adopt');
}
