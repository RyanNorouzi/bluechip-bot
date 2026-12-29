/**
 * Bot 2 — a separate system from the swing bot in `../src`.
 *
 * Bot 1 asks "is this one name pulling back inside an uptrend?". Bot 2 asks a portfolio
 * question: "which names have the strongest multi-horizon momentum right now, and how much
 * risk does each deserve?" It rotates a small basket, ranks the whole universe against itself
 * every N sessions, and cuts exposure when the account itself is in drawdown.
 *
 * The parameter block below is *trainable*. `params` is the starting brain; `space` is the grid
 * the trainer is allowed to search. Nothing here is hand-tuned to a result yet.
 */

import fs from 'node:fs';
import util from 'node:util';

/**
 * The nightly job starts a bare `node` with no shell around it, so an alert webhook exported in a
 * terminal would be gone by 18:00. `.env` next to this file is read by both a manual run and the
 * scheduled one, and a value already in the real environment wins — an explicit override must never
 * be silently replaced by a stale file.
 */
function loadLocalEnv(file) {
  if (typeof util.parseEnv !== 'function') return;
  try {
    const parsed = util.parseEnv(fs.readFileSync(file, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    /* no .env is the normal case */
  }
}

loadLocalEnv(new URL('../.env', import.meta.url));

export const config = {
  /** Starting paper equity in dollars. Same account size as bot 1 so results are comparable. */
  startingEquity: 575,

  benchmark: 'SPY',

  /** Wide enough for a cross-sectional rank to mean something, narrow enough to stay liquid. */
  universe: [
    'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'NVDA', 'META', 'JNJ', 'KO', 'PG', 'XOM',
    'CVX', 'JPM', 'V', 'MA', 'HD', 'MCD', 'CAT', 'UNH', 'LLY', 'COST',
  ],

  risk: {
    riskPerTradePct: 1.5,
    /** 100 = no borrowing. Bot 2 does not use margin: rotation already concentrates risk. */
    maxExposurePct: 100,
    maintenanceMarginPct: 25,
    minCushionPct: 35,
    marginAprPct: 9,
    minNotional: 25,
  },

  costs: {
    slippageBps: 5,
    commissionPerOrder: 0,
  },

  data: {
    years: 6,
    cacheHours: 4,
  },

  /** Starting brain. Deliberately a plain 3-horizon momentum blend, no exotic machinery. */
  params: {
    lookbackFast: 63,
    lookbackMid: 126,
    lookbackSlow: 252,
    skipRecent: 21,
    wFast: 1,
    wMid: 1,
    wSlow: 1,
    rebalanceDays: 10,
    topK: 4,
    stopAtrMult: 2.5,
    targetR: 0,
    trendSma: 200,
    ddBrakePct: 16,
    maxHoldDays: 0,
    /**
     * Volatility-scaled sizing. 0 = off, and off is bit-identical to the unscaled engine.
     * When on, a name's allowance is scaled by clamp(volTargetPct / its own annualised vol,
     * volMinScale, volMaxScale). Deliberately NOT in `space`: it is a sizing change, tested
     * against the trained brain on folds, not something the momentum optimiser gets to tune.
     */
    volTargetPct: 0,
    volMinScale: 0.5,
    volMaxScale: 1.5,
    volWindow: 20,
    /**
     * Correlation-aware sizing. `corrLow` = 0 turns it off. Above `corrLow` the gross exposure cap
     * is cut linearly toward `corrMinScale`, reaching the floor at `corrHigh`. Also not in `space`:
     * like volatility scaling it is a sizing rule, tested against the trained brain on folds.
     *
     * OFF by default. It was adopted on 2026-10-30 (+11.49% vs +9.02% on the folds, 4/5 folds
     * improved) and then withdrawn the same day: tools/mc-audit.mjs showed the gain is reproduced
     * by a shifted-signal placebo, which beat flat 61% of the time and cleared the whole adoption
     * bar 40% of the time. Signal-free constant caps from 0.70x to 1.00x produced +5.5% to +17.0%
     * with no dose-response, so a 2.47pp difference is inside the scatter. The code path stays,
     * tested, for anyone who wants to re-examine it: set corrLow AND corrHigh to turn it on, since
     * the sizing signature records both and a rule with corrLow 0 is inert.
     */
    corrWindow: 20,
    corrLow: 0,
    corrHigh: 0,
    corrMinScale: 0.5,
  },

  /** Search grid. Every candidate the trainer tries is a value from one of these lists. */
  space: {
    lookbackFast: [21, 42, 63, 84],
    lookbackMid: [105, 126, 168],
    lookbackSlow: [189, 252, 315],
    skipRecent: [0, 5, 10, 21],
    wFast: [0, 1, 2],
    wMid: [0, 1, 2],
    wSlow: [0, 1, 2],
    rebalanceDays: [5, 10, 15, 21],
    topK: [2, 3, 4, 5],
    stopAtrMult: [1.5, 2.5, 3.5, 5],
    targetR: [0, 2, 3, 4],
    trendSma: [50, 100, 150, 200],
    ddBrakePct: [8, 12, 16, 22],
    maxHoldDays: [0, 30, 60, 120],
  },

  protocol: {
    /** Selection folds are 6 months each; the final 12 months are never seen by the trainer. */
    foldMonths: 6,
    holdoutMonths: 12,
    minTrades: 6,
    robustFoldShare: 0.6,
    maxGenerationsPerRun: 12,
    /** After this many generations with no improvement, perturb the brain and keep going. */
    stagnationLimit: 3,
    /** Drawdown penalty in the training objective, per percentage point of average fold DD. */
    ddPenalty: 0.4,
  },
};

export const paths = {
  state: 'state/brain.json',
  /** Append-only forward paper log; see src/paper.js for why it is not a second backtest. */
  paperLog: 'state/paper-log.jsonl',
  /** Record of every attempt to extend that log, so "has it stayed current?" is answerable. */
  heartbeat: 'state/paper-heartbeat.json',
  /** What the notifier has already told you, so a standing problem is not re-announced nightly. */
  alertState: 'state/checkup-alerts.json',
  /** When the weekly performance digest last actually left the machine. */
  weeklyState: 'state/weekly-digest.json',
  reports: 'reports',
};
