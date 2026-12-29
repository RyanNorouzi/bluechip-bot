/**
 * Bot 2 trainer.
 *
 * The whole point of a trainer is to be wrong in a way you can detect, so this one is built
 * around three separate windows:
 *
 *   warmup    — enough bars for the longest momentum lookback, never scored.
 *   selection — split into 6-month folds. Every parameter choice is judged here, and only here.
 *   holdout   — the final 12 months. Evaluated ONCE, after training, and the result is stored.
 *               Asking for it again requires `--force-holdout` and is recorded as a second look.
 *
 * A generation is one coordinate sweep: for each parameter, try every value in its grid and
 * keep the best. The objective is compounded fold return minus a drawdown penalty, with a hard
 * floor on trade count so a single lucky trade cannot win. Training stops early once the brain
 * is profitable across the selection folds and clears the robustness bar; otherwise it keeps
 * going, resumes from state/brain.json next run, and perturbs itself after a plateau.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config, paths } from './config.js';
import { runBot2 } from './engine.js';
import { computeStats, scoreResult, benchmarkStats } from './metrics.js';

const r2 = (n) => Math.round(n * 100) / 100;

function monthsBefore(dateStr, n) {
  const [y, m] = dateStr.split('-').map(Number);
  const total = y * 12 + (m - 1) - n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}-01`;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Trading calendar from the benchmark, with frozen-parameter warmup and a held-out tail. */
export function splitWindows(calendar, cfg = config) {
  const warmupBar =
    Math.max(...cfg.space.lookbackSlow) + Math.max(...cfg.space.skipRecent) + 10;
  const usableStart = calendar[Math.min(warmupBar, calendar.length - 1)];
  const last = calendar[calendar.length - 1];
  const holdoutStart = monthsBefore(last, cfg.protocol.holdoutMonths);

  const selectionDates = calendar.filter((d) => d >= usableStart && d < holdoutStart);
  const holdoutDates = calendar.filter((d) => d >= holdoutStart);
  if (selectionDates.length < 120 || holdoutDates.length < 60) {
    throw new Error(
      `not enough history for a selection window + holdout (${selectionDates.length} / ${holdoutDates.length} sessions)`,
    );
  }

  const byMonth = new Map();
  for (const d of selectionDates) {
    const k = d.slice(0, 7);
    if (!byMonth.has(k)) byMonth.set(k, []);
    byMonth.get(k).push(d);
  }
  const months = [...byMonth.keys()];
  const folds = [];
  for (let i = months.length; i > 0; i -= cfg.protocol.foldMonths) {
    const from = Math.max(0, i - cfg.protocol.foldMonths);
    const dates = months.slice(from, i).flatMap((k) => byMonth.get(k));
    if (dates.length < 40) continue;
    folds.unshift({ start: dates[0], end: dates[dates.length - 1] });
  }
  if (folds.length < 3) throw new Error(`only ${folds.length} selection folds; need 3+`);

  return {
    warmupStart: calendar[0],
    selectionStart: usableStart,
    folds,
    holdout: { start: holdoutDates[0], end: holdoutDates[holdoutDates.length - 1] },
  };
}

function pickStats(stats) {
  return {
    returnPct: stats.totalReturnPct,
    maxDrawdownPct: stats.maxDrawdownPct,
    trades: stats.trades,
    winRatePct: stats.winRatePct,
    expectancyR: stats.expectancyR,
  };
}

/**
 * Score a parameter set across the selection folds. Each fold is a fresh account (the same $575
 * at the start of every 6-month block) and fold returns are then compounded, which is the
 * standard walk-forward read: it cannot borrow equity from a window it has not traded yet.
 */
export function evaluateParams({ barsByTicker, params, cfg = config, folds }) {
  const rows = folds.map((f) => {
    const res = runBot2({ barsByTicker, params, cfg, startDate: f.start, endDate: f.end });
    const stats = computeStats({ equityCurve: res.equityCurve, trades: res.trades, cfg });
    return { ...f, ...pickStats(stats) };
  });

  const compoundedPct = r2((rows.reduce((acc, r) => acc * (1 + r.returnPct / 100), 1) - 1) * 100);
  const trades = rows.reduce((s, r) => s + r.trades, 0);
  const avgDD = rows.length ? rows.reduce((s, r) => s + r.maxDrawdownPct, 0) / rows.length : 0;
  const positiveFolds = rows.filter((r) => r.returnPct > 0).length;

  const score = scoreResult(
    { totalReturnPct: compoundedPct, maxDrawdownPct: avgDD, trades },
    { minTrades: cfg.protocol.minTrades, ddPenalty: cfg.protocol.ddPenalty },
  );

  return {
    score,
    compoundedPct,
    avgDrawdownPct: r2(avgDD),
    trades,
    positiveFolds,
    foldsTotal: rows.length,
    folds: rows,
    params: { ...params },
  };
}

/** Parameters that change how big positions are, not which ones are picked. */
export const SIZING_KEYS = [
  'volTargetPct',
  'volMinScale',
  'volMaxScale',
  'volWindow',
  'corrWindow',
  'corrLow',
  'corrHigh',
  'corrMinScale',
];

/**
 * Fingerprint of the sizing policy. Stored alongside a holdout so that changing sizing later —
 * which the trainer never re-validates — cannot leave a result looking current.
 */
export function sizingSignature(params = config.params) {
  const merged = { ...config.params, ...(params ?? {}) };
  return SIZING_KEYS.map((k) => `${k}=${merged[k]}`).join('|');
}

export function isProfitable(ev, cfg = config) {
  return (
    ev.compoundedPct > 0 &&
    ev.trades >= cfg.protocol.minTrades &&
    ev.positiveFolds / ev.foldsTotal >= cfg.protocol.robustFoldShare
  );
}

/** Evaluate the final 12 months. Call once; the caller is responsible for not repeating it. */
export function evaluateHoldout({ barsByTicker, params, cfg = config, holdout }) {
  const res = runBot2({ barsByTicker, params, cfg, startDate: holdout.start, endDate: holdout.end });
  const stats = computeStats({ equityCurve: res.equityCurve, trades: res.trades, cfg });
  const bench = benchmarkStats({ benchBars: barsByTicker[cfg.benchmark], equityCurve: res.equityCurve, cfg });
  return {
    window: holdout,
    ...pickStats(stats),
    profitFactor: stats.profitFactor,
    sharpe: stats.sharpe,
    avgHoldBars: stats.avgHoldBars,
    avgExposurePct: stats.avgExposurePct,
    benchmarkReturnPct: bench.returnPct,
    benchmarkMaxDrawdownPct: bench.maxDrawdownPct,
    tradesList: res.trades,
  };
}

/**
 * Do two parameter sets describe the same brain?
 *
 * Stored holdouts were written before newer parameters existed, so an absent key must compare
 * equal to that key's current default. Without this, adding any parameter to `config.params`
 * would make every stored holdout look stale.
 */
export function paramsEqual(a, b, defaults = config.params) {
  const norm = (p) => {
    const merged = { ...defaults };
    // An explicit undefined means "not set" — treat it as absent so it falls back to the default.
    for (const [k, v] of Object.entries(p ?? {})) if (v !== undefined) merged[k] = v;
    const keys = Object.keys(merged).sort();
    return keys.map((k) => `${k}=${JSON.stringify(merged[k])}`).join('|');
  };
  return norm(a) === norm(b);
}

export function loadBrain(cfg = config) {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.state, 'utf8'));
    return { ...emptyBrain(), ...raw, params: { ...config.params, ...raw.params } };
  } catch {
    return emptyBrain();
  }
}

export function emptyBrain() {
  return {
    bot: 'bot2',
    createdAt: new Date().toISOString(),
    updatedAt: null,
    generation: 0,
    evaluations: 0,
    params: { ...config.params },
    selection: null,
    history: [],
    holdout: null,
    holdoutLooks: 0,
  };
}

export function saveBrain(brain, cfg = config) {
  fs.mkdirSync(path.dirname(paths.state), { recursive: true });
  fs.writeFileSync(paths.state, JSON.stringify(brain, null, 2));
  return paths.state;
}

/**
 * One coordinate sweep: for each parameter, try every value in its grid and keep improvements.
 * Starting from `params`, so it is a hill climb rather than a random search.
 */
function coordinateSweep({ barsByTicker, folds, params, cfg }) {
  let cur = { ...params };
  let curEval = evaluateParams({ barsByTicker, params: cur, cfg, folds });
  let improved = false;
  let lastChange = null;
  let evals = 0;

  for (const key of Object.keys(cfg.space)) {
    let bestValue = cur[key];
    let bestScore = curEval.score;
    let bestEv = curEval;

    for (const value of cfg.space[key]) {
      if (value === cur[key]) continue;
      const ev = evaluateParams({ barsByTicker, params: { ...cur, [key]: value }, cfg, folds });
      evals += 1;
      if (ev.score > bestScore + 1e-9) {
        bestScore = ev.score;
        bestValue = value;
        bestEv = ev;
      }
    }
    if (bestValue !== cur[key]) {
      cur = { ...cur, [key]: bestValue };
      curEval = bestEv;
      improved = true;
      lastChange = `${key}=${bestValue}`;
    }
  }

  return { params: cur, eval: curEval, improved, lastChange, evals };
}

/**
 * Rolling-origin check: the honest one.
 *
 * For each fold, choose parameters using ONLY the folds before it, then trade that fold and
 * never look back. This costs the trainer its knowledge of the future (which the global fit in
 * `train()` quietly enjoys) and is therefore the number that predicts live behaviour rather
 * than the number that flatters the search.
 */
export function rollingOrigin({ barsByTicker, windows, cfg = config, initialFolds = 2, maxSweeps = 2 }) {
  const rows = [];
  let evaluations = 0;

  for (let k = initialFolds; k < windows.folds.length; k++) {
    const fitFolds = windows.folds.slice(0, k);
    let params = { ...cfg.params };
    let fitEval = null;

    for (let s = 0; s < maxSweeps; s++) {
      const res = coordinateSweep({ barsByTicker, folds: fitFolds, params, cfg });
      evaluations += res.evals + 1;
      params = res.params;
      fitEval = res.eval;
      if (!res.improved) break;
    }

    const forward = evaluateParams({ barsByTicker, params, cfg, folds: [windows.folds[k]] });
    rows.push({
      fold: windows.folds[k],
      fittedThrough: fitFolds[fitFolds.length - 1].end,
      trainScore: fitEval?.score ?? 0,
      returnPct: forward.folds[0].returnPct,
      maxDrawdownPct: forward.folds[0].maxDrawdownPct,
      trades: forward.folds[0].trades,
      expectancyR: forward.folds[0].expectancyR,
      params,
    });
  }

  const compoundedPct = r2((rows.reduce((a, r) => a * (1 + r.returnPct / 100), 1) - 1) * 100);
  return {
    rows,
    compoundedPct,
    positiveFolds: rows.filter((r) => r.returnPct > 0).length,
    foldsTotal: rows.length,
    evaluations,
    avDrawdownPct: r2(rows.length ? rows.reduce((s, r) => s + r.maxDrawdownPct, 0) / rows.length : 0),
    at: new Date().toISOString(),
  };
}

/**
 * Train for `generations` sweeps (or until profitable + robust). Returns the updated brain and
 * the per-generation log so the caller can print progress.
 */
export function train({
  barsByTicker,
  windows,
  brain = emptyBrain(),
  generations = config.protocol.maxGenerationsPerRun,
  cfg = config,
  onGeneration = () => {},
}) {
  const rng = mulberry32(0x5eed + brain.generation * 7919);

  let best = {
    params: { ...brain.params },
    eval: evaluateParams({ barsByTicker, params: brain.params, cfg, folds: windows.folds }),
  };
  brain.evaluations += 1;

  const log = [];
  let stagnant = 0;
  let stoppedReason = 'budget';

  for (let g = 1; g <= generations; g++) {
    const swept = coordinateSweep({ barsByTicker, folds: windows.folds, params: best.params, cfg });
    brain.evaluations += swept.evals + 1;
    let cur = swept.params;
    let curEval = swept.eval;
    let improved = swept.improved;
    let lastChange = swept.lastChange;

    if (!improved) {
      stagnant += 1;
      if (stagnant >= cfg.protocol.stagnationLimit) {
        // Escaped a local optimum: kick a few parameters at random and keep whatever is better.
        const keys = Object.keys(cfg.space);
        let kicked = { ...cur };
        const kickedKeys = [];
        for (let k = 0; k < 3; k++) {
          const key = keys[Math.floor(rng() * keys.length)];
          const values = cfg.space[key];
          kicked[key] = values[Math.floor(rng() * values.length)];
          kickedKeys.push(`${key}=${kicked[key]}`);
        }
        const ev = evaluateParams({ barsByTicker, params: kicked, cfg, folds: windows.folds });
        brain.evaluations += 1;
        if (ev.score > curEval.score) {
          cur = kicked;
          curEval = ev;
          improved = true;
          lastChange = `perturb ${kickedKeys.join(',')}`;
        }
        stagnant = 0;
      }
    } else {
      stagnant = 0;
    }

    if (curEval.score > best.eval.score) best = { params: cur, eval: curEval };

    const row = {
      generation: g,
      score: best.eval.score,
      compoundedPct: best.eval.compoundedPct,
      trades: best.eval.trades,
      positiveFolds: best.eval.positiveFolds,
      foldsTotal: best.eval.foldsTotal,
      change: lastChange ?? 'none',
      improved,
      at: new Date().toISOString(),
    };
    log.push(row);
    onGeneration(row, best.eval);

    if (isProfitable(best.eval, cfg)) {
      stoppedReason = 'profitable-and-robust';
      break;
    }
  }

  brain.params = { ...best.params };
  brain.selection = { ...best.eval, sizing: sizingSignature(best.params) };
  brain.generation = (brain.generation ?? 0) + log.length;
  brain.history = [...(brain.history ?? []), ...log];
  brain.updatedAt = new Date().toISOString();

  return { brain, log, stoppedReason, profitable: isProfitable(best.eval, cfg) };
}

/* ---------------------------------------------------------------------------------------- */
/* Reporting                                                                                 */
/* ---------------------------------------------------------------------------------------- */

export function renderRollingOrigin(ro) {
  const lines = [];
  lines.push('## Rolling-origin check — parameters fitted only on prior folds');
  lines.push('');
  lines.push(
    'A single global fit chooses one parameter set using every fold, so a later fold can grade an earlier one. ' +
      'Here each fold is traded with parameters chosen only from the folds before it — no hindsight.',
  );
  lines.push('');
  lines.push('| Forward fold | Fitted through | Return | Max DD | Trades | Expectancy |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: |');
  for (const r of ro.rows) {
    lines.push(
      `| ${r.fold.start} → ${r.fold.end} | ${r.fittedThrough} | ${r.returnPct >= 0 ? '+' : ''}${r.returnPct.toFixed(2)}% | ` +
        `−${r.maxDrawdownPct.toFixed(2)}% | ${r.trades} | ${r.expectancyR.toFixed(2)}R |`,
    );
  }
  lines.push('');
  lines.push(
    `**${ro.compoundedPct >= 0 ? '+' : ''}${ro.compoundedPct.toFixed(2)}%** compounded across ` +
      `${ro.foldsTotal} forward folds, ${ro.positiveFolds}/${ro.foldsTotal} profitable, ` +
      `${ro.evaluations} parameter evaluations.`,
  );
  lines.push('');
  return lines;
}

export function renderTrainingReport({ brain, windows, stoppedReason, cfg = config }) {
  const s = brain.selection;
  const lines = [];
  lines.push(`# Bot 2 — training report`, '');
  lines.push(`Updated ${brain.updatedAt ?? brain.createdAt}`);
  lines.push('');
  lines.push('Cross-sectional momentum rotation on 20 large caps. Paper only, no broker connection.');
  lines.push('');
  lines.push('## Protocol');
  lines.push('');
  lines.push(`- Selection window: **${windows.selectionStart} → ${windows.holdout.start}** (${s?.foldsTotal ?? 0} folds of ~6 months, ${cfg.protocol.foldMonths}-month blocks)`);
  lines.push(`- Holdout: **${windows.holdout.start} → ${windows.holdout.end}** — evaluated once, never used for selection`);
  lines.push(`- Objective: compounded fold return − ${cfg.protocol.ddPenalty} × average fold drawdown, minimum ${cfg.protocol.minTrades} trades`);
  lines.push(`- Robustness bar: positive compounded return, and ≥ ${Math.round(cfg.protocol.robustFoldShare * 100)}% of folds profitable`);
  lines.push(`- Parameter evaluations so far: **${brain.evaluations}**`);
  lines.push('');

  if (s) {
    lines.push('## Selection result');
    lines.push('');
    lines.push(
      `**${s.compoundedPct >= 0 ? '+' : ''}${s.compoundedPct.toFixed(2)}%** compounded, ` +
        `score ${s.score.toFixed(2)}, ${s.trades} trades, ` +
        `${s.positiveFolds}/${s.foldsTotal} folds profitable, avg max DD ${s.avgDrawdownPct.toFixed(2)}%`,
    );
    lines.push('');
    lines.push('| Fold | Window | Return | Max DD | Trades | Win % | Expectancy |');
    lines.push('| ---: | --- | ---: | ---: | ---: | ---: | ---: |');
    for (const f of s.folds) {
      lines.push(
        `| ${s.folds.indexOf(f) + 1} | ${f.start} → ${f.end} | ${f.returnPct >= 0 ? '+' : ''}${f.returnPct.toFixed(2)}% | ` +
          `−${f.maxDrawdownPct.toFixed(2)}% | ${f.trades} | ${f.winRatePct.toFixed(0)}% | ${f.expectancyR.toFixed(2)}R |`,
      );
    }
    lines.push('');
  }

  lines.push('## Trained parameters (the brain)');
  lines.push('');
  lines.push('| Parameter | Value |');
  lines.push('| --- | ---: |');
  for (const [k, v] of Object.entries(brain.params)) lines.push(`| ${k} | ${v} |`);
  lines.push('');

  lines.push('## Generation log');
  lines.push('');
  lines.push('| Gen | Score | Compounded | Trades | Folds + | Change |');
  lines.push('| ---: | ---: | ---: | ---: | ---: | --- |');
  for (const h of brain.history.slice(-24)) {
    lines.push(
      `| ${h.generation} | ${h.score.toFixed(2)} | ${h.compoundedPct >= 0 ? '+' : ''}${h.compoundedPct.toFixed(2)}% | ` +
        `${h.trades} | ${h.positiveFolds}/${h.foldsTotal} | ${h.change} |`,
    );
  }
  lines.push('');
  lines.push(`Last run stopped because: **${stoppedReason}**.`);
  lines.push('');

  if (brain.rollingOrigin) lines.push(...renderRollingOrigin(brain.rollingOrigin), '');

  if (brain.holdout) {
    const h = brain.holdout;
    lines.push('## Holdout — final 12 months (never used for selection)');
    lines.push('');
    lines.push(`Window ${h.window.start} → ${h.window.end}, evaluated ${h.evaluatedAt}${brain.holdoutLooks > 1 ? ` (look ${brain.holdoutLooks})` : ''}.`);
    lines.push('');
    lines.push('| Metric | Bot 2 | SPY buy & hold |');
    lines.push('| --- | ---: | ---: |');
    lines.push(`| Return | ${h.returnPct >= 0 ? '+' : ''}${h.returnPct.toFixed(2)}% | ${h.benchmarkReturnPct >= 0 ? '+' : ''}${h.benchmarkReturnPct.toFixed(2)}% |`);
    lines.push(`| Max drawdown | −${h.maxDrawdownPct.toFixed(2)}% | −${h.benchmarkMaxDrawdownPct.toFixed(2)}% |`);
    lines.push(`| Sharpe | ${h.sharpe} | — |`);
    lines.push(`| Trades | ${h.trades} | 1 |`);
    lines.push(`| Win rate | ${h.winRatePct.toFixed(0)}% | — |`);
    lines.push(`| Expectancy | ${h.expectancyR.toFixed(2)}R | — |`);
    lines.push(`| Profit factor | ${h.profitFactor} | — |`);
    lines.push('');
    if (h.tradesList?.length) {
      lines.push('| Ticker | Entry | Exit | Reason | P&L | R | Held |');
      lines.push('| --- | ---: | ---: | --- | ---: | ---: | ---: |');
      for (const t of h.tradesList) {
        lines.push(
          `| ${t.ticker} | ${t.entryDate} | ${t.exitDate} | ${t.reason} | ${t.pnl >= 0 ? '+' : ''}$${Math.abs(t.pnl).toFixed(2)} | ` +
            `${t.rMultiple.toFixed(2)} | ${t.holdBars}d |`,
        );
      }
      lines.push('');
    }
    if (h.sizing && h.sizing !== sizingSignature(brain.params)) {
      lines.push(
        '> **Sizing changed since this was measured.** The holdout ran under an earlier sizing ' +
          'policy (flat), so these figures do not describe the sizing now shipped. The trainer never ' +
          're-validates sizing on this window; the sizing evidence is the folds harness instead.',
      );
      lines.push('');
    }
    if (h.params && !paramsEqual(h.params, brain.params)) {
      lines.push(
        '> **Stale:** the brain has changed since this holdout was evaluated, so these figures no longer ' +
          'describe the current parameters. No clean holdout remains for them.',
      );
      lines.push('');
    }
    lines.push(
      h.returnPct > 0
        ? `**Verdict: the holdout made money** (+${h.returnPct.toFixed(2)}% vs SPY ${h.benchmarkReturnPct.toFixed(2)}%). One year is a small sample — this is evidence, not proof.`
        : `**Verdict: the holdout lost money** (${h.returnPct.toFixed(2)}% vs SPY ${h.benchmarkReturnPct.toFixed(2)}%). Training on the selection window did not transfer.`,
    );
    lines.push('');
  }

  return lines.join('\n');
}
