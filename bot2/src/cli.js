#!/usr/bin/env node
/**
 * Bot 2 CLI.
 *
 *   node src/cli.js train            # train until profitable + robust, or out of budget
 *   node src/cli.js train --generations=20
 *   node src/cli.js backtest         # run the current brain over the whole history
 *   node src/cli.js signals          # today's ranked candidates, no account changes
 *   node src/cli.js status           # print the brain and what it has learned
 *   node src/cli.js paper            # extend the forward paper log to the latest close
 *   node src/cli.js paper --status   # read the log only, no network
 *   node src/cli.js paper --check    # is the log current? exit code says yes/no
 *   node src/cli.js paper --tick     # what the schedule runs: one idempotent update
 *   node src/cli.js paper --new      # archive the log and start a fresh one (new policy)
 *   node src/cli.js paper --schedule            # show the daily job
 *   node src/cli.js paper --schedule=install    # register a daily job for this checkout
 *   node src/cli.js paper --schedule=remove     # deregister it
 *   node src/cli.js checkup          # is the log current, and what needs attention? exit code says
 *   node src/cli.js checkup --json   # the same report as one JSON object (for an agent)
 *   node src/cli.js checkup --notify # ...notify if something needs doing, plus the weekly digest
 *   node src/cli.js checkup --notify --dry-run   # show what would be sent; send and write nothing
 *   node src/cli.js checkup --notify-test        # send a test alert (with a throwaway chart)
 *   node src/cli.js holdout --force-holdout   # re-run the held-out year (records a second look)
 *
 * Flags: --refresh (refetch data), --years=N, --generations=N, --since=YYYY-MM-DD
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, paths } from './config.js';
import { loadBot2Data } from './market.js';
import { buildSeries } from './engine.js';
import { computeStats, benchmarkStats } from './metrics.js';
import {
  splitWindows,
  evaluateParams,
  evaluateHoldout,
  isProfitable,
  rollingOrigin,
  renderRollingOrigin,
  train,
  loadBrain,
  saveBrain,
  paramsEqual,
  sizingSignature,
  renderTrainingReport,
} from './trainer.js';
import {
  advancePaperLog,
  archivePaperLog,
  engineFingerprint,
  paperStats,
  readLog,
  renderForwardReport,
  renderGapLine,
  renderPaperSummary,
  replayCheck,
  verifyLog,
} from './paper.js';
import {
  freshness,
  freshnessLine,
  heartbeatLines,
  readHeartbeat,
  recordRun,
  writeHeartbeat,
} from './freshness.js';
import {
  installSchedule,
  localRunTime,
  removeSchedule,
  scheduleStatus,
  tickLogPath,
} from './schedule.js';
import { renderCheckup, renderCheckupMarkdown, runCheckup } from './checkup.js';
import {
  REPEAT_AFTER_HOURS,
  alertOnCheckup,
  deliverNotification,
  notificationPlan,
  renderAlertOutcome,
} from './notify.js';
import {
  channelsFromSettings,
  deliverAll,
  describeChannels,
  probeMessage,
  readChannelSettings,
} from './channels.js';
import { loadBenchmark, trackGap } from './benchmark.js';
import { probeImage } from './curve.js';
import {
  readWeeklySettings,
  renderDigestOutcome,
  sendWeeklyDigest,
} from './weekly.js';

const args = process.argv.slice(2);
const cmd = (args[0] ?? 'train').toLowerCase();
const flags = new Set(args.filter((a) => a.startsWith('--')));
const numFlag = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  const v = hit ? Number(hit.split('=')[1]) : NaN;
  return Number.isFinite(v) && v > 0 ? Math.round(v) : fallback;
};
const strFlag = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  const v = hit ? hit.split('=')[1] : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
};

const cfg = {
  ...config,
  data: { ...config.data, years: numFlag('years', config.data.years) },
};

const money = (n) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
const sign = (n, d = 2) => `${n >= 0 ? '+' : ''}${n.toFixed(d)}`;

/**
 * The forward report's yardstick: the log against the same money in the index.
 *
 * Read from the cache the last run already wrote — never fetched, because this runs inside the
 * nightly job and a report that waits on Yahoo is worse than a report without a comparison. When
 * there is nothing to compare (no sessions, no cache, a session without a close) the gap comes back
 * `ok: false` with the reason, and the report prints it instead of omitting the section.
 */
function forwardGap(records, cfg) {
  const sessions = records.filter((r) => r.type === 'session');
  if (!sessions.length) return null;
  const genesis = records.find((r) => r.type === 'genesis') ?? null;
  const base = genesis?.startingEquity ?? cfg.startingEquity;
  const bench = loadBenchmark({
    sessions,
    base,
    ticker: cfg.benchmark ?? 'SPY',
    cacheDir: path.join(PROJECT_DIR, 'data'),
  });
  return trackGap({ sessions, base, bench });
}

function header(t) {
  console.log(`\n${t}\n${'─'.repeat(t.length)}`);
}

function writeReport(name, md) {
  fs.mkdirSync(paths.reports, { recursive: true });
  const file = path.join(paths.reports, name);
  fs.writeFileSync(file, md);
  return file;
}

/** The checkout this CLI lives in, so a registered job runs this copy wherever it is invoked from. */
const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The schedule is a wall-clock time derived from the US close, not a hard-coded hour. */
function paperSchedule() {
  const runAt = localRunTime();
  return { runAt, ...scheduleStatus({ runAt }) };
}

function describeSchedule({ installed, detail, nextRun, error = null }) {
  if (installed === true) {
    const when = nextRun ? `, next ${nextRun.slice(0, 16).replace('T', ' ')}Z` : '';
    return `installed — ${detail}${when}`;
  }
  if (installed === false) {
    return 'NOT INSTALLED — nothing updates the log on its own (`npm run schedule -- install`)';
  }
  return `unknown — ${error ?? 'this machine cannot query a task scheduler'}`;
}

/**
 * Has the trading code changed since the last run? Checked run-to-run rather than against the
 * frozen genesis hash: the useful question is "is this still the same bot as yesterday", and a
 * warning that can never clear is one people learn to ignore.
 */
function engineChangedSince(heartbeat) {
  const now = engineFingerprint();
  if (!heartbeat?.engineHash || heartbeat.engineHash === now) return null;
  return (
    `engine code changed since the last run (${heartbeat.engineHash} → ${now}); records from ` +
    'here were produced by different rules'
  );
}

/** A chain that does not verify makes every number below it meaningless, so it is checked first. */
function paperChainProblem(brain) {
  if (!fs.existsSync(paths.paperLog)) return null;
  try {
    const check = verifyLog(readLog(paths.paperLog), { anchor: paperAnchor(brain) });
    return check.ok ? null : check.problem;
  } catch (err) {
    return err.message;
  }
}

function printFreshness(f) {
  console.log(freshnessLine(f));
  console.log(
    `  schedule   ${describeSchedule({
      installed: f.schedulerInstalled,
      detail: f.scheduleDetail,
      nextRun: f.nextRun,
    })}`,
  );
  if (f.lastSuccessAt) {
    console.log(`  last run   ${f.lastSuccessAt.slice(0, 16).replace('T', ' ')}Z (${f.lastOutcome})`);
  }
  if (f.consecutiveFailures) {
    console.log(`  failing    ${f.consecutiveFailures} in a row — ${f.lastError}`);
  }
}

/**
 * One idempotent update: the only thing the schedule ever runs.
 *
 * It appends whatever the log is missing, then records the attempt either way. The heartbeat is
 * written even when the run fails — especially then, because a job that fails silently is exactly
 * what a forward log cannot afford.
 *
 * @returns {{ok:boolean, freshness:object, error:string|null}}
 */
function paperTick({ barsByTicker, brain }) {
  const at = new Date();
  const calendar = barsByTicker[cfg.benchmark].map((b) => b.date);
  const schedule = paperSchedule();
  const heartbeat = readHeartbeat(paths.heartbeat);
  const chainProblem = paperChainProblem(brain);

  let run = null;
  let error = null;
  try {
    run = advancePaperLog({
      barsByTicker,
      params: brain.params,
      cfg,
      file: paths.paperLog,
      anchor: paperAnchor(brain),
    });
    // The anchor lives in the brain, so a deleted tail stays detectable across runs.
    brain.paper = {
      file: path.basename(paths.paperLog),
      length: run.records.length,
      head: run.records[run.records.length - 1].hash,
      updatedAt: at.toISOString(),
    };
    saveBrain(brain, cfg);
  } catch (err) {
    error = err.message;
  }

  let records = [];
  try {
    records = run?.records ?? readLog(paths.paperLog);
  } catch (err) {
    error = error ?? err.message;
  }

  const appended = (run?.appended ?? []).filter((r) => r.type === 'session').map((r) => r.date);
  const outcome = error ? 'failed' : appended.length ? 'appended' : 'current';
  const changedCode = engineChangedSince(heartbeat);
  const next = recordRun(heartbeat, {
    outcome,
    at,
    frontier: calendar[calendar.length - 1],
    appended,
    error,
    logFile: path.basename(paths.paperLog),
    engineHash: engineFingerprint(),
  });
  writeHeartbeat(paths.heartbeat, next);

  const f = freshness({
    calendar,
    records,
    heartbeat: next,
    schedule,
    chainProblem,
    now: at,
  });

  // One line per fact, oldest first: a log file is read top-down by whatever comes after it.
  const stamp = `${at.toISOString().slice(0, 10)} ${at.toISOString().slice(11, 16)}Z`;
  if (error) {
    console.log(`${stamp}  FAILED — ${error}`);
  } else {
    console.log(
      `${stamp}  ${appended.length ? `APPENDED ${appended.join(', ')}` : 'CURRENT (nothing to append)'}`,
    );
  }
  console.log(`${stamp}  ${freshnessLine(f)}`);

  if (!chainProblem) {
    try {
      writeReport(
        'bot2-forward.md',
        renderForwardReport({
          stats: paperStats(records, cfg),
          records,
          file: paths.paperLog,
          warnings: [...(run?.warnings ?? []), ...(changedCode ? [changedCode] : [])],
          freshness: f,
          gap: forwardGap(records, cfg),
        }),
      );
    } catch (err) {
      console.log(`${stamp}  report not written: ${err.message}`);
    }
  }

  return { ok: !error && f.ok, freshness: f, error };
}

/** The anchor lives outside the log so a truncated tail is still detectable. */
function paperAnchor(brain) {
  const p = brain.paper;
  if (!p || p.file !== path.basename(paths.paperLog)) return null;
  return { length: p.length, head: p.head };
}

/**
 * The periodic check: is the log current, and what needs doing about it?
 *
 * It loads the feed itself — a cache would answer yesterday's question — and degrades instead of
 * dying when the network is gone, because "the feed is unreachable" is exactly one of the answers
 * a checkup is asked for. With `--json` it prints one object and writes nothing, so an agent can
 * parse it without a report file changing under it.
 *
 * `--notify` is how it reaches you without being run by hand: the report is reduced to a single
 * desktop notification, raised only when something needs doing and only when that something has
 * not already been said (see src/notify.js). A notification that could not be delivered exits 1
 * even when the log is healthy — silence must not be mistaken for "nothing wrong".
 *
 * The same flag also carries the weekly digest (src/weekly.js): a short performance message with an
 * equity curve attached (src/curve.js) that goes out whether or not anything is wrong, because an
 * alert-only channel is silent in exactly the case where the bot has stopped working entirely.
 */
/**
 * Where an alert would go, in one line. Worth printing every time: the failure mode people have is
 * assuming a channel is configured because they meant to configure it.
 */
function channelLines(settings, channels) {
  const lines = [`  channels  ${describeChannels(settings, channels)}`];
  if (!channels.length) {
    lines.push(
      '            off-machine: none — set BOT2_ALERT_WEBHOOK or BOT2_ALERT_EMAIL_* in bot2/.env',
    );
  }
  for (const p of settings.problems) lines.push(`  problem   ${p}`);
  return lines;
}

/**
 * `--notify-test` — prove the channel before trusting it with a finding.
 *
 * A revoked webhook or a key with no credit looks exactly like a healthy one until the night it is
 * needed. This sends a message that is unmistakably a test through every configured channel and
 * exits 1 when none is configured or any of them fails. It reads no market data and writes no
 * state, so it is safe to run whenever the configuration changes.
 */
async function notifyTestCommand() {
  const settings = readChannelSettings(process.env);
  const channels = channelsFromSettings(settings);
  // The chart goes with the probe: the weekly digest posts one, and an upload is a different code
  // path from a JSON POST — a webhook that takes text and rejects multipart would otherwise look
  // healthy until the first Sunday it was needed.
  const message = probeMessage({ now: new Date(), host: os.hostname(), image: probeImage() });
  const remote = channels.length ? await deliverAll({ channels, message }) : [];
  const desktop = settings.desktop
    ? await deliverNotification({
        plan: notificationPlan({
          platform: process.platform,
          title: message.title,
          body: `Test alert from ${os.hostname()} — not a finding`,
        }),
      })
    : null;

  header('Bot 2 — alert channels');
  console.log(
    desktop
      ? `  desktop   ${desktop.ok ? `ok (${desktop.method})` : `FAILED (${desktop.method ?? 'no channel'}) — ${desktop.error}`}`
      : '  desktop   disabled (BOT2_ALERT_DESKTOP=0)',
  );
  for (const r of remote) {
    const bits = [];
    if (r.status) bits.push(`HTTP ${r.status}`);
    if (r.image === 'attached') bits.push('chart attached');
    if (r.image === 'unsupported') bits.push('text only');
    console.log(
      `  channel   ${r.method}  ${
        r.ok ? `ok${bits.length ? ` (${bits.join(', ')})` : ''}` : `FAILED — ${r.error}`
      }`,
    );
  }
  for (const p of settings.problems) console.log(`  problem   ${p}`);
  // Said separately from the delivery result: the text arriving is a success, and the point of the
  // line is that it is not the same success.
  const textOnly = remote.filter((r) => r.image === 'unsupported');
  if (textOnly.length) {
    console.log(`  note      ${textOnly.length} channel(s) take text only — the weekly curve will not reach them`);
  }

  if (!channels.length) {
    console.log('\nNo off-machine channel is configured, so nothing left this machine.');
    console.log('Set BOT2_ALERT_WEBHOOK to a Slack, Discord, Telegram, Google Chat, Teams or ntfy');
    console.log('URL — or BOT2_ALERT_EMAIL_TO + _FROM + _KEY — in bot2/.env. See the README.');
    process.exitCode = 1;
    return;
  }

  const failed = remote.filter((r) => !r.ok);
  if (failed.length) {
    console.log(
      `\n${failed.length}/${remote.length} channel(s) failed — a channel that rots quietly is how` +
        ' an alert system dies without anyone noticing.',
    );
    process.exitCode = 1;
    return;
  }
  console.log(`\nTest delivered to ${remote.length} channel(s) — alerts will reach you off this machine.`);
  if (desktop && !desktop.ok) {
    console.log('The desktop toast failed, which does not matter: the remote channel delivered.');
  }
}

async function checkupCommand({
  brain,
  json = false,
  notify = false,
  dryRun = false,
  repeatHours = REPEAT_AFTER_HOURS,
  settings = readChannelSettings(process.env),
}) {
  const now = new Date();
  let barsByTicker = null;
  let staleTickers = [];
  let dataError = null;
  try {
    const loaded = await loadBot2Data({ refresh: true, years: cfg.data.years });
    barsByTicker = loaded.barsByTicker;
    staleTickers = loaded.stale;
  } catch (err) {
    dataError = err.message;
  }
  const calendar = barsByTicker ? barsByTicker[cfg.benchmark].map((b) => b.date) : [];

  let records = [];
  let chainProblem = null;
  if (fs.existsSync(paths.paperLog)) {
    try {
      records = readLog(paths.paperLog);
      const check = verifyLog(records, { anchor: paperAnchor(brain) });
      if (!check.ok) chainProblem = check.problem;
    } catch (err) {
      chainProblem = err.message;
    }
  }

  // A lock inside the stale window means a run is genuinely in progress; older means it died.
  const lockFile = `${paths.paperLog}.lock`;
  const lock = fs.existsSync(lockFile)
    ? { file: lockFile, ageMs: now.getTime() - fs.statSync(lockFile).mtimeMs }
    : null;

  const launcherFile = path.join(
    PROJECT_DIR,
    'tools',
    process.platform === 'win32' ? 'paper-tick.cmd' : 'paper-tick.sh',
  );

  const report = runCheckup({
    records,
    calendar,
    heartbeat: readHeartbeat(paths.heartbeat),
    schedule: paperSchedule(),
    chainProblem,
    launcher: { file: launcherFile, exists: fs.existsSync(launcherFile) },
    lock,
    brain,
    cfg,
    dataError,
    staleTickers,
    paths: { log: paths.paperLog, heartbeat: paths.heartbeat, tickLog: tickLogPath(PROJECT_DIR) },
    now,
  });

  const channels = channelsFromSettings(settings);
  const alert = notify
    ? await alertOnCheckup({
        report,
        stateFile: paths.alertState,
        now,
        dryRun,
        repeatAfterHours: repeatHours,
        channels,
        desktop: settings.desktop,
      })
    : null;

  // Independent of the alert: this one is owed on a schedule, not on a verdict.
  const weekly = notify
    ? await sendWeeklyDigest({
        records,
        cfg,
        report,
        stateFile: paths.weeklyState,
        // The one that was actually sent, kept next to the reports so a bad week can be looked at.
        imagePath: path.join(paths.reports, 'weekly-curve.png'),
        // The benchmark line comes from whatever the nightly run already fetched — no new request.
        cacheDir: path.join(PROJECT_DIR, 'data'),
        channels,
        settings: readWeeklySettings(process.env),
        now,
        dryRun,
      })
    : null;

  if (json) {
    console.log(
      JSON.stringify(alert ? { ...report, notification: alert, weekly } : weekly ? { ...report, weekly } : report, null, 2),
    );
  } else {
    console.log(renderCheckup(report));
    if (alert) {
      console.log(`\n${renderAlertOutcome(alert)}`);
      for (const line of channelLines(settings, channels)) console.log(line);
    }
    if (weekly) console.log(`\n${renderDigestOutcome(weekly)}`);
    if (!dryRun) console.log(`\nReport: ${writeReport('bot2-checkup.md', renderCheckupMarkdown(report))}`);
  }
  const undelivered = Boolean(alert?.decision?.notify && !alert?.delivery?.ok);
  const digestFailed = weekly?.status === 'failed';
  process.exitCode = report.ok && !undelivered && !digestFailed ? 0 : 1;
  return report;
}

function printPaperSummary({ records, stats, file, warnings = [], gap = null }) {
  console.log(renderPaperSummary({ records, stats, file, warnings, gap }));
}

function printParams(params) {
  const entries = Object.entries(params);
  for (let i = 0; i < entries.length; i += 3) {
    console.log(
      '  ' +
        entries
          .slice(i, i + 3)
          .map(([k, v]) => `${k.padEnd(14)} ${String(v).padStart(5)}`)
          .join('   '),
    );
  }
}

async function main() {
  const valid = ['train', 'backtest', 'signals', 'status', 'holdout', 'validate', 'paper', 'checkup'];
  if (!valid.includes(cmd)) {
    console.error(`Unknown command "${cmd}". Use: ${valid.join(' | ')}`);
    process.exitCode = 1;
    return;
  }

  // Schedule management needs no market data, so it is handled before anything is fetched.
  const schedAt = cmd === 'paper' ? args.findIndex((a) => a.startsWith('--schedule')) : -1;
  if (schedAt >= 0) {
    // `--schedule=install` and `npm run schedule -- install` both work; a bare flag just shows it.
    const flag = args[schedAt];
    const nextArg = args[schedAt + 1] ?? '';
    const mode = (
      flag.includes('=') ? flag.split('=')[1] : nextArg && !nextArg.startsWith('--') ? nextArg : 'show'
    ).toLowerCase();
    header('Bot 2 — forward paper log schedule');
    const runAt = localRunTime();

    if (mode === 'install') {
      const res = installSchedule({ dir: PROJECT_DIR, runAt });
      if (res.ok) {
        console.log(`Registered "${res.task}" — ${res.detail}.`);
        console.log(`Launcher:  ${res.launcher}`);
        console.log(`Output log:${res.logFile}`);
        console.log('\nIt runs one idempotent tick, then a checkup --notify: a notification only when');
        console.log('something actually needs doing — desktop, plus any channel configured in .env.');
        console.log(`Next run:  ${scheduleStatus({ runAt }).nextRun?.slice(0, 16).replace('T', ' ') ?? '—'}Z`);
      } else {
        console.log(`Could not register the job: ${res.error}`);
        console.log(`\nThe launcher was still written to ${res.launcher}.`);
        console.log('Run it yourself once a day, or register it with the task scheduler directly.');
        process.exitCode = 1;
      }
      return;
    }

    if (mode === 'remove') {
      const res = removeSchedule();
      console.log(res.removed ? `Removed the scheduled job (${res.output}).` : 'No scheduled job was registered.');
      if (!res.ok) {
        console.log(res.output);
        process.exitCode = 1;
      }
      return;
    }

    if (mode !== 'show') {
      console.log(`Unknown mode "${mode}". Use --schedule, --schedule=install or --schedule=remove.`);
      process.exitCode = 1;
      return;
    }

    const status = paperSchedule();
    console.log(`Schedule:  ${describeSchedule(status)}`);
    console.log(`Run time:  ${status.runAt.hhmm} local (${status.runAt.etClock} New York, 2h after the close)`);
    console.log(`Launcher:  ${path.join(PROJECT_DIR, 'tools', process.platform === 'win32' ? 'paper-tick.cmd' : 'paper-tick.sh')}`);
    console.log(`Output log:${tickLogPath(PROJECT_DIR)}`);
    console.log(`\nThe tick is idempotent — a late or duplicate trigger appends nothing.`);
    console.log('The job then runs `checkup --notify`, which notifies only when something needs doing.');
    console.log(`Channels:  ${describeChannels(readChannelSettings(process.env))}`);
    console.log('Install with `npm run schedule -- install`, remove with `npm run schedule -- remove`.');
    return;
  }

  // Proving a channel needs neither the brain nor market data, so it runs before either loads.
  if (cmd === 'checkup' && flags.has('--notify-test')) {
    await notifyTestCommand();
    return;
  }

  const brain = loadBrain(cfg);

  // The checkup loads the feed itself, so it runs before the shared load below.
  if (cmd === 'checkup') {
    await checkupCommand({
      brain,
      json: flags.has('--json'),
      notify: flags.has('--notify'),
      dryRun: flags.has('--dry-run'),
      repeatHours: numFlag('repeat-hours', REPEAT_AFTER_HOURS),
    });
    return;
  }

  if (cmd === 'status') {
    header('Bot 2 — brain');
    console.log(`Generation:   ${brain.generation}   evaluations: ${brain.evaluations}`);
    console.log(`Params:`);
    printParams(brain.params);
    if (brain.selection) {
      const s = brain.selection;
      console.log(
        `\nSelection:    ${sign(s.compoundedPct)}% compounded, score ${s.score}, ` +
          `${s.trades} trades, ${s.positiveFolds}/${s.foldsTotal} folds profitable`,
      );
      console.log(`Profitable cascade: ${isProfitable(s, cfg) ? 'YES' : 'NO'} (see the robustness bar)`);
      if (s.sizing && s.sizing !== sizingSignature(brain.params)) {
        console.log('              scored under an earlier sizing policy — `backtest` shows the same brain now');
      }
    }
    if (brain.holdout) {
      const h = brain.holdout;
      const stale = !paramsEqual(h.params, brain.params);
      const sizingChanged = Boolean(h.sizing) && h.sizing !== sizingSignature(brain.params);
      console.log(
        `\nHoldout ${h.window.start} → ${h.window.end}: ${sign(h.returnPct)}% ` +
          `(SPY ${sign(h.benchmarkReturnPct)}%), DD ${h.maxDrawdownPct}%, ${h.trades} trades` +
          `${brain.holdoutLooks > 1 ? ` — look ${brain.holdoutLooks}, treat as spent` : ''}` +
          `${stale ? ' — STALE, belongs to an earlier brain' : ''}`,
      );
      if (sizingChanged) {
        console.log(
          '              measured under an earlier sizing policy — it does not describe the ' +
            'sizing now shipped',
        );
      }
    } else {
      console.log('\nHoldout:      not evaluated yet');
    }
    if (brain.rollingOrigin) {
      const ro = brain.rollingOrigin;
      console.log(
        `Rolling-origin: ${sign(ro.compoundedPct)}% across ${ro.foldsTotal} forward folds, ` +
          `${ro.positiveFolds}/${ro.foldsTotal} profitable`,
      );
    }
    // Freshness belongs here too: `status` is the command someone actually types.
    console.log(`\nPaper log: ${paths.paperLog}`);
    if (!fs.existsSync(paths.paperLog)) {
      console.log('           no log yet — `npm run paper` starts one at the data frontier');
    } else {
      const chainProblem = paperChainProblem(brain);
      if (chainProblem) {
        console.log(`           BROKEN — ${chainProblem}`);
      } else {
        const sessions = readLog(paths.paperLog).filter((r) => r.type === 'session');
        console.log(
          `           ${sessions.length} session(s), last ${sessions[sessions.length - 1]?.date ?? '—'} ` +
            '(run `npm run paper:check` to compare against live data)',
        );
      }
    }
    console.log(`Schedule:  ${describeSchedule(paperSchedule())}`);
    for (const line of heartbeatLines(readHeartbeat(paths.heartbeat))) console.log(`  ${line}`);

    console.log(`\nState: ${paths.state}`);
    return;
  }

  if (cmd === 'paper' && flags.has('--status')) {
    header('Bot 2 — forward paper log');
    if (!fs.existsSync(paths.paperLog)) {
      console.log(`No log yet at ${paths.paperLog}.`);
      console.log('Run `node src/cli.js paper` after a close to start one at the data frontier.');
      return;
    }
    const records = readLog(paths.paperLog);
    const check = verifyLog(records, { anchor: paperAnchor(brain) });
    if (!check.ok) {
      console.log(`Chain:    BROKEN at record ${check.index ?? '?'} — ${check.problem}`);
      console.log('The log is append-only on purpose; nothing here has been rewritten.');
      process.exitCode = 1;
      return;
    }
    console.log('Chain:    OK — every record hashes to the one before it');
    printPaperSummary({
      records,
      stats: paperStats(records, cfg),
      file: paths.paperLog,
      gap: forwardGap(records, cfg),
    });

    console.log('\nUpkeep:');
    console.log(`  schedule  ${describeSchedule(paperSchedule())}`);
    for (const line of heartbeatLines(readHeartbeat(paths.heartbeat))) console.log(`  ${line}`);
    console.log('\nLive freshness needs the feed — `npm run paper:check` compares the log to it.');
    return;
  }

  header(`Loading ${cfg.universe.length} large caps + ${cfg.benchmark} (${cfg.data.years}y)`);
  const { barsByTicker, stale, lastDate } = await loadBot2Data({
    // The scheduled tick must see today's bar, not whatever a cache from this morning holds.
    refresh: flags.has('--refresh') || flags.has('--tick'),
    years: cfg.data.years,
  });
  if (stale.length) console.warn(`warning: stale cache for ${stale.join(', ')}`);
  console.log(`Last session: ${lastDate}`);

  const calendar = barsByTicker[cfg.benchmark].map((b) => b.date);
  const windows = splitWindows(calendar, cfg);

  if (cmd === 'paper') {
    // What the schedule runs. Idempotent, records its own outcome, exit code for the scheduler.
    if (flags.has('--tick')) {
      const res = paperTick({ barsByTicker, brain });
      process.exitCode = res.ok ? 0 : 1;
      return;
    }

    // "Is the log still being maintained?" — answered against live data, as an exit code too.
    if (flags.has('--check')) {
      let records = [];
      try {
        records = readLog(paths.paperLog);
      } catch {
        records = [];
      }
      const f = freshness({
        calendar,
        records,
        heartbeat: readHeartbeat(paths.heartbeat),
        schedule: paperSchedule(),
        chainProblem: paperChainProblem(brain),
        now: new Date(),
      });
      header('Forward paper log — freshness');
      printFreshness(f);
      console.log(`\nLog:      ${records.length} record(s) at ${paths.paperLog}`);
      console.log(`Frontier: ${lastDate} (last bar the feed has)`);
      if (f.state === 'behind') {
        console.log("Today's bar is not logged yet — that is the scheduled run's job, not a fault.");
      }
      if (f.state === 'stalled') {
        console.log('This is a fault: run `npm run paper` now, and read logs/paper-tick.log.');
      }
      process.exitCode = f.ok ? 0 : 1;
      return;
    }

    if (flags.has('--verify')) {
      header('Forward log — replay check');
      if (!fs.existsSync(paths.paperLog)) {
        console.log('No log yet — nothing to replay.');
        return;
      }
      const chain = verifyLog(readLog(paths.paperLog), { anchor: paperAnchor(brain) });
      if (!chain.ok) {
        console.log(`Chain BROKEN at record ${chain.index ?? '?'} — ${chain.problem}`);
        process.exitCode = 1;
        return;
      }
      const { checked, differences } = replayCheck({
        barsByTicker,
        params: brain.params,
        cfg,
        file: paths.paperLog,
      });
      console.log(`Chain OK. Replayed ${checked} recorded session(s) with the pinned policy.`);
      if (!differences.length) {
        console.log('Every recorded decision still reproduces: the same names bought and sold.');
      } else {
        console.log(`${differences.length} session(s) would decide differently on today's data:\n`);
        for (const d of differences.slice(0, 10)) {
          console.log(`  ${d.date}  logged ${d.logged}  →  replay ${d.replayed}`);
        }
        console.log('\nSizes are ignored on purpose — this compares which names were traded.');
      }
      return;
    }

    if (flags.has('--new')) {
      const archived = archivePaperLog(paths.paperLog);
      if (archived) console.log(`Archived the previous log → ${archived}`);
      delete brain.paper;
      saveBrain(brain, cfg);
    }

    const since = strFlag('since');
    if (since && fs.existsSync(paths.paperLog)) {
      console.log(`Note: --since=${since} ignored — the log's genesis already pins its start date.`);
    }

    const run = advancePaperLog({
      barsByTicker,
      params: brain.params,
      cfg,
      file: paths.paperLog,
      since,
      anchor: paperAnchor(brain),
    });

    const newSessions = run.appended.filter((r) => r.type === 'session');
    if (newSessions.length) {
      console.log(
        `\nAppended ${newSessions.length} session(s): ` +
          newSessions
            .map((s) => `${s.date}${s.forward ? '' : ' (catch-up)'}`)
            .join(', '),
      );
    } else {
      console.log(`\nAlready current — ${run.frontier} is logged, nothing appended.`);
    }
    if (run.appended.length && !newSessions.length) {
      console.log('Genesis written; the first session record lands at the next close.');
    }

    // The head is mirrored into the brain so a deleted tail is still detectable.
    brain.paper = {
      file: path.basename(paths.paperLog),
      length: run.records.length,
      head: run.records[run.records.length - 1].hash,
      updatedAt: new Date().toISOString(),
    };
    saveBrain(brain, cfg);

    // A manual run counts as a run: the heartbeat records maintenance, not who did it.
    const at = new Date();
    const previous = readHeartbeat(paths.heartbeat);
    const changedCode = engineChangedSince(previous);
    const next = recordRun(previous, {
      outcome: newSessions.length ? 'appended' : 'current',
      at,
      frontier: run.frontier,
      appended: newSessions.map((s) => s.date),
      logFile: path.basename(paths.paperLog),
      engineHash: engineFingerprint(),
    });
    writeHeartbeat(paths.heartbeat, next);
    const fresh = freshness({
      calendar,
      records: run.records,
      heartbeat: next,
      schedule: paperSchedule(),
      now: at,
    });

    const stats = paperStats(run.records, cfg);
    const gap = forwardGap(run.records, cfg);
    header(`Forward paper log — through ${run.frontier}`);
    printFreshness(fresh);
    console.log('');
    printPaperSummary({
      records: run.records,
      stats,
      file: paths.paperLog,
      warnings: [...run.warnings, ...(changedCode ? [changedCode] : [])],
      gap,
    });

    const today = [...run.records].reverse().find((r) => r.type === 'session');
    if (today) {
      header(`Signals recorded for ${today.date}`);
      console.log('Ticker   Close      Momentum   Above trend  Eligible');
      for (const s of today.signals.slice(0, 8)) {
        console.log(
          `${s.ticker.padEnd(7)} ${money(s.close).padStart(10)} ` +
            `${(s.momPct == null ? 'n/a' : sign(s.momPct)).padStart(9)}%   ` +
            `${(s.aboveTrend == null ? '?' : s.aboveTrend ? 'yes' : 'no').padEnd(10)}   ` +
            `${s.eligible ? 'yes' : 'no'}`,
        );
      }
      console.log(`\nRanked basket: ${today.basket.join(', ') || 'none — nothing qualifies'}`);
      if (!today.forward) {
        console.log('This session was written after the fact (catch-up), so it is not pre-registered.');
      }
    }

    const report = writeReport(
      'bot2-forward.md',
      renderForwardReport({
        stats,
        records: run.records,
        file: paths.paperLog,
        warnings: run.warnings,
        freshness: fresh,
        gap,
      }),
    );
    console.log(`\nReport: ${report}`);
    return;
  }

  if (cmd === 'signals') {
    const date = lastDate;
    const ranked = [];
    for (const t of cfg.universe) {
      const bars = barsByTicker[t];
      if (!bars?.length) continue;
      const i = new Map(bars.map((b, k) => [b.date, k])).get(date);
      if (i == null) continue;
      const s = buildSeries(bars, brain.params);
      ranked.push({
        ticker: t,
        price: bars[i].close,
        momPct: Number.isFinite(s.mom[i]) ? s.mom[i] * 100 : NaN,
        aboveTrend: Number.isFinite(s.smaTrend[i]) ? bars[i].close > s.smaTrend[i] : null,
      });
    }
    ranked.sort((a, b) => (b.momPct ?? -Infinity) - (a.momPct ?? -Infinity));

    const spySeries = buildSeries(barsByTicker[cfg.benchmark], brain.params);
    const si = calendar.length - 1;
    const regime = barsByTicker[cfg.benchmark][si].close > spySeries.smaTrend[si];

    header(`Signals — ${date} (regime ${regime ? 'ON' : 'OFF'}, holding ${brain.params.topK})`);
    console.log('Ticker   Price       Momentum   Above trend');
    for (const r of ranked) {
      console.log(
        `${r.ticker.padEnd(7)} ${money(r.price).padStart(10)} ${sign(r.momPct).padStart(9)}%   ` +
          `${r.aboveTrend == null ? '?' : r.aboveTrend ? 'yes' : 'no'}`,
      );
    }
    const picks = ranked.filter((r) => r.aboveTrend && r.momPct > 0).slice(0, brain.params.topK);
    console.log(`\nTarget basket: ${picks.map((p) => p.ticker).join(', ') || 'none — sit flat'}`);
    return;
  }

  if (cmd === 'validate') {
    header('Rolling-origin validation — parameters fitted only on prior folds');
    console.log('This is the honest score: no fold is graded by parameters chosen after it.\n');
    const ro = rollingOrigin({ barsByTicker, windows, cfg });
    ro.sizing = sizingSignature(brain.params);
    brain.rollingOrigin = ro;
    saveBrain(brain, cfg);

    console.log('Forward fold              Fitted through  Return     Max DD   Trades  Exp');
    for (const r of ro.rows) {
      console.log(
        `${r.fold.start} → ${r.fold.end}  ${r.fittedThrough}  ` +
          `${sign(r.returnPct).padStart(8)}%  ${(`-${r.maxDrawdownPct.toFixed(2)}`).padStart(7)}%  ` +
          `${String(r.trades).padStart(5)}  ${r.expectancyR.toFixed(2)}R`,
      );
    }
    console.log(
      `\nCompounded: ${sign(ro.compoundedPct)}% across ${ro.foldsTotal} forward folds, ` +
        `${ro.positiveFolds}/${ro.foldsTotal} profitable`,
    );
    console.log(`Evaluations: ${ro.evaluations}`);

    const md = [
      '# Bot 2 — rolling-origin validation',
      '',
      `Generated ${ro.at}`,
      '',
      ...renderRollingOrigin(ro),
      ro.compoundedPct > 0
        ? 'A positive rolling-origin result means the *selection procedure* generalises, not just one lucky parameter set.'
        : 'A negative rolling-origin result means the selection procedure does **not** generalise; treat the global fit as curve-fitted.',
      '',
    ].join('\n');
    const file = writeReport('bot2-validation.md', md);
    writeReport(
      'bot2-training.md',
      renderTrainingReport({
        brain,
        windows,
        stoppedReason: brain.selection && isProfitable(brain.selection, cfg) ? 'profitable-and-robust' : 'generation budget exhausted',
        cfg,
      }),
    );
    console.log(`\nReport: ${file}`);
    return;
  }

  if (cmd === 'backtest') {
    const ev = evaluateParams({ barsByTicker, params: brain.params, cfg, folds: windows.folds });

    header('Bot 2 — current brain, selection window');
    console.log(`Selection: ${sign(ev.compoundedPct)}% compounded across ${ev.foldsTotal} folds`);
    console.log(`  trades ${ev.trades}, ${ev.positiveFolds}/${ev.foldsTotal} folds profitable, avg DD ${ev.avgDrawdownPct}%`);
    if (brain.holdout) {
      const h = brain.holdout;
      const stale = !paramsEqual(h.params, brain.params);
      const sizingChanged = Boolean(h.sizing) && h.sizing !== sizingSignature(brain.params);
      console.log(
        `Holdout:   ${sign(h.returnPct)}% vs SPY ${sign(h.benchmarkReturnPct)}%  ` +
          `(DD ${h.maxDrawdownPct}%, ${h.trades} trades, expectancy ${h.expectancyR}R)` +
          (stale ? '  [STALE — belongs to an earlier brain]' : '') +
          (sizingChanged ? '  [measured under earlier sizing]' : ''),
      );
    } else {
      console.log('Holdout:   not evaluated yet — `node src/cli.js train` spends the single look.');
    }
    console.log(`\nParams:`);
    printParams(brain.params);
    return;
  }

  if (cmd === 'holdout') {
    if (brain.holdout && !flags.has('--force-holdout')) {
      const h = brain.holdout;
      console.log('The holdout has already been evaluated — it is no longer unseen.');
      console.log(`Stored result: ${sign(h.returnPct)}% (SPY ${sign(h.benchmarkReturnPct)}%) on ${h.window.start} → ${h.window.end}.`);
      console.log('Re-running it requires --force-holdout and will be recorded as an extra look.');
      return;
    }
    const res = evaluateHoldout({ barsByTicker, params: brain.params, cfg, holdout: windows.holdout });
    brain.holdoutLooks = (brain.holdoutLooks ?? 0) + 1;
    brain.holdout = {
      ...res,
      params: { ...brain.params },
      sizing: sizingSignature(brain.params),
      evaluatedAt: new Date().toISOString(),
      look: brain.holdoutLooks,
    };
    saveBrain(brain, cfg);

    header(`Holdout — ${res.window.start} → ${res.window.end}`);
    console.log(`Return:       ${sign(res.returnPct)}%   (SPY ${sign(res.benchmarkReturnPct)}%)`);
    console.log(`Max drawdown: ${res.maxDrawdownPct}%   (SPY ${res.benchmarkMaxDrawdownPct}%)`);
    console.log(`Trades:       ${res.trades}   win rate ${res.winRatePct}%   expectancy ${res.expectancyR}R`);
    console.log(`Avg hold:     ${res.avgHoldBars} bars   avg exposure ${res.avgExposurePct}%`);
    console.log(`\nResult: ${res.returnPct > 0 ? 'PROFIT' : 'LOSS'}`);
    return;
  }

  // train
  const generations = numFlag('generations', cfg.protocol.maxGenerationsPerRun);
  header(`Training — up to ${generations} generations, ${windows.folds.length} selection folds`);
  console.log(`Selection ${windows.selectionStart} → ${windows.holdout.start}   holdout ${windows.holdout.start} → ${windows.holdout.end}`);
  console.log(`Starting: ${brain.selection ? `${sign(brain.selection.compoundedPct)}% compounded` : 'untrained default brain'}\n`);

  const started = Date.now();
  const { brain: trained, stoppedReason, profitable, log } = train({
    barsByTicker,
    windows,
    brain,
    generations,
    cfg,
    onGeneration: (row) => {
      console.log(
        `gen ${String(row.generation).padStart(2)}  score ${String(row.score.toFixed(2)).padStart(7)}  ` +
          `ret ${sign(row.compoundedPct).padStart(7)}%  folds ${row.positiveFolds}/${row.foldsTotal}  ` +
          `trades ${String(row.trades).padStart(3)}  ${row.change}`,
      );
    },
  });

  saveBrain(trained, cfg);
  const reasonText =
    stoppedReason === 'profitable-and-robust' ? stoppedReason : 'generation budget exhausted';
  const md = renderTrainingReport({ brain: trained, windows, stoppedReason: reasonText, cfg });
  const file = writeReport(`bot2-training.md`, md);

  header(`Trained — ${((Date.now() - started) / 1000).toFixed(1)}s, ${log.length} generations`);
  printParams(trained.params);
  const s = trained.selection;
  console.log(
    `\nSelection: ${sign(s.compoundedPct)}% compounded, score ${s.score}, ${s.trades} trades, ` +
      `${s.positiveFolds}/${s.foldsTotal} folds profitable`,
  );
  console.log(`Profitable and robust: ${profitable ? 'YES' : 'NOT YET'}`);

  if (!trained.holdout) {
    const res = evaluateHoldout({ barsByTicker, params: trained.params, cfg, holdout: windows.holdout });
    trained.holdoutLooks = 1;
    trained.holdout = {
      ...res,
      params: { ...trained.params },
      sizing: sizingSignature(trained.params),
      evaluatedAt: new Date().toISOString(),
      look: 1,
    };
    saveBrain(trained, cfg);

    header(`Holdout — ${res.window.start} → ${res.window.end} (evaluated once)`);
    console.log(`Return:       ${sign(res.returnPct)}%   (SPY ${sign(res.benchmarkReturnPct)}%)`);
    console.log(`Max drawdown: ${res.maxDrawdownPct}%   (SPY ${res.benchmarkMaxDrawdownPct}%)`);
    console.log(`Trades:       ${res.trades}   win rate ${res.winRatePct}%   expectancy ${res.expectancyR}R`);
    console.log(`\nResult: ${res.returnPct > 0 ? 'PROFIT' : 'LOSS'}`);

    // Rewrite the report now that the holdout exists.
    fs.writeFileSync(
      file,
      renderTrainingReport({ brain: trained, windows, stoppedReason: reasonText, cfg }),
    );
  } else {
    const h = trained.holdout;
    const stale = !paramsEqual(h.params, trained.params);
    console.log(`Holdout already evaluated: ${sign(h.returnPct)}% (SPY ${sign(h.benchmarkReturnPct)}%)`);
    if (stale) {
      console.log(
        'WARNING: this training run changed the brain, so the stored holdout no longer describes it.\n' +
          '         There is no clean holdout left for the new parameters — that needs more history.',
      );
    }
  }
  console.log(`\nReport: ${file}`);
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  if (process.env.DEBUG) console.error(err.stack);
  process.exitCode = 1;
});
