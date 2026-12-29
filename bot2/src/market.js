/**
 * Bot 2 data loader. Reuses the generic Yahoo daily-bar fetcher from the parent project but
 * keeps its own universe, its own cache directory (./data when run from bot2/) and its own
 * history length, so training from here cannot disturb bot 1's cache or config.
 */

import { loadBars } from '../../src/data.js';
import { config } from './config.js';

export async function loadBot2Data({ refresh = false, years = config.data.years } = {}) {
  const tickers = [...new Set([...config.universe, config.benchmark])];
  /** @type {Record<string, any[]>} */
  const barsByTicker = {};
  const stale = [];

  for (const t of tickers) {
    const { bars, stale: isStale } = await loadBars(t, { years, refresh });
    barsByTicker[t] = bars;
    if (isStale) stale.push(t);
  }

  const lastDate = Object.values(barsByTicker)
    .map((b) => b[b.length - 1]?.date)
    .filter(Boolean)
    .sort()
    .pop();

  const firstDate = Object.values(barsByTicker)
    .map((b) => b[0]?.date)
    .filter(Boolean)
    .sort()
    .shift();

  return { barsByTicker, stale, lastDate, firstDate };
}
