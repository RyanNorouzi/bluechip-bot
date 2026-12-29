/**
 * Bot 2 — turning a checkup verdict into a notification you actually see.
 *
 * The checkup answers "is this still working?" but only when asked. That is fine for a person who
 * remembers to look and useless for the case it exists to catch — the job that quietly stopped
 * running. So this module takes the report and raises a desktop notification.
 *
 * Two problems dominate a naive implementation, and both are handled here rather than in the CLI:
 *
 *   1. **Nagging.** A nightly check that finds the same problem for a week would post seven
 *      identical notifications, and the eighth would be ignored. So a problem is identified by a
 *      signature (which checks, at what severity — not the wording, which changes as a counter
 *      moves), notified when it is new, then left alone until it has gone unaddressed for
 *      `repeatAfterHours`. A different set of problems is new information and notifies at once.
 *      Recovery is announced once, because otherwise silence is ambiguous: is it fixed, or did the
 *      notifier die?
 *
 *   2. **Silent delivery failure.** A notification that cannot be delivered is the same as no
 *      notification, except worse — it looks handled. Delivery is a checked result: if it fails,
 *      the failure is recorded, the command exits non-zero, and the next run tries again instead of
 *      believing it already told you.
 *
 * The checkup itself stays read-only. Alert state lives in its own file (`paths.alertState`) and is
 * written by this module, so "runCheckup wrote nothing" remains true and testable.
 *
 * Transport is the operating system's own: a Windows toast via the WinRT API in PowerShell (5.1,
 * present on every supported Windows), `osascript` on macOS, `notify-send` on Linux. No package, no
 * account, no key, and nothing leaves the machine.
 *
 * That last property is also its limit: a toast needs you at that desktop, and a bot that trades
 * while you are away is precisely the case it cannot cover. So delivery is a list, not a choice —
 * the desktop toast plus whatever `channels.js` was configured with (a chat webhook, an email API).
 * They succeed or fail independently: one delivered channel is enough to have told you, and every
 * failed one is still named in the outcome, because a channel that silently rotted is how an alert
 * system dies without anyone noticing.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { deliverAll } from './channels.js';

const execFileAsync = promisify(execFile);

export const ALERT_STATE_VERSION = 1;

/** How long a single unresolved problem stays quiet before it is raised again. */
export const REPEAT_AFTER_HOURS = 24;

/** Toast bodies are glanced at, not read. Long messages are cut, not wrapped to five lines. */
const MAX_BODY = 220;
const MAX_TITLE = 60;

/** Chat and email are read on a phone, so they get the findings and the fixes — but still bounded. */
const MAX_REMOTE_BODY = 1400;
const MAX_REMOTE_FINDINGS = 5;

const LEVEL_RANK = { fail: 3, warn: 2, note: 1, ok: 0 };

/**
 * The app id a Windows toast is attributed to. Windows requires toasts to come from a registered
 * app; PowerShell is registered on every Windows install, so borrowing its identity is what makes
 * this work with no installer. The notification shows "Windows PowerShell" as the source, which is
 * a cosmetic cost accepted for zero setup.
 */
export const WINDOWS_APP_ID =
  '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

const singleLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

const clamp = (s, n) => {
  const t = singleLine(s);
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

/** The checks a person needs to hear about, worst first and stable within a severity. */
export function problems(report) {
  return (report?.checks ?? [])
    .filter((c) => c.level === 'warn' || c.level === 'fail')
    .map((c, i) => ({ ...c, i }))
    .sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level] || a.i - b.i);
}

/**
 * What counts as "the same problem". Deliberately the ids and severities, not the messages: a
 * failure counter ticking up from 1 to 2 is the same thing still broken, and re-notifying on it
 * would be noise. A check going from warn to fail, or a new check appearing, is new information.
 */
export function problemSignature(report) {
  return problems(report)
    .map((c) => `${c.id}:${c.level}`)
    .sort()
    .join(',');
}

/**
 * Should this checkup produce a notification, and which kind?
 *
 * @returns {{action:'none'|'new'|'repeat'|'recovered'|'cleared', notify:boolean, signature:string,
 *            hoursSince:number|null}}
 */
export function decideAlert({ report, state = null, now = new Date(), repeatAfterHours = REPEAT_AFTER_HOURS }) {
  const signature = problemSignature(report);
  const previous = state?.signature ?? null;
  const last = state?.lastNotifiedAt ? Date.parse(state.lastNotifiedAt) : null;
  const hoursSince = Number.isFinite(last) ? Math.max(0, (now.getTime() - last) / 3_600_000) : null;

  if (!signature) {
    // Clear now. Announce it only if the problem was actually announced — telling someone a fix
    // happened to something they were never told was broken is confusing, not reassuring.
    if (previous) {
      return { action: last == null ? 'cleared' : 'recovered', notify: last != null, signature, hoursSince };
    }
    return { action: 'none', notify: false, signature, hoursSince };
  }

  if (signature !== previous) return { action: 'new', notify: true, signature, hoursSince };
  if (last == null) {
    // Seen before but never successfully delivered — the delivery failed, so it is still owed.
    return { action: 'new', notify: true, signature, hoursSince };
  }
  if (hoursSince != null && hoursSince >= repeatAfterHours) {
    return { action: 'repeat', notify: true, signature, hoursSince };
  }
  return { action: 'quiet', notify: false, signature, hoursSince };
}

/** Title and body for the notification, and for the line the CLI prints either way. */
export function renderAlert({ report, decision }) {
  const list = problems(report);
  const first = list[0];

  if (decision.action === 'recovered') {
    const after = decision.hoursSince == null ? '' : ` after ${describeHours(decision.hoursSince)}`;
    const acct = report?.account
      ? ` ${report.account.sessions} session(s), equity $${report.account.equity.toFixed(2)}.`
      : '';
    return {
      title: 'Bot 2 recovered',
      body: clamp(`The paper log is healthy again${after}.${acct}`, MAX_BODY),
    };
  }

  const extra = list.length - 1;
  const lead = decision.action === 'repeat' ? `Still (${describeHours(decision.hoursSince ?? 0)}): ` : '';
  return {
    title: clamp(
      decision.action === 'repeat' ? 'Bot 2 still needs attention' : 'Bot 2 needs attention',
      MAX_TITLE,
    ),
    body: clamp(`${lead}${first.message}${extra > 0 ? ` · +${extra} more` : ''}`, MAX_BODY),
  };
}

function describeHours(h) {
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m`;
  if (h < 48) return `${Math.round(h)}h`;
  return `${Math.round(h / 24)}d`;
}

/**
 * The version that leaves the machine.
 *
 * A toast is a nudge you might glance at; a message on your phone is read away from the terminal,
 * so it carries the findings *and* the command that fixes each one, plus where the full report is.
 * It stays short anyway: the useful message is the one that fits above the fold.
 */
export function renderRemoteMessage({ report, decision }) {
  const list = problems(report);
  const at = report?.at ?? new Date().toISOString();
  const stamp = `${at.slice(0, 10)} ${at.slice(11, 16)}Z`;
  const account = report?.account
    ? `${report.account.sessions} session(s), equity $${report.account.equity.toFixed(2)}`
    : null;
  const footer = '\n\nFull report: reports/bot2-checkup.md  ·  diagnose: npm run checkup';

  if (decision.action === 'recovered') {
    const after = decision.hoursSince == null ? '' : ` after ${describeHours(decision.hoursSince)}`;
    return {
      title: 'Bot 2 recovered',
      subject: `Bot 2 recovered — ${stamp}`,
      at,
      verdict: report?.verdict ?? null,
      problems: [],
      text: `${[`The paper log is healthy again${after}.`, `${stamp}${account ? ` · ${account}` : ''}`]
        .filter(Boolean)
        .join('\n')}${footer}`,
    };
  }

  const lead =
    decision.action === 'repeat'
      ? `Still unresolved after ${describeHours(decision.hoursSince ?? 0)}.`
      : 'The Bot 2 paper log needs attention.';
  const lines = [lead, `${stamp}${account ? ` · ${account}` : ''}`, ''];
  for (const p of list.slice(0, MAX_REMOTE_FINDINGS)) {
    lines.push(`${p.level.toUpperCase()} ${p.id} — ${p.message}`);
    if (p.action) lines.push(`  fix: ${p.action}`);
  }
  if (list.length > MAX_REMOTE_FINDINGS) {
    lines.push(`+${list.length - MAX_REMOTE_FINDINGS} more in the report`);
  }

  return {
    title: decision.action === 'repeat' ? 'Bot 2 still needs attention' : 'Bot 2 needs attention',
    subject: `Bot 2 needs attention — ${list[0]?.id ?? 'checkup'} (${stamp})`,
    at,
    verdict: report?.verdict ?? null,
    problems: list.map((p) => ({ id: p.id, level: p.level, message: p.message, action: p.action ?? null })),
    text: clampText(`${lines.join('\n')}${footer}`, MAX_REMOTE_BODY),
  };
}

const clampText = (s, n) => {
  const t = String(s ?? '');
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

/**
 * Fold the desktop result and the channel results into the single verdict the caller acts on.
 *
 * `ok` means "a person has been told", not "everything worked": a healthy toast with a broken
 * Slack channel has still delivered, and reporting that as a failure would train you to ignore the
 * exit code. The broken channel is not hidden either — it is in `channels`, and the CLI prints it.
 */
export function combineDelivery({ desktop = null, remote = [] }) {
  const succeeded = remote.find((r) => r.ok);
  const failures = remote.filter((r) => !r.ok);
  const ok = Boolean(desktop?.ok || succeeded);
  const reasons = [desktop && !desktop.ok ? `desktop: ${desktop.error ?? 'failed'}` : null]
    .concat(failures.map((f) => `${f.method}: ${f.error ?? 'failed'}`))
    .filter(Boolean);
  return {
    ok,
    method: desktop?.ok ? desktop.method : (succeeded?.method ?? desktop?.method ?? null),
    error: ok ? null : reasons.join('; ') || 'no channel delivered the alert',
    desktop,
    channels: remote.map((r) => ({
      label: r.method,
      provider: r.provider ?? null,
      ok: Boolean(r.ok),
      status: r.status ?? null,
      // Carried through so a caller can tell "the text arrived" from "the text and the chart did".
      image: r.image ?? null,
      imageNote: r.imageNote ?? null,
      error: r.error ?? null,
    })),
  };
}

/**
 * The alert state file. Separate from the checkup and from the heartbeat because it answers a
 * different question — "what have I already told you?" — and because the checkup must not write.
 */
export function readAlertState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s === 'object' && s.version === ALERT_STATE_VERSION ? s : null;
  } catch {
    return null;
  }
}

export function writeAlertState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

/**
 * The next state, given what was decided and whether delivery actually worked.
 *
 * Two rules carry the weight: `lastNotifiedAt` only moves when the notification was delivered (so a
 * failed delivery is retried rather than counted as done), and `signature` tracks the problem even
 * when delivery failed (so a later recovery is still recognisable as a recovery).
 */
export function nextAlertState({ decision, previous = null, now = new Date(), delivery = null }) {
  const at = now.toISOString();
  const delivered = Boolean(decision.notify && delivery?.ok);
  const sameProblem = Boolean(decision.signature) && previous?.signature === decision.signature;
  return {
    version: ALERT_STATE_VERSION,
    signature: decision.signature || null,
    since: decision.signature ? (sameProblem ? (previous.since ?? at) : at) : null,
    lastNotifiedAt: delivered ? at : (previous?.lastNotifiedAt ?? null),
    lastNotifiedSignature: delivered ? decision.signature || null : (previous?.lastNotifiedSignature ?? null),
    notifiedCount: (previous?.notifiedCount ?? 0) + (delivered ? 1 : 0),
    lastDelivery: delivery
      ? {
          at,
          ok: Boolean(delivery.ok),
          method: delivery.method ?? null,
          error: delivery.error ?? null,
          action: decision.action,
          // Per-channel outcomes, labelled — never the URL, which is the credential.
          channels: (delivery.channels ?? []).map((c) => ({
            label: c.label,
            ok: c.ok,
            status: c.status ?? null,
            error: c.error ?? null,
          })),
        }
      : (previous?.lastDelivery ?? null),
  };
}

export const xmlEscape = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** Toast payload. `ToastGeneric` is the current template; the app id supplies the attribution. */
export function toastXml({ title, body }) {
  return [
    '<toast activationType="foreground" scenario="reminder">',
    '  <visual>',
    '    <binding template="ToastGeneric">',
    `      <text>${xmlEscape(title)}</text>`,
    `      <text>${xmlEscape(body)}</text>`,
    '    </binding>',
    '  </visual>',
    '</toast>',
    '',
  ].join('\n');
}

/**
 * Why a script file and not `-Command`: the body can contain quotes, `$`, `%`, `&` and non-ASCII,
 * and every layer between here and PowerShell has different escaping rules. A file plus an XML file
 * means nothing user-visible is ever parsed as code.
 */
export function toastScript() {
  return [
    'param([string]$XmlPath, [string]$AppId)',
    '$ErrorActionPreference = "Stop"',
    '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
    '[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]',
    '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
    '$doc.LoadXml([System.IO.File]::ReadAllText($XmlPath))',
    '$toast = New-Object Windows.UI.Notifications.ToastNotification $doc',
    '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($AppId).Show($toast)',
    '',
  ].join('\r\n');
}

const osascriptEscape = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/**
 * How this machine can raise a notification, expressed as data so it can be asserted without
 * sending anything: the command, its arguments, and any files that must exist first.
 *
 * @returns {{method:string, command:string, args:string[], files:{path:string,content:string}[]}|null}
 */
export function notificationPlan({ platform = process.platform, title, body, dir = os.tmpdir() }) {
  const safeTitle = singleLine(title);
  const safeBody = singleLine(body);

  if (platform === 'win32') {
    const stamp = `${process.pid}-${Date.now()}`;
    const xmlPath = path.join(dir, `bot2-alert-${stamp}.xml`);
    const scriptPath = path.join(dir, `bot2-alert-${stamp}.ps1`);
    // Windows PowerShell 5.1 by absolute path: it has WinRT projections. PowerShell 7 may not be
    // installed, and `py`/`pwsh` are not guaranteed to be on the task's PATH at 18:00.
    const ps = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    return {
      method: 'windows-toast',
      command: ps,
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        xmlPath,
        WINDOWS_APP_ID,
      ],
      files: [
        { path: xmlPath, content: toastXml({ title: safeTitle, body: safeBody }) },
        { path: scriptPath, content: toastScript() },
      ],
    };
  }

  if (platform === 'darwin') {
    return {
      method: 'osascript',
      command: 'osascript',
      args: ['-e', `display notification "${osascriptEscape(safeBody)}" with title "${osascriptEscape(safeTitle)}"`],
      files: [],
    };
  }

  if (platform === 'linux') {
    return {
      method: 'notify-send',
      command: 'notify-send',
      args: ['-a', 'Bot 2', '-u', 'normal', safeTitle, safeBody],
      files: [],
    };
  }

  return null;
}

/**
 * Send it, and report honestly whether it arrived. `run` is injectable so tests exercise the
 * failure paths without a notification service.
 */
export async function deliverNotification({ plan, run = execFileAsync, timeoutMs = 20_000 }) {
  if (!plan) {
    return { ok: false, method: null, error: `no notification channel implemented for this platform` };
  }
  const written = [];
  try {
    for (const f of plan.files ?? []) {
      fs.writeFileSync(f.path, f.content);
      written.push(f.path);
    }
    await run(plan.command, plan.args, { timeout: timeoutMs, windowsHide: true });
    return { ok: true, method: plan.method, error: null };
  } catch (err) {
    const detail = (err?.stderr || err?.message || String(err)).toString().trim();
    return { ok: false, method: plan.method, error: clamp(detail, 300) };
  } finally {
    for (const f of written) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* a leftover temp file is not worth failing a checkup over */
      }
    }
  }
}

/**
 * The whole job: decide, render, deliver, remember.
 *
 * A dry run writes nothing and sends nothing, so "what would I be told about?" is answerable
 * without changing when the real notification fires.
 */
export async function alertOnCheckup({
  report,
  stateFile,
  platform = process.platform,
  now = new Date(),
  repeatAfterHours = REPEAT_AFTER_HOURS,
  dryRun = false,
  deliver = deliverNotification,
  deliverRemote = deliverAll,
  channels = [],
  desktop = true,
  dir = os.tmpdir(),
}) {
  const previous = readAlertState(stateFile);
  const decision = decideAlert({ report, state: previous, now, repeatAfterHours });
  const message = decision.notify ? renderAlert({ report, decision }) : null;
  const remoteMessage = decision.notify ? renderRemoteMessage({ report, decision }) : null;

  let desktopResult = null;
  let remoteResults = [];
  if (decision.notify) {
    if (dryRun) {
      desktopResult = desktop ? { ok: true, method: 'dry-run', error: null } : null;
      remoteResults = channels.map((c) => ({
        ok: true,
        method: c.label,
        provider: c.provider ?? null,
        status: null,
        error: null,
      }));
    } else {
      // Remote first: it is the channel that works when nobody is at this machine, and the local
      // toast is the one that can block on a desktop service.
      if (channels.length) {
        try {
          remoteResults = await deliverRemote({ channels, message: remoteMessage });
        } catch (err) {
          remoteResults = channels.map((c) => ({
            ok: false,
            method: c.label,
            provider: c.provider ?? null,
            status: null,
            error: err?.message ?? String(err),
          }));
        }
      }
      if (desktop) {
        const plan = notificationPlan({ platform, title: message.title, body: message.body, dir });
        desktopResult = await deliver({ plan });
      }
    }
  }

  const delivery = decision.notify ? combineDelivery({ desktop: desktopResult, remote: remoteResults }) : null;

  if (dryRun) return { decision, message, delivery, remoteMessage, state: previous, dryRun: true };

  const state = nextAlertState({ decision, previous, now, delivery });
  writeAlertState(stateFile, state);
  return { decision, message, delivery, remoteMessage, state, dryRun: false };
}

/**
 * One block for the terminal and the tick log: what happened, in the order it matters, then every
 * channel that was tried. A failed channel after a delivered one is not an error, but it is the
 * only warning you will get before that channel has silently rotted for a month.
 */
export function renderAlertOutcome({ decision, message, delivery }) {
  const channelLines = (delivery?.channels ?? []).map((c) =>
    c.ok
      ? `  channel   ${c.label}  ok${c.status ? ` (HTTP ${c.status})` : ''}`
      : `  channel   ${c.label}  FAILED — ${c.error ?? 'unknown error'}`,
  );

  if (!decision.notify) {
    if (decision.action === 'quiet') {
      return `Notification: quiet — the same problem was reported ${describeHours(decision.hoursSince ?? 0)} ago (re-alerts every ${REPEAT_AFTER_HOURS}h)`;
    }
    if (decision.action === 'cleared') return 'Notification: none — previously reported problem is gone';
    return 'Notification: none — nothing needs attention';
  }
  if (!delivery?.ok) {
    return [
      `Notification: FAILED (${delivery?.method ?? 'no channel'}) — ${delivery?.error ?? 'unknown error'}`,
      ...channelLines,
    ].join('\n');
  }
  const sent = delivery.method === 'dry-run' ? 'would send' : 'sent';
  const what = decision.action === 'recovered' ? 'recovery' : `${decision.action} problem`;
  return [
    `Notification: ${sent} via ${delivery.method} — ${what}: "${message.body}"`,
    ...channelLines,
  ].join('\n');
}
