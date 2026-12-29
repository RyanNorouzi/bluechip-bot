/**
 * Intraday bar loader. Source: the same public Yahoo chart endpoint as the daily loader.
 *
 * What the endpoint will actually give you, measured 2026-10-29:
 *   30m → 60 days only          (781 bars for AAPL)
 *   60m → ~730 days             (5099 bars, ≈ 700 sessions)
 * So the day-trading engine runs on hourly bars, which is coarse: 7 bars per 6.5h session.
 * That bounds what can be tested — see README, "Day trading".
 *
 * Sessions are keyed by the America/New_York calendar date, not UTC, because an after-hours
 * 20:00Z bar belongs to the same trading day as its 13:30Z open.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config, paths } from './config.js';

const UA = 'Mozilla/5.0 (compatible; bluechip-bot/0.1; +https://example.invalid)';

/** Regular-session bar labels in ET, inclusive. */
export const SESSION_OPEN = '09:30';
export const SESSION_LAST = '15:30';

/** Sessions with fewer bars than this are holidays/early closes and are dropped. */
const MIN_SESSION_BARS = 5;

const etFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** Split a UTC epoch into its ET session date and HH:MM label. */
export function etStamp(epochSeconds) {
  const parts = etFormat.formatToParts(new Date(epochSeconds * 1000));
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${hour}:${get('minute')}`,
  };
}

function cachePath(ticker, interval) {
  return path.join(paths.data, 'intraday', `${ticker}-${interval}.json`);
}

function readCache(ticker, interval) {
  try {
    return JSON.parse(fs.readFileSync(cachePath(ticker, interval), 'utf8'));
  } catch {
    return null;
  }
}

function writeCache(ticker, interval, payload) {
  const file = cachePath(ticker, interval);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(payload));
}

const round4 = (n) => Math.round(n * 10_000) / 10_000;

async function fetchIntraday(ticker, { interval, days }) {
  const now = Math.floor(Date.now() / 1000);
  const period1 = now - Math.round(days * 86_400);
  const range = days > 60 ? '730d' : '60d';
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}` +
    `?period1=${period1}&period2=${now}&interval=${interval}&range=${range}`;

  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`Yahoo ${ticker} ${interval}: HTTP ${res.status}`);

  const json = await res.json();
  const result = json?.chart?.result?.[0];
  if (!result?.timestamp?.length) {
    throw new Error(`Yahoo ${ticker} ${interval}: empty series (${json?.chart?.error?.description ?? 'no detail'})`);
  }

  const q = result.indicators.quote[0];
  const adj = result.indicators.adjclose?.[0]?.adjclose;

  /** @type {{date:string,time:string,ts:number,open:number,high:number,low:number,close:number,volume:number}[]} */
  const bars = [];
  for (let i = 0; i < result.timestamp.length; i++) {
    if (q.open?.[i] == null || q.high?.[i] == null || q.low?.[i] == null || q.close?.[i] == null) continue;
    const { date, time } = etStamp(result.timestamp[i]);
    // Regular session only: drops the 20:00Z after-hours stub Yahoo appends with zero volume.
    if (time < SESSION_OPEN || time > SESSION_LAST) continue;
    const factor = adj?.[i] != null && q.close[i] !== 0 ? adj[i] / q.close[i] : 1;
    bars.push({
      date,
      time,
      ts: result.timestamp[i],
      open: round4(q.open[i] * factor),
      high: round4(q.high[i] * factor),
      low: round4(q.low[i] * factor),
      close: round4(q.close[i] * factor),
      volume: q.volume?.[i] ?? 0,
    });
  }

  return bars;
}

/**
 * Group raw bars into sessions, dropping incomplete ones (the in-progress session, holidays).
 * @returns {{date:string, bars:any[]}[]}
 */
export function groupSessions(bars) {
  /** @type {Map<string, any[]>} */
  const byDate = new Map();
  for (const b of bars) {
    if (!byDate.has(b.date)) byDate.set(b.date, []);
    byDate.get(b.date).push(b);
  }

  const sessions = [];
  for (const [date, list] of [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ordered = list.sort((a, b) => a.ts - b.ts);
    if (ordered.length < MIN_SESSION_BARS) continue;
    // A session must reach the closing bar; otherwise it is still forming.
    if (ordered[ordered.length - 1].time !== SESSION_LAST) continue;
    sessions.push({ date, bars: ordered });
  }
  return sessions;
}

/**
 * Load intraday bars for one ticker, with stale-cache fallback like the daily loader.
 * @returns {Promise<{ticker:string, bars:any[], source:string, stale:boolean}>}
 */
export async function loadIntradayBars(ticker, { refresh = false, cfg = config } = {}) {
  const { interval, historyDays } = cfg.dayTrade;
  const cached = readCache(ticker, interval);
  const fresh =
    cached &&
    Date.now() - cached.fetchedAt < cfg.data.cacheHours * 3600_000 &&
    cached.days >= historyDays;

  if (cached && fresh && !refresh) {
    return { ticker, bars: cached.bars, source: 'cache', stale: false };
  }

  try {
    const bars = await fetchIntraday(ticker, { interval, days: historyDays });
    writeCache(ticker, interval, { ticker, interval, days: historyDays, fetchedAt: Date.now(), bars });
    return { ticker, bars, source: 'yahoo', stale: false };
  } catch (err) {
    if (cached?.bars?.length) {
      process.stderr.write(
        `warn: ${ticker} ${interval} fetch failed (${err.message}); using cache from ` +
          `${new Date(cached.fetchedAt).toISOString().slice(0, 16).replace('T', ' ')}\n`,
      );
      return { ticker, bars: cached.bars, source: 'cache', stale: true };
    }
    throw err;
  }
}

/**
 * Load the universe intraday plus a daily SPY series for the regime filter.
 * @returns {Promise<{sessionsByTicker:Record<string, {date:string,bars:any[]}[]>, stale:string[], lastDate:string}>}
 */
export async function loadIntradayUniverse({ refresh = false, cfg = config } = {}) {
  /** @type {Record<string, {date:string,bars:any[]}[]>} */
  const sessionsByTicker = {};
  const stale = [];

  for (const ticker of cfg.universe) {
    const { bars, stale: isStale } = await loadIntradayBars(ticker, { refresh, cfg });
    sessionsByTicker[ticker] = groupSessions(bars);
    if (isStale) stale.push(ticker);
  }

  const lastDate = Object.values(sessionsByTicker)
    .map((s) => s[s.length - 1]?.date)
    .filter(Boolean)
    .sort()
    .pop();

  return { sessionsByTicker, stale, lastDate };
}
