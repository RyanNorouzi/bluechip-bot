/**
 * Daily bar loader. Source: Yahoo Finance chart endpoint (no API key).
 * Prices are adjusted for splits and dividends so backtest returns are not distorted;
 * adjusted prices are what you want for signals and performance measurement.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config, paths } from './config.js';

const DATA_DIR = paths.data;
const UA = 'Mozilla/5.0 (compatible; bluechip-bot/0.1; +https://example.invalid)';

/** @typedef {{date:string, open:number, high:number, low:number, close:number, volume:number}} Bar */

function cacheFile(ticker) {
  return path.join(DATA_DIR, `${ticker}.json`);
}

function readCache(ticker) {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(ticker), 'utf8'));
  } catch {
    return null;
  }
}

function writeCache(ticker, payload) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(cacheFile(ticker), JSON.stringify(payload));
}

async function fetchYahoo(ticker, years) {
  const period2 = Math.floor(Date.now() / 1000);
  const period1 = period2 - Math.round(years * 365.25 * 24 * 3600);
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}` +
    `?period1=${period1}&period2=${period2}&interval=1d&includeAdjustedClose=true`;

  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Yahoo ${ticker}: HTTP ${res.status}`);

  const json = await res.json();
  const result = json?.chart?.result?.[0];
  if (!result?.timestamp?.length) throw new Error(`Yahoo ${ticker}: empty series`);

  const q = result.indicators.quote[0];
  const adj = result.indicators.adjclose?.[0]?.adjclose ?? q.close;

  /** @type {Bar[]} */
  const bars = [];
  for (let i = 0; i < result.timestamp.length; i++) {
    const close = q.close?.[i];
    const adjClose = adj?.[i];
    if (close == null || q.open?.[i] == null || q.high?.[i] == null || q.low?.[i] == null) continue;
    // Scale OHLC by the adjustment factor so history matches the adjusted price level.
    const factor = adjClose != null && close !== 0 ? adjClose / close : 1;
    bars.push({
      date: new Date(result.timestamp[i] * 1000).toISOString().slice(0, 10),
      open: round4(q.open[i] * factor),
      high: round4(q.high[i] * factor),
      low: round4(q.low[i] * factor),
      close: round4(close * factor),
      volume: q.volume?.[i] ?? 0,
    });
  }
  if (bars.length < 50) throw new Error(`Yahoo ${ticker}: only ${bars.length} usable bars`);
  return bars;
}

function round4(n) {
  return Math.round(n * 10_000) / 10_000;
}

/**
 * Load daily bars for one ticker, using a fresh cache when possible and falling back to a
 * stale cache when the network is unavailable (a checkup must never fail on a blip).
 * @returns {Promise<{ticker:string, bars:Bar[], source:string, stale:boolean}>}
 */
export async function loadBars(ticker, { years = config.data.years, refresh = false } = {}) {
  const cached = readCache(ticker);
  const fresh =
    cached &&
    Date.now() - cached.fetchedAt < config.data.cacheHours * 3600_000 &&
    cached.years >= years;

  if (cached && fresh && !refresh) {
    return { ticker, bars: cached.bars, source: 'cache', stale: false };
  }

  try {
    const bars = await fetchYahoo(ticker, years);
    writeCache(ticker, { ticker, years, fetchedAt: Date.now(), bars });
    return { ticker, bars, source: 'yahoo', stale: false };
  } catch (err) {
    if (cached?.bars?.length) {
      process.stderr.write(
        `warn: ${ticker} fetch failed (${err.message}); using cache from ` +
          `${new Date(cached.fetchedAt).toISOString().slice(0, 16).replace('T', ' ')}\n`,
      );
      return { ticker, bars: cached.bars, source: 'cache', stale: true };
    }
    throw err;
  }
}

/**
 * Load the whole universe plus the regime ticker, sequentially to stay polite to the endpoint.
 * @returns {Promise<{barsByTicker:Record<string,Bar[]>, stale:string[], lastDate:string}>}
 */
export async function loadUniverse({ refresh = false } = {}) {
  const tickers = [...new Set([...config.universe, config.regime.ticker])];
  /** @type {Record<string, Bar[]>} */
  const barsByTicker = {};
  const stale = [];

  for (const t of tickers) {
    const { bars, stale: isStale } = await loadBars(t, { refresh });
    barsByTicker[t] = bars;
    if (isStale) stale.push(t);
  }

  const lastDate = Object.values(barsByTicker)
    .map((b) => b[b.length - 1]?.date)
    .filter(Boolean)
    .sort()
    .pop();

  return { barsByTicker, stale, lastDate };
}

/** Map of date -> bar, for O(1) lookups across tickers. */
export function indexByDate(bars) {
  const map = new Map();
  for (const b of bars) map.set(b.date, b);
  return map;
}
