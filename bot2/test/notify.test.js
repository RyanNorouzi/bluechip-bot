import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  REPEAT_AFTER_HOURS,
  alertOnCheckup,
  decideAlert,
  deliverNotification,
  notificationPlan,
  nextAlertState,
  problemSignature,
  readAlertState,
  renderAlert,
  renderAlertOutcome,
  toastXml,
} from '../src/notify.js';

/**
 * What is being tested is restraint as much as delivery. A notifier that fires every night for the
 * same standing problem trains its reader to dismiss it, which is indistinguishable from not
 * notifying at all — so most of these tests are about when it must stay quiet.
 */

const at = (h = 0) => new Date(Date.UTC(2026, 9, 30, 18 + h, 0, 0));

const check = (id, level, message = `${id} is ${level}`, action = null) => ({ id, level, message, action });

const report = (checks, account = null) => ({
  at: '2026-10-30T18:00:00.000Z',
  verdict: checks.some((c) => c.level === 'warn' || c.level === 'fail') ? 'needs attention' : 'healthy',
  ok: !checks.some((c) => c.level === 'warn' || c.level === 'fail'),
  counts: {},
  checks,
  actions: checks.filter((c) => c.action).map((c) => ({ id: c.id, level: c.level, action: c.action })),
  freshness: { state: 'current', headline: 'current through 2026-10-30' },
  account,
});

const healthy = () =>
  report([
    check('chain', 'ok', '2 records verify'),
    check('freshness', 'ok', 'current through 2026-10-30'),
    check('coverage', 'note', '1 session(s): 1 forward, 0 catch-up'),
  ]);

const stalled = () =>
  report([
    check('chain', 'ok', '2 records verify'),
    check('freshness', 'fail', 'no session since 2026-10-27', 'npm run paper'),
    check('runs', 'warn', '2 run(s) failed in a row', 'read logs/paper-tick.log'),
    check('coverage', 'note', '3 session(s)'),
  ]);

const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-alert-')), 'alerts.json');

/** A delivery stub that records what it was asked to send. */
const recorder = (result = { ok: true, method: 'stub', error: null }) => {
  const plans = [];
  const deliver = async ({ plan }) => {
    plans.push(plan);
    return result;
  };
  return { plans, deliver };
};

test('notes are not worth a notification', () => {
  const decision = decideAlert({ report: healthy(), state: null, now: at() });
  assert.equal(decision.notify, false);
  assert.equal(decision.action, 'none');
  assert.equal(problemSignature(healthy()), '', 'ok and note do not make a problem');
});

test('the first real problem is announced with the finding itself', () => {
  const r = stalled();
  const decision = decideAlert({ report: r, state: null, now: at() });
  assert.equal(decision.action, 'new');
  assert.equal(decision.notify, true);

  const { title, body } = renderAlert({ report: r, decision });
  assert.equal(title, 'Bot 2 needs attention');
  assert.match(body, /no session since 2026-10-27/, 'the worst finding leads');
  assert.match(body, /\+1 more/, 'the rest are counted, not listed');
});

test('the same problem stays quiet on the next run', async () => {
  const file = tmpState();
  const { deliver } = recorder();
  await alertOnCheckup({ report: stalled(), stateFile: file, now: at(0), deliver, platform: 'linux' });

  const later = await alertOnCheckup({
    report: stalled(),
    stateFile: file,
    now: at(5),
    deliver,
    platform: 'linux',
  });
  assert.equal(later.decision.action, 'quiet');
  assert.equal(later.decision.notify, false);
  assert.match(renderAlertOutcome(later), /quiet/);
});

test('an unresolved problem is raised again after the quiet window', async () => {
  const file = tmpState();
  const { deliver } = recorder();
  await alertOnCheckup({ report: stalled(), stateFile: file, now: at(0), deliver, platform: 'linux' });

  const later = await alertOnCheckup({
    report: stalled(),
    stateFile: file,
    now: new Date(at(0).getTime() + (REPEAT_AFTER_HOURS + 1) * 3_600_000),
    deliver,
    platform: 'linux',
  });
  assert.equal(later.decision.action, 'repeat');
  assert.equal(later.decision.notify, true);
  assert.match(later.message.title, /still needs attention/);
  assert.match(later.message.body, /^Still \(/);
});

test('a new or worse finding is news immediately, not next-day news', async () => {
  const file = tmpState();
  const { deliver, plans } = recorder();
  await alertOnCheckup({ report: stalled(), stateFile: file, now: at(0), deliver, platform: 'linux' });

  const worse = report([
    check('freshness', 'fail', 'stalled', 'npm run paper'),
    check('runs', 'fail', '5 runs failed', 'read logs/paper-tick.log'),
    check('policy', 'fail', 'brain no longer matches the frozen policy', 'npm run paper -- --new'),
  ]);
  const next = await alertOnCheckup({
    report: worse,
    stateFile: file,
    now: at(1),
    deliver,
    platform: 'linux',
  });
  assert.equal(next.decision.action, 'new');
  assert.equal(plans.length, 2, 'the second run notified within the quiet window');
  // Worst first, then check order: the freshness failure leads and the other two are counted.
  assert.match(next.message.body, /^stalled · \+2 more$/);
});

test('recovery is announced once, because silence is otherwise ambiguous', async () => {
  const file = tmpState();
  const { deliver } = recorder();
  await alertOnCheckup({ report: stalled(), stateFile: file, now: at(0), deliver, platform: 'linux' });
  const back = await alertOnCheckup({
    report: { ...healthy(), account: { sessions: 4, forward: 4, equity: 575, returnPct: 0 } },
    stateFile: file,
    now: at(6),
    deliver,
    platform: 'linux',
  });
  assert.equal(back.decision.action, 'recovered');
  assert.equal(back.decision.notify, true);
  assert.equal(back.message.title, 'Bot 2 recovered');
  assert.match(back.message.body, /healthy again after 6h/);

  const after = await alertOnCheckup({
    report: healthy(),
    stateFile: file,
    now: at(7),
    deliver,
    platform: 'linux',
  });
  assert.equal(after.decision.action, 'none');
  assert.equal(after.decision.notify, false);
});

test('a delivery that failed is not counted as having told you', async () => {
  const file = tmpState();
  const failed = recorder({ ok: false, method: 'windows-toast', error: 'Access is denied' });
  const first = await alertOnCheckup({
    report: stalled(),
    stateFile: file,
    now: at(0),
    deliver: failed.deliver,
    platform: 'linux',
  });
  assert.equal(first.decision.notify, true);
  assert.equal(first.state.lastNotifiedAt, null, 'nothing was delivered, so nothing was acknowledged');
  assert.equal(first.state.lastDelivery.ok, false);
  assert.match(renderAlertOutcome(first), /Notification: FAILED/);

  const retry = recorder();
  const second = await alertOnCheckup({
    report: stalled(),
    stateFile: file,
    now: at(1),
    deliver: retry.deliver,
    platform: 'linux',
  });
  assert.equal(second.decision.notify, true, 'the owed notification is retried, not swallowed');
  assert.equal(second.state.notifiedCount, 1);
  assert.ok(second.state.lastNotifiedAt);
});

test('a problem that clears before it was ever delivered is closed silently', async () => {
  const file = tmpState();
  const failed = recorder({ ok: false, method: 'x', error: 'nope' });
  await alertOnCheckup({ report: stalled(), stateFile: file, now: at(0), deliver: failed.deliver, platform: 'linux' });

  const cleared = recorder();
  const back = await alertOnCheckup({
    report: healthy(),
    stateFile: file,
    now: at(2),
    deliver: cleared.deliver,
    platform: 'linux',
  });
  assert.equal(back.decision.action, 'cleared');
  assert.equal(back.decision.notify, false, 'no "good news" about something never announced');
  assert.equal(back.state.signature, null);
  assert.equal(cleared.plans.length, 0);
});

test('a dry run sends nothing and leaves the alert state untouched', async () => {
  const file = tmpState();
  const { deliver, plans } = recorder();
  const r = await alertOnCheckup({
    report: stalled(),
    stateFile: file,
    now: at(0),
    deliver,
    platform: 'linux',
    dryRun: true,
  });
  assert.equal(r.decision.notify, true);
  assert.equal(r.delivery.method, 'dry-run');
  assert.equal(plans.length, 0, 'nothing was handed to a transport');
  assert.equal(fs.existsSync(file), false, 'a dry run must not change when the real one fires');
  assert.match(r.message.body, /no session/);
});

test('a corrupt state file is treated as no history rather than a reason to crash', async () => {
  const file = tmpState();
  fs.writeFileSync(file, '{ this is not json');
  assert.equal(readAlertState(file), null);

  const { deliver } = recorder();
  const r = await alertOnCheckup({ report: stalled(), stateFile: file, now: at(0), deliver, platform: 'linux' });
  assert.equal(r.decision.notify, true);
  assert.equal(readAlertState(file).signature, problemSignature(stalled()));
});

test('the state file records the signature, the clock and the delivery outcome', async () => {
  const file = tmpState();
  const { deliver } = recorder({ ok: true, method: 'linux', error: null });
  const r = await alertOnCheckup({ report: stalled(), stateFile: file, now: at(0), deliver, platform: 'linux' });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.signature, 'freshness:fail,runs:warn');
  assert.equal(saved.since, at(0).toISOString());
  assert.equal(saved.lastNotifiedAt, at(0).toISOString());
  assert.equal(saved.notifiedCount, 1);
  assert.equal(saved.lastDelivery.method, 'linux');
  assert.equal(saved.lastDelivery.action, 'new');
  assert.deepEqual(saved, r.state);
});

test('toast XML escapes text that would otherwise break the document', () => {
  const xml = toastXml({ title: 'A & B <c>', body: `"quoted" 'single' > done` });
  assert.match(xml, /A &amp; B &lt;c&gt;/);
  assert.match(xml, /&quot;quoted&quot; &apos;single&apos; &gt; done/);
  assert.doesNotMatch(xml, /<text>[^<]*&(?!amp;|lt;|gt;|quot;|apos;)/, 'every ampersand is an entity');
});

test('the windows plan runs a script file, hidden, with no shell quoting to get wrong', () => {
  const plan = notificationPlan({
    platform: 'win32',
    title: 'Bot 2 needs attention',
    body: 'no session since 2026-10-27 · +1 more',
    dir: os.tmpdir(),
  });
  assert.equal(plan.method, 'windows-toast');
  assert.match(plan.command, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
  assert.deepEqual(plan.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']);
  assert.equal(plan.args.length, 8, 'the flag pairs, then script, xml path and app id');
  assert.equal(plan.files.length, 2);
  const xml = plan.files.find((f) => f.path.endsWith('.xml')).content;
  assert.match(xml, /no session since 2026-10-27/);
  assert.match(plan.files.find((f) => f.path.endsWith('.ps1')).content, /ToastNotificationManager/);
});

test('macOS and Linux use the tools those systems already ship', () => {
  const mac = notificationPlan({ platform: 'darwin', title: 'Say "hi"', body: 'a "b" \\ c' });
  assert.equal(mac.command, 'osascript');
  assert.equal(
    mac.args[1],
    'display notification "a \\"b\\" \\\\ c" with title "Say \\"hi\\""',
    'quotes and backslashes are escaped for AppleScript, not left to break it',
  );

  const linux = notificationPlan({ platform: 'linux', title: 'T', body: 'B' });
  assert.equal(linux.command, 'notify-send');
  assert.deepEqual(linux.args, ['-a', 'Bot 2', '-u', 'normal', 'T', 'B']);
  assert.deepEqual(linux.files, []);
});

test('an unknown platform is reported, not silently skipped', async () => {
  assert.equal(notificationPlan({ platform: 'freebsd', title: 'T', body: 'B' }), null);
  const res = await deliverNotification({ plan: null });
  assert.equal(res.ok, false);
  assert.match(res.error, /no notification channel/);
  assert.match(
    renderAlertOutcome({ decision: { notify: true, action: 'new' }, message: { body: 'b' }, delivery: res }),
    /Notification: FAILED/,
  );
});

test('a plan with temp files cleans them up even when delivery throws', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-plan-'));
  const plan = notificationPlan({ platform: 'win32', title: 'T', body: 'B', dir });
  const res = await deliverNotification({
    plan,
    run: async () => {
      throw Object.assign(new Error('boom'), { stderr: 'The notification platform is unavailable' });
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /unavailable/);
  assert.deepEqual(fs.readdirSync(dir), [], 'no temp file is left behind');
});

test('a long finding is clamped, and multi-line text is flattened for a toast', () => {
  const wordy = report([
    check('freshness', 'fail', 'x'.repeat(400)),
    check('runs', 'warn', 'line one\nline two\tindented'),
  ]);
  const decision = decideAlert({ report: wordy, state: null, now: at() });
  const { title, body } = renderAlert({ report: wordy, decision });
  assert.ok(body.length <= 220, `body was ${body.length} chars`);
  assert.doesNotMatch(body, /\n|\t/);
  assert.ok(title.length <= 60);
});

test('counts increment only for delivered notifications', async () => {
  const delivered = nextAlertState({
    decision: { notify: true, signature: 'a:fail', action: 'new' },
    previous: { version: 1, notifiedCount: 2, signature: 'a:fail', lastNotifiedAt: null },
    now: at(),
    delivery: { ok: true, method: 'linux', error: null },
  });
  assert.equal(delivered.notifiedCount, 3);

  const undelivered = nextAlertState({
    decision: { notify: true, signature: 'a:fail', action: 'new' },
    previous: { version: 1, notifiedCount: 2, lastNotifiedAt: null },
    now: at(),
    delivery: { ok: false, method: 'linux', error: 'nope' },
  });
  assert.equal(undelivered.notifiedCount, 2);
  assert.equal(undelivered.lastNotifiedAt, null);
});

test('the quiet window can be shortened for a machine that wants to be reminded daily', async () => {
  const file = tmpState();
  const { deliver } = recorder();
  await alertOnCheckup({ report: stalled(), stateFile: file, now: at(0), deliver, platform: 'linux' });
  const soon = await alertOnCheckup({
    report: stalled(),
    stateFile: file,
    now: at(2),
    deliver,
    platform: 'linux',
    repeatAfterHours: 2,
  });
  assert.equal(soon.decision.action, 'repeat');
});
