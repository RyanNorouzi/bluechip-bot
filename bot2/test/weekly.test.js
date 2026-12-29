import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { paperStats } from '../src/paper.js';
import {
  DEFAULT_INTERVAL_DAYS,
  digestDue,
  nextDigestState,
  readDigestState,
  readWeeklySettings,
  renderDigestOutcome,
  renderWeeklyDigest,
  sendWeeklyDigest,
} from '../src/weekly.js';

/**
 * The digest exists for one reason: an alert-only channel is silent in the case where the bot is
 * broken. So the tests that matter are "it sends when healthy", "it sends on an empty log", and
 * "a failed send does not count as a week done".
 */

const cfg = { startingEquity: 575, benchmark: 'SPY', universe: ['AAA', 'BBB'], risk: {} };

const genesis = {
  type: 'genesis',
  version: 1,
  loggedAt: '2026-09-01T22:00:00.000Z',
  startDate: '2026-09-01',
  startingEquity: 575,
};

const session = (date, over = {}) => ({
  type: 'session',
  version: 1,
  date,
  forward: true,
  equity: 575,
  cash: 575,
  exposure: 0,
  positions: [],
  orders: [],
  fills: [],
  closed: [],
  regime: 'on',
  basket: [],
  ...over,
});

const at = (iso) => new Date(iso);

const healthy = {
  at: '2026-10-30T22:00:00.000Z',
  verdict: 'healthy',
  ok: true,
  counts: { ok: 10, note: 0, warn: 0, fail: 0 },
  checks: [{ id: 'chain', level: 'ok', message: '9 records verify' }],
  freshness: { state: 'current', headline: '0 sessions behind' },
};

const unhealthy = {
  ...healthy,
  verdict: 'needs attention',
  ok: false,
  counts: { ok: 8, note: 0, warn: 1, fail: 1 },
  checks: [
    { id: 'chain', level: 'ok', message: '9 records verify' },
    { id: 'freshness', level: 'fail', message: '2 sessions behind — 2026-10-30 is today', action: 'npm run paper' },
    { id: 'runs', level: 'warn', message: 'no successful run for 4 days', action: 'npm run paper -- --tick' },
  ],
  freshness: { state: 'stalled', headline: '2 sessions behind' },
};

const tmpState = () =>
  path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-weekly-')), 'weekly-digest.json');

/** A price cache the way `loadBars` leaves one, so the digest can be tested without the network. */
function tmpCache(closes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-weekly-data-'));
  const bars = Object.entries(closes).map(([date, close]) => ({ date, close }));
  fs.writeFileSync(path.join(dir, 'SPY.json'), JSON.stringify({ ticker: 'SPY', years: 6, fetchedAt: 1, bars }));
  return dir;
}

function recorder() {
  const calls = [];
  const deliver = async ({ channels, message }) => {
    calls.push({ channels, message });
    return channels.map((c) => ({ ok: true, method: c.label, provider: c.provider ?? null, status: 200 }));
  };
  return { calls, deliver };
}

const channels = [
  { kind: 'webhook', provider: 'ntfy', url: 'https://ntfy.sh/x', fingerprint: 'abc123', label: 'ntfy push #abc123' },
];

const records = [
  genesis,
  session('2026-10-20', { equity: 600 }),
  session('2026-10-29', { equity: 640 }),
  session('2026-10-30', { equity: 660, exposure: 300, positions: [{ ticker: 'AAA' }] }),
];

test('settings default to weekly on, and a typo does not silence it', () => {
  assert.deepEqual(readWeeklySettings({}), { enabled: true, intervalDays: DEFAULT_INTERVAL_DAYS });
  assert.equal(readWeeklySettings({ BOT2_WEEKLY: '0' }).enabled, false);
  assert.equal(readWeeklySettings({ BOT2_WEEKLY_DAYS: '3' }).intervalDays, 3);
  assert.equal(readWeeklySettings({ BOT2_WEEKLY_DAYS: '0' }).intervalDays, DEFAULT_INTERVAL_DAYS);
  assert.equal(readWeeklySettings({ BOT2_WEEKLY_DAYS: 'soon' }).intervalDays, DEFAULT_INTERVAL_DAYS);
  assert.equal(readWeeklySettings({ BOT2_WEEKLY_DAYS: '999' }).intervalDays, 90);
});

test('nothing sent yet counts as due, and the clock runs from the last delivery', () => {
  const first = digestDue({ state: null, now: at('2026-10-30T22:00:00Z') });
  assert.equal(first.due, true);
  assert.equal(first.reason, 'never-sent');

  const state = { lastSentAt: '2026-10-24T18:05:00.000Z' };
  const sixDays = digestDue({ state, now: at('2026-10-30T18:05:00Z') });
  assert.equal(sixDays.due, false);
  assert.equal(sixDays.nextDueAt, '2026-10-31T18:05:00.000Z');

  assert.equal(digestDue({ state, now: at('2026-10-31T18:05:00Z') }).due, true);
});

test('a corrupt or future-dated timestamp is owed rather than skipped', () => {
  assert.equal(digestDue({ state: { lastSentAt: 'yesterday-ish' }, now: at('2026-10-30T22:00:00Z') }).due, true);
  const future = digestDue({ state: { lastSentAt: '2026-11-20T00:00:00.000Z' }, now: at('2026-10-30T22:00:00Z') });
  assert.equal(future.due, true);
  assert.equal(future.reason, 'clock-moved-back');
});

test('a healthy week still produces a performance message', () => {
  const message = renderWeeklyDigest({ stats: popularStats(records, cfg), records, report: healthy, now: at('2026-10-31T18:00:00Z') });
  assert.match(message.title, /Bot 2 weekly — \+/);
  assert.match(message.text, /\$660\.00/);
  assert.match(message.text, /\+10\.00% this 7d/, 'the week is measured from the last session before the cutoff');
  assert.match(message.text, /3 session\(s\), 3 forward/);
  assert.match(message.text, /Every check healthy/);
  assert.ok(message.text.length <= 1200);
  assert.ok(message.title.length <= 60);
});

test('the digest states the gap to the index over the same span, not a bare return', () => {
  // SPY: 500 → 510 across the log, 575 → 586.50 for the same money (+2%). The week is measured
  // from the 20th, so the comparison uses the same starting point as the bot's +10%.
  const cacheDir = tmpCache({ '2026-10-20': 500, '2026-10-29': 505, '2026-10-30': 510 });
  const message = renderWeeklyDigest({
    stats: popularStats(records, cfg),
    records,
    report: healthy,
    now: at('2026-10-31T18:00:00Z'),
    cacheDir,
    benchmarkTicker: 'SPY',
  });

  assert.match(message.text, /\+10\.00% this 7d/);
  assert.match(message.text, /vs SPY \+2\.00% this 7d · gap \+8\.00 pp/);
  // The week is one anchor and the log is another: 660/575 against 510/500, over two weekly closes.
  assert.match(message.text, /cumulative \+12\.78 pp over 2 weeks/);
  assert.doesNotMatch(message.text, /behind \d+ weeks/, 'a log ahead of the index is not flagged');
  assert.equal(message.chart.benchmark.ticker, 'SPY');
  assert.ok(Math.abs(message.chart.benchmark.returnPct - 2) < 1e-9);
  assert.equal(message.chart.benchmark.points, 4);
  assert.ok(Buffer.isBuffer(message.chart.bytes));
});

test('no price cache means no second line, and the message still goes', () => {
  const message = renderWeeklyDigest({
    stats: popularStats(records, cfg),
    records,
    report: healthy,
    now: at('2026-10-31T18:00:00Z'),
  });

  assert.doesNotMatch(message.text, /vs SPY/, 'nothing claims a comparison that was not made');
  assert.ok(message.chart, 'the bot is still drawn');
  assert.match(message.chart.benchmark.unavailable, /no cache directory/);
  assert.equal(message.chart.benchmark.points, undefined, 'and no series leaks into the JSON');
});

test('a stale cache is refused rather than compared against the wrong week', () => {
  const cacheDir = tmpCache({ '2026-10-20': 500, '2026-10-29': 505 });
  const message = renderWeeklyDigest({
    stats: popularStats(records, cfg),
    records,
    report: healthy,
    now: at('2026-10-31T18:00:00Z'),
    cacheDir,
  });
  assert.doesNotMatch(message.text, /vs SPY/);
  assert.match(message.chart.benchmark.unavailable, /2026-10-30/);
});

test('the cumulative gap says how many weeks it covers, and flags a run behind', () => {
  // One session: a week is all the history there is, so the line says one week rather than nothing.
  const one = [genesis, session('2026-10-30')];
  const single = renderWeeklyDigest({
    stats: popularStats(one, cfg),
    records: one,
    report: healthy,
    now: at('2026-10-31T18:00:00Z'),
    cacheDir: tmpCache({ '2026-10-30': 500 }),
  });
  assert.match(single.text, /cumulative \+0\.00 pp over 1 week\b/);
  assert.doesNotMatch(single.text, /behind \d+ weeks/, 'one week cannot be a run');

  // Five weekly closes flat in a rising index: the digest carries the same flag the report does.
  const flat = ['2026-10-02', '2026-10-09', '2026-10-16', '2026-10-23', '2026-10-30'];
  const behind = [genesis, ...flat.map((d) => session(d, { equity: 570 }))];
  const message = renderWeeklyDigest({
    stats: popularStats(behind, cfg),
    records: behind,
    report: healthy,
    now: at('2026-10-31T18:00:00Z'),
    cacheDir: tmpCache({ '2026-10-02': 500, '2026-10-09': 510, '2026-10-16': 520, '2026-10-23': 530, '2026-10-30': 540 }),
  });
  assert.match(message.text, /vs SPY \+1\.89% this 7d · gap -1\.89 pp/);
  assert.match(message.text, /cumulative -8\.87 pp over 5 weeks · behind 5 weeks running/);
  assert.ok(message.text.length <= 1200, 'still one lock-screen message');
});

test('an empty log still gets a message, because silence is the thing being avoided', () => {
  const stats = popularStats([genesis], cfg);
  const message = renderWeeklyDigest({ stats, records: [genesis], report: unhealthy, now: at('2026-10-31T18:00:00Z') });
  assert.match(message.title, /no sessions yet/);
  assert.match(message.text, /No sessions in the forward log yet/);
  assert.match(message.text, /Attention: 2 findings \(freshness fail, runs warn\)/);
});

test('the digest names the first problem and carries its fix into the payload', () => {
  const message = renderWeeklyDigest({
    stats: popularStats(records, cfg),
    records,
    report: { ...healthy, checks: [{ id: 'freshness', level: 'fail', message: 'stalled for 4 days', action: 'npm run paper' }] },
    now: at('2026-10-31T18:00:00Z'),
  });
  assert.match(message.text, /Attention: freshness fail — stalled for 4 days/);
  assert.deepEqual(message.problems[0].action, 'npm run paper');
});

test('it sends on the first run even when everything is healthy', async () => {
  const file = tmpState();
  const { calls, deliver } = recorder();
  const res = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: file,
    channels,
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    deliver,
  });
  assert.equal(res.status, 'sent');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message.title, res.digest.title);

  const state = readDigestState(file);
  assert.equal(state.lastSentAt, '2026-10-31T18:00:00.000Z');
  assert.equal(state.sentCount, 1);
  assert.equal(state.lastOutcome, 'sent');
  assert.deepEqual(state.lastChannels.map((c) => c.label), ['ntfy push #abc123']);
});

test('a second run the same week sends nothing at all', async () => {
  const file = tmpState();
  const { calls, deliver } = recorder();
  const settings = { enabled: true, intervalDays: 7 };
  await sendWeeklyDigest({ records, cfg, report: healthy, stateFile: file, channels, settings, now: at('2026-10-31T18:00:00Z'), deliver });
  const second = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: file,
    channels,
    settings,
    now: at('2026-11-03T18:00:00Z'),
    deliver,
  });
  assert.equal(second.status, 'not-due');
  assert.equal(calls.length, 1);
  assert.equal(second.nextDueAt, '2026-11-07T18:00:00.000Z');
});

test('no channel configured means no send and no debt recorded', async () => {
  const file = tmpState();
  const { calls, deliver } = recorder();
  const res = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: file,
    channels: [],
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    deliver,
  });
  assert.equal(res.status, 'no-channel');
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(file), false, 'a desktop-only setup must not accumulate unread weeks');
});

test('a failed delivery does not count as the week done, and is retried the next night', async () => {
  const file = tmpState();
  const failing = async ({ channels: list }) =>
    list.map((c) => ({ ok: false, method: c.label, provider: c.provider, status: 500, error: 'HTTP 500: gone' }));

  const first = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: file,
    channels,
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    deliver: failing,
  });
  assert.equal(first.status, 'failed');
  assert.equal(readDigestState(file).lastSentAt, null);
  assert.equal(readDigestState(file).failedAttempts, 1);
  assert.match(readDigestState(file).lastError, /HTTP 500/);

  const { calls, deliver } = recorder();
  const retry = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: file,
    channels,
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-11-01T18:00:00Z'),
    deliver,
  });
  assert.equal(retry.status, 'sent');
  assert.equal(calls.length, 1);
  assert.equal(readDigestState(file).failedAttempts, 0);
  assert.equal(readDigestState(file).sentCount, 1);
});

test('a transport that throws is a failed send, not a crash', async () => {
  const res = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: tmpState(),
    channels,
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    deliver: async () => {
      throw new Error('socket hang up');
    },
  });
  assert.equal(res.status, 'failed');
  assert.match(res.delivery.error, /socket hang up/);
});

test('a dry run sends nothing and writes nothing', async () => {
  const file = tmpState();
  const { calls, deliver } = recorder();
  const res = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: file,
    channels,
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    deliver,
    dryRun: true,
  });
  assert.equal(res.status, 'dry-run');
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(file), false);
  assert.match(renderDigestOutcome(res), /would send via/);
});

test('the switch turns it off without touching the clock', async () => {
  const { calls, deliver } = recorder();
  const res = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: tmpState(),
    channels,
    settings: { enabled: false, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    deliver,
  });
  assert.equal(res.status, 'disabled');
  assert.equal(calls.length, 0);
  assert.match(renderDigestOutcome(res), /off \(BOT2_WEEKLY=0\)/);
});

test('state keeps labels only, never the credential', () => {
  const state = nextDigestState({
    previous: { version: 1, sentCount: 2, failedAttempts: 0, lastSentAt: '2026-10-20T18:00:00.000Z' },
    now: at('2026-10-31T18:00:00Z'),
    delivery: { ok: true, channels: [{ label: 'Slack webhook #4f2a1c', ok: true, status: 200, error: null }] },
    message: { title: 'Bot 2 weekly — +1.20%' },
  });
  assert.equal(state.sentCount, 3);
  assert.equal(state.lastSentAt, '2026-10-31T18:00:00.000Z');
  assert.equal(state.lastTitle, 'Bot 2 weekly — +1.20%');
  assert.doesNotMatch(JSON.stringify(state), /hooks\.slack\.com/);
});

test('the outcome line reports what happened and when the next one is due', () => {
  const sent = renderDigestOutcome({
    status: 'sent',
    digest: { title: 'Bot 2 weekly — +1.20%' },
    delivery: { ok: true, method: 'ntfy push #abc123', channels: [{ label: 'ntfy push #abc123', ok: true, status: 200 }] },
    nextDueAt: '2026-11-07T18:00:00.000Z',
  });
  assert.match(sent, /sent via ntfy push #abc123/);
  assert.match(sent, /2026-11-07 18:00Z/);
  assert.equal(renderDigestOutcome(null), '');
});

/** paperStats is the single source of the numbers; the digest must not re-derive them. */
const popularStats = (recs, config) => paperStats(recs, config);

/* ──────────────────────────── the picture ──────────────────────────── */

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-chart-'));

const render = () =>
  renderWeeklyDigest({
    stats: popularStats(records, cfg),
    records,
    report: healthy,
    now: at('2026-10-31T18:00:00Z'),
  });

test('the digest carries a curve drawn from the same records as the numbers', () => {
  const message = render();

  assert.ok(message.chart, 'a chart, not just text');
  assert.equal(message.chart.contentType, 'image/png');
  assert.equal(message.chart.filename, 'bot2-equity-2026-10-30.png');
  assert.equal(message.chart.bytes.subarray(1, 4).toString('ascii'), 'PNG');
  assert.equal(message.chart.points, 4, 'the starting equity plus three sessions');
  assert.deepEqual([message.chart.width, message.chart.height], [480, 160]);
  assert.ok(message.chart.bytes.length > 400, 'and enough ink to be a chart');
});

test('an empty log has nothing to draw, so it attaches nothing', () => {
  const message = renderWeeklyDigest({
    stats: popularStats([genesis], cfg),
    records: [genesis],
    report: healthy,
    now: at('2026-10-31T18:00:00Z'),
  });
  assert.equal(message.chart, null, 'an empty frame would read as a flat week');
});

test('the transport is handed the pixels, and the state file is not', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'weekly.json');
  const imagePath = path.join(dir, 'reports', 'weekly-curve.png');
  const { calls, deliver } = recorder();

  const res = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: file,
    imagePath,
    channels,
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    deliver,
  });

  assert.equal(res.status, 'sent');
  assert.ok(Buffer.isBuffer(calls[0].message.image.bytes), 'the channel gets a buffer to upload');
  assert.equal(calls[0].message.image.bytes.subarray(1, 4).toString('ascii'), 'PNG');

  const written = fs.readFileSync(imagePath);
  assert.deepEqual(written, calls[0].message.image.bytes, 'the kept file is what was sent');

  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(state.lastChart, { width: 480, height: 160, size: written.length });
  assert.equal(JSON.stringify(state).includes('"data"'), false, 'no pixel array in the state file');

  // `--json` serialises the digest, so it must not carry a Buffer.
  const serialised = JSON.stringify(res.digest);
  assert.ok(serialised.length < 4000, `the digest stays small, got ${serialised.length} bytes`);
  assert.equal(JSON.parse(serialised).chart.bytes, undefined);
});

test('a dry run and a failed send leave no picture behind', async () => {
  const dir = tmpDir();
  const dryPath = path.join(dir, 'dry.png');
  const dry = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: path.join(dir, 'dry.json'),
    imagePath: dryPath,
    channels,
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    dryRun: true,
  });
  assert.equal(dry.status, 'dry-run');
  assert.equal(fs.existsSync(dryPath), false);
  assert.equal(fs.existsSync(path.join(dir, 'dry.json')), false);
  assert.ok(dry.digest.chart.size > 0, 'but it does say what would have gone');

  const failPath = path.join(dir, 'fail.png');
  const failState = path.join(dir, 'fail.json');
  const failed = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: failState,
    imagePath: failPath,
    channels,
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    deliver: async ({ channels: cs }) =>
      cs.map((c) => ({ ok: false, method: c.label, provider: c.provider, status: 500, error: 'boom' })),
  });
  assert.equal(failed.status, 'failed');
  assert.equal(fs.existsSync(failPath), false, 'a chart nobody received is not a record');
  assert.equal(JSON.parse(fs.readFileSync(failState, 'utf8')).lastChart, null);
  assert.equal(JSON.parse(fs.readFileSync(failState, 'utf8')).lastSentAt, null);
});

test('the outcome says where the picture actually went', async () => {
  const attached = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: tmpState(),
    channels,
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    deliver: async ({ channels: cs }) =>
      cs.map((c) => ({ ok: true, method: c.label, provider: c.provider, status: 200, image: 'attached' })),
  });
  const okOut = renderDigestOutcome(attached);
  assert.match(okOut, /chart\s+480×160 PNG, \d+ kB · attached to ntfy push #abc123/);
  assert.match(okOut, /ok \(HTTP 200, curve attached\)/);

  const refused = await sendWeeklyDigest({
    records,
    cfg,
    report: healthy,
    stateFile: tmpState(),
    channels,
    settings: { enabled: true, intervalDays: 7 },
    now: at('2026-10-31T18:00:00Z'),
    deliver: async ({ channels: cs }) =>
      cs.map((c) => ({
        ok: true,
        method: c.label,
        provider: c.provider,
        status: 200,
        image: 'unsupported',
        imageNote: 'a Slack incoming webhook cannot upload files — that needs a bot token',
      })),
  });
  const refusedOut = renderDigestOutcome(refused);
  assert.match(refusedOut, /chart\s+480×160 PNG, \d+ kB · NOT attached: a Slack incoming webhook/);
  assert.match(refusedOut, /ok \(HTTP 200, text only\)/, 'the text did arrive, which is not the same thing');
});
