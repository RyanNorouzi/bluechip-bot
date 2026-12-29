/**
 * Indicators. All functions return arrays aligned to the input length, with NaN during
 * warmup, so callers can index by bar without shifting.
 */

/** @param {number[]} values */
export function sma(values, period) {
  const out = new Array(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/**
 * Wilder's Average True Range.
 * @param {{open:number,high:number,low:number,close:number}[]} bars
 */
export function atr(bars, period = 14) {
  const out = new Array(bars.length).fill(NaN);
  if (bars.length === 0) return out;

  const tr = new Array(bars.length).fill(NaN);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (i === 0) {
      tr[i] = b.high - b.low;
      continue;
    }
    const prevClose = bars[i - 1].close;
    tr[i] = Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
  }

  if (bars.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += tr[i];
  out[period - 1] = sum / period;
  for (let i = period; i < bars.length; i++) {
    out[i] = (out[i - 1] * (period - 1) + tr[i]) / period;
  }
  return out;
}

/**
 * Wilder's RSI.
 * @param {number[]} closes
 */
export function rsi(closes, period = 14) {
  const out = new Array(closes.length).fill(NaN);
  if (closes.length <= period) return out;

  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

/** Lowest low over the trailing `period` bars ending at `i` (inclusive). */
export function lowestLow(bars, i, period) {
  let lo = Infinity;
  for (let k = Math.max(0, i - period + 1); k <= i; k++) lo = Math.min(lo, bars[k].low);
  return lo;
}

/** Highest high over the trailing `period` bars ending at `i` (inclusive). */
export function highestHigh(bars, i, period) {
  let hi = -Infinity;
  for (let k = Math.max(0, i - period + 1); k <= i; k++) hi = Math.max(hi, bars[k].high);
  return hi;
}

/** Percent difference of a from b. */
export function pctDiff(a, b) {
  return (a / b - 1) * 100;
}
