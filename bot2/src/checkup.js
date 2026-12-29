/**
 * Bot 2 — checkup.
 *
 * `paper --check` answers one question with an exit code: is the log current? That is the right
 * interface for a scheduler and the wrong one for a periodic review, because it reports the first
 * thing it knows and nothing else. A checkup answers the question a person (or an agent) actually
 * has: *is this still working, and what needs doing about it?*
 *
 * So this module gathers the things that can quietly go wrong around the log — the chain, the
 * freshness of the last session, the scheduled job, the launcher it calls, whether runs have been
 * succeeding, whether the brain still matches the frozen policy, whether the engine changed, a
 * lock left by a crashed run, the feed itself, and how much of the log is pre-registered — and
 * reduces them to a list of checks with a severity each, plus the actions those severities imply.
 *
 * Three deliberate properties:
 *
 *   1. **It reads; it never writes.** No append, no heartbeat, no repair. A checkup that fixed
 *      things would hide the failure it is supposed to report.
 *   2. **Severity, not a single bit.** `note` means "true, but nothing to do" (a bar that arrived
 *      today and the scheduled run has not fired yet); `warn` means look soon; `fail` means the
 *      log's evidence is compromised now. Exit code is 1 for warn or fail — the one thing a
 *      periodic agent needs — and the level is in the output for anything that wants to triage.
 *   3. **Every warn and fail carries an action.** A report that says "stalled" without saying what
 *      to type is how a checkup gets skimmed and ignored.
 */

import { freshness, hoursSince } from './freshness.js';
import { engineFingerprint, paperStats, policyHashes } from './paper.js';

export const LEVELS = { ok: 0, note: 1, warn: 2, fail: 3 };

/** Matches paper.js: a lock older than this was left by a run that died. */
export const LOCK_STALE_MS = 15 * 60_000;

/** A successful run older than this is a suspicion even across a long holiday weekend. */
const RUN_STALE_HOURS = 72;

/** How much of the log to examine for catch-up sessions when judging evidence quality. */
const RECENT_SESSIONS = 5;

const FRESHNESS_LEVEL = {
  current: 'ok',
  behind: 'note',
  stalled: 'fail',
  broken: 'fail',
  empty: 'fail',
};

const short = (h) => (typeof h === 'string' ? h.slice(0, 12) : '—');

/**
 * @param {object} args
 * @param {any[]} args.records        the log's records ([] is fine)
 * @param {string[]} args.calendar    benchmark session dates the run just loaded ([] if offline)
 * @param {object|null} args.heartbeat
 * @param {object|null} args.schedule  {installed, detail, nextRun}
 * @param {string|null} args.chainProblem
 * @param {{file:string, exists:boolean}|null} args.launcher
 * @param {{file:string, ageMs:number}|null} args.lock
 * @param {object|null} args.brain
 * @param {object|null} args.cfg
 * @param {string|null} args.dataError
 * @param {string[]} args.staleTickers names the loader had to serve from an old cache
 * @param {object} args.paths         {log, heartbeat, tickLog}
 * @param {Date} args.now
 */
export function runCheckup({
  records = [],
  calendar = [],
  heartbeat = null,
  schedule = null,
  chainProblem = null,
  launcher = null,
  lock = null,
  brain = null,
  cfg = null,
  dataError = null,
  staleTickers = [],
  paths = {},
  now = new Date(),
} = {}) {
  const checks = [];
  const add = (id, level, message, action = null) => checks.push({ id, level, message, action });

  const sessions = records.filter((r) => r.type === 'session');
  const stats = records.length && cfg ? paperStats(records, cfg) : null;
  const f = freshness({ calendar, records, heartbeat, schedule, chainProblem, now });
  // Only a loaded calendar can actually answer "is the newest bar logged?". The heartbeat's last
  // frontier is a memory of the feed, not a reading of it, and must not be presented as one.
  const verified = calendar.length > 0 && !dataError;

  // 1. The chain first: if it does not verify, every number after this is fiction.
  if (!records.length) {
    add('chain', 'fail', chainProblem ?? 'no paper log yet', 'npm run paper');
  } else if (chainProblem) {
    add(
      'chain',
      'fail',
      `the log does not verify — ${chainProblem}`,
      'inspect the log; no number below it is trustworthy until this is explained',
    );
  } else {
    add('chain', 'ok', `${records.length} record(s) verify, head ${short(records[records.length - 1].hash)}`);
  }

  // 2. Current or not — the headline question, with `behind` kept distinct from `stalled`.
  if (chainProblem) {
    add('freshness', 'note', 'skipped — the chain does not verify, so "current" would be meaningless');
  } else if (f.state === 'empty') {
    add('freshness', 'fail', f.headline, 'npm run paper');
  } else if (!verified) {
    add(
      'freshness',
      'warn',
      `${f.headline} — not verified against the feed (${dataError ?? 'no calendar loaded'})`,
      'restore the price feed, then re-run the checkup',
    );
  } else if (f.state === 'stalled') {
    add('freshness', 'fail', f.headline, 'npm run paper  (then read the tick log)');
  } else if (f.state === 'behind') {
    add('freshness', 'note', f.headline, null);
  } else {
    add('freshness', FRESHNESS_LEVEL[f.state], f.headline);
  }

  // 3–4. The job, and the launcher it calls. A registered task pointing at a deleted launcher is
  // the worst kind of failure: the scheduler believes it is working, so nothing ever complains.
  if (!schedule || schedule.installed == null) {
    add('schedule', 'warn', 'cannot tell whether the daily job is registered from this machine', 'npm run schedule');
  } else if (schedule.installed) {
    const when = schedule.nextRun ? `, next ${schedule.nextRun.slice(0, 16).replace('T', ' ')}Z` : '';
    add('schedule', 'ok', `daily job registered${schedule.detail ? ` (${schedule.detail})` : ''}${when}`);
  } else {
    add(
      'schedule',
      'warn',
      'no daily job is registered — the log only moves when someone runs it by hand',
      'npm run schedule -- install',
    );
  }

  if (schedule?.installed === true && launcher) {
    if (launcher.exists) {
      add('launcher', 'ok', 'the job\'s launcher exists');
    } else {
      add(
        'launcher',
        'fail',
        `the job calls ${launcher.file}, which does not exist — every scheduled run will fail without being noticed`,
        'npm run schedule -- install',
      );
    }
  }

  // 5. Have runs been succeeding? The log can be current and the machine still be failing daily.
  if (!heartbeat) {
    add('runs', 'warn', 'no run has been recorded yet — nothing has executed the tick', 'npm run paper --tick');
  } else if (heartbeat.consecutiveFailures) {
    add(
      'runs',
      'warn',
      `${heartbeat.consecutiveFailures} run(s) failed in a row — last error: ${heartbeat.lastError}`,
      `read ${paths.tickLog ?? 'logs/paper-tick.log'}`,
    );
  } else if (!heartbeat.lastSuccessAt) {
    add('runs', 'warn', 'no successful run has ever been recorded', 'npm run paper --tick');
  } else {
    const h = hoursSince(heartbeat.lastSuccessAt, now);
    if (h != null && h > RUN_STALE_HOURS) {
      add(
        'runs',
        'warn',
        `the last successful run was ${Math.round(h / 24)} day(s) ago — the schedule may not be firing`,
        'npm run schedule  (check the task is still registered)',
      );
    } else {
      const ago = h == null ? 'at an unknown time' : h < 1 ? `${Math.round(h * 60)}m ago` : `${Math.round(h)}h ago`;
      add('runs', 'ok', `last successful run ${ago} (${heartbeat.lastOutcome})`);
    }
  }

  // 6. The frozen policy. If this drifts, `paper` will refuse to extend the log — better to know
  // that from a checkup than from a failed tick at 18:00.
  if (!brain || !cfg) {
    add('policy', 'note', 'skipped — no brain loaded');
  } else if (!stats?.genesis) {
    add('policy', 'note', 'no genesis yet, so there is no frozen policy to compare against');
  } else {
    const live = policyHashes({ params: brain.params, cfg });
    const g = stats.genesis;
    const drift = [];
    if (g.paramsHash !== live.paramsHash) drift.push('parameters');
    if (g.configHash !== live.configHash) drift.push('account config');
    if (drift.length) {
      add(
        'policy',
        'fail',
        `the brain no longer matches the log's frozen policy (${drift.join(' and ')} changed) — the log refuses to extend`,
        'npm run paper -- --new  (or restore the brain that wrote this log)',
      );
    } else {
      add('policy', 'ok', `frozen policy matches the brain (params ${live.paramsHash}, config ${live.configHash})`);
    }
  }

  // 7. Same bot as yesterday? A rule change mid-log weakens the evidence beyond that date.
  const engineHash = engineFingerprint();
  if (!heartbeat?.engineHash) {
    add('engine', 'note', 'no previous run to compare the engine against');
  } else if (heartbeat.engineHash !== engineHash) {
    add(
      'engine',
      'warn',
      `the engine changed since the last run (${heartbeat.engineHash} → ${engineHash}); records either side came from different rules`,
      'if unintended, restore the code; if intended, start a new log with `npm run paper -- --new`',
    );
  } else {
    add('engine', 'ok', `engine unchanged since the last run (${engineHash})`);
  }

  // 8. A locked log. Fresh is fine (a tick is running); stale means a run died holding it.
  if (!lock) {
    add('lock', 'ok', 'no run is in progress');
  } else if (lock.ageMs < LOCK_STALE_MS) {
    add('lock', 'note', `a run is in progress (lock ${Math.round(lock.ageMs / 1000)}s old) — it clears itself`);
  } else {
    add(
      'lock',
      'warn',
      `a lock file has been there for ${Math.round(lock.ageMs / 60_000)}m — left by a run that died; the next tick clears it`,
      `delete ${lock.file}`,
    );
  }

  // 9. The feed. A quiet feed looks exactly like a healthy log that has nothing new to say.
  if (dataError) {
    add('feed', 'warn', `the price feed could not be reached (${dataError})`, 'check the connection, then re-run');
  } else if (staleTickers.length) {
    add(
      'feed',
      'warn',
      `${staleTickers.length} name(s) came from an old cache (${staleTickers.slice(0, 6).join(', ')}${
        staleTickers.length > 6 ? ', …' : ''
      }) — prices may lag the close`,
      're-run when the feed is back; skipped days are filled as catch-up sessions',
    );
  } else if (f.feedStale) {
    add(
      'feed',
      'warn',
      `the frontier has not moved since ${f.frontier} (${f.frontierAgeDays} days) — the feed looks stuck`,
      'check the Yahoo endpoint; the log cannot advance without new bars',
    );
  } else {
    add('feed', 'ok', `feed at ${f.frontier ?? '—'}`);
  }

  // 10. How much of the log is actually pre-registered? Catch-up still records decisions, but it
  // cannot prove they were made before the outcome existed — so it dilutes the evidence.
  if (!stats || stats.empty) {
    add('coverage', 'note', 'no sessions logged yet — the count starts at the next close');
  } else {
    const recent = sessions.slice(-RECENT_SESSIONS);
    const recentCatchUp = recent.filter((s) => !s.forward).length;
    const tally = `${stats.sessions} session(s): ${stats.forward} forward, ${stats.catchUp} catch-up`;
    if (recentCatchUp) {
      add(
        'coverage',
        'warn',
        `${tally} — ${recentCatchUp} of the last ${recent.length} were written after the fact, so they are not pre-registered evidence`,
        'keep the nightly run current; missed days cannot be made pre-registered after the fact',
      );
    } else {
      add('coverage', 'note', `${tally} — forward is the number that counts`);
    }
  }

  const counts = { ok: 0, note: 0, warn: 0, fail: 0 };
  for (const c of checks) counts[c.level]++;
  const worst = checks.reduce((m, c) => Math.max(m, LEVELS[c.level]), 0);

  // One action per distinct fix, in the order the checks appear, so the list reads as a to-do.
  const actions = [];
  for (const c of checks) {
    if (LEVELS[c.level] < LEVELS.warn || !c.action) continue;
    if (actions.some((a) => a.action === c.action)) continue;
    actions.push({ id: c.id, level: c.level, action: c.action });
  }

  const ok = counts.warn === 0 && counts.fail === 0;
  return {
    at: now.toISOString(),
    verdict: ok ? 'healthy' : 'needs attention',
    ok,
    counts,
    worst: Object.keys(LEVELS).find((k) => LEVELS[k] === worst),
    checks,
    actions,
    freshness: {
      state: f.state,
      headline: f.headline,
      lastLogged: f.lastLogged,
      frontier: f.frontier,
      behind: f.behind,
    },
    account:
      stats && !stats.empty
        ? {
            sessions: stats.sessions,
            forward: stats.forward,
            catchUp: stats.catchUp,
            equity: stats.equity,
            returnPct: stats.returnPct,
          }
        : null,
  };
}

const badge = { ok: 'ok', note: 'note', warn: 'WARN', fail: 'FAIL' };

/** Human output. Deliberately short: the checks are a list, not an essay. */
export function renderCheckup(r) {
  const stamp = `${r.at.slice(0, 10)} ${r.at.slice(11, 16)}Z`;
  const tally = `(${r.counts.fail} fail, ${r.counts.warn} warn, ${r.counts.note} note)`;
  const lines = [
    `Bot 2 checkup — ${stamp}`,
    `Verdict: ${r.verdict.toUpperCase()}${r.ok ? '' : ` ${tally}`}`,
    '',
  ];
  for (const c of r.checks) {
    lines.push(`  ${badge[c.level].padEnd(4)} ${c.id.padEnd(10)} ${c.message}`);
  }
  if (r.actions.length) {
    lines.push('', 'Needs attention:');
    for (const a of r.actions) lines.push(`  → ${a.action}`);
  } else {
    lines.push('', 'Nothing to do.');
  }
  return lines.join('\n');
}

/** The same report as a file next to the other Bot 2 reports. */
export function renderCheckupMarkdown(r) {
  const stamp = `${r.at.slice(0, 10)} ${r.at.slice(11, 16)}Z`;
  const lines = [
    '# Bot 2 — checkup',
    '',
    `Run ${stamp}  ·  verdict **${r.verdict.toUpperCase()}**  ·  ` +
      `${r.counts.fail} fail, ${r.counts.warn} warn, ${r.counts.note} note`,
    '',
    '| | Check | Detail |',
    '| --- | --- | --- |',
    ...r.checks.map((c) => `| ${badge[c.level]} | \`${c.id}\` | ${c.message.replace(/\|/g, '\\|')} |`),
    '',
    '## Needs attention',
    '',
  ];
  lines.push(...(r.actions.length ? r.actions.map((a) => `- \`${a.action}\``) : ['- Nothing — the log is current.']));
  if (r.account) {
    lines.push(
      '',
      '## Account',
      '',
      `${r.account.sessions} session(s), ${r.account.forward} forward, ${r.account.catchUp} catch-up · ` +
        `equity $${r.account.equity.toFixed(2)} (${r.account.returnPct >= 0 ? '+' : ''}${r.account.returnPct.toFixed(2)}%)`,
    );
  }
  lines.push(
    '',
    'A checkup reads and never writes: it appends nothing, records no heartbeat and repairs nothing, so',
    'the failure it reports is still there to see. `npm run checkup -- --json` prints the same report',
    'as one JSON object for an agent, and exits 1 when anything needs attention.',
    '',
  );
  return lines.join('\n');
}
