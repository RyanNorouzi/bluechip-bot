import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MAX_UPLOAD_BYTES,
  buildRequest,
  channelsFromSettings,
  deliverAll,
  deliverChannel,
  describeChannels,
  detectProvider,
  fingerprint,
  probeMessage,
  readChannelSettings,
  redact,
} from '../src/channels.js';
import { probeImage, renderEquityCurve } from '../src/curve.js';
import { alertOnCheckup, combineDelivery, renderRemoteMessage } from '../src/notify.js';

/**
 * An alert channel is only worth having if it works when nobody is watching, so these tests are
 * about the two ways it betrays you: reporting success for a message that never arrived, and
 * putting the webhook URL — which *is* the credential — into a log file.
 */

const SLACK = 'https://hooks.slack.com/services/T000/B000/verySecretToken';
const DISCORD = 'https://discord.com/api/webhooks/123/abcdef';
const TELEGRAM = 'https://api.telegram.org/bot123456789:AAH-secret-token/sendMessage?chat_id=42';

const env = (over = {}) => ({ ...over });

const check = (id, level, message = `${id} is ${level}`, action = null) => ({ id, level, message, action });

const report = (checks) => ({
  at: '2026-10-31T02:52:00.000Z',
  verdict: checks.some((c) => c.level === 'warn' || c.level === 'fail') ? 'needs attention' : 'healthy',
  ok: !checks.some((c) => c.level === 'warn' || c.level === 'fail'),
  counts: {},
  checks,
  actions: checks.filter((c) => c.action).map((c) => ({ id: c.id, level: c.level, action: c.action })),
  freshness: { state: 'stalled', headline: '2 session(s) behind' },
  account: { sessions: 1, equity: 575 },
});

const stalled = () =>
  report([
    check('chain', 'ok', '2 records verify'),
    check('freshness', 'fail', 'no session since 2026-10-27', 'npm run paper'),
    check('runs', 'warn', '2 run(s) failed in a row', 'read logs/paper-tick.log'),
  ]);

const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bot2-ch-')), 'alerts.json');

/** A fetch stub that records requests and answers with a canned response. */
const fetchStub = (response) => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return typeof response === 'function' ? response(url, options) : response;
  };
  return { calls, fetchImpl };
};

test('the provider is read from the host, so the config is only a URL', () => {
  assert.equal(detectProvider(SLACK), 'slack');
  assert.equal(detectProvider(DISCORD), 'discord');
  assert.equal(detectProvider(TELEGRAM), 'telegram');
  assert.equal(detectProvider('https://chat.googleapis.com/v1/spaces/x/messages?key=k'), 'googlechat');
  assert.equal(detectProvider('https://acme.webhook.office.com/webhookb2/123'), 'teams');
  assert.equal(detectProvider('https://ntfy.sh/my-topic'), 'ntfy');
  assert.equal(detectProvider('https://alerts.example.com/hook'), 'generic');
  assert.equal(detectProvider('ftp://example.com/x'), null, 'a scheme fetch cannot use is not a channel');
  assert.equal(detectProvider('not a url'), null);
  assert.equal(detectProvider(null), null);
});

test('an empty environment configures no channels and reports no problem', () => {
  const settings = readChannelSettings(env());
  assert.deepEqual(settings, { desktop: true, webhook: null, email: null, problems: [] });
  assert.deepEqual(channelsFromSettings(settings), []);
  assert.equal(describeChannels(settings), 'desktop toast');
});

test('a half-configured channel is reported, never silently ignored', () => {
  const partial = readChannelSettings(env({ BOT2_ALERT_EMAIL_TO: 'me@example.com' }));
  assert.equal(partial.email, null, 'an incomplete email channel must not be used');
  assert.equal(partial.problems.length, 1);
  assert.match(partial.problems[0], /BOT2_ALERT_EMAIL_FROM/);
  assert.match(partial.problems[0], /BOT2_ALERT_EMAIL_KEY/);

  const junk = readChannelSettings(env({ BOT2_ALERT_WEBHOOK: 'hooks.slack.com/services/x' }));
  assert.equal(junk.webhook, null);
  assert.match(junk.problems[0], /not an http\(s\) URL/);
});

test('a configured webhook and email each become one channel with a safe label', () => {
  const settings = readChannelSettings(
    env({
      BOT2_ALERT_WEBHOOK: SLACK,
      BOT2_ALERT_EMAIL_TO: 'me@example.com',
      BOT2_ALERT_EMAIL_FROM: 'bot@example.com',
      BOT2_ALERT_EMAIL_KEY: 're_secret_key',
    }),
  );
  const channels = channelsFromSettings(settings);
  assert.equal(channels.length, 2);
  assert.equal(channels[0].provider, 'slack');
  assert.match(channels[0].label, /^Slack webhook #[0-9a-f]{6}$/);
  assert.equal(channels[1].provider, 'email');
  assert.equal(channels[0].fingerprint, fingerprint(SLACK), 'the tag is derived from the URL');

  for (const c of channels) {
    assert.doesNotMatch(c.label, /verySecret|re_secret|https?:/, 'a label never carries the secret');
  }
  assert.match(describeChannels(settings, channels), /desktop toast \+ Slack webhook/);

  const noDesktop = readChannelSettings(env({ BOT2_ALERT_DESKTOP: '0' }));
  assert.equal(noDesktop.desktop, false);
});

test('every provider gets the payload it actually accepts', () => {
  const message = {
    title: 'Bot 2 needs attention',
    text: 'FAIL freshness — no session since 2026-10-27\n  fix: npm run paper',
    subject: 'Bot 2 needs attention — freshness',
    at: '2026-10-31T02:52:00.000Z',
    verdict: 'needs attention',
    problems: [{ id: 'freshness', level: 'fail', message: 'no session', action: 'npm run paper' }],
  };
  const req = (channel) => buildRequest(channel, message);

  const s = req({ kind: 'webhook', provider: 'slack', url: SLACK });
  assert.equal(s.method, 'POST');
  assert.equal(s.url, SLACK);
  assert.match(JSON.parse(s.body).text, /\*Bot 2 needs attention\*/);
  assert.match(JSON.parse(s.body).text, /npm run paper/, 'the fix travels with the finding');

  const d = req({ kind: 'webhook', provider: 'discord', url: DISCORD });
  assert.match(JSON.parse(d.body).content, /^\*\*Bot 2 needs attention\*\*/);

  const t = req({ kind: 'webhook', provider: 'telegram', url: TELEGRAM });
  const tBody = JSON.parse(t.body);
  assert.equal(tBody.chat_id, '42', 'the chat id comes from the query string');
  assert.equal(t.url, 'https://api.telegram.org/bot123456789:AAH-secret-token/sendMessage');
  assert.equal(tBody.disable_web_page_preview, true);

  assert.match(JSON.parse(req({ kind: 'webhook', provider: 'googlechat', url: 'https://chat.googleapis.com/v1/spaces/x/messages' }).body).text, /freshness/);

  const n = req({ kind: 'webhook', provider: 'ntfy', url: 'https://ntfy.sh/my-topic' });
  assert.equal(n.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(n.headers.title, 'Bot 2 needs attention');
  assert.match(n.body, /FAIL freshness/, 'ntfy takes the text as the body, not JSON');

  const g = JSON.parse(req({ kind: 'webhook', provider: 'generic', url: 'https://alerts.example.com/hook' }).body);
  assert.equal(g.source, 'bot2');
  assert.equal(g.verdict, 'needs attention');
  assert.deepEqual(g.problems, message.problems);

  const e = req({
    kind: 'email',
    provider: 'email',
    endpoint: 'https://api.resend.com/emails',
    from: 'bot@example.com',
    to: 'me@example.com',
    key: 're_secret_key',
  });
  assert.equal(e.url, 'https://api.resend.com/emails');
  assert.equal(e.headers.authorization, 'Bearer re_secret_key');
  const eBody = JSON.parse(e.body);
  assert.deepEqual(eBody.to, ['me@example.com']);
  assert.equal(eBody.from, 'bot@example.com');
  assert.match(eBody.text, /npm run paper/);
});

test('a telegram URL without a chat id fails with an instruction, not a mystery', async () => {
  const channel = { kind: 'webhook', provider: 'telegram', url: 'https://api.telegram.org/bot123:abc/sendMessage', label: 'Telegram #abc123' };
  const built = buildRequest(channel, { title: 'T', text: 'B' });
  assert.equal(built.ok, false);
  assert.match(built.error, /chat_id/);

  const { fetchImpl, calls } = fetchStub({ ok: true, status: 200 });
  const res = await deliverChannel({ channel, message: { title: 'T', text: 'B' }, fetchImpl });
  assert.equal(res.ok, false);
  assert.equal(calls.length, 0, 'nothing is posted when the request cannot be built');
});

test('only a 2xx counts as delivered, and the error never contains the URL', async () => {
  const channel = { kind: 'webhook', provider: 'slack', url: SLACK, label: 'Slack webhook #abc123' };

  const ok = fetchStub({ ok: true, status: 200 });
  const sent = await deliverChannel({ channel, message: { title: 'T', text: 'B' }, fetchImpl: ok.fetchImpl });
  assert.equal(sent.ok, true);
  assert.equal(sent.status, 200);
  assert.equal(ok.calls.length, 1);

  const gone = fetchStub({ ok: false, status: 404, text: async () => 'no_service' });
  const failed = await deliverChannel({ channel, message: { title: 'T', text: 'B' }, fetchImpl: gone.fetchImpl });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 404);
  assert.match(failed.error, /HTTP 404/);
  assert.doesNotMatch(failed.error, /hooks\.slack\.com|verySecretToken/);

  // The nastiest case: the runtime repeats the request URL in the failure message.
  const leaky = fetchStub(async () => {
    throw new Error(`connect ECONNREFUSED while posting to ${SLACK}`);
  });
  const leaked = await deliverChannel({ channel, message: { title: 'T', text: 'B' }, fetchImpl: leaky.fetchImpl });
  assert.equal(leaked.ok, false);
  assert.match(leaked.error, /\[webhook\]/);
  assert.doesNotMatch(leaked.error, /verySecretToken/);
});

test('a telegram token is redacted even though it is half a URL', () => {
  const channel = { kind: 'webhook', provider: 'telegram', url: TELEGRAM, label: 'Telegram #abc123' };
  const out = redact(`POST https://api.telegram.org/bot123456789:AAH-secret-token/sendMessage failed`, channel);
  assert.doesNotMatch(out, /AAH-secret-token/);
  assert.match(out, /\[token\]/);
});

test('one broken channel does not stop the ones after it', async () => {
  const channels = [
    { kind: 'webhook', provider: 'slack', url: SLACK, label: 'Slack webhook #aaaaaa' },
    { kind: 'webhook', provider: 'ntfy', url: 'https://ntfy.sh/topic', label: 'ntfy push #bbbbbb' },
  ];
  const fetchImpl = async (url) =>
    url.includes('slack') ? { ok: false, status: 500, text: async () => 'boom' } : { ok: true, status: 200 };

  const results = await deliverAll({ channels, message: { title: 'T', text: 'B' }, fetchImpl });
  assert.equal(results.length, 2);
  assert.equal(results[0].ok, false);
  assert.equal(results[1].ok, true, 'the second channel was still attempted');
  assert.deepEqual(results.map((r) => r.method), ['Slack webhook #aaaaaa', 'ntfy push #bbbbbb']);
});

test('a run without fetch reports a failure instead of pretending', async () => {
  const channel = { kind: 'webhook', provider: 'generic', url: 'https://x.example/hook', label: 'webhook #abc123' };
  // `undefined` would trigger the default parameter and make a real request, so the guard is
  // exercised with an explicit null — no test may reach the network.
  const res = await deliverChannel({ channel, message: { title: 'T', text: 'B' }, fetchImpl: null });
  assert.equal(res.ok, false);
  assert.match(res.error, /no fetch/);
});

test('a delivered channel is enough — desktop failing does not make the alert undelivered', () => {
  const combined = combineDelivery({
    desktop: { ok: false, method: 'windows-toast', error: 'blocked by policy' },
    remote: [{ ok: true, method: 'Slack webhook #abc123', provider: 'slack', status: 200 }],
  });
  assert.equal(combined.ok, true, 'you were told, which is what the exit code means');
  assert.equal(combined.method, 'Slack webhook #abc123');
  assert.equal(combined.channels[0].ok, true);
});

test('no channel delivering is a failure, and every failure is named', () => {
  const combined = combineDelivery({
    desktop: { ok: false, method: 'windows-toast', error: 'blocked by policy' },
    remote: [{ ok: false, method: 'Slack webhook #abc123', provider: 'slack', status: 404, error: 'HTTP 404: no_service' }],
  });
  assert.equal(combined.ok, false);
  assert.match(combined.error, /desktop: blocked by policy/);
  assert.match(combined.error, /HTTP 404/);
  assert.equal(combined.channels[0].status, 404);
});

test('the remote message carries each finding and its fix, and stays short', () => {
  const decision = { action: 'new', hoursSince: null };
  const msg = renderRemoteMessage({ report: stalled(), decision });
  assert.match(msg.title, /needs attention/);
  assert.match(msg.text, /FAIL freshness — no session since 2026-10-27/);
  assert.match(msg.text, /fix: npm run paper/);
  assert.match(msg.text, /WARN runs/, 'the second finding is not dropped');
  assert.match(msg.text, /reports\/bot2-checkup\.md/);
  assert.match(msg.subject, /freshness/, 'the email subject names the worst finding');

  const many = report(
    Array.from({ length: 12 }, (_, i) => check(`check${i}`, 'warn', `problem ${i}`, 'do something')),
  );
  const long = renderRemoteMessage({ report: many, decision });
  assert.ok(long.text.length <= 1400, `message was ${long.text.length} chars`);
  assert.match(long.text, /\+7 more/);

  const recovered = renderRemoteMessage({ report: report([check('chain', 'ok')]), decision: { action: 'recovered', hoursSince: 5 } });
  assert.match(recovered.title, /recovered/);
  assert.match(recovered.text, /healthy again after 5h/);
});

test('the alert pipeline sends to both transports and records only the label', async () => {
  const submitted = [];
  const deliverRemote = async ({ channels, message }) => {
    submitted.push(message);
    return channels.map((c) => ({ ok: true, method: c.label, provider: c.provider, status: 200, error: null }));
  };
  const desktopPlans = [];
  const deliver = async ({ plan }) => {
    desktopPlans.push(plan);
    return { ok: false, method: 'windows-toast', error: 'blocked by policy' };
  };
  const channels = channelsFromSettings(readChannelSettings(env({ BOT2_ALERT_WEBHOOK: SLACK })));
  const stateFile = tmpState();

  const res = await alertOnCheckup({
    report: stalled(),
    stateFile,
    now: new Date('2026-10-31T03:00:00.000Z'),
    deliver,
    deliverRemote,
    channels,
    platform: 'win32',
  });

  assert.equal(submitted.length, 1, 'the remote channel was used');
  assert.match(submitted[0].text, /npm run paper/, 'a phone gets the fix, not just the alarm');
  assert.equal(desktopPlans.length, 1, 'the desktop was still tried');
  assert.equal(res.delivery.ok, true);
  assert.equal(res.delivery.channels[0].label, channels[0].label);

  const written = fs.readFileSync(stateFile, 'utf8');
  assert.doesNotMatch(written, /verySecretToken|hooks\.slack\.com/, 'the credential is not in the state file');
  assert.match(written, /Slack webhook #/);
});

test('a dry run reports every channel and sends to none', async () => {
  const channels = channelsFromSettings(
    readChannelSettings(
      env({
        BOT2_ALERT_WEBHOOK: DISCORD,
        BOT2_ALERT_EMAIL_TO: 'me@example.com',
        BOT2_ALERT_EMAIL_FROM: 'bot@example.com',
        BOT2_ALERT_EMAIL_KEY: 're_key',
      }),
    ),
  );
  let sent = 0;
  const res = await alertOnCheckup({
    report: stalled(),
    stateFile: tmpState(),
    now: new Date(),
    dryRun: true,
    channels,
    deliver: async () => {
      sent += 1;
      return { ok: true, method: 'stub', error: null };
    },
    deliverRemote: async () => {
      sent += 1;
      return [];
    },
  });
  assert.equal(sent, 0);
  assert.equal(res.dryRun, true);
  assert.equal(res.delivery.ok, true);
  assert.equal(res.delivery.method, 'dry-run');
  assert.equal(res.delivery.channels.length, 2, 'both channels are reported as would-send');
});

test('the desktop can be switched off, and then a lone channel carries the alert', async () => {
  const channels = channelsFromSettings(readChannelSettings(env({ BOT2_ALERT_WEBHOOK: SLACK })));
  const res = await alertOnCheckup({
    report: stalled(),
    stateFile: tmpState(),
    now: new Date(),
    desktop: false,
    channels,
    deliver: async () => {
      throw new Error('the desktop should not have been called');
    },
    deliverRemote: async ({ channels: cs }) => cs.map((c) => ({ ok: true, method: c.label, provider: c.provider, status: 200 })),
  });
  assert.equal(res.delivery.ok, true);
  assert.equal(res.delivery.desktop, null);
  assert.match(res.delivery.method, /Slack webhook/);
});

test('with no transport at all, the alert is reported as undelivered', async () => {
  const res = await alertOnCheckup({
    report: stalled(),
    stateFile: tmpState(),
    now: new Date(),
    desktop: false,
    channels: [],
    deliverRemote: async () => [],
  });
  assert.equal(res.decision.notify, true);
  assert.equal(res.delivery.ok, false);
  assert.match(res.delivery.error, /no channel/);
});

test('a remote transport that throws does not lose the desktop toast', async () => {
  const channels = channelsFromSettings(readChannelSettings(env({ BOT2_ALERT_WEBHOOK: SLACK })));
  const res = await alertOnCheckup({
    report: stalled(),
    stateFile: tmpState(),
    now: new Date(),
    channels,
    deliver: async () => ({ ok: true, method: 'linux', error: null }),
    deliverRemote: async () => {
      throw new Error('DNS is on fire');
    },
  });
  assert.equal(res.delivery.ok, true, 'the toast still went out');
  assert.equal(res.delivery.channels[0].ok, false);
  assert.match(res.delivery.channels[0].error, /DNS is on fire/);
});

test('the probe is unmistakably a test', () => {
  const message = probeMessage({ now: new Date('2026-10-31T14:05:00.000Z'), host: 'desk' });
  assert.match(message.title, /test/i);
  assert.match(message.text, /not a finding/i);
  assert.match(message.text, /2026-10-31 14:05Z/);
  assert.match(message.text, /desk/);
});

/* ─────────────────────── the chart that rides along ─────────────────────── */

const chart = () => {
  const curve = renderEquityCurve({ points: [575, 581, 578, 590], base: 575 });
  return {
    filename: 'bot2-equity-2026-10-30.png',
    contentType: 'image/png',
    width: curve.width,
    height: curve.height,
    bytes: curve.png,
  };
};

const DISCORD_CHANNEL = { kind: 'webhook', provider: 'discord', url: DISCORD, label: 'Discord webhook #abc123' };
const TELEGRAM_CHANNEL = { kind: 'webhook', provider: 'telegram', url: TELEGRAM, label: 'Telegram #abc123' };
const SLACK_CHANNEL = { kind: 'webhook', provider: 'slack', url: SLACK, label: 'Slack webhook #abc123' };
const EMAIL_CHANNEL = {
  kind: 'email',
  provider: 'email',
  endpoint: 'https://api.resend.com/emails',
  from: 'bot@example.com',
  to: 'me@example.com',
  key: 're_secret_key',
  label: 'email → me@example.com',
};

/**
 * Split a multipart body back into its parts. `latin1` is used because it maps bytes to characters
 * one-to-one, so a PNG can survive the round trip and be compared exactly.
 */
function partsOf(request) {
  const boundary = /boundary=(.+)$/.exec(request.headers['content-type'])?.[1];
  assert.ok(boundary, 'the request declares its boundary');
  const raw = request.body.toString('latin1');
  return raw
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((piece) => {
      const clean = piece.replace(/^\r\n/, '').replace(/\r\n$/, '');
      const split = clean.indexOf('\r\n\r\n');
      const head = clean.slice(0, split);
      return {
        name: /name="([^"]+)"/.exec(head)?.[1] ?? null,
        filename: /filename="([^"]+)"/.exec(head)?.[1] ?? null,
        type: /Content-Type: (.+)/.exec(head)?.[1] ?? null,
        // Raw bytes as latin1 (so a PNG round-trips exactly), and the same field as UTF-8 text —
        // a latin1 decode of an em dash looks like corruption that is not there.
        body: clean.slice(split + 4),
        text: Buffer.from(clean.slice(split + 4), 'latin1').toString('utf8'),
      };
    });
}

const weekly = (image) => ({
  title: 'Bot 2 weekly — +2.61%',
  text: 'Forward log, week to 2026-10-30\n$590.00 · +2.61% this 7d',
  subject: 'Bot 2 weekly — +2.61% this 7d',
  at: '2026-10-30T22:00:00.000Z',
  ...(image === undefined ? {} : { image }),
});

test('a discord webhook takes the chart with the message, not instead of it', () => {
  const image = chart();
  const req = buildRequest(DISCORD_CHANNEL, weekly(image));

  assert.equal(req.image, 'attached');
  assert.equal(req.imageNote, null);
  assert.match(req.headers['content-type'], /^multipart\/form-data; boundary=/);

  const parts = partsOf(req);
  const payload = JSON.parse(parts.find((p) => p.name === 'payload_json').body);
  assert.match(payload.content, /^\*\*Bot 2 weekly/);
  assert.match(payload.content, /\+2\.61% this 7d/, 'the numbers travel with the picture');

  const file = parts.find((p) => p.name === 'files[0]');
  assert.equal(file.filename, 'bot2-equity-2026-10-30.png');
  assert.equal(file.type, 'image/png');
  assert.deepEqual(
    Buffer.from(file.body, 'latin1'),
    image.bytes,
    'the file part is the PNG, byte for byte',
  );
});

test('telegram gets a photo with the same text as its caption', () => {
  const image = chart();
  const req = buildRequest(TELEGRAM_CHANNEL, weekly(image));

  assert.equal(req.image, 'attached');
  assert.equal(req.url, 'https://api.telegram.org/bot123456789:AAH-secret-token/sendPhoto');
  const parts = partsOf(req);
  assert.equal(parts.find((p) => p.name === 'chat_id').body, '42');
  const caption = parts.find((p) => p.name === 'caption').text;
  assert.match(caption, /Bot 2 weekly/);
  assert.match(caption, /\+2\.61%/);
  assert.deepEqual(Buffer.from(parts.find((p) => p.name === 'photo').body, 'latin1'), image.bytes);
});

test('a telegram URL still works when it names no method at all', () => {
  const req = buildRequest(
    { kind: 'webhook', provider: 'telegram', url: 'https://api.telegram.org/bot123:abc?chat_id=9', label: 'Telegram #abc123' },
    weekly(chart()),
  );
  assert.match(req.url, /\/bot123:abc\/sendPhoto$/);
});

test('email carries the chart as a base64 attachment', () => {
  const image = chart();
  const req = buildRequest(EMAIL_CHANNEL, weekly(image));
  const body = JSON.parse(req.body);

  assert.equal(req.image, 'attached');
  assert.equal(body.attachments.length, 1);
  assert.equal(body.attachments[0].filename, 'bot2-equity-2026-10-30.png');
  assert.deepEqual(
    Buffer.from(body.attachments[0].content, 'base64'),
    image.bytes,
    'the decoded attachment is the PNG',
  );
  assert.match(body.text, /\+2\.61%/, 'and the text is still there for a client that drops it');
});

test('a generic endpoint gets the chart as a multipart field, and says so in the docs', () => {
  const image = chart();
  const req = buildRequest({ kind: 'webhook', provider: 'generic', url: 'https://alerts.example.com/hook', label: 'webhook #abc123' }, weekly(image));
  const parts = partsOf(req);

  assert.equal(req.image, 'attached');
  assert.equal(parts.find((p) => p.name === 'title').text, 'Bot 2 weekly — +2.61%');
  assert.deepEqual(Buffer.from(parts.find((p) => p.name === 'image').body, 'latin1'), image.bytes);
});

test('a channel that cannot upload still sends the text and says why', () => {
  const image = chart();
  for (const [provider, url] of [
    ['slack', SLACK],
    ['googlechat', 'https://chat.googleapis.com/v1/spaces/x/messages'],
    ['teams', 'https://acme.webhook.office.com/webhookb2/123'],
    ['ntfy', 'https://ntfy.sh/my-topic'],
  ]) {
    const req = buildRequest({ kind: 'webhook', provider, url, label: `${provider} #abc123` }, weekly(image));
    assert.equal(req.image, 'unsupported', `${provider} says the picture did not go`);
    assert.ok(req.imageNote && req.imageNote.length > 10, `${provider} says why`);
    assert.doesNotMatch(req.body.toString(), /\u0089PNG/, `${provider} does not smuggle bytes into JSON`);
    assert.match(req.body.toString(), /\+2\.61%/, `${provider} still carries the message`);
  }
  assert.match(buildRequest(SLACK_CHANNEL, weekly(image)).imageNote, /cannot upload files/);
});

test('no image means no claim about one', () => {
  const req = buildRequest(DISCORD_CHANNEL, weekly());
  assert.equal(req.image, null);
  assert.equal(req.imageNote, null);
  assert.equal(JSON.parse(req.body).content.includes('files'), false);
  assert.equal(buildRequest(DISCORD_CHANNEL, weekly({ bytes: Buffer.alloc(0) })).image, null);
});

test('an oversized chart is refused, not posted', () => {
  const huge = { ...chart(), bytes: Buffer.alloc(MAX_UPLOAD_BYTES + 1, 7) };
  const req = buildRequest(DISCORD_CHANNEL, weekly(huge));

  assert.equal(req.image, 'unsupported');
  assert.match(req.imageNote, /upload limit/);
  assert.ok(req.body.length < 5000, 'the bytes were not sent anyway');
});

test('a filename cannot break the multipart header', () => {
  const req = buildRequest(DISCORD_CHANNEL, weekly({ ...chart(), filename: 'a"b\r\nX-Injected: 1.png' }));
  const file = partsOf(req).find((p) => p.name === 'files[0]');
  assert.doesNotMatch(file.filename, /[\r\n"]/);
});

test('the upload is reported per channel, including when the post itself fails', async () => {
  const image = chart();
  const stub = fetchStub({ ok: false, status: 400, text: async () => 'Invalid Form Body' });
  const res = await deliverChannel({ channel: DISCORD_CHANNEL, message: weekly(image), fetchImpl: stub.fetchImpl });

  assert.equal(res.ok, false);
  assert.equal(res.status, 400);
  assert.equal(res.image, 'attached', 'the attempt is described honestly even on failure');
  assert.ok(Buffer.isBuffer(stub.calls[0].options.body), 'fetch is handed raw bytes, not JSON');
  assert.match(stub.calls[0].options.headers['content-type'], /multipart\/form-data; boundary=/);

  const refused = await deliverChannel({
    channel: SLACK_CHANNEL,
    message: weekly(image),
    fetchImpl: fetchStub({ ok: true, status: 200 }).fetchImpl,
  });
  assert.equal(refused.ok, true);
  assert.equal(refused.image, 'unsupported');
  assert.match(refused.imageNote, /cannot upload files/);
});

test('the probe can carry a throwaway chart, so the upload path is testable on demand', () => {
  const image = probeImage();
  const message = probeMessage({ now: new Date('2026-10-31T14:05:00.000Z'), host: 'desk', image });

  assert.equal(message.image, image);
  assert.match(message.text, /throwaway probe/);
  assert.equal(probeMessage({}).image, undefined, 'and stays text-only when handed no chart');
  assert.doesNotMatch(probeMessage({}).text, /throwaway/);

  const parts = partsOf(buildRequest(DISCORD_CHANNEL, message));
  assert.deepEqual(Buffer.from(parts.find((p) => p.name === 'files[0]').body, 'latin1'), image.bytes);
});
