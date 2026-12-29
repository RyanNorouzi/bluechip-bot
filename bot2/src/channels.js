/**
 * Bot 2 — where a notification goes when it has to leave this machine.
 *
 * The desktop toast in `notify.js` only works if you are at that desktop. A bot that trades while
 * you are away is exactly the case it cannot cover, so this module adds channels that reach a
 * phone: an incoming webhook for the chat service you already use, or an HTTPS email API.
 *
 * Three decisions shape the file:
 *
 *   1. **One secret, one URL.** Slack, Discord, Google Chat, Teams and ntfy all accept a plain
 *      POST to a URL they generated for you. So the configuration is a single environment variable
 *      holding that URL, and the provider is detected from its host rather than asked for
 *      separately. Telegram needs a chat id as well, which it takes as `?chat_id=`.
 *
 *   2. **The URL is the credential.** A Slack or Discord webhook URL is a bearer token in plain
 *      text: anyone holding it can post into your workspace. So it is never printed, never written
 *      to the alert state, and never allowed to survive into an error message — everything that
 *      describes a channel goes through `describe`/`channelLabel` and everything that reports a
 *      failure goes through `redact`.
 *
 *   3. **Transport only.** Rendering the verdict into words belongs to `notify.js`, so this module
 *      takes a finished `{title, text}` and knows nothing about checkups. That is what makes the
 *      payload shapes testable against a stub instead of a real workspace.
 *
 * Email is deliberately the general case, not a product: `BOT2_ALERT_EMAIL_ENDPOINT` defaults to
 * Resend's JSON API (`{from,to,subject,text}` with a bearer key) but any endpoint with that shape
 * works, so the channel is not tied to one vendor's account.
 */

import { createHash, randomBytes } from 'node:crypto';

/** Assumed only when no endpoint is given; any API with the same request shape works. */
export const DEFAULT_EMAIL_ENDPOINT = 'https://api.resend.com/emails';

/**
 * Chat payloads are bounded by the receiving service (Discord cuts at 2000 characters), and a
 * notification that fails to post because it was one line too long is worse than a shorter one.
 */
const MAX_CHAT_TEXT = 1800;
const MAX_EMAIL_TEXT = 8000;

/** Telegram refuses a photo caption past 1024 characters; a chart caption is shorter anyway. */
const MAX_CAPTION = 1000;

/**
 * An uploaded chart is a few kilobytes. The bound exists so a bug in the renderer cannot turn one
 * weekly message into a 40 MB POST that a channel rejects or a phone chews through.
 */
export const MAX_UPLOAD_BYTES = 1_500_000;

/**
 * Which services can take a file at all, and what to say when they cannot. A Slack incoming
 * webhook is a one-way text pipe — uploading needs a bot token and `files.upload` — and pretending
 * otherwise would mean a message that silently loses its picture.
 */
const UPLOAD_CAPABLE = new Set(['discord', 'telegram', 'generic']);
const UPLOAD_REFUSAL = {
  slack: 'a Slack incoming webhook cannot upload files — that needs a bot token; use Discord, Telegram or email for the curve',
  googlechat: 'a Google Chat webhook accepts text only',
  teams: 'a Teams webhook accepts text only',
  ntfy: 'ntfy takes attachments as a URL, not an upload',
};

const PROVIDER_LABEL = {
  slack: 'Slack webhook',
  discord: 'Discord webhook',
  telegram: 'Telegram',
  googlechat: 'Google Chat webhook',
  teams: 'Teams webhook',
  ntfy: 'ntfy push',
  generic: 'webhook',
  email: 'email',
};

/** Hosts whose POST body shape is known. Anything else gets the documented generic JSON. */
const HOST_PATTERNS = [
  [/^hooks\.slack(-gov)?\.com$/, 'slack'],
  [/(^|\.)discord(app)?\.com$/, 'discord'],
  [/^api\.telegram\.org$/, 'telegram'],
  [/^chat\.googleapis\.com$/, 'googlechat'],
  [/(^|\.)webhook\.office\.com$/, 'teams'],
  [/(^|\.)ntfy\.sh$/, 'ntfy'],
];

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

const clamp = (s, n) => {
  const t = String(s ?? '');
  return t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`;
};

/**
 * A short, stable, non-reversible tag for a channel, so two configurations can be told apart in a
 * log without either secret appearing in it.
 */
export function fingerprint(...parts) {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 6);
}

/** Which service this URL posts to, or null when it is not a usable http(s) URL. */
export function detectProvider(url) {
  let parsed;
  try {
    parsed = new URL(String(url ?? '').trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  for (const [pattern, provider] of HOST_PATTERNS) {
    if (pattern.test(host)) return provider;
  }
  return 'generic';
}

/**
 * Read the environment into a channel description, and say what is wrong rather than quietly
 * ignoring a half-configured channel — a typo in the key name must not look like "no alerts set up".
 */
export function readChannelSettings(env = process.env) {
  const rawWebhook = clean(env.BOT2_ALERT_WEBHOOK);
  const email = {
    to: clean(env.BOT2_ALERT_EMAIL_TO),
    from: clean(env.BOT2_ALERT_EMAIL_FROM),
    key: clean(env.BOT2_ALERT_EMAIL_KEY),
    endpoint: clean(env.BOT2_ALERT_EMAIL_ENDPOINT) || DEFAULT_EMAIL_ENDPOINT,
  };
  const problems = [];

  let webhook = null;
  if (rawWebhook) {
    const provider = detectProvider(rawWebhook);
    if (provider) webhook = { url: rawWebhook, provider };
    else problems.push('BOT2_ALERT_WEBHOOK is set but is not an http(s) URL — no webhook alerts will be sent');
  }

  const present = ['to', 'from', 'key'].filter((k) => email[k]);
  let emailChannel = null;
  if (present.length) {
    const missing = ['to', 'from', 'key'].filter((k) => !email[k]);
    if (missing.length) {
      problems.push(
        `email alerting is incomplete — missing ${missing
          .map((k) => `BOT2_ALERT_EMAIL_${k.toUpperCase()}`)
          .join(', ')}`,
      );
    } else {
      emailChannel = email;
    }
  }

  return { desktop: clean(env.BOT2_ALERT_DESKTOP) !== '0', webhook, email: emailChannel, problems };
}

/** The channels a run will actually use, each with a label safe to log. */
export function channelsFromSettings(settings) {
  const channels = [];
  if (settings?.webhook) {
    const tag = fingerprint(settings.webhook.url);
    channels.push({
      kind: 'webhook',
      provider: settings.webhook.provider,
      url: settings.webhook.url,
      fingerprint: tag,
      label: `${PROVIDER_LABEL[settings.webhook.provider] ?? 'webhook'} #${tag}`,
    });
  }
  if (settings?.email) {
    channels.push({
      kind: 'email',
      provider: 'email',
      endpoint: settings.email.endpoint,
      from: settings.email.from,
      to: settings.email.to,
      key: settings.email.key,
      fingerprint: fingerprint(settings.email.endpoint, settings.email.to),
      label: `email → ${settings.email.to}`,
    });
  }
  return channels;
}

/** One line naming where an alert can go, for the CLI and the checkup footer. */
export function describeChannels(settings, channels = channelsFromSettings(settings)) {
  const parts = [];
  if (settings?.desktop !== false) parts.push('desktop toast');
  for (const channel of channels) parts.push(channel.label);
  return parts.join(' + ');
}

/**
 * Strip anything secret out of text that is about to be logged. Error strings are the usual leak:
 * a DNS or TLS failure can name the host, a proxy error can echo the whole request line.
 */
export function redact(text, channel = null) {
  let out = String(text ?? '');
  if (channel?.url) out = out.split(channel.url).join('[webhook]');
  if (channel?.key) out = out.split(channel.key).join('[key]');
  if (channel?.provider === 'telegram' && channel.url) {
    // The bot token is a path segment, so a truncated URL would still leak half of it.
    try {
      const parsed = new URL(channel.url);
      const token = parsed.pathname.split('/').filter(Boolean)[0];
      if (token && token.length > 8) out = out.split(token).join('[token]');
    } catch {
      /* the URL was already unusable; nothing to strip */
    }
  }
  return clamp(out, 300);
}

/**
 * A `multipart/form-data` body, built by hand because the alternative is a dependency and the
 * format is simple. The boundary is random per request: it must not occur in the payload, and a
 * fixed one eventually appears inside a filename or a timestamp.
 */
function multipart(parts) {
  const boundary = `----bot2${randomBytes(9).toString('hex')}`;
  const chunks = [];
  for (const part of parts) {
    const disposition = part.filename
      ? `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"`
      : `Content-Disposition: form-data; name="${part.name}"`;
    const type = part.filename ? `\r\nContent-Type: ${part.contentType ?? 'application/octet-stream'}` : '';
    chunks.push(Buffer.from(`--${boundary}\r\n${disposition}${type}\r\n\r\n`));
    const payload = part.filename ? part.bytes : String(part.value ?? '');
    chunks.push(Buffer.isBuffer(payload) ? payload : Buffer.from(payload));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(chunks) };
}

/** A filename is a header value, so anything that could break the header is replaced. */
const safeName = (name) => String(name ?? 'chart.png').replace(/[^\w.-]/g, '_').slice(-64) || 'chart.png';

/**
 * Normalise the optional attachment on a message. Returns null when there is none, and a reason
 * when there is one that cannot be sent — a picture that vanishes without a word is the same
 * failure as a channel that claims it delivered.
 */
function usableImage(image) {
  if (!image || !image.bytes) return null;
  const bytes = Buffer.isBuffer(image.bytes) ? image.bytes : Buffer.from(image.bytes);
  if (!bytes.length) return null;
  const kb = Math.round(bytes.length / 1024);
  if (bytes.length > MAX_UPLOAD_BYTES) {
    return { tooLarge: true, note: `the chart is ${kb} kB, over the ${Math.round(MAX_UPLOAD_BYTES / 1024)} kB upload limit` };
  }
  return {
    filename: safeName(image.filename),
    contentType: image.contentType ?? 'image/png',
    bytes,
  };
}

/** `/sendMessage` → `/sendPhoto`, whether or not the configured URL named the method. */
function photoUrl(url) {
  const parsed = new URL(url);
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length && /^send[A-Za-z]+$/.test(parts[parts.length - 1])) parts[parts.length - 1] = 'sendPhoto';
  else parts.push('sendPhoto');
  parsed.pathname = `/${parts.join('/')}`;
  return parsed.toString();
}

/** What actually gets POSTed, as data, so a test can assert it without a workspace. */
export function buildRequest(channel, message) {
  const title = clean(message?.title) || 'Bot 2';
  const text = String(message?.text ?? '');
  const headers = { 'content-type': 'application/json' };

  const image = usableImage(message?.image);
  const canUpload = channel.kind === 'email' || UPLOAD_CAPABLE.has(channel.provider);
  const upload = image && !image.tooLarge && canUpload ? image : null;
  /** Stated on every request, so a channel that drops the picture says so instead of just dropping it. */
  const attached = image
    ? { image: upload ? 'attached' : 'unsupported', imageNote: upload ? null : (image.note ?? UPLOAD_REFUSAL[channel.provider] ?? 'this channel accepts text only') }
    : { image: null, imageNote: null };
  const uploadHeaders = (boundary) => ({ 'content-type': `multipart/form-data; boundary=${boundary}` });

  if (channel.kind === 'email') {
    const payload = {
      from: channel.from,
      to: [channel.to],
      subject: clamp(message?.subject || title, 160),
      text: clamp(`${title}\n\n${text}`, MAX_EMAIL_TEXT),
    };
    // The default endpoint is Resend-shaped, and this is its attachment form: base64 inline.
    if (upload) {
      payload.attachments = [{ filename: upload.filename, content: upload.bytes.toString('base64') }];
    }
    return {
      ok: true,
      method: 'POST',
      url: channel.endpoint,
      headers: { ...headers, authorization: `Bearer ${channel.key}` },
      body: JSON.stringify(payload),
      ...attached,
    };
  }

  if (channel.provider === 'telegram') {
    let parsed;
    try {
      parsed = new URL(channel.url);
    } catch {
      return { ok: false, error: 'the telegram webhook URL is not a URL' };
    }
    const chatId = parsed.searchParams.get('chat_id');
    if (!chatId) {
      return {
        ok: false,
        error: 'a telegram alert needs ?chat_id=… on BOT2_ALERT_WEBHOOK',
      };
    }
    parsed.search = '';
    if (upload) {
      // Telegram takes a photo and its caption as a separate multipart call, not as a text message.
      const form = multipart([
        { name: 'chat_id', value: chatId },
        { name: 'caption', value: clamp(`${title}\n\n${text}`, MAX_CAPTION) },
        { name: 'photo', filename: upload.filename, contentType: upload.contentType, bytes: upload.bytes },
      ]);
      return {
        ok: true,
        method: 'POST',
        url: photoUrl(parsed.toString()),
        headers: uploadHeaders(form.boundary),
        body: form.body,
        ...attached,
      };
    }
    return {
      ok: true,
      method: 'POST',
      url: parsed.toString(),
      headers,
      body: JSON.stringify({
        chat_id: chatId,
        text: clamp(`${title}\n\n${text}`, MAX_CHAT_TEXT),
        disable_web_page_preview: true,
      }),
      ...attached,
    };
  }

  if (channel.provider === 'ntfy') {
    // ntfy takes the message as the raw body and the title as a header.
    return {
      ok: true,
      method: 'POST',
      url: channel.url,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        title: title.replace(/[^\x20-\x7e]/g, '') || 'Bot 2',
        priority: 'high',
        tags: 'warning',
      },
      body: clamp(`${title}\n\n${text}`, MAX_CHAT_TEXT),
      ...attached,
    };
  }

  if (channel.provider === 'slack' || channel.provider === 'googlechat' || channel.provider === 'teams') {
    return {
      ok: true,
      method: 'POST',
      url: channel.url,
      headers,
      body: JSON.stringify({ text: `*${title}*\n${clamp(text, MAX_CHAT_TEXT)}` }),
      ...attached,
    };
  }

  if (channel.provider === 'discord') {
    const content = clamp(`**${title}**\n${text}`, MAX_CHAT_TEXT);
    if (upload) {
      // A Discord webhook takes a file with the message: `payload_json` next to `files[0]`.
      const form = multipart([
        { name: 'payload_json', value: JSON.stringify({ content }) },
        { name: 'files[0]', filename: upload.filename, contentType: upload.contentType, bytes: upload.bytes },
      ]);
      return {
        ok: true,
        method: 'POST',
        url: channel.url,
        headers: uploadHeaders(form.boundary),
        body: form.body,
        ...attached,
      };
    }
    return {
      ok: true,
      method: 'POST',
      url: channel.url,
      headers,
      body: JSON.stringify({ content }),
      ...attached,
    };
  }

  // Generic: documented so any endpoint, including a self-hosted forwarder, can accept it. With an
  // attachment the body is multipart instead of JSON, because JSON cannot carry bytes.
  if (upload) {
    const form = multipart([
      { name: 'source', value: 'bot2' },
      { name: 'title', value: title },
      { name: 'text', value: clamp(text, MAX_CHAT_TEXT) },
      { name: 'at', value: String(message?.at ?? '') },
      { name: 'image', filename: upload.filename, contentType: upload.contentType, bytes: upload.bytes },
    ]);
    return {
      ok: true,
      method: 'POST',
      url: channel.url,
      headers: uploadHeaders(form.boundary),
      body: form.body,
      ...attached,
    };
  }

  return {
    ok: true,
    method: 'POST',
    url: channel.url,
    headers,
    body: JSON.stringify({
      source: 'bot2',
      title,
      text: clamp(text, MAX_CHAT_TEXT),
      at: message?.at ?? null,
      verdict: message?.verdict ?? null,
      problems: message?.problems ?? [],
    }),
    ...attached,
  };
}

/**
 * Send one message, and report honestly whether it arrived. A 2xx from the service is the only
 * success: a webhook that answers 404 with a friendly page is a channel that no longer exists.
 */
export async function deliverChannel({
  channel,
  message,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
}) {
  const request = buildRequest(channel, message);
  const base = {
    method: channel.label,
    provider: channel.provider,
    fingerprint: channel.fingerprint,
    image: request.image ?? null,
    imageNote: request.imageNote ?? null,
  };
  if (!request.ok) return { ...base, ok: false, status: null, error: request.error };
  if (typeof fetchImpl !== 'function') {
    return { ...base, ok: false, status: null, error: 'this runtime has no fetch' };
  }

  try {
    const res = await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res?.ok) return { ...base, ok: true, status: res.status ?? 200, error: null };
    let detail = '';
    try {
      detail = clean(await res.text());
    } catch {
      /* a body that cannot be read is not worth failing twice over */
    }
    return {
      ...base,
      ok: false,
      status: res?.status ?? null,
      error: redact(`HTTP ${res?.status ?? '?'}${detail ? `: ${detail}` : ''}`, channel),
    };
  } catch (err) {
    return { ...base, ok: false, status: null, error: redact(err?.message ?? String(err), channel) };
  }
}

/** Every configured channel, one at a time so a slow service cannot starve the others. */
export async function deliverAll({ channels, message, ...options }) {
  const results = [];
  for (const channel of channels) {
    results.push(await deliverChannel({ channel, message, ...options }));
  }
  return results;
}

/**
 * The probe a `--notify-test` sends: obviously a test, and it says which bot and machine.
 *
 * It can carry a throwaway chart, because an upload is a different code path from a JSON POST: a
 * webhook that accepts text and rejects multipart looks healthy right up until the first weekly
 * digest needs a picture.
 */
export function probeMessage({ now = new Date(), host = null, image = null } = {}) {
  const at = now.toISOString().replace('T', ' ').slice(0, 16);
  return {
    title: 'Bot 2 test alert',
    subject: `Bot 2 test alert — ${at}Z`,
    at: now.toISOString(),
    verdict: 'test',
    text: [
      'This is a test, not a finding: the channel works and the nightly checkup will use it.',
      `${at}Z · ${host ?? 'this machine'}`,
      '',
      image ? 'The chart above is a throwaway probe — the weekly digest sends the real one.' : null,
      'If you can read this on your phone, alerts now reach you when you are away.',
    ]
      .filter((line) => line !== null)
      .join('\n'),
    problems: [],
    ...(image ? { image } : {}),
  };
}
