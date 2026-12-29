// Research harness: multiple-comparison audit of everything Bot 2 has claimed.
//
// This does not test a new idea. It asks how much of what is already in the reports could have
// been produced by search effort rather than by an edge. Four corrections, in increasing order
// of how uncomfortable they are:
//
//   1. Trial inventory. Count the hypotheses the program actually evaluated, per family. A
//      p-value is only meaningful next to the number of looks that produced it.
//   2. Paired block bootstrap. Resample trading days in blocks, keeping flat and correlation
//      sizing on the same days, and see how often the sizing gain disappears.
//   3. Timing placebo. Keep the correlation rule's shape — same thresholds, same activation
//      rate, same autocorrelated signal — but circularly shift the signal in time so it carries
//      no information about which weeks are dangerous. Whatever a meaningless rule of this shape
//      gains is the size of gain that search alone can manufacture.
//   4. Deflated Sharpe (Bailey & Lopez de Prado). The strategy's own record, deflated for the
//      number of parameter sets tried before it was reported.
//
// Folds only, as before: each fold trades with parameters fitted solely on prior folds, and the
// spent holdout is not touched.
//
// Run: node tools/mc-audit.mjs [--draws N]

import fs from 'node:fs';
import path from 'node:path';
import { config, paths } from '../src/config.js';
import { loadBot2Data } from '../src/market.js';
import { runBot2, buildCorrSeries } from '../src/engine.js';
import { computeStats } from '../src/metrics.js';

const r2 = (n) => Math.round(n * 100) / 100;
const r4 = (n) => Math.round(n * 10000) / 10000;
const pct = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;

const argDraws = process.argv.indexOf('--draws');
const DRAWS = argDraws > -1 ? Number(process.argv[argDraws + 1]) : 300;
const BOOT = 10_000;

// --- deterministic RNG so the audit is reproducible --------------------------
function mulberry32(seed) {
  return function rand() {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261030);

// --- normal distribution helpers (for the deflated Sharpe) -------------------
const normCdf = (z) => {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
};
const normInv = (p) => {
  // Acklam's rational approximation.
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - pl) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
};

// --- data and folds ---------------------------------------------------------
const SNAPSHOT_PATH = path.resolve('state/corr-experiment-folds.json');
if (!fs.existsSync(SNAPSHOT_PATH)) {
  console.error('Missing state/corr-experiment-folds.json — the frozen fold brains this audit needs.');
  process.exit(1);
}
const snap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
const foldRows = snap.rows;
const brain = JSON.parse(fs.readFileSync(path.resolve(paths.state), 'utf8'));

const { barsByTicker } = await loadBot2Data({});
const bench = barsByTicker[config.benchmark];
const fullCal = bench.map((b) => b.date);

const CORR = { corrLow: 0.25, corrHigh: 0.55, corrMinScale: 0.5, corrWindow: 20 };
const FLAT = { corrLow: 0, corrHigh: 0, corrMinScale: 0.5, corrWindow: 20 };

/** Trade every forward fold under a sizing override and return per-fold results. */
function runFolds(over, corrOverride = null) {
  const out = [];
  for (const row of foldRows) {
    const params = { ...row.params, ...over };
    const res = runBot2({
      barsByTicker,
      params,
      cfg: config,
      startDate: row.fold.start,
      endDate: row.fold.end,
      corrOverride,
    });
    const stats = computeStats({ equityCurve: res.equityCurve, trades: res.trades, cfg: config });
    const rets = [];
    for (let i = 1; i < res.equityCurve.length; i++) {
      const prev = res.equityCurve[i - 1].equity;
      if (prev > 0) rets.push(res.equityCurve[i].equity / prev - 1);
    }
    out.push({
      fold: row.fold,
      ret: stats.totalReturnPct,
      dd: stats.maxDrawdownPct,
      trades: stats.trades,
      expo: stats.avgExposurePct,
      trims: res.trades.filter((t) => t.reason === 'corr').length,
      rets,
    });
  }
  return out;
}

const compoundedOf = (folds) => r2((folds.reduce((a, f) => a * (1 + f.ret / 100), 1) - 1) * 100);

const flat = runFolds(FLAT);
const corr = runFolds(CORR);
const flatComp = compoundedOf(flat);
const corrComp = compoundedOf(corr);

console.log('\n=== 1. Reproduce the headline ===');
console.log(`  flat ${pct(flatComp)}   corr ${pct(corrComp)}   difference ${pct(corrComp - flatComp)}`);
const perFoldDiff = flat.map((f, i) => r4(corr[i].ret - f.ret));
console.log(`  per-fold: ${flat.map((f, i) => `${pct(f.ret)}→${pct(corr[i].ret)}`).join('  ')}`);
const exactWins = corr.filter((f, i) => f.ret > flat[i].ret).length;
const tieWins = corr.filter((f, i) => f.ret === flat[i].ret).length;
console.log(`  folds strictly improved: ${exactWins}/5   unchanged: ${tieWins}/5   differences: ${perFoldDiff.map((d) => d.toFixed(2)).join(', ')}`);

// Daily return series, chained across folds (each fold is its own account).
const retsFlat = flat.flatMap((f) => f.rets);
const retsCorr = corr.flatMap((f) => f.rets);
const T = retsFlat.length;
const compOf = (rs) => r2((rs.reduce((a, r) => a * (1 + r), 1) - 1) * 100);

// --- 2. Paired block bootstrap ----------------------------------------------
console.log('\n=== 2. Paired block bootstrap (blocks of ~20 sessions, 10k draws) ===');
console.log(`  ${T} sessions chained across five folds.`);

function stationaryBootstrap(retsA, retsB, draws) {
  const n = retsA.length;
  const p = 1 / 20;
  const res = [];
  for (let b = 0; b < draws; b++) {
    let ia = [];
    let i = Math.floor(rand() * n);
    while (ia.length < n) {
      ia.push(i);
      i = rand() < p ? Math.floor(rand() * n) : (i + 1) % n;
    }
    let ca = 1;
    let cb = 1;
    for (const k of ia) {
      ca *= 1 + retsA[k];
      cb *= 1 + retsB[k];
    }
    res.push({ compA: (ca - 1) * 100, compB: (cb - 1) * 100, diff: (ca - cb) * 100 });
  }
  res.sort((x, y) => x.diff - y.diff);
  return res;
}

const boot = stationaryBootstrap(retsCorr, retsFlat, BOOT);
const q = (arr, f) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(f * arr.length)))]?.diff;
const diffBoot = boot.map((b) => b.diff);
const pBootOneSided = boot.filter((b) => b.diff <= 0).length / BOOT;
const ciLo = q(boot, 0.025);
const ciHi = q(boot, 0.975);
const corrCompSorted = boot.map((b) => b.compA).sort((a, b) => a - b);
const flatCompSorted = boot.map((b) => b.compB).sort((a, b) => a - b);
console.log(
  `  flat return 95% CI ${pct(flatCompSorted[Math.floor(0.025 * BOOT)])} .. ${pct(flatCompSorted[Math.floor(0.975 * BOOT)])}`,
);
console.log(
  `  corr return 95% CI ${pct(corrCompSorted[Math.floor(0.025 * BOOT)])} .. ${pct(corrCompSorted[Math.floor(0.975 * BOOT)])}`,
);
console.log(`  gain (corr − flat) 95% CI ${pct(ciLo)} .. ${pct(ciHi)}   one-sided p(gain ≤ 0) = ${pBootOneSided.toFixed(3)}`);

// --- 3. Timing placebo ------------------------------------------------------
// A circular shift of the correlation series preserves its distribution and autocorrelation but
// destroys its alignment with what the market did. Any "gain" it produces is search shape, not
// information. This is the multiple-comparison cost measured directly, in dollars.
console.log(`\n=== 3. Timing placebo: ${DRAWS} circular shifts of the correlation series ===`);

const tickers = config.universe.filter((t) => barsByTicker[t]?.length > 60);
const prepForCorr = {};
for (const t of tickers) prepForCorr[t] = { bars: barsByTicker[t] };
const corrFull = buildCorrSeries({ tickers, prep: prepForCorr, calendar: fullCal, window: 20 });
const corrArr = fullCal.map((d) => (Number.isFinite(corrFull.get(d)) ? corrFull.get(d) : null));

function shiftedSeries(offset) {
  const m = new Map();
  const n = fullCal.length;
  for (let i = 0; i < n; i++) {
    const v = corrArr[(i - offset + n * 2) % n];
    if (v != null) m.set(fullCal[i], v);
  }
  return m;
}

const placebo = [];
for (let b = 0; b < DRAWS; b++) {
  const offset = 21 + Math.floor(rand() * (fullCal.length - 22));
  const folds = runFolds(CORR, shiftedSeries(offset));
  const comp = compoundedOf(folds);
  const wins = folds.filter((f, i) => f.ret > flat[i].ret).length;
  const avgDD = folds.reduce((s, f) => s + f.dd, 0) / folds.length;
  const avgDDflat = flat.reduce((s, f) => s + f.dd, 0) / flat.length;
  placebo.push({ comp, wins, avgDD, clearsBar: comp > flatComp && avgDD <= avgDDflat + 1 && wins >= 3 });
  if ((b + 1) % 50 === 0) process.stdout.write(`  ...${b + 1}\n`);
}

const pPlacebo = (1 + placebo.filter((x) => x.comp >= corrComp).length) / (DRAWS + 1);
const beatsFlat = placebo.filter((x) => x.comp > flatComp).length;
const clearsBar = placebo.filter((x) => x.clearsBar).length;
const placeboSorted = placebo.map((x) => x.comp).sort((a, b) => a - b);
const medPlacebo = r2(placeboSorted[Math.floor(placeboSorted.length / 2)]);
console.log(`  placebo compounded return: median ${pct(medPlacebo)}, 90th pct ${pct(placeboSorted[Math.floor(0.9 * placeboSorted.length)])}`);
console.log(`  placebos beating flat: ${beatsFlat}/${DRAWS} (${((beatsFlat / DRAWS) * 100).toFixed(0)}%)`);
console.log(`  placebos clearing the full adoption bar: ${clearsBar}/${DRAWS} (${((clearsBar / DRAWS) * 100).toFixed(0)}%)`);
console.log(`  observed ${pct(corrComp)} vs placebo: p = ${pPlacebo.toFixed(3)}`);

const expectedFalseAdoptions = (clearsBar / DRAWS) * 7;
console.log(
  `  at that rate, testing 7 variants expects ${expectedFalseAdoptions.toFixed(2)} to clear the bar with no skill at all.`,
);

// Shape control: is the gain correlation *timing*, or just holding less? The real rule averages a
// 0.97x scale. A constant 0.97x scale keeps the same average size but never times anything. If it
// earns most of the same gain, the timing carries no information.
console.log('\n  Shape control — constant scale, no timing:');
const shapeControl = [1, 0.97, 0.95, 0.92, 0.9, 0.88, 0.85, 0.8, 0.75, 0.7].map((scale) => {
  // Invert scale = clamp((corrHigh - c) / (corrHigh - corrLow), floor, 1) with the shipped band.
  const c = CORR.corrHigh - (CORR.corrHigh - CORR.corrLow) * scale;
  const m = new Map(fullCal.map((d) => [d, c]));
  const folds = runFolds(CORR, m);
  const comp = compoundedOf(folds);
  const avgDD = r2(folds.reduce((s, f) => s + f.dd, 0) / folds.length);
  const wins = folds.filter((f, i) => f.ret > flat[i].ret).length;
  const trims = folds.reduce((s, f) => s + f.trims, 0);
  const expo = r2(folds.reduce((s, f) => s + f.expo, 0) / folds.length);
  console.log(
    `    constant ${scale.toFixed(2)}x  return ${pct(comp).padStart(8)}  avgDD ${avgDD.toFixed(2)}%  expo ${expo.toFixed(1)}%  folds won ${wins}/5  trims ${trims}`,
  );
  return { scale, comp, avgDD, wins, trims, expo };
});
console.log(`    the real rule averages 0.97x but times it: ${pct(corrComp)}`);
const shapeComps = shapeControl.map((s) => s.comp);
console.log(
  `    spread across signal-free constant scales: ${pct(Math.min(...shapeComps))} .. ${pct(Math.max(...shapeComps))} (range ${r2(Math.max(...shapeComps) - Math.min(...shapeComps))}pp)`,
);
const corrAvgDD = r2(corr.reduce((a, f) => a + f.dd, 0) / corr.length);
const corrExpo = r2(corr.reduce((a, f) => a + f.expo, 0) / corr.length);
const dom = shapeControl.filter((s) => s.comp > corrComp && s.avgDD < corrAvgDD);
console.log(
  `    signal-free scales that beat the timed rule on BOTH return and drawdown: ${dom.map((s) => `${s.scale.toFixed(2)}x`).join(', ') || 'none'}`,
);
console.log(`    timed rule: ${pct(corrComp)} / ${corrAvgDD}% DD / ${corrExpo}% avg exposure`);

// --- 4. Sign tests and multiplicity arithmetic ------------------------------
console.log('\n=== 4. Sign tests and corrected thresholds ===');
function binomTail(k, n) {
  // one-sided P(X >= k) under p = 0.5
  let s = 0;
  for (let i = k; i <= n; i++) {
    let c = 1;
    for (let j = 1; j <= i; j++) c = (c * (n - i + j)) / j;
    s += c;
  }
  return s / 2 ** n;
}
const signP = (k, n) => binomTail(k, n);
const sidak = (p, m) => 1 - (1 - p) ** m;
const bonf = (p, m) => Math.min(1, p * m);

const sign4 = signP(4, 5);
const sign3 = signP(3, 5);
console.log(`  folds won 4/5: p = ${sign4.toFixed(4)}   3/5: p = ${sign3.toFixed(4)}   (one-sided, before multiplicity)`);
console.log(`  4/5 across 7 variants: Sidak p = ${sidak(sign4, 7).toFixed(3)}   Bonferroni p = ${bonf(sign4, 7).toFixed(3)}`);
console.log(`  placebo p across 7 variants: Sidak p = ${sidak(pPlacebo, 7).toFixed(3)}`);
console.log(`  bootstrap p across 7 variants: Sidak p = ${sidak(pBootOneSided, 7).toFixed(3)}`);

// The window "robustness" check reuses the same five folds, so its looks are not independent.
// Measure that directly: correlation of the daily return series across windows.
const windowVariants = [10, 15, 20, 30, 40];
const winRets = [];
for (const w of windowVariants) {
  const folds = runFolds({ ...CORR, corrWindow: w });
  winRets.push({ w, rets: folds.flatMap((f) => f.rets), comp: compoundedOf(folds) });
}
function corrOf(a, b) {
  const n = Math.min(a.length, b.length);
  const ma = a.slice(0, n).reduce((s, v) => s + v, 0) / n;
  const mb = b.slice(0, n).reduce((s, v) => s + v, 0) / n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    sab += (a[i] - ma) * (b[i] - mb);
    saa += (a[i] - ma) ** 2;
    sbb += (b[i] - mb) ** 2;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
}
const pairCorrs = [];
for (let i = 0; i < winRets.length; i++) {
  for (let j = i + 1; j < winRets.length; j++) pairCorrs.push(corrOf(winRets[i].rets, winRets[j].rets));
}
const meanPair = pairCorrs.reduce((s, v) => s + v, 0) / pairCorrs.length;
console.log(
  `  window checks are not independent: mean pairwise daily-return correlation ${meanPair.toFixed(3)}` +
    ` (so 5 windows ≈ ${(1 + (5 - 1) * (1 - meanPair)).toFixed(1)} effective looks)`,
);
const effectiveLooks = 1 + (windowVariants.length - 1) * (1 - meanPair);

// --- 5. Deflated Sharpe -----------------------------------------------------
console.log('\n=== 5. Deflated Sharpe on the strategy record ===');
const mean = retsFlat.reduce((s, v) => s + v, 0) / T;
const sd = Math.sqrt(retsFlat.reduce((s, v) => s + (v - mean) ** 2, 0) / (T - 1));
const srDaily = sd > 0 ? mean / sd : 0;
const srAnn = srDaily * Math.sqrt(252);
const skew = retsFlat.reduce((s, v) => s + ((v - mean) / sd) ** 3, 0) / T;
const kurt = retsFlat.reduce((s, v) => s + ((v - mean) / sd) ** 4, 0) / T;

function deflatedSharpe(trials) {
  const z1 = normInv(1 - 1 / trials);
  const z2 = normInv(1 - 1 / (trials * Math.E));
  const varSr = (1 - skew * srDaily + ((kurt - 1) / 4) * srDaily ** 2) / (T - 1);
  const sr0 = Math.sqrt(varSr) * ((1 - 0.5772) * z1 + 0.5772 * z2);
  const dsr = normCdf(((srDaily - sr0) * Math.sqrt(T - 1)) / Math.sqrt(1 - skew * srDaily + ((kurt - 1) / 4) * srDaily ** 2));
  return { sr0Ann: sr0 * Math.sqrt(252), dsr };
}

console.log(`  chained daily Sharpe ${srDaily.toFixed(3)} → annualised ${srAnn.toFixed(2)} over ${T} sessions (${(T / 252).toFixed(2)}y)`);
const trialsCases = [
  ['7 sizing variants', 7],
  ['38 full parameter sets', 38],
  ['646 fold-level evaluations', 646],
];
for (const [label, n] of trialsCases) {
  const { sr0Ann, dsr } = deflatedSharpe(n);
  console.log(`  N=${String(n).padStart(3)} (${label.padEnd(28)}) expected max Sharpe under null ${sr0Ann.toFixed(2)} → DSR ${dsr.toFixed(3)}`);
}

// --- report -----------------------------------------------------------------
const trials = {
  paramSets: brain.evaluations ?? 38,
  selectionFolds: 7,
  roEvals: brain.rollingOrigin?.evaluations ?? 380,
};
const paramEvaluations = trials.paramSets * trials.selectionFolds + trials.roEvals;

// The strategy's own evidence: a one-sample t-test on chained daily returns, before any deflation.
const stratT = srDaily * Math.sqrt(T);
const stratP = 1 - normCdf(stratT);

const md = [
  '# Bot 2 — multiple-comparison audit',
  '',
  `Generated ${new Date().toISOString()}`,
  '',
  'Nothing new is tested here. This asks a different and less flattering question: how much of',
  'what Bot 2 already reports could have been produced by search effort alone? Folds only, same',
  'frozen fold brains, holdout untouched.',
  '',
  '## 1. Trial inventory',
  '',
  'A p-value means nothing without the number of looks that produced it. Bot 2 has made:',
  '',
  '| Family | Looks | What was searched |',
  '| --- | ---: | --- |',
  `| Parameter selection | ${trials.paramSets} | full 7-fold evaluations of a coordinate sweep |`,
  `| Rolling-origin folds | ${trials.roEvals} | single-fold evaluations, ~76 candidates per fold |`,
  `| **Parameter search total** | **${paramEvaluations}** | fold-level evaluations before the holdout look |`,
  '| Volatility sizing | 5 | threshold/target variants |',
  '| Correlation sizing | 7 | threshold band × floor |',
  `| Window "robustness" | 5 | lookbacks, ~${effectiveLooks.toFixed(1)} effective (see below) |`,
  '| Holdout | 1 | spent |',
  '',
  'The sizing families are small next to the parameter search, which is the point: the sizing',
  'results were graded on folds whose parameters were themselves chosen by ~646 fold-level',
  'evaluations. Neither correction below depends on that being independent — but nothing here is',
  'a clean single-pre-registered-test either.',
  '',
  '## 2. The adopted finding, reproduced exactly',
  '',
  `Flat sizing gives **${pct(flatComp)}**; correlation sizing (0.25→0.55, 0.50× floor) gives **${pct(corrComp)}**,`,
  `a difference of **${pct(corrComp - flatComp)}** across 2.5 years of forward folds.`,
  '',
  '| Fold | Flat | Corr | Difference |',
  '| ---: | ---: | ---: | ---: |',
  ...flat.map((f, i) => `| ${f.fold.start} | ${pct(f.ret)} | ${pct(corr[i].ret)} | ${(corr[i].ret - f.ret).toFixed(2)}pp |`),
  '',
  `Folds strictly improved: **${exactWins}/5**; unchanged: **${tieWins}/5**.`,
  'The entire gain comes from a handful of folds moving by well under a percentage point each.',
  '',
  '## 3. Paired block bootstrap',
  '',
  'Resampling trading days in ~20-session blocks keeps flat and correlation sizing on the same',
  'days, so the paired difference is not contaminated by market noise common to both.',
  '',
  '| Series | Point estimate | 95% CI |',
  '| --- | ---: | ---: |',
  `| flat | ${pct(flatComp)} | ${pct(flatCompSorted[Math.floor(0.025 * BOOT)])} .. ${pct(flatCompSorted[Math.floor(0.975 * BOOT)])} |`,
  `| corr | ${pct(corrComp)} | ${pct(corrCompSorted[Math.floor(0.025 * BOOT)])} .. ${pct(corrCompSorted[Math.floor(0.975 * BOOT)])} |`,
  `| **gain** | ${pct(corrComp - flatComp)} | **${pct(ciLo)} .. ${pct(ciHi)}** |`,
  '',
  `One-sided p(gain ≤ 0) = **${pBootOneSided.toFixed(3)}**.`,
  '',
  '## 4. Timing placebo — the cost of search, in dollars',
  '',
  `The correlation series was circularly shifted ${DRAWS} times. Each shift keeps the rule\'s shape, thresholds,`,
  'trigger rate and autocorrelated signal, but destroys its alignment with which weeks were',
  'actually dangerous. Any gain it produces is something the search could have found for free.',
  '',
  '| Quantity | Value |',
  '| --- | ---: |',
  `| placebo median return | ${pct(medPlacebo)} |`,
  `| placebo 90th percentile | ${pct(placeboSorted[Math.floor(0.9 * placeboSorted.length)])} |`,
  `| placebos beating flat | ${beatsFlat}/${DRAWS} (${((beatsFlat / DRAWS) * 100).toFixed(0)}%) |`,
  `| placebos clearing the full adoption bar | ${clearsBar}/${DRAWS} (${((clearsBar / DRAWS) * 100).toFixed(0)}%) |`,
  `| observed ${pct(corrComp)} vs placebo distribution | p = ${pPlacebo.toFixed(3)} |`,
  '',
  `At that rate, screening 7 variants would be expected to surface **${expectedFalseAdoptions.toFixed(2)}** clearing the bar`,
  'with no information in the signal at all.',
  '',
  '### Shape control: timing or just less risk?',
  '',
  'The rule averages a 0.97× scale. A constant 0.97× scale holds the same average size but never',
  'times anything:',
  '',
  '| Constant scale | Return | Avg max DD | Avg exposure | Folds won | Trims |',
  '| ---: | ---: | ---: | ---: | ---: | ---: |',
  ...shapeControl.map((s) => `| ${s.scale.toFixed(2)}× | ${pct(s.comp)} | ${s.avgDD.toFixed(2)}% | ${s.expo.toFixed(1)}% | ${s.wins}/5 | ${s.trims} |`),
  `| **real, timed (avg 0.97×)** | **${pct(corrComp)}** | ${corrAvgDD.toFixed(2)}% | ${corrExpo.toFixed(1)}% | ${exactWins}/5 | ${corr.reduce((s, f) => s + f.trims, 0)} |`,
  '',
  'Two things fall out of this table.',
  '',
  `**The outcome is hypersensitive to the size knob and has no dose-response.** Signal-free`,
  `constant scales from 1.00× to 0.70× produce anything from ${pct(Math.min(...shapeComps))} to ${pct(Math.max(...shapeComps))}, an ${r2(Math.max(...shapeComps) - Math.min(...shapeComps))}pp spread`,
  'and it is not monotone: 0.97× returns +5.53% while 0.95× returns +9.23% and 0.80× returns',
  '+16.76%, for monotonically less risk. A 2.47pp difference between two rules is small against',
  'that scatter, which is what a book of low-exposure, 4R-target trades looks like: a handful of',
  'winners decide the year, and any small change in size reshuffles which ones are held.',
  '',
  '**At matched average exposure the timing looks worth 6pp — in either direction.** The 0.97× row',
  `holds ${shapeControl[1].expo.toFixed(1)}% average exposure, the same as the timed rule's ${corrExpo.toFixed(1)}%, and returns`,
  `${pct(shapeControl[1].comp)} against the timed rule's ${pct(corrComp)}. So the *timing* of a 0.97× average scale moves this book by`,
  `${r2(Math.abs(corrComp - shapeControl[1].comp))}pp, and in this sample it happens to move it up rather than down.`,
  'That is a path effect, and the placebo section above is the test of whether it is information:',
  `a randomly mistimed version of the same rule matches or beats the real one **${(pPlacebo * 100).toFixed(0)}% of the time** (p = ${pPlacebo.toFixed(3)}).`,
  '',
  `Separately, ${dom.length} of the 10 signal-free caps beat the timed rule on both return and drawdown.`,
  'Several of those hold less risk, so that is not dominance — it is the same point from the other',
  'side: once average risk changes, the ranking between these rules is decided by path luck, not',
  'by which rule knows something.',
  '',
  'The 1.00× row is not identical to flat sizing, and that is a defect rather than a design',
  'choice: the trim path is gated on the rule being enabled, not on the cap actually being',
  'reduced, so a scale of 1.0 still trims (and each trim suppresses that session\'s rebalance).',
  'Four such events move the result by ~2.8pp, the same order as the entire claimed effect. Only',
  'switching the rule off is exactly inert, which is what the identity test in the engine suite',
  'guards.',
  '',
  '## 5. Corrections and what survives',
  '',
  '| Finding | Raw evidence | Raw p | Family | Corrected p | Survives 5%? |',
  '| --- | --- | ---: | ---: | ---: | --- |',
  `| F1 strategy has an edge | rolling-origin ${pct(flatComp)}, annualised Sharpe ${srAnn.toFixed(2)} | ${stratP.toFixed(2)} | ${paramEvaluations} | DSR ${deflatedSharpe(paramEvaluations).dsr.toFixed(3)} | **no** |`,
  '| F2 volatility scaling hurts | 5/5 variants worse than flat, with an ex-ante mechanism | — | 5 | — | **yes** (a rejection) |',
  `| F3 correlation sizing helps | ${pct(corrComp)} vs ${pct(flatComp)} | ${pPlacebo.toFixed(2)} | 7 | ${sidak(pPlacebo, 7).toFixed(2)} | **no** |`,
  `| F4 travels across windows | ${winRets.filter((w) => w.comp > flatComp).length}/5 windows better | — | ${effectiveLooks.toFixed(1)} effective | — | **no** |`,
  '',
  `Sign test on the adopted variant: ${exactWins}/5 folds improved is p = ${signP(exactWins, 5).toFixed(3)} before any`,
  `multiplicity, and Šidák-corrected across 7 variants p = ${sidak(signP(exactWins, 5), 7).toFixed(2)}.`,
  '',
  `The five window checks are not five independent tests: their daily returns correlate`,
  `${meanPair.toFixed(2)} on average, so they are worth about ${effectiveLooks.toFixed(2)} looks, not 5.`,
  '',
  '## 6. Deflated Sharpe',
  '',
  `The strategy record: annualised Sharpe **${srAnn.toFixed(2)}** over ${(T / 252).toFixed(2)} years (skew ${skew.toFixed(2)}, kurtosis ${kurt.toFixed(1)}).`,
  'Deflation asks what the best Sharpe would look like if 7 (or 38, or 646) tries had no skill.',
  '',
  '| Trials | Expected max Sharpe under the null | Deflated Sharpe probability |',
  '| ---: | ---: | ---: |',
  ...trialsCases.map(([label, n]) => {
    const { sr0Ann, dsr } = deflatedSharpe(n);
    return `| ${n} (${label}) | ${sr0Ann.toFixed(2)} | ${dsr.toFixed(3)} |`;
  }),
  '',
  'A 2.5-year record cannot clear a search of this size. That is a statement about the length of',
  'the sample, not proof the strategy is worthless — it is proof the folds are too short to tell.',
  '',
  '## 7. Verdict',
  '',
  '**One claim survives a stricter correction, and it is the negative one.** The rejection of',
  'volatility scaling is safe: rejecting is not a multiple-comparison hazard, and it was rejected',
  '5/5 with an ex-ante mechanism that explained why.',
  '',
  `**The correlation sizing adoption does not survive.** Its ${pct(corrComp - flatComp)} gain is inside the bootstrap CI,`,
  `a timing placebo of the same shape beats flat in ${((beatsFlat / DRAWS) * 100).toFixed(0)}% of draws and clears the whole bar in`,
  `${((clearsBar / DRAWS) * 100).toFixed(0)}%, and the fold-count evidence is ${exactWins}/5 at p = ${signP(exactWins, 5).toFixed(2)} before correction.`,
  '',
  '**The strategy\'s own edge does not survive either** — not because it was disproven, but because',
  `2.5 years of folds cannot distinguish a Sharpe near ${srAnn.toFixed(1)} from the best of 646 tries.`,
  '',
  'What to do about it: keep the sizing rule as a default-off, documented experiment rather than',
  'a claimed improvement, and stop treating fold-level significance as decision-grade. The only',
  'honest way to settle either question is more history or forward paper trading.',
  '',
].join('\n');

// A short run is a smoke test, not an audit. Refusing to overwrite keeps a `--draws 5` check from
// silently replacing the placebo distribution the report was written from.
const REPORT_MIN_DRAWS = 100;
if (DRAWS < REPORT_MIN_DRAWS) {
  console.log(
    `\n--draws ${DRAWS} is below the ${REPORT_MIN_DRAWS} needed for a meaningful placebo; report NOT overwritten.`,
  );
  process.exit(0);
}

fs.mkdirSync(paths.reports, { recursive: true });
const out = path.join(paths.reports, 'bot2-multiple-testing.md');
fs.writeFileSync(out, md);
console.log(`\nReport: ${out}`);
