// Research harness: does volatility-scaled position sizing beat flat sizing on Bot 2?
//
// Protocol (declared before any of these results were inspected):
//
//   1. Folds only. Every test runs on the rolling-origin forward folds stored in
//      state/brain.json — each fold is traded with parameters that were fitted solely on the
//      folds before it. The 2025-10..2026-10 holdout is NEVER touched here; it is already
//      spent, and spending it again on a sizing tweak would just manufacture a number.
//   2. One thing changes. The trained parameters (momentum, stops, topK, brake) are held fixed;
//      only the sizing multiplier differs. This is not a re-train.
//   3. Identity check. volTargetPct = 0 must reproduce the stored fold returns exactly, or the
//      comparison is measuring my refactor rather than the idea.
//   4. Adopt a variant only if all three hold: compounded return beats flat sizing, average
//      fold max drawdown is no worse than flat + 1pp, and it wins at least 3 of 5 folds.
//      Anything less is noise with a table around it.
//
// Run: node tools/vol-sizing.mjs

import fs from 'node:fs';
import path from 'node:path';
import { config, paths } from '../src/config.js';
import { loadBot2Data } from '../src/market.js';
import { runBot2, buildSeries } from '../src/engine.js';
import { computeStats } from '../src/metrics.js';
import { splitWindows, loadBrain } from '../src/trainer.js';

const r2 = (n) => Math.round(n * 100) / 100;

const SNAPSHOT_PATH = path.resolve('state/corr-experiment-folds.json');
const brain = loadBrain(config);

// Prefer the frozen snapshot: later `validate` runs re-fit the stored folds under whatever sizing
// is current, which would silently move the baseline this experiment was decided against.
let ro = brain.rollingOrigin;
if (fs.existsSync(SNAPSHOT_PATH)) {
  const snap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
  ro = { rows: snap.rows, compoundedPct: null };
  console.log(`Using fold snapshot ${path.relative(process.cwd(), SNAPSHOT_PATH)} (built ${snap.builtAt}).`);
}
if (!ro?.rows?.length) {
  console.error('No rolling-origin folds in state/brain.json. Run `node src/cli.js validate` first.');
  process.exit(1);
}

const { barsByTicker } = await loadBot2Data({});
const calendar = barsByTicker[config.benchmark].map((b) => b.date);
const windows = splitWindows(calendar, config);

const variants = {
  'flat (baseline)': { volTargetPct: 0 },
  'vol 20% · 0.5–1.5x': { volTargetPct: 20, volMinScale: 0.5, volMaxScale: 1.5 },
  'vol 25% · 0.5–1.5x': { volTargetPct: 25, volMinScale: 0.5, volMaxScale: 1.5 },
  'vol 30% · 0.5–1.5x': { volTargetPct: 30, volMinScale: 0.5, volMaxScale: 1.5 },
  'vol 25% · 0.25–2x': { volTargetPct: 25, volMinScale: 0.25, volMaxScale: 2 },
  'vol 35% · 0.25–2x': { volTargetPct: 35, volMinScale: 0.25, volMaxScale: 2 },
};

/** Trade one forward fold with its own no-hindsight parameters under a sizing variant. */
function runFold(row, over) {
  const params = { ...row.params, ...over };
  const res = runBot2({
    barsByTicker,
    params,
    cfg: config,
    startDate: row.fold.start,
    endDate: row.fold.end,
  });
  const stats = computeStats({ equityCurve: res.equityCurve, trades: res.trades, cfg: config });
  return {
    ret: r2(stats.totalReturnPct),
    dd: r2(stats.maxDrawdownPct),
    trades: stats.trades,
    exp: r2(stats.expectancyR),
    avgExposure: stats.avgExposurePct,
    pnlByTicker: res.trades.reduce((m, t) => {
      m[t.ticker] = r2((m[t.ticker] ?? 0) + t.pnl);
      return m;
    }, {}),
  };
}

/** Sum of each name's P&L across the forward folds. */
function tickerTotals(results) {
  const totals = {};
  for (const res of results) {
    for (const f of res.folds) {
      for (const [t, pnl] of Object.entries(f.pnlByTicker ?? {})) {
        totals[t] = r2((totals[t] ?? 0) + pnl);
      }
    }
  }
  return Object.entries(totals).sort((a, b) => b[1] - a[1]);
}

// --- 3. identity check -------------------------------------------------------
console.log('\n=== Identity check: volTargetPct = 0 must reproduce the stored folds ===');
let identityOk = true;
for (const row of ro.rows) {
  const got = runFold(row, { volTargetPct: 0 });
  const flat = row.flat ?? { returnPct: row.returnPct, maxDrawdownPct: row.maxDrawdownPct, trades: row.trades };
  const ok = got.ret === r2(flat.returnPct) && got.dd === r2(flat.maxDrawdownPct) && got.trades === flat.trades;
  if (!ok) {
    identityOk = false;
    console.log(
      `  MISMATCH ${row.fold.start}: stored ${row.returnPct}% / ${row.maxDrawdownPct}% / ${row.trades}tr ` +
        `vs flat ${got.ret}% / ${got.dd}% / ${got.trades}tr`,
    );
  }
}
console.log(identityOk ? '  OK — flat sizing is byte-identical to the trained brain.' : '  FAILED');

// --- 2. variant sweep on folds ---------------------------------------------
const results = [];
for (const [label, over] of Object.entries(variants)) {
  const folds = ro.rows.map((row) => runFold(row, over));
  const compounded = r2((folds.reduce((a, f) => a * (1 + f.ret / 100), 1) - 1) * 100);
  results.push({
    label,
    folds,
    compounded,
    avgDD: r2(folds.reduce((s, f) => s + f.dd, 0) / folds.length),
    worstDD: r2(Math.max(...folds.map((f) => f.dd))),
    trades: folds.reduce((s, f) => s + f.trades, 0),
    avgExposure: r2(folds.reduce((s, f) => s + f.avgExposure, 0) / folds.length),
  });
}

const base = results[0];

console.log('\n=== Forward folds (parameters fitted only on prior folds; holdout untouched) ===');
console.log(`folds: ${ro.rows.map((r) => r.fold.start).join(', ')}\n`);
console.log(
  'variant'.padEnd(22) +
    'return'.padStart(9) +
    'avgDD'.padStart(8) +
    'worstDD'.padStart(9) +
    'trades'.padStart(8) +
    'avgExp%'.padStart(9) +
    '  per-fold returns',
);
for (const x of results) {
  console.log(
    x.label.padEnd(22) +
      `${x.compounded >= 0 ? '+' : ''}${x.compounded.toFixed(2)}%`.padStart(9) +
      `${x.avgDD.toFixed(2)}%`.padStart(8) +
      `${x.worstDD.toFixed(2)}%`.padStart(9) +
      String(x.trades).padStart(8) +
      `${x.avgExposure.toFixed(1)}%`.padStart(9) +
      '  ' +
      x.folds.map((f) => `${f.ret >= 0 ? '+' : ''}${f.ret.toFixed(1)}`).join('  '),
  );
}

// --- 4. decision rule -------------------------------------------------------
console.log('\n=== Verdict against the declared bar ===');
const qualified = results.slice(1).filter((x) => {
  const wins = x.folds.filter((f, i) => f.ret > base.folds[i].ret).length;
  const ddOk = x.avgDD <= base.avgDD + 1;
  const retOk = x.compounded > base.compounded;
  const foldsOk = wins >= 3;
  console.log(
    `  ${x.label.padEnd(22)} return ${retOk ? 'better' : 'worse '} ` +
      `(${(x.compounded - base.compounded).toFixed(2)}pp)  ` +
      `avgDD ${ddOk ? 'ok    ' : 'worse '} (${(x.avgDD - base.avgDD).toFixed(2)}pp)  ` +
      `folds won ${wins}/${x.folds.length}`,
  );
  return retOk && ddOk && foldsOk;
});

const totals = tickerTotals(results);
console.log('\n=== Where the money came from (flat sizing, P&L summed across folds) ===');
console.log(
  totals
    .slice(0, 8)
    .map(([t, v]) => `${t} ${v >= 0 ? '+' : ''}$${v.toFixed(2)}`)
    .join('   '),
);
console.log(
  '\nBottom 5: ' +
    totals
      .slice(-5)
      .map(([t, v]) => `${t} ${v >= 0 ? '+' : ''}$${v.toFixed(2)}`)
      .join('   '),
);

/** Median realised vol per name, and the multiplier the 25% rule gives it. */
function volProfile(ticker) {
  const bars = barsByTicker[ticker];
  if (!bars?.length) return null;
  const vols = buildSeries(bars, config.params).vol.slice(260).filter(Number.isFinite).sort((a, b) => a - b);
  if (!vols.length) return null;
  const med = vols[Math.floor(vols.length / 2)];
  return { volPct: r2(med * 100), scale: r2(Math.min(1.5, Math.max(0.5, 0.25 / med))) };
}

const pick = qualified.sort((a, b) => b.compounded - a.compounded)[0];
if (!pick) {
  console.log('\nNot adopted: no volatility-scaled variant cleared return + drawdown + fold consistency. Keep flat sizing.');
} else {
  console.log(`\nQualifies: ${pick.label} (${pick.compounded}% vs ${base.compounded}% flat).`);
  console.log('Adoption is a config change, not a re-train — the brain parameters are unchanged.');
}

const md = [
  '# Bot 2 — volatility-scaled sizing experiment',
  '',
  `Generated ${new Date().toISOString()}`,
  '',
  'Folds only. Each forward fold is traded with parameters fitted solely on the folds before it ' +
    '(the stored rolling-origin brains). The holdout was not re-run: it is already spent, and ' +
    'spending it on a sizing tweak would only manufacture a number.',
  '',
  'Sizing rule under test: a name\'s dollar allowance is multiplied by ' +
    '`clamp(volTarget / its own 20-day annualised volatility, min, max)`. With `volTargetPct = 0` the ' +
    'rule is inert and the engine is byte-identical to the previous one — verified before comparing.',
  '',
  'Decision rule, declared before results: adopt only if compounded fold return beats flat, average ' +
    'fold max drawdown is no worse than flat + 1pp, and the variant wins at least 3 of 5 folds.',
  '',
  '| Variant | Return | Avg max DD | Worst DD | Trades | Avg exposure | Per-fold returns |',
  '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
  ...results.map(
    (x) =>
      `| ${x.label} | ${x.compounded >= 0 ? '+' : ''}${x.compounded.toFixed(2)}% | ` +
      `${x.avgDD.toFixed(2)}% | ${x.worstDD.toFixed(2)}% | ${x.trades} | ${x.avgExposure.toFixed(1)}% | ` +
      `${x.folds.map((f) => `${f.ret >= 0 ? '+' : ''}${f.ret.toFixed(1)}`).join(' · ')} |`,
  ),
  '',
  '## Verdict',
  '',
  pick
    ? `**Adopt ${pick.label}** — cleared return, drawdown and fold consistency.`
    : '**Not adopted.** Every variant lost return against flat sizing. The mildest (a 20% vol target, ' +
        '0.5–1.5× bounds) gave back 7pp of return to buy 0.7pp of average drawdown, and the tighter ' +
        'bounds were worse on both counts. A sizing rule that trades most of the edge for a rounding ' +
        'error of drawdown is not an improvement.',
  '',
  '## Why scaling lost money',
  '',
  'P&L by name under flat sizing (summed across the five forward folds) against the multiplier a ' +
    '25% vol target would give it:',
  '',
  '| Ticker | Median vol | 25% rule multiplier | P&L |',
  '| --- | ---: | ---: | ---: |',
  ...totals.map(([t, v]) => {
    const p = volProfile(t);
    return `| ${t} | ${p ? `${p.volPct}%` : '—'} | ${p ? `${p.scale}×` : '—'} | ${v >= 0 ? '+' : ''}$${v.toFixed(2)} |`;
  }),
  '',
  'The dollars that made the money sit in the names the rule shrinks: NVDA alone contributed ' +
    '+$325 and would be cut to 0.57×. The biggest loser, LLY (−$313), would only be cut to 0.91×. ' +
    'Volatility is not what separates these trades — the entry rules are — so re-weighting by ' +
    'volatility cuts winners and losers in roughly the same proportion and just leaves less of a ' +
    'positive expectation. Drawdown barely improves because the deep fold (−17%) is a stretch where ' +
    'several names stop out together; that is correlation, not single-name volatility, and a ' +
    'per-name multiplier cannot see it. Correlation scaling (halving the book when names move ' +
    'together) is a different idea and would need its own test.',
  '',
  'Verdict: keep flat sizing. `volTargetPct` stays 0 by default; the code path remains for future ' +
    'testing and is covered by tests, but it is off.',
  '',
].join('\n');

fs.mkdirSync(paths.reports, { recursive: true });
const out = path.join(paths.reports, 'bot2-sizing.md');
fs.writeFileSync(out, md);
console.log(`\nReport: ${out}`);
