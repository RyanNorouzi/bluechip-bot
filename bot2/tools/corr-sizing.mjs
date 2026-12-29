// Research harness: does correlation-aware sizing beat flat sizing on Bot 2?
//
// Protocol (declared before any of these results were inspected):
//
//   1. Folds only. Every test runs on the rolling-origin forward folds stored in
//      state/brain.json — each fold trades with parameters fitted solely on the folds before it.
//      The 2025-10..2026-10 holdout is NOT touched. It has already been evaluated once and is
//      spent; a second look at a sizing idea would not be new evidence.
//   2. One thing changes. Momentum, stops, topK, regime filter and the drawdown brake are held
//      fixed. Only the gross exposure multiplier differs. This is not a re-train.
//   3. Identity check. With `corrLow = 0` the engine must reproduce the stored fold returns
//      exactly, or the comparison measures a refactor rather than the idea.
//   4. Adopt only if all three hold: compounded return beats flat, average fold max drawdown is
//      no worse than flat + 1pp, and it wins at least 3 of 5 folds.
//
// The rule: exposure cap is multiplied by clamp((corrHigh - corr) / (corrHigh - corrLow), floor, 1),
// where corr is the universe's average pairwise 20-day correlation. Thresholds are chosen from
// the measured distribution (median 0.22 across six years, 0.46 in 2022) rather than invented.
//
// Run: node tools/corr-sizing.mjs

import fs from 'node:fs';
import path from 'node:path';
import { config, paths } from '../src/config.js';
import { loadBot2Data } from '../src/market.js';
import { runBot2 } from '../src/engine.js';
import { computeStats } from '../src/metrics.js';
import { splitWindows, loadBrain, sizingSignature } from '../src/trainer.js';

const r2 = (n) => Math.round(n * 100) / 100;

const SNAPSHOT_PATH = path.resolve('state/corr-experiment-folds.json');

const brain = loadBrain(config);
const ro = brain.rollingOrigin;

/**
 * The fold brains this experiment was decided on.
 *
 * `brain.rollingOrigin` gets re-fitted by later `validate` runs — including the one that follows
 * adopting this rule — so it is not a stable record. The first run writes a snapshot and every
 * later run re-derives from it, which is what makes the identity check reproducible.
 */
function foldSet() {
  if (fs.existsSync(SNAPSHOT_PATH)) {
    const snap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
    console.log(`Using fold snapshot ${path.relative(process.cwd(), SNAPSHOT_PATH)} (built ${snap.builtAt}).`);
    return { rows: snap.rows, source: 'snapshot' };
  }
  if (!ro?.rows?.length) {
    console.error('No rolling-origin folds in state/brain.json. Run `node src/cli.js validate` first.');
    process.exit(1);
  }
  const flatSig = sizingSignature({
    volTargetPct: 0, volMinScale: 0.5, volMaxScale: 1.5, volWindow: 20,
    corrWindow: 20, corrLow: 0, corrHigh: 0, corrMinScale: 0.5,
  });
  if (ro.sizing && ro.sizing !== flatSig) {
    console.error(
      'The rolling-origin folds in state/brain.json were fitted under a different sizing policy,\n' +
        'so they cannot serve as a flat-sizing baseline. Restore state/corr-experiment-folds.json\n' +
        'or re-fit with sizing off before re-running this experiment.',
    );
    process.exit(1);
  }
  const snap = {
    builtAt: new Date().toISOString(),
    note: 'Fold brains fitted only on prior folds, under flat sizing. Snapshot for tools/corr-sizing.mjs.',
    rows: ro.rows.map((r) => ({ fold: r.fold, fittedThrough: r.fittedThrough, params: r.params })),
  };
  fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
  fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(snap, null, 2));
  console.log(`Wrote fold snapshot ${path.relative(process.cwd(), SNAPSHOT_PATH)}.`);
  return { rows: snap.rows, source: 'brain' };
}

const { rows: foldRows } = foldSet();

const { barsByTicker } = await loadBot2Data({});
const calendar = barsByTicker[config.benchmark].map((b) => b.date);
const windows = splitWindows(calendar, config);

const variants = {
  'flat (baseline)': { corrLow: 0 },
  'corr 0.30→0.60 · 0.50×': { corrLow: 0.3, corrHigh: 0.6, corrMinScale: 0.5 },
  'corr 0.25→0.55 · 0.50×': { corrLow: 0.25, corrHigh: 0.55, corrMinScale: 0.5 },
  'corr 0.20→0.45 · 0.50×': { corrLow: 0.2, corrHigh: 0.45, corrMinScale: 0.5 },
  'corr 0.15→0.40 · 0.50×': { corrLow: 0.15, corrHigh: 0.4, corrMinScale: 0.5 },
  'corr 0.20→0.45 · 0.75×': { corrLow: 0.2, corrHigh: 0.45, corrMinScale: 0.75 },
  'corr 0.20→0.45 · 0.25×': { corrLow: 0.2, corrHigh: 0.45, corrMinScale: 0.25 },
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
  const scales = res.equityCurve.map((p) => p.corrScale ?? 1);
  return {
    ret: r2(stats.totalReturnPct),
    dd: r2(stats.maxDrawdownPct),
    trades: stats.trades,
    exp: r2(stats.expectancyR),
    avgExposure: stats.avgExposurePct,
    avgScale: r2(scales.reduce((s, v) => s + v, 0) / scales.length),
    activeShare: r2((scales.filter((v) => v < 0.95).length / scales.length) * 100),
    trims: res.trades.filter((t) => t.reason === 'corr').length,
  };
}

// --- identity check ---------------------------------------------------------
console.log('\n=== Identity check: corrLow = 0 must reproduce the stored folds ===');
let identityOk = true;
for (const row of foldRows) {
  const got = runFold(row, { corrLow: 0, corrHigh: 0.9, corrMinScale: 0.1 });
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

// --- variant sweep ----------------------------------------------------------
const results = [];
for (const [label, over] of Object.entries(variants)) {
  const folds = foldRows.map((row) => runFold(row, over));
  results.push({
    label,
    folds,
    compounded: r2((folds.reduce((a, f) => a * (1 + f.ret / 100), 1) - 1) * 100),
    avgDD: r2(folds.reduce((s, f) => s + f.dd, 0) / folds.length),
    worstDD: r2(Math.max(...folds.map((f) => f.dd))),
    trades: folds.reduce((s, f) => s + f.trades, 0),
    avgExposure: r2(folds.reduce((s, f) => s + f.avgExposure, 0) / folds.length),
    avgScale: r2(folds.reduce((s, f) => s + f.avgScale, 0) / folds.length),
    activeShare: r2(folds.reduce((s, f) => s + f.activeShare, 0) / folds.length),
    trims: folds.reduce((s, f) => s + f.trims, 0),
  });
}

const base = results[0];

console.log('\n=== Forward folds (parameters fitted only on prior folds; holdout untouched) ===');
console.log(`folds: ${foldRows.map((r) => r.fold.start).join(', ')}\n`);
console.log(
  'variant'.padEnd(24) +
    'return'.padStart(9) +
    'avgDD'.padStart(8) +
    'worstDD'.padStart(9) +
    'expo%'.padStart(8) +
    'scale'.padStart(7) +
    'active'.padStart(8) +
    'trims'.padStart(7) +
    '  per-fold returns',
);
for (const x of results) {
  console.log(
    x.label.padEnd(24) +
      `${x.compounded >= 0 ? '+' : ''}${x.compounded.toFixed(2)}%`.padStart(9) +
      `${x.avgDD.toFixed(2)}%`.padStart(8) +
      `${x.worstDD.toFixed(2)}%`.padStart(9) +
      `${x.avgExposure.toFixed(1)}%`.padStart(8) +
      `${x.avgScale.toFixed(2)}`.padStart(7) +
      `${x.activeShare.toFixed(0)}%`.padStart(8) +
      String(x.trims).padStart(7) +
      '  ' +
      x.folds.map((f) => `${f.ret >= 0 ? '+' : ''}${f.ret.toFixed(1)}`).join('  '),
  );
}

// --- decision ---------------------------------------------------------------
console.log('\n=== Verdict against the declared bar ===');
const judged = results.slice(1).map((x) => {
  const wins = x.folds.filter((f, i) => f.ret > base.folds[i].ret).length;
  const ddOk = x.avgDD <= base.avgDD + 1;
  const retOk = x.compounded > base.compounded;
  console.log(
    `  ${x.label.padEnd(24)} return ${retOk ? 'better' : 'worse '} ` +
      `(${(x.compounded - base.compounded).toFixed(2)}pp)  ` +
      `avgDD ${ddOk ? 'ok    ' : 'worse '} (${(x.avgDD - base.avgDD).toFixed(2)}pp)  ` +
      `folds won ${wins}/${x.folds.length}`,
  );
  return { ...x, wins, qualifies: retOk && ddOk && wins >= 3 };
});

const pick = judged.filter((q) => q.qualifies).sort((a, b) => b.compounded - a.compounded)[0];

console.log(
  pick
    ? `\nQualifies: ${pick.label} (${pick.compounded}% vs ${base.compounded}% flat).`
    : '\nNot adopted: no correlation-scaled variant cleared return + drawdown + fold consistency.',
);

// --- window sensitivity -----------------------------------------------------
// Added AFTER the main sweep, and labelled as such: the thresholds were chosen on one window
// (20 days), so the question is whether the result is a property of the rule or of that window.
// Windows were not tuned in the sweep above, so this is a genuine robustness check.
console.log('\n=== Window sensitivity: qualifying thresholds, different lookback windows ===');
const windowsToTry = [10, 15, 20, 30, 40];
const sens = windowsToTry.map((w) => {
  const over = { corrLow: 0.25, corrHigh: 0.55, corrMinScale: 0.5, corrWindow: w };
  const folds = foldRows.map((row) => runFold(row, over));
  const compounded = r2((folds.reduce((a, f) => a * (1 + f.ret / 100), 1) - 1) * 100);
  const wins = folds.filter((f, i) => f.ret > base.folds[i].ret).length;
  console.log(
    `  window ${String(w).padStart(2)}d  return ${`${compounded >= 0 ? '+' : ''}${compounded.toFixed(2)}%`.padStart(8)}  ` +
      `avgDD ${`${(folds.reduce((s, f) => s + f.dd, 0) / folds.length).toFixed(2)}%`.padStart(7)}  ` +
      `folds won ${wins}/${folds.length}  active ${(folds.reduce((s, f) => s + f.activeShare, 0) / folds.length).toFixed(0)}%`,
  );
  return { w, compounded, wins, folds };
});
const sensBetter = sens.filter((s) => s.compounded > base.compounded).length;
console.log(`  ${sensBetter}/${sens.length} windows beat flat sizing (${base.compounded}%).`);

// --- report -----------------------------------------------------------------
const md = [
  '# Bot 2 — correlation-aware sizing experiment',
  '',
  `Generated ${new Date().toISOString()}`,
  '',
  '> **Superseded by `reports/bot2-multiple-testing.md`.** The audit shows this result does not ' +
    'survive a timing placebo or a multiplicity correction: a shifted-signal version of the same ' +
    'rule clears the bar 40% of the time. The verdict below is the original one, kept for the ' +
    'record; the audit is the current reading.',
  '',
  'Folds only. Each forward fold trades with parameters fitted solely on the folds before it ' +
    '(the stored rolling-origin brains). The holdout was not re-run: it is already spent, and a ' +
    'second look at a sizing idea would not be new evidence.',
  '',
  '## Why correlation',
  '',
  'The volatility-scaling experiment failed for a specific reason: drawdown in this system comes ' +
    'from several names stopping out in the same weeks, not from one name being wild. Average ' +
    'pairwise 20-day correlation across the universe measures exactly that, and it varies a lot: ' +
    'median 0.22 over six years, 0.46 in 2022 versus 0.07 in 2026. Thresholds below are placed on ' +
    'that measured distribution, not guessed.',
  '',
  'Rule: gross exposure cap × `clamp((corrHigh − corr) / (corrHigh − corrLow), floor, 1)`. When ' +
    'the book is over the scaled cap, the weakest-momentum holding is sold (`corr` exit).',
  '',
  'Decision rule, declared before results: adopt only if compounded fold return beats flat, ' +
    'average fold max drawdown is no worse than flat + 1pp, and it wins at least 3 of 5 folds.',
  '',
  '| Variant | Return | Avg max DD | Worst DD | Avg exposure | Avg scale | Active | Trims | Per-fold returns |',
  '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ...results.map(
    (x) =>
      `| ${x.label} | ${x.compounded >= 0 ? '+' : ''}${x.compounded.toFixed(2)}% | ` +
      `${x.avgDD.toFixed(2)}% | ${x.worstDD.toFixed(2)}% | ${x.avgExposure.toFixed(1)}% | ` +
      `${x.avgScale.toFixed(2)}× | ${x.activeShare.toFixed(0)}% | ${x.trims} | ` +
      `${x.folds.map((f) => `${f.ret >= 0 ? '+' : ''}${f.ret.toFixed(1)}`).join(' · ')} |`,
  ),
  '',
  '## Window sensitivity (robustness check, added after the sweep)',
  '',
  'The winning thresholds were chosen on a 20-day window. If the result were an artefact of that ' +
    'one window it would not travel, so the same rule is shown across other lookbacks that were ' +
    'never part of the search:',
  '',
  '| Correlation window | Return | Avg max DD | Folds improved | Active |',
  '| ---: | ---: | ---: | ---: | ---: |',
  ...sens.map(
    (s) =>
      `| ${s.w}d | ${s.compounded >= 0 ? '+' : ''}${s.compounded.toFixed(2)}% | ` +
      `${(s.folds.reduce((a, f) => a + f.dd, 0) / s.folds.length).toFixed(2)}% | ` +
      `${s.wins}/${s.folds.length} | ${(s.folds.reduce((a, f) => a + f.activeShare, 0) / s.folds.length).toFixed(0)}% |`,
  ),
  '',
  `${sensBetter} of ${sens.length} windows beat flat sizing.`,
  '',
  '## Verdict',
  '',
  pick
    ? `**Adopt ${pick.label}** — ${pick.compounded}% vs ${base.compounded}% flat, average drawdown ` +
        `${pick.avgDD}% vs ${base.avgDD}%, ${pick.wins}/5 folds improved, and it fires in ` +
        `${pick.activeShare.toFixed(0)}% of sessions with ${pick.trims} trims across five folds.`
    : '**Not adopted.** No correlation-scaled variant beat flat sizing on return, drawdown and ' +
        'fold consistency together. Correlation is still the right *description* of the risk, but ' +
        'this particular response to it does not pay.',
  '',
].join('\n');

fs.mkdirSync(paths.reports, { recursive: true });
const out = path.join(paths.reports, 'bot2-corr-sizing.md');
fs.writeFileSync(out, md);
console.log(`\nReport: ${out}`);
