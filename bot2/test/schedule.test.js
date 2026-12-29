import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CRON_MARKER,
  cronEntry,
  launcherScript,
  launchdPlist,
  localRunTime,
  nextRunAt,
  writeLauncher,
  zonedParts,
  windowsTaskXml,
} from '../src/schedule.js';

const at = (y, m, d, h = 9, min = 0) => new Date(y, m - 1, d, h, min, 0);

test('the run time is two hours after the US close, expressed in local time', () => {
  const runAt = localRunTime(at(2026, 10, 30, 9));
  assert.equal(runAt.etClock, '18:00', 'the New York wall clock it targets');
  assert.equal(runAt.hhmm, `${String(runAt.hour).padStart(2, '0')}:${String(runAt.minute).padStart(2, '0')}`);
  // Whatever zone this machine is in, the instant must be 18:00 in New York.
  const et = zonedParts(runAt.instant, 'America/New_York');
  assert.equal(et.hour, 18);
  assert.equal(et.minute, 0);
});

test('the run time follows the New York date across the local day boundary', () => {
  // 23:30 UTC on 2026-10-30 is still the 30th in New York.
  const runAt = localRunTime(new Date('2026-10-30T23:30:00Z'));
  assert.equal(runAt.etClock, '18:00');
});

test('the next run is strictly in the future and rolls over midnight', () => {
  const runAt = { hour: 18, minute: 0 };
  assert.equal(nextRunAt(runAt, at(2026, 10, 30, 9)).getDate(), 30);
  assert.equal(nextRunAt(runAt, at(2026, 10, 30, 18, 0)).getDate(), 31, 'not the moment itself');
  assert.equal(nextRunAt(runAt, at(2026, 10, 30, 19)).getDate(), 31);
});

test('the Windows task catches up after a missed run and never runs twice', () => {
  const xml = windowsTaskXml({
    launcher: 'C:\\work\\bluechip-bot\\bot2\\tools\\paper-tick.cmd',
    startBoundary: '2026-10-30T18:00:00',
  });
  assert.match(xml, /<StartWhenAvailable>true<\/StartWhenAvailable>/);
  assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
  assert.match(xml, /<StartBoundary>2026-10-30T18:00:00<\/StartBoundary>/);
  assert.match(xml, /<DaysInterval>1<\/DaysInterval>/);
  assert.match(xml, /paper-tick\.cmd/);
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/, 'no elevation for a paper log');
});

test('the cron entry is one line, marked, and points at the launcher', () => {
  const line = cronEntry({ launcher: '/work/bot2/tools/paper-tick.sh', runAt: { hour: 18, minute: 5 } });
  assert.equal(line, `5 18 * * * "/work/bot2/tools/paper-tick.sh" ${CRON_MARKER}`);
  assert.equal(line.split('\n').length, 1, 'cron needs a single line');
});

test('the launchd job fires on the same wall clock and logs to one file', () => {
  const plist = launchdPlist({
    launcher: '/work/bot2/tools/paper-tick.sh',
    runAt: { hour: 18, minute: 5 },
    logFile: '/work/bot2/logs/paper-tick.log',
  });
  assert.match(plist, /<key>Hour<\/key><integer>18<\/integer>/);
  assert.match(plist, /<key>Minute<\/key><integer>5<\/integer>/);
  assert.match(plist, /paper-tick\.sh/);
  assert.match(plist, /paper-tick\.log/);
  assert.match(plist, /<key>RunAtLoad<\/key><false\/>/, 'installing must not fire a run');
});

test('the launcher gets to the project before it runs anything', () => {
  const win = launcherScript({ platform: 'win32', node: 'C:\\node.exe', logFile: 'C:\\work\\logs\\tick.log' });
  assert.match(win, /cd \/d "%~dp0\.\."/);
  assert.match(win, /"C:\\node\.exe" src\\cli\.js paper --tick/);

  const posix = launcherScript({ platform: 'linux', node: '/usr/bin/node', logFile: '/work/logs/tick.log' });
  assert.match(posix, /^#!\/bin\/sh/);
  assert.match(posix, /cd "\$\(dirname "\$0"\)\/\.\."/);
  assert.match(posix, /"\/usr\/bin\/node" src\/cli\.js paper --tick/);
  assert.match(posix, />> "\/work\/logs\/tick\.log" 2>&1/);
});

test('the launcher runs the checkup too, so a notification needs no second schedule', () => {
  const win = launcherScript({ platform: 'win32', node: 'C:\\node.exe', logFile: 'C:\\work\\logs\\tick.log' });
  assert.match(win, /src\\cli\.js checkup --notify/, 'the notification rides the nightly job');
  assert.ok(
    win.indexOf('paper --tick') < win.indexOf('checkup --notify'),
    'the checkup must see the session the tick just wrote',
  );
  assert.match(win, /if not "%BOT2_TICK%"=="0" exit \/b %BOT2_TICK%/, "the tick's failure is what the task reports");

  const posix = launcherScript({ platform: 'linux', node: '/usr/bin/node', logFile: '/work/logs/tick.log' });
  assert.ok(posix.indexOf('paper --tick') < posix.indexOf('checkup --notify'));
  assert.match(posix, /tick=\$\?/);
  assert.match(posix, /\[ "\$tick" -eq 0 \] \|\| exit "\$tick"/);
  assert.doesNotMatch(posix, /\bexec\b/, 'two commands, so nothing may replace the shell');
});

test('installing writes the launcher and creates its log directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-sched-'));
  const { file, logFile } = writeLauncher({ dir, platform: 'linux', node: '/usr/bin/node' });
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(path.dirname(logFile)), 'the log directory exists before the first run');
  assert.match(file, /paper-tick\.sh$/);
  // Windows has no executable bit — chmod there only toggles read-only, so there is nothing to assert.
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o755, 'cron can only run it if it is executable');
  }
});
