/**
 * Bot 2 — make the forward log maintain itself.
 *
 * The log is only evidence if it keeps being written, and a log that depends on somebody
 * remembering to run a command decays into a backtest with extra steps. So this module registers a
 * daily job with whatever the machine already has: Task Scheduler on Windows, launchd on macOS,
 * cron on Linux. Nothing is installed as a service, nothing needs elevation, and every part of it
 * can be removed again with `npm run schedule -- remove`.
 *
 * Two deliberate choices:
 *
 *   1. The job calls a generated launcher script, not a command line. Task schedulers do not have
 *      a working directory, and every one of them quotes spaces differently. A script that starts
 *      `cd`s to the project and then execs one command removes both problems from the equation.
 *   2. The run time is derived from the US close, not guessed. `localRunTime` converts
 *      16:00 America/New_York plus a settle allowance into the machine's own wall clock, so the
 *      job fires after the bar exists rather than at a round number that happens to be convenient.
 *
 * The job is idempotent by construction — the tick appends nothing when the log is already current
 * — so a duplicate or late trigger costs a network fetch and nothing else.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const TASK_NAME = 'Bot2-PaperLog';
export const LABEL = 'com.bot2.paperlog';
export const CRON_MARKER = '# bot2-paper-log';
export const NY = 'America/New_York';
export const CLOSE_MINUTES = 16 * 60;
export const DEFAULT_SETTLE_MINUTES = 120;

const pad = (n) => String(n).padStart(2, '0');

/** Wall-clock parts of an instant in a named zone. */
export function zonedParts(date, timeZone = NY) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    // Intl renders midnight as 24 in some engines.
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
  };
}

/** Minutes east of UTC for a zone at an instant. */
export function zoneOffsetMinutes(date, timeZone = NY) {
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return Math.round((asUtc - date.getTime()) / 60_000);
}

/**
 * The instant that is `settleMinutes` after the US close, expressed as this machine's clock time.
 *
 * It is solved rather than assumed: convert the target New York wall clock to a UTC instant, then
 * read that instant back in the local zone. Two passes settle the day/DST edge.
 */
export function localRunTime(now = new Date(), { settleMinutes = DEFAULT_SETTLE_MINUTES, timeZone = NY } = {}) {
  const et = zonedParts(now, timeZone);
  const minutes = CLOSE_MINUTES + settleMinutes;

  let instant = Date.UTC(et.year, et.month - 1, et.day, Math.floor(minutes / 60), minutes % 60);
  for (let i = 0; i < 2; i++) {
    instant = Date.UTC(et.year, et.month - 1, et.day, Math.floor(minutes / 60), minutes % 60) -
      zoneOffsetMinutes(new Date(instant), timeZone) * 60_000;
  }

  const local = new Date(instant);
  const etBack = zonedParts(local, timeZone);
  return {
    hour: local.getHours(),
    minute: local.getMinutes(),
    hhmm: `${pad(local.getHours())}:${pad(local.getMinutes())}`,
    /** The New York wall clock this corresponds to — asserted in the tests. */
    etClock: `${pad(etBack.hour)}:${pad(etBack.minute)}`,
    instant,
    immediate: Date.UTC(et.year, et.month - 1, et.day, Math.floor(minutes / 60), minutes % 60),
  };
}

/** Next local wall-clock occurrence of `runAt` strictly after `now`. */
export function nextRunAt(runAt, now = new Date()) {
  const next = new Date(now);
  next.setSeconds(0, 0);
  next.setHours(runAt.hour, runAt.minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

export const launcherPath = (dir, platform = process.platform) =>
  path.join(dir, 'tools', platform === 'win32' ? 'paper-tick.cmd' : 'paper-tick.sh');

export const tickLogPath = (dir) => path.join(dir, 'logs', 'paper-tick.log');

/**
 * The launcher. It exists because schedulers have no working directory and disagree about
 * quoting; this way the registered command is always one path with no spaces in the arguments.
 *
 * Two steps, one job. The tick extends the log; the checkup then decides whether anything about
 * that needs a person, and notifies only if so. The tick's exit code wins when both fail, because a
 * tick that could not record a session is the more serious fact — and the checkup has already run
 * by then, so its notification is not suppressed by an early exit.
 */
export function launcherScript({ platform = process.platform, node = process.execPath, logFile }) {
  const log = logFile.replace(/"/g, '');
  if (platform === 'win32') {
    return [
      '@echo off',
      'rem Bot 2 forward paper log. Generated by `npm run schedule -- install`; safe to delete.',
      'rem Runs one idempotent tick, then a checkup that notifies only when something needs doing.',
      'cd /d "%~dp0.." || exit /b 1',
      `"${node}" src\\cli.js paper --tick >> "${log}" 2>&1`,
      'set BOT2_TICK=%ERRORLEVEL%',
      `"${node}" src\\cli.js checkup --notify >> "${log}" 2>&1`,
      'set BOT2_CHECKUP=%ERRORLEVEL%',
      'if not "%BOT2_TICK%"=="0" exit /b %BOT2_TICK%',
      'exit /b %BOT2_CHECKUP%',
      '',
    ].join('\r\n');
  }
  return [
    '#!/bin/sh',
    '# Bot 2 forward paper log. Generated by `npm run schedule -- install`; safe to delete.',
    '# Runs one idempotent tick, then a checkup that notifies only when something needs doing.',
    'cd "$(dirname "$0")/.." || exit 1',
    `"${node}" src/cli.js paper --tick >> "${log}" 2>&1`,
    'tick=$?',
    `"${node}" src/cli.js checkup --notify >> "${log}" 2>&1`,
    'checkup=$?',
    '[ "$tick" -eq 0 ] || exit "$tick"',
    'exit "$checkup"',
    '',
  ].join('\n');
}

/**
 * Task Scheduler definition.
 *
 * `StartWhenAvailable` is the important one on a laptop: if the machine was asleep or off at the
 * scheduled time, the run happens when it next can instead of being silently skipped. That is the
 * difference between a log that catches up and one that quietly develops holes.
 */
export function windowsTaskXml({ launcher, startBoundary, description = 'Bot 2 forward paper log' }) {
  const cmd = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${esc(description)}</Description>
    <URI>\\${TASK_NAME}</URI>
  </RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>${startBoundary}</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>
    </CalendarTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>
    <AllowHardTerminate>true</AllowHardTerminate>
    <ExecutionTimeLimit>PT30M</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${esc(cmd)}</Command>
      <Arguments>/c "${esc(launcher)}"</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

export function cronEntry({ launcher, runAt }) {
  return `${runAt.minute} ${runAt.hour} * * * "${launcher}" ${CRON_MARKER}`;
}

export function launchdPlist({ launcher, runAt, logFile }) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${esc(launcher)}</string></array>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>${runAt.hour}</integer><key>Minute</key><integer>${runAt.minute}</integer></dict>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>${esc(logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(logFile)}</string>
</dict>
</plist>
`;
}

const run = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000, ...opts });

const darwinPlistPath = () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);

/**
 * Is the job registered, and when does it next fire?
 *
 * The next-run time is computed from `runAt` rather than scraped out of the scheduler's output,
 * which is localised on Windows and unavailable in some containers. The scheduler is asked only
 * the one question it answers unambiguously: does this task exist?
 */
export function scheduleStatus({ platform = process.platform, runAt = localRunTime(), now = new Date() } = {}) {
  const nextRun = runAt ? nextRunAt(runAt, now) : null;
  const detail = runAt ? `daily at ${runAt.hhmm} local` : null;

  if (platform === 'win32') {
    const res = run('schtasks', ['/Query', '/TN', TASK_NAME]);
    const installed = res.status === 0;
    return {
      installed,
      detail,
      nextRun: installed && nextRun ? nextRun.toISOString() : null,
      error: installed ? null : (res.stderr || '').trim() || null,
    };
  }
  if (platform === 'darwin') {
    const installed = fs.existsSync(darwinPlistPath());
    let loaded = false;
    if (installed) loaded = run('launchctl', ['print', `gui/${uid()}/${LABEL}`]).status === 0;
    return {
      installed: installed && loaded,
      detail: installed && !loaded ? `${detail} but not loaded` : detail,
      nextRun: installed ? (nextRun?.toISOString() ?? null) : null,
      error: null,
    };
  }

  const res = run('crontab', ['-l']);
  if (res.status !== 0 && !/no crontab/i.test(String(res.stderr))) {
    return { installed: null, detail, nextRun: null, error: (res.stderr || '').trim() };
  }
  const installed = String(res.stdout || '')
    .split('\n')
    .some((l) => l.includes(CRON_MARKER));
  return {
    installed,
    detail,
    nextRun: installed ? (nextRun?.toISOString() ?? null) : null,
    error: null,
  };
}

const uid = () => (process.getuid ? process.getuid() : 0);

/** Write the launcher next to the project so the schedule always runs this checkout. */
export function writeLauncher({ dir, platform = process.platform, node = process.execPath }) {
  const logFile = tickLogPath(dir);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const file = launcherPath(dir, platform);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, launcherScript({ platform, node, logFile }));
  if (platform !== 'win32') fs.chmodSync(file, 0o755);
  return { file, logFile };
}

export function installSchedule({ dir, platform = process.platform, node = process.execPath, runAt = localRunTime(), now = new Date() }) {
  const launcher = writeLauncher({ dir, platform, node });

  if (platform === 'win32') {
    const boundary = new Date(now);
    boundary.setHours(runAt.hour, runAt.minute, 0, 0);
    const startBoundary = `${boundary.getFullYear()}-${pad(boundary.getMonth() + 1)}-${pad(boundary.getDate())}T${runAt.hhmm}:00`;
    const xml = windowsTaskXml({ launcher: launcher.file, startBoundary });
    const tmp = path.join(dir, 'state', `${TASK_NAME}.xml`);
    fs.mkdirSync(path.dirname(tmp), { recursive: true });
    // schtasks wants UTF-16 with a BOM for /XML; declare it and write it that way.
    fs.writeFileSync(tmp, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]));
    const res = run('schtasks', ['/Create', '/TN', TASK_NAME, '/XML', tmp, '/F']);
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    if (res.status !== 0) {
      return { ok: false, launcher: launcher.file, error: (res.stderr || res.stdout || 'schtasks failed').trim() };
    }
    return { ok: true, launcher: launcher.file, logFile: launcher.logFile, detail: `daily at ${runAt.hhmm} local`, task: TASK_NAME };
  }

  if (platform === 'darwin') {
    const plist = launchdPlistPath();
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, launchdPlist({ launcher: launcher.file, runAt, logFile: launcher.logFile }));
    // bootout first so a reinstall is idempotent rather than an error.
    run('launchctl', ['bootout', `gui/${uid()}/${LABEL}`]);
    const res = run('launchctl', ['bootstrap', `gui/${uid()}`, plist]);
    if (res.status !== 0) {
      return { ok: false, launcher: launcher.file, error: (res.stderr || 'launchctl bootstrap failed').trim() };
    }
    return { ok: true, launcher: launcher.file, logFile: launcher.logFile, detail: `daily at ${runAt.hhmm} local`, task: LABEL };
  }

  const existing = run('crontab', ['-l']);
  const current = existing.status === 0 ? String(existing.stdout || '') : '';
  const kept = current.split('\n').filter((l) => l.trim() && !l.includes(CRON_MARKER));
  kept.push(cronEntry({ launcher: launcher.file, runAt }));
  const tmp = path.join(os.tmpdir(), `bot2-crontab-${process.pid}`);
  fs.writeFileSync(tmp, `${kept.join('\n')}\n`);
  const res = run('crontab', [tmp]);
  try {
    fs.unlinkSync(tmp);
  } catch {
    /* best effort */
  }
  if (res.status !== 0) {
    return { ok: false, launcher: launcher.file, error: (res.stderr || 'crontab failed').trim() };
  }
  return { ok: true, launcher: launcher.file, logFile: launcher.logFile, detail: `daily at ${runAt.hhmm} local`, task: 'crontab' };
}

export function removeSchedule({ platform = process.platform } = {}) {
  if (platform === 'win32') {
    const res = run('schtasks', ['/Delete', '/TN', TASK_NAME, '/F']);
    const missing = /cannot find|does not exist|no such/i.test(`${res.stdout}${res.stderr}`);
    return { ok: res.status === 0 || missing, removed: res.status === 0, output: (res.stdout || res.stderr || '').trim() };
  }
  if (platform === 'darwin') {
    const plist = darwinPlistPath();
    run('launchctl', ['bootout', `gui/${uid()}/${LABEL}`]);
    const existed = fs.existsSync(plist);
    if (existed) fs.unlinkSync(plist);
    return { ok: true, removed: existed, output: existed ? plist : 'not installed' };
  }
  const existing = run('crontab', ['-l']);
  const current = existing.status === 0 ? String(existing.stdout || '') : '';
  const kept = current.split('\n').filter((l) => l.trim() && !l.includes(CRON_MARKER));
  const tmp = path.join(os.tmpdir(), `bot2-crontab-${process.pid}`);
  fs.writeFileSync(tmp, `${kept.join('\n')}\n`);
  const res = run('crontab', [tmp]);
  try {
    fs.unlinkSync(tmp);
  } catch {
    /* best effort */
  }
  const had = current.includes(CRON_MARKER);
  return { ok: res.status === 0, removed: had, output: (res.stderr || '').trim() || 'crontab updated' };
}
