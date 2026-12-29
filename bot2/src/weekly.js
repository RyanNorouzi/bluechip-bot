/**
 * Bot 2 — the weekly message that arrives whether or not anything is wrong.
 *
 * Everything else in this project's notification path is conditional. The checkup alerts only when
 * a check is warn or fail, and the notifier deliberately goes quiet about a problem it has already
 * described. That is right for an alert, and it leaves a gap: a bot whose channel, scheduler and
 * log all rotted in the same week produces exactly the same silence as one that is trading
 * perfectly. Silence is only reassuring if something is guaranteed to break it.
 *
 * So this is the unconditioned message. Once every `intervalDays` it posts the forward log's
 * performance — week change, cumulative forward return, drawdown, trades, exposure, freshness — to
 * the same remote channels, healthy or not, with a small equity curve attached. It never raises a
 * desktop toast: a weekly heartbeat opening a window on your desktop is a nuisance, and the point
 * of it is to reach a phone.
 *
 * Three decisions worth knowing:
 *
 *   1. **It rides on the nightly run, not a second schedule.** `checkup --notify` is already in the
 *      scheduled launcher, so the due check happens there and there is nothing new to install.
 *   2. **The clock only advances on delivery.** `lastSentAt` moves when a channel actually accepted
 *      the message, so a failed week is retried the next night instead of being skipped for seven
 *      days — a digest that believes it was sent is the failure this exists to catch.
 *   3. **A week with no session in it still counts.** The message is about the record being kept,
 *      so an empty or stalled log produces a message that says so, not silence.
 *   4. **The picture is drawn, not screenshotted.** `curve.js` writes the PNG from the same
 *      records as the numbers, so the two cannot disagree, and each channel reports whether it
 *      carried the file or only the text.
 *   5. **A return needs a yardstick.** The chart carries the index over the same sessions as a thin
 *      grey line — the same starting money in SPY — and the text states the gap in percentage
 *      points. It is read from the bot's own price cache, never fetched: the digest is unattended,
 *      so an unreachable endpoint must turn a second line missing, not a message missing.
 *   6. **One week is not a trend.** The same line carries the cumulative gap over the whole log and
 *      how many weekly closes that is, plus `behind N weeks running` when the run is long enough to
 *      be a finding — the report's own `trackGap`, so a phone and a report cannot disagree about
 *      how long it has been going on.
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadBenchmark, trackGap } from './benchmark.js';
import { deliverAll } from './channels.js';
import { renderEquityCurve } from './curve.js';
import { combineDelivery } from './notify.js';
import { paperStats } from './paper.js';

export const DIGEST_VERSION = 1;

/** Seven days, in the same units as the rest of the project's freshness maths. */
export const DEFAULT_INTERVAL_DAYS = 7;
const MAX_INTERVAL_DAYS = 90;

/** Bounded like the alert text: a weekly note is read on a lock screen, not scrolled. */
const MAX_TEXT = 1200;

const LEVEL_RANK = { fail: 3, warn: 2, note: 1, ok: 0 };

const singleLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

const clampText = (s, n) => {
  const t = String(s ?? '');
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

const pct = (n) => `${n >= 0 ? '+' : ''}${Number(n).toFixed(2)}%`;

const money = (n) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const signRound = (n, d = 2) => `${n >= 0 ? '+' : ''}${Number(n).toFixed(d)}`;

/**
 * `BOT2_WEEKLY=0` turns the digest off; `BOT2_WEEKLY_DAYS=N` changes the cadence. A value that
 * cannot be read falls back to the default rather than disabling the only unconditional message —
 * the failure mode of a typo should be "still told", not "silently never told".
 */
export function readWeeklySettings(env = process.env) {
  const raw = String(env.BOT2_WEEKLY_DAYS ?? '').trim();
  const parsed = Number.parseInt(raw, 10);
  const intervalDays =
    Number.isFinite(parsed) && parsed >= 1
      ? Math.min(parsed, MAX_INTERVAL_DAYS)
      : DEFAULT_INTERVAL_DAYS;
  return { enabled: String(env.BOT2_WEEKLY ?? '').trim() !== '0', intervalDays };
}

/** The digest's own state file: what was sent, when, and whether it arrived. */
export function readDigestState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s === 'object' && s.version === DIGEST_VERSION ? s : null;
  } catch {
    return null;
  }
}

export function writeDigestState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

/**
 * Is a digest owed tonight?
 *
 * Never having sent one counts as due: the first run after this ships sends a baseline, which is
 * also the cheapest way to find out the channel works on a quiet week. A corrupt or future-dated
 * timestamp is also treated as due — better one extra message than a digest that quietly stops.
 */
export function digestDue({ state = null, now = new Date(), intervalDays = DEFAULT_INTERVAL_DAYS } = {}) {
  const last = state?.lastSentAt ? Date.parse(state.lastSentAt) : NaN;
  const intervalHours = intervalDays * 24;
  if (!Number.isFinite(last)) {
    return { due: true, reason: 'never-sent', hoursSince: null, nextDueAt: null };
  }
  const hoursSince = (now.getTime() - last) / 3_600_000;
  const next = new Date(last + intervalHours * 3_600_000);
  if (!Number.isFinite(hoursSince) || hoursSince < 0 || hoursSince >= intervalHours) {
    return {
      due: true,
      reason: hoursSince < 0 ? 'clock-moved-back' : 'interval-elapsed',
      hoursSince: Number.isFinite(hoursSince) ? Math.max(0, hoursSince) : null,
      nextDueAt: next.toISOString(),
    };
  }
  return { due: false, reason: 'not-due', hoursSince, nextDueAt: next.toISOString() };
}

/**
 * The equity the week is measured from: the last session at or before `now - intervalDays`.
 *
 * Using the log's own equity rather than a stored snapshot keeps this honest — the number is
 * derived from the same hash-chained records the rest of the report reads, so it cannot drift.
 */
function weekBase(sessions, base, now, intervalDays) {
  const cutoff = new Date(now.getTime() - intervalDays * 86_400_000).toISOString().slice(0, 10);
  for (let i = sessions.length - 1; i >= 0; i--) {
    if (sessions[i].date <= cutoff) {
      // `index` is into the chart's point list, where point 0 is the starting equity.
      return { equity: sessions[i].equity, date: sessions[i].date, span: 'week', index: i + 1 };
    }
  }
  return { equity: base, date: null, span: 'start', index: 0 };
}

/**
 * The picture that goes with the message.
 *
 * One point per recorded session, prefixed with the starting equity so the reference line has
 * somewhere to sit, and marked where the reported week begins. The benchmark, when it could be
 * read, is the same money in the index over the same sessions. It is built from the same records
 * as the text, so the shape and the numbers cannot disagree.
 */
function buildChart({ sessions, base, weekFrom, lastDate, bench = null }) {
  const curve = renderEquityCurve({
    points: [base, ...sessions.map((s) => s.equity)],
    bench: bench?.ok ? bench.points : null,
    base,
    weekFrom,
  });
  if (!curve) return null;
  return {
    filename: `bot2-equity-${lastDate ?? 'log'}.png`,
    contentType: 'image/png',
    width: curve.width,
    height: curve.height,
    points: curve.points,
    bytes: curve.png,
    /** Metadata only — what the grey line is, and why it is absent when it is. */
    benchmark: curve.bench
      ? { ticker: bench.ticker, points: curve.bench.points, returnPct: bench.returnPct }
      : bench
        ? { ticker: bench.ticker, unavailable: bench.reason }
        : null,
  };
}

/**
 * The digest without its pixels. `--json` and the state file both serialize this object, and a
 * Buffer would turn one line of JSON into a hundred thousand numbers.
 */
export function digestSummary(message) {
  if (!message?.chart) return message;
  const { bytes, ...rest } = message.chart;
  return { ...message, chart: { ...rest, size: bytes.length } };
}

/** Worst finding first, stable within a severity — the same ordering the alert uses. */
function worstFindings(report, limit = 2) {
  return (report?.checks ?? [])
    .filter((c) => c.level === 'warn' || c.level === 'fail')
    .map((c, i) => ({ ...c, i }))
    .sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level] || a.i - b.i)
    .slice(0, limit);
}

/**
 * The message itself, as data — so a test can assert on a week of trading without a workspace.
 */
export function renderWeeklyDigest({
  stats,
  records = [],
  report = null,
  now = new Date(),
  intervalDays = DEFAULT_INTERVAL_DAYS,
  /** Where to find the bot's own price cache. `null` means the digest goes out without a yardstick. */
  cacheDir = null,
  benchmarkTicker = 'SPY',
}) {
  const at = now.toISOString();
  const stamp = `${at.slice(0, 10)} ${at.slice(11, 16)}Z`;
  const findings = worstFindings(report);
  const footer = '\n\nreports/bot2-forward.md · npm run paper';
  // One finding gets its detail; several get a count, because a weekly note cannot carry them all
  // and the point of the line is "read the report", not the report itself.
  const verdictLine =
    findings.length === 0
      ? 'Every check healthy — nothing needs doing.'
      : findings.length === 1
        ? `Attention: ${findings[0].id} ${findings[0].level} — ${singleLine(findings[0].message)}`
        : `Attention: ${findings.length} findings (${findings.map((f) => `${f.id} ${f.level}`).join(', ')}) — ${singleLine(findings[0].message)}`;

  if (!stats || stats.empty) {
    const lines = [
      `No sessions in the forward log yet — the record starts at the next close.`,
      `${stamp}`,
      '',
      verdictLine,
    ];
    return {
      title: 'Bot 2 weekly — no sessions yet',
      subject: `Bot 2 weekly — no sessions yet (${stamp})`,
      at,
      verdict: report?.verdict ?? null,
      problems: findings.map((f) => ({ id: f.id, level: f.level, message: f.message, action: f.action ?? null })),
      text: clampText(`${lines.join('\n')}${footer}`, MAX_TEXT),
      // Nothing has been recorded, so there is nothing to draw — an empty frame would look like a
      // flat week rather than a first one.
      chart: null,
    };
  }

  const sessions = records.filter((r) => r.type === 'session');
  const base = weekBase(sessions, stats.base, now, intervalDays);
  // Read, never fetched. Offline it degrades to a chart without a second line, not to silence.
  const bench = loadBenchmark({ sessions, base: stats.base, ticker: benchmarkTicker, cacheDir });
  const changePct = base.equity > 0 ? (stats.equity / base.equity - 1) * 100 : 0;
  const spanLabel = base.span === 'week' ? `this ${intervalDays}d` : 'since start';

  const lines = [
    `Forward log, week to ${stats.lastDate}`,
    `${money(stats.equity)} · ${pct(changePct)} ${spanLabel} · ${pct(stats.forwardReturnPct)} forward`,
    `${stats.sessions} session(s), ${stats.forward} forward / ${stats.catchUp} catch-up · max DD ${stats.maxDrawdownPct.toFixed(2)}%`,
  ];
  if (stats.trades) {
    lines.push(
      `${stats.trades} closed · ${stats.winRatePct.toFixed(0)}% win · ${signRound(stats.expectancyR)}R · ${money(stats.realizedPnl)}`,
    );
  }
  lines.push(
    `${stats.exposurePct.toFixed(0)}% invested · regime ${String(stats.regime ?? '—').toUpperCase()}`,
  );
  if (bench.ok) {
    // Same span as the line above it, so the two percentages are answering the same question.
    const benchLast = bench.points[bench.points.length - 1];
    const benchPct = (benchLast / bench.points[base.index] - 1) * 100;
    const gapPp = changePct - benchPct;
    let line = `vs ${bench.ticker} ${pct(benchPct)} ${spanLabel} · gap ${signRound(gapPp)} pp`;
    // One week says what happened; the cumulative gap says whether it is a pattern. Same
    // subtraction, different anchor — never two definitions of the same word.
    const cumulative = trackGap({ sessions, base: stats.base, bench });
    if (cumulative.ok) {
      const weeks = cumulative.weeks;
      line += ` · cumulative ${signRound(cumulative.gapPp)} pp over ${weeks} week${weeks === 1 ? '' : 's'}`;
      // Only when the run is long enough to be a finding, so the line stays one line.
      if (cumulative.flagged) line += ` · behind ${cumulative.streak.weeks} weeks running`;
    }
    lines.push(line);
  }
  if (report?.freshness) {
    const f = report.freshness;
    lines.push(
      f.state === 'current' && f.lastLogged
        ? `Log current through ${f.lastLogged}`
        : `Log ${String(f.state).toUpperCase()} — ${singleLine(f.headline)}`,
    );
  }
  lines.push('', verdictLine);

  return {
    title: clampText(`Bot 2 weekly — ${pct(changePct)}`, 60),
    subject: `Bot 2 weekly — ${pct(changePct)} ${spanLabel}, ${stats.forward} forward session(s) (${stamp})`,
    at,
    verdict: report?.verdict ?? null,
    problems: findings.map((f) => ({ id: f.id, level: f.level, message: f.message, action: f.action ?? null })),
    text: clampText(`${lines.join('\n')}${footer}`, MAX_TEXT),
    chart: buildChart({
      sessions,
      base: stats.base,
      weekFrom: base.index,
      lastDate: stats.lastDate,
      bench,
    }),
  };
}

/**
 * Next state. `lastSentAt` only moves on a delivered message, so a failed week is owed again
 * tomorrow; the attempt and its error are recorded either way, so a channel that has been failing
 * for a month is visible in a file rather than inferred from silence.
 */
export function nextDigestState({ previous = null, now = new Date(), delivery, message }) {
  const at = now.toISOString();
  const sent = Boolean(delivery?.ok);
  return {
    version: DIGEST_VERSION,
    lastSentAt: sent ? at : (previous?.lastSentAt ?? null),
    lastAttemptAt: at,
    lastOutcome: sent ? 'sent' : 'failed',
    lastError: sent ? null : (delivery?.error ?? 'unknown error'),
    lastTitle: message?.title ?? null,
    /**
     * Sizes and dimensions only: the pixels live in reports/, not in a JSON state file. Carried
     * forward on a failure, because it describes the last digest that actually arrived.
     */
    lastChart:
      sent && message?.chart
        ? { width: message.chart.width, height: message.chart.height, size: message.chart.bytes.length }
        : (previous?.lastChart ?? null),
    sentCount: (previous?.sentCount ?? 0) + (sent ? 1 : 0),
    failedAttempts: sent ? 0 : (previous?.failedAttempts ?? 0) + 1,
    // Labels and statuses only: the URL is the credential and never reaches this file.
    lastChannels: (delivery?.channels ?? []).map((c) => ({
      label: c.label,
      ok: c.ok,
      status: c.status ?? null,
      image: c.image ?? null,
      imageNote: c.imageNote ?? null,
      error: c.error ?? null,
    })),
  };
}

/**
 * The whole job: is one owed, render it, send it, remember the result.
 *
 * With no channel configured this does nothing and writes nothing — a desktop-only setup must not
 * accumulate a digest "debt" that fires the moment a webhook is added. With `dryRun` it reports
 * what would be sent and touches neither the network nor the state file.
 */
export async function sendWeeklyDigest({
  records = [],
  cfg = null,
  report = null,
  stateFile,
  imagePath = null,
  channels = [],
  settings = readWeeklySettings(process.env),
  /** The bot's price cache, for the benchmark line. Omitted by callers that have no cache. */
  cacheDir = null,
  now = new Date(),
  dryRun = false,
  deliver = deliverAll,
} = {}) {
  const previous = stateFile ? readDigestState(stateFile) : null;
  const due = digestDue({ state: previous, now, intervalDays: settings.intervalDays });

  if (!settings.enabled) return { status: 'disabled', due: false, nextDueAt: due.nextDueAt, digest: null };
  if (!due.due) return { status: 'not-due', due: false, nextDueAt: due.nextDueAt, digest: null };
  if (!channels.length) return { status: 'no-channel', due: true, nextDueAt: null, digest: null };

  const stats = cfg ? paperStats(records, cfg) : { empty: true, sessions: 0 };
  const message = renderWeeklyDigest({
    stats,
    records,
    report,
    now,
    intervalDays: settings.intervalDays,
    cacheDir,
    benchmarkTicker: cfg?.benchmark ?? 'SPY',
  });
  // The transports take an `image`; the digest keeps its own `chart` because it also owns the file
  // name and the point count, which no channel cares about.
  const outgoing = message.chart ? { ...message, image: message.chart } : message;

  if (dryRun) {
    return {
      status: 'dry-run',
      due: true,
      nextDueAt: null,
      digest: digestSummary(message),
      delivery: combineDelivery({
        remote: channels.map((c) => ({ ok: true, method: c.label, provider: c.provider ?? null, status: null })),
      }),
    };
  }

  let results = [];
  try {
    results = await deliver({ channels, message: outgoing });
  } catch (err) {
    results = channels.map((c) => ({
      ok: false,
      method: c.label,
      provider: c.provider ?? null,
      status: null,
      error: err?.message ?? String(err),
    }));
  }
  const delivery = combineDelivery({ remote: results });
  const state = nextDigestState({ previous, now, delivery, message });
  if (stateFile) writeDigestState(stateFile, state);
  // Keep the picture that actually went out: the curve is the one artifact worth opening by hand
  // when a week looks wrong, and it is gone from the log once the next one is drawn.
  if (imagePath && delivery.ok && message.chart) {
    fs.mkdirSync(path.dirname(imagePath), { recursive: true });
    fs.writeFileSync(imagePath, message.chart.bytes);
  }
  return {
    status: delivery.ok ? 'sent' : 'failed',
    due: true,
    nextDueAt: state.lastSentAt
      ? new Date(Date.parse(state.lastSentAt) + settings.intervalDays * 86_400_000).toISOString()
      : null,
    digest: digestSummary(message),
    delivery,
    state,
  };
}

const when = (iso) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z` : null);

/**
 * Where the picture ended up.
 *
 * Said per send rather than assumed from the fact that one was drawn: a channel that accepts the
 * text and drops the file looks exactly like a success from the outside, and that is worth one
 * line in the terminal every week.
 */
function chartLine(result) {
  const chart = result.digest?.chart;
  if (!chart) return null;
  const size = `${chart.width}×${chart.height} PNG, ${Math.max(1, Math.round(chart.size / 1024))} kB`;
  const channels = result.delivery?.channels ?? [];
  const attached = channels.filter((c) => c.image === 'attached');
  const refused = channels.filter((c) => c.image === 'unsupported');
  if (attached.length) {
    return `  chart     ${size} · attached to ${attached.map((c) => c.label).join(', ')}${
      refused.length ? ` · text only on ${refused.length}` : ''
    }`;
  }
  if (refused.length) {
    return `  chart     ${size} · NOT attached: ${clampText(refused[0].imageNote ?? 'unsupported', 96)}`;
  }
  return `  chart     ${size}`;
}

/**
 * The second line of the chart, said out loud: which index it was, or why there isn't one.
 * A missing benchmark is not a failure of the digest, so it is a note on the chart line rather
 * than a finding — but it should never look like the bot simply had a benchmark-free week.
 */
function benchmarkLine(result) {
  const mark = result.digest?.chart?.benchmark;
  if (!mark) return null;
  if (mark.returnPct !== undefined && mark.returnPct !== null) {
    return `  vs        ${mark.ticker} line from the local cache — ${mark.returnPct >= 0 ? '+' : ''}${mark.returnPct.toFixed(2)}% over the log`;
  }
  return `  vs        no ${mark.ticker} line — ${clampText(mark.unavailable ?? 'unavailable', 80)}`;
}

/**
 * One block for the terminal and the tick log. Sized like the alert's: the answer first, then the
 * channels that were tried, so a channel failing every week is visible without opening state.
 */
export function renderDigestOutcome(result) {
  if (!result) return '';
  const channelLines = [];
  for (const c of result.delivery?.channels ?? []) {
    const bits = [];
    if (c.status) bits.push(`HTTP ${c.status}`);
    if (c.image === 'attached') bits.push('curve attached');
    if (c.image === 'unsupported') bits.push('text only');
    channelLines.push(
      c.ok
        ? `  channel   ${c.label}  ok${bits.length ? ` (${bits.join(', ')})` : ''}`
        : `  channel   ${c.label}  FAILED — ${c.error ?? 'unknown error'}`,
    );
  }
  const chart = chartLine(result);
  const bench = benchmarkLine(result);
  const picture = [...(chart ? [chart] : []), ...(bench ? [bench] : [])];

  if (result.status === 'disabled') return 'Weekly digest: off (BOT2_WEEKLY=0)';
  if (result.status === 'no-channel') {
    return 'Weekly digest: owed, but no off-machine channel is configured — nothing sent';
  }
  if (result.status === 'not-due') {
    return `Weekly digest: not due until ${when(result.nextDueAt) ?? 'later'}`;
  }
  if (result.status === 'dry-run') {
    return [`Weekly digest: would send via ${result.delivery?.method ?? 'no channel'} — "${result.digest?.title}"`]
      .concat(channelLines)
      .concat(picture)
      .join('\n');
  }
  if (result.status === 'failed') {
    // Name the channel that was tried, not "no channel": every one failed, and which one matters.
    const tried = result.delivery?.method ?? result.delivery?.channels?.[0]?.label ?? 'no channel';
    return [
      `Weekly digest: FAILED (${tried}) — ${result.delivery?.error ?? 'unknown error'}`,
      ...channelLines,
    ].join('\n');
  }
  return [
    `Weekly digest: sent via ${result.delivery?.method ?? 'no channel'} — "${result.digest?.title}"`,
    ...channelLines,
    ...picture,
    `  next      ${when(result.nextDueAt) ?? 'in a week'}`,
  ].join('\n');
}
