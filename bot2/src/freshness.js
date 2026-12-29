/**
 * Bot 2 — is the forward paper log actually current?
 *
 * A scheduled job that runs every day and quietly logs nothing is worse than no schedule at all:
 * the log looks maintained while the evidence stops. So the log carries a heartbeat — one small
 * file recording every attempt, its outcome and the data frontier it saw — and this module turns
 * that plus the log's own last record into a state you can read at a glance:
 *
 *   current   the last logged session is the newest bar the feed has
 *   behind    a newer bar exists, but only since today — the scheduled run has not happened yet
 *   stalled   a newer bar has been sitting there since before today and nothing logged it
 *   broken    the chain does not verify, so the log cannot be trusted at all
 *   empty     no log yet
 *
 * `behind` and `stalled` are deliberately different. One means "wait for tonight", the other means
 * "something is wrong with the machine, the network or the schedule" — and only the second is
 * worth interrupting a person over. The distinction is made on the frontier's own date rather
 * than on wall-clock age, so a weekend or a market holiday cannot masquerade as a failure.
 *
 * Nothing here decides *what* to trade; it is all read-only bookkeeping.
 */

import fs from 'node:fs';
import path from 'node:path';

export const HEARTBEAT_VERSION = 1;

/** How many recent attempts to keep. Enough to see a week of failures, small enough to read. */
const KEEP_RUNS = 20;

/** A frontier that has not moved in this long is suspicious even for a holiday week. */
const FEED_STALE_DAYS = 6;

const pad = (n) => String(n).padStart(2, '0');

/** Local calendar date, because the schedule it is compared against is a local wall clock. */
export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const daysBetween = (fromDate, toDate) => {
  const a = Date.parse(`${fromDate}T00:00:00Z`);
  const b = Date.parse(`${toDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86_400_000);
};

export function hoursSince(iso, now = new Date()) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return (now.getTime() - t) / 3_600_000;
}

export function readHeartbeat(file) {
  try {
    const hb = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (hb?.version !== HEARTBEAT_VERSION) return null;
    return hb;
  } catch {
    return null;
  }
}

/** Atomic: a half-written heartbeat would be worse than a stale one. */
export function writeHeartbeat(file, heartbeat) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(heartbeat, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * Fold one attempt into the heartbeat. `outcome` is 'appended' (new sessions written),
 * 'current' (nothing to do) or 'failed'.
 *
 * `frontierSince` is the field that catches a feed which has gone quiet: it moves only when the
 * frontier itself moves, so "running fine, logging nothing, for a week" is visible rather than
 * looking like a healthy run every day.
 */
export function recordRun(
  heartbeat,
  { outcome, at = new Date(), frontier = null, appended = [], error = null, logFile = null, engineHash = null },
) {
  const atIso = at.toISOString();
  const prev = heartbeat ?? {
    version: HEARTBEAT_VERSION,
    runs: 0,
    consecutiveFailures: 0,
    frontier: null,
    frontierSince: null,
    history: [],
  };

  const failed = outcome === 'failed';
  const frontierChanged = Boolean(frontier) && frontier !== prev.frontier;

  const next = {
    ...prev,
    version: HEARTBEAT_VERSION,
    logFile: logFile ?? prev.logFile ?? null,
    runs: (prev.runs ?? 0) + 1,
    lastAttemptAt: atIso,
    lastOutcome: outcome,
    lastError: failed ? (error ?? 'unknown error') : null,
    consecutiveFailures: failed ? (prev.consecutiveFailures ?? 0) + 1 : 0,
    lastSuccessAt: failed ? (prev.lastSuccessAt ?? null) : atIso,
    lastAppendedAt: appended.length && !failed ? atIso : (prev.lastAppendedAt ?? null),
    lastAppended: appended.length && !failed ? appended : (prev.lastAppended ?? []),
    frontier: frontier ?? prev.frontier ?? null,
    frontierSince: frontierChanged ? atIso : (prev.frontierSince ?? null),
    // Which rules produced the run. Compared between runs, so a rule change is announced once
    // rather than nagging against a frozen genesis hash forever.
    engineHash: engineHash ?? prev.engineHash ?? null,
    history: [
      { at: atIso, outcome, frontier: frontier ?? null, appended: appended.length, error: failed ? (error ?? null) : null },
      ...(prev.history ?? []),
    ].slice(0, KEEP_RUNS),
  };
  return next;
}

/**
 * The verdict.
 *
 * @param {object} args
 * @param {string[]} args.calendar   benchmark session dates from the data the run just loaded
 * @param {any[]} args.records       the log's records (may be empty)
 * @param {object|null} args.heartbeat
 * @param {object|null} args.schedule  {installed, nextRun, detail} when known
 * @param {string|null} args.chainProblem
 * @param {Date} args.now
 */
export function freshness({
  calendar = [],
  records = [],
  heartbeat = null,
  schedule = null,
  chainProblem = null,
  now = new Date(),
}) {
  const sessions = records.filter((r) => r.type === 'session');
  const lastLogged = sessions.length ? sessions[sessions.length - 1].date : null;
  const frontier = calendar.length
    ? calendar[calendar.length - 1]
    : (heartbeat?.frontier ?? null);

  const base = {
    sessions: sessions.length,
    lastLogged,
    frontier,
    behindSessions: 0,
    behind: [],
    lastSuccessAt: heartbeat?.lastSuccessAt ?? null,
    lastAttemptAt: heartbeat?.lastAttemptAt ?? null,
    lastOutcome: heartbeat?.lastOutcome ?? null,
    lastError: heartbeat?.lastError ?? null,
    consecutiveFailures: heartbeat?.consecutiveFailures ?? 0,
    runs: heartbeat?.runs ?? 0,
    frontierSince: heartbeat?.frontierSince ?? null,
    frontierAgeDays: null,
    feedStale: false,
    schedulerInstalled: schedule?.installed ?? null,
    nextRun: schedule?.nextRun ?? null,
    scheduleDetail: schedule?.detail ?? null,
    chainProblem,
  };

  if (chainProblem) {
    return { ...base, state: 'broken', ok: false, headline: `log cannot be trusted — ${chainProblem}` };
  }
  if (!sessions.length) {
    return { ...base, state: 'empty', ok: false, headline: 'no sessions logged yet' };
  }

  const behind = calendar.filter((d) => d > lastLogged);
  const today = localDate(now);
  const fed = {
    ...base,
    behindSessions: behind.length,
    behind: behind.slice(0, 12),
    frontierAgeDays: frontier ? daysBetween(frontier, today) : null,
  };
  fed.feedStale = fed.frontierAgeDays != null && fed.frontierAgeDays > FEED_STALE_DAYS;

  if (!behind.length) {
    const feedNote = fed.feedStale
      ? ` — but the data frontier has not moved since ${frontier} (${fed.frontierAgeDays} days), so check the feed`
      : '';
    return {
      ...fed,
      state: 'current',
      ok: true,
      headline: `current through ${lastLogged}${feedNote}`,
    };
  }

  // The bar arrived today: the scheduled run is simply still to come.
  const pending = frontier != null && daysBetween(frontier, today) === 0;
  if (pending) {
    return {
      ...fed,
      state: 'behind',
      ok: false,
      headline: `${behind.length} session(s) behind — ${frontier} is today's bar, a run is due`,
    };
  }

  const sinceText = fed.frontierAgeDays == null ? 'for a while' : `for ${fed.frontierAgeDays} day(s)`;
  const failedText = fed.consecutiveFailures
    ? `, ${fed.consecutiveFailures} failed attempt(s) in a row (${fed.lastError})`
    : fed.lastSuccessAt
      ? `, last success ${Math.round(hoursSince(fed.lastSuccessAt, now) ?? 0)}h ago`
      : ', and no run has ever succeeded';
  return {
    ...fed,
    state: 'stalled',
    ok: false,
    headline: `${behind.length} session(s) behind — ${frontier} has been available ${sinceText}${failedText}`,
  };
}

/** One line, for `paper --check`, cron mail and the agent's own checkups. */
export function freshnessLine(f) {
  const label = { current: 'CURRENT', behind: 'DUE', stalled: 'STALLED', broken: 'BROKEN', empty: 'EMPTY' }[f.state];
  return `paper log ${label}: ${f.headline}`;
}

/** Offline summary of the heartbeat, for `--status` and `status` (no network, no log replay). */
export function heartbeatLines(heartbeat, now = new Date()) {
  if (!heartbeat) {
    return ['Runs:      never — nothing has executed the scheduled tick yet'];
  }
  const age = hoursSince(heartbeat.lastSuccessAt, now);
  const when = (iso) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z` : 'never');
  const ageText =
    age == null ? '' : age < 1 ? ` (${Math.round(age * 60)}m ago)` : ` (${Math.round(age)}h ago)`;
  const lines = [
    `Runs:      ${heartbeat.runs} · last attempt ${when(heartbeat.lastAttemptAt)} · ${heartbeat.lastOutcome ?? '—'}`,
    `Last ok:   ${when(heartbeat.lastSuccessAt)}${ageText}`,
  ];
  if (heartbeat.lastAppended?.length) {
    lines.push(`Appended:  ${heartbeat.lastAppended.join(', ')}`);
  }
  if (heartbeat.frontier) {
    lines.push(`Frontier:  ${heartbeat.frontier} (unchanged since ${when(heartbeat.frontierSince)})`);
  }
  if (heartbeat.consecutiveFailures) {
    lines.push(
      `FAILING:   ${heartbeat.consecutiveFailures} consecutive failure(s) — ${heartbeat.lastError}`,
    );
  }
  return lines;
}

/** Markdown block for the forward report. */
export function renderFreshness(f, { heartbeat = null } = {}) {
  const state = { current: '**CURRENT**', behind: '**RUN DUE**', stalled: '**STALLED**', broken: '**BROKEN**', empty: '**EMPTY**' }[f.state];
  const lines = ['## Log upkeep', '', `State: ${state} — ${f.headline}`, ''];

  if (f.schedulerInstalled === true) {
    lines.push(`Schedule: installed (${f.scheduleDetail ?? 'daily'})${f.nextRun ? ` · next run ${f.nextRun}` : ''}`);
  } else if (f.schedulerInstalled === false) {
    lines.push('Schedule: **not installed** — nothing updates this log on its own; `npm run schedule -- install` to fix');
  } else {
    lines.push('Schedule: unknown (checked from a machine that cannot query the task scheduler)');
  }
  if (f.lastSuccessAt) {
    const age = hoursSince(f.lastSuccessAt);
    lines.push(
      `Last run: ${f.lastSuccessAt.slice(0, 16).replace('T', ' ')}Z — ${f.lastOutcome}` +
        (age == null ? '' : ` (${age < 1 ? `${Math.round(age * 60)}m` : `${Math.round(age)}h`} ago)`),
    );
  } else {
    lines.push('Last run: never succeeded');
  }
  if (f.consecutiveFailures) {
    lines.push(`Failures: ${f.consecutiveFailures} in a row — ${f.lastError}`);
  }
  if (f.behindSessions) {
    lines.push(`Missing:  ${f.behind.join(', ')}`);
  }
  lines.push('');
  return lines.join('\n');
}
