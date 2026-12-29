/**
 * Bot 2 engine — cross-sectional momentum rotation on daily bars.
 *
 * Rules, all parameterised by `params`:
 *   - Score every name in the universe by a weighted blend of its fast/mid/slow return,
 *     skipping the most recent `skipRecent` sessions (12-1 momentum, avoids short-term reversal).
 *   - Hold only names above their own `trendSma` with a positive score, ranked strongest first,
 *     capped at `topK` slots. Re-rank every `rebalanceDays` sessions.
 *   - No new risk while SPY is below its `trendSma`.
 *   - Hard stop at `stopAtrMult` ATRs below entry; optional `targetR` target; optional time stop.
 *   - Optional volatility-scaled sizing (`volTargetPct` > 0): a name's dollar allowance is
 *     multiplied by clamp(target annualised vol / its own realised vol, min, max), so three
 *     calm names get more room than three wild ones. With `volTargetPct` = 0 the scale is
 *     exactly 1 and sizing is identical to the unscaled engine.
 *   - Optional correlation-aware sizing (`corrLow` > 0): when the universe's average pairwise
 *     correlation rises above `corrLow`, gross exposure is cut down toward `corrMinScale` by
 *     `corrHigh`. Correlation is measured on the whole universe, not the book, so it is a regime
 *     signal rather than an artefact of what happens to be held; it is computed causally from a
 *     trailing window. Both switches default to off and are exactly inert when off.
 *   - Circuit breaker: if equity falls `ddBrakePct` from its high, go flat and stay flat until
 *     the drawdown halves.
 *
 * Fill model matches bot 1: decisions are made at a close and filled at the next open, stops
 * fill at the open when it gaps through, and slippage is charged per side.
 */

import { sma, atr } from '../../src/indicators.js';
import { config } from './config.js';

const r2 = (n) => Math.round(n * 100) / 100;
const r4 = (n) => Math.round(n * 10000) / 10000;

function pearson(x, y) {
  const n = x.length;
  if (!n) return NaN;
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let k = 0; k < n; k++) {
    sxy += (x[k] - mx) * (y[k] - my);
    sxx += (x[k] - mx) ** 2;
    syy += (y[k] - my) ** 2;
  }
  if (sxx <= 0 || syy <= 0) return NaN;
  return sxy / Math.sqrt(sxx * syy);
}

/**
 * Average pairwise correlation across the universe, one causal value per session.
 * The window ending at session i uses returns up to and including i, which is what is known
 * at that close — the same information the rebalance decision uses.
 */
export function buildCorrSeries({ tickers, prep, calendar, window = 20 }) {
  const rets = {};
  for (const t of tickers) {
    const { bars } = prep[t];
    const m = new Map();
    for (let i = 1; i < bars.length; i++) {
      if (bars[i - 1].close > 0 && bars[i].close > 0) {
        m.set(bars[i].date, Math.log(bars[i].close / bars[i - 1].close));
      }
    }
    rets[t] = m;
  }

  const out = new Map();
  const w = Math.max(5, window);
  for (let i = w; i < calendar.length; i++) {
    const win = calendar.slice(i - w, i);
    const series = [];
    for (const t of tickers) {
      const s = win.map((d) => rets[t].get(d));
      if (s.every(Number.isFinite)) series.push(s);
    }
    if (series.length < 4) continue;
    let sum = 0;
    let n = 0;
    for (let a = 0; a < series.length; a++) {
      for (let b = a + 1; b < series.length; b++) {
        const c = pearson(series[a], series[b]);
        if (Number.isFinite(c)) {
          sum += c;
          n += 1;
        }
      }
    }
    if (n) out.set(calendar[i], sum / n);
  }
  return out;
}

/**
 * Apply slippage to a reference price. Exported so the paper ledger charges the account exactly
 * what the backtest charges it — two fill models would make the forward record incomparable.
 */
export function fill(price, side, cfg) {
  const slip = cfg.costs.slippageBps / 10_000;
  return side === 'buy' ? price * (1 + slip) : price * (1 - slip);
}

/**
 * Causal per-bar series for one ticker: trend average, ATR, blended momentum.
 * Everything at index i uses only bars <= i.
 */
export function buildSeries(bars, params) {
  const closes = bars.map((b) => b.close);
  const n = bars.length;
  const out = {
    smaTrend: sma(closes, params.trendSma),
    atr: atr(bars, 14),
    mom: new Array(n).fill(NaN),
    /** Annualised realised volatility of daily log returns, causal at every index. */
    vol: new Array(n).fill(NaN),
  };

  const volWin = params.volWindow > 1 ? params.volWindow : 20;
  for (let i = volWin; i < n; i++) {
    let sum = 0;
    let sumSq = 0;
    let ok = true;
    for (let k = i - volWin + 1; k <= i; k++) {
      const p0 = closes[k - 1];
      const p1 = closes[k];
      if (!(p0 > 0) || !(p1 > 0)) {
        ok = false;
        break;
      }
      const r = Math.log(p1 / p0);
      sum += r;
      sumSq += r * r;
    }
    if (!ok) continue;
    const mean = sum / volWin;
    const variance = Math.max(0, sumSq / volWin - mean * mean);
    out.vol[i] = Math.sqrt(variance) * Math.sqrt(252);
  }

  const legs = [
    [params.lookbackFast, params.wFast],
    [params.lookbackMid, params.wMid],
    [params.lookbackSlow, params.wSlow],
  ].filter(([, w]) => w > 0);
  const wSum = legs.reduce((s, [, w]) => s + w, 0);
  if (!legs.length || wSum <= 0) return out;

  for (let i = 0; i < n; i++) {
    const end = i - params.skipRecent;
    if (end < 1) continue;
    let score = 0;
    let ok = true;
    for (const [lb, w] of legs) {
      const start = end - lb;
      if (start < 0) {
        ok = false;
        break;
      }
      const p0 = bars[start].close;
      if (!(p0 > 0)) {
        ok = false;
        break;
      }
      score += w * (bars[end].close / p0 - 1);
    }
    if (ok) out.mom[i] = score / wSum;
  }
  return out;
}

/**
 * @param {{barsByTicker: Record<string, any[]>, params?: any, cfg?: any, startDate?: string,
 *   endDate?: string, corrOverride?: Map<string, number>|null}} input
 *
 * `corrOverride` is a research hook, not a trading feature: it substitutes the correlation series
 * (date -> average pairwise correlation) so a harness can test the rule against a signal with the
 * same shape but no timing information. Left null, the series is computed from the bars as usual.
 *
 * `trace` is the forward-log hook: when true, one snapshot per session is returned in `sessions`
 * (signals, what was held, what got filled, and the orders left pending for the next open). It is
 * off by default and changes nothing when off — the trading path never reads it.
 *
 * `minSessions` exists because a forward log starts at the data frontier and may legitimately have
 * one session in it; a backtest with a single session is almost always a mistake.
 *
 * `resume` continues an account instead of opening a new one: cash, holdings, the rebalance clock,
 * the equity peak and the breaker state, plus the orders already queued at the last close. The
 * forward log uses it so today's record extends yesterday's account rather than re-deriving it
 * from restated price history. Left null, nothing about the engine changes.
 */
export function runBot2({
  barsByTicker,
  params = config.params,
  cfg = config,
  startDate,
  endDate,
  corrOverride = null,
  trace = false,
  minSessions = 20,
  resume = null,
}) {
  const P = params;
  const bench = barsByTicker[cfg.benchmark];
  if (!bench?.length) throw new Error(`missing benchmark ${cfg.benchmark}`);

  const tickers = cfg.universe.filter((t) => barsByTicker[t]?.length > 60);
  if (!tickers.length) throw new Error('universe has no usable data');

  const benchSma = sma(bench.map((b) => b.close), P.trendSma);
  const benchIdx = new Map(bench.map((b, i) => [b.date, i]));

  /** @type {Record<string, {bars:any[], series:any, idx:Map<string,number>}>} */
  const prep = {};
  for (const t of tickers) {
    const bars = barsByTicker[t];
    prep[t] = {
      bars,
      series: buildSeries(bars, P),
      idx: new Map(bars.map((b, i) => [b.date, i])),
    };
  }

  const calendar = bench
    .map((b) => b.date)
    .filter((d) => (!startDate || d >= startDate) && (!endDate || d <= endDate));
  if (calendar.length < minSessions) throw new Error(`only ${calendar.length} sessions in window`);

  const corrOn = P.corrLow > 0 && P.corrHigh > P.corrLow;
  const corrSeries = corrOn
    ? corrOverride ??
      buildCorrSeries({ tickers, prep, calendar, window: P.corrWindow > 1 ? P.corrWindow : 20 })
    : null;
  const corrFloor = P.corrMinScale > 0 ? P.corrMinScale : 0.5;
  /** 1 when correlation is calm (or the rule is off), corrFloor when names move together. */
  const corrScaleFor = (date) => {
    if (!corrOn) return 1;
    const c = corrSeries.get(date);
    if (!Number.isFinite(c)) return 1;
    const raw = (P.corrHigh - c) / (P.corrHigh - P.corrLow);
    return Math.min(1, Math.max(corrFloor, raw));
  };

  let cash = resume ? resume.cash : cfg.startingEquity;
  /** @type {any[]} */
  let positions = (resume?.positions ?? []).map((p) => ({ ...p }));
  /** @type {{ticker:string, stopDistance:number, score:number}[]} */
  let pendingEntries = (resume?.pendingEntries ?? []).map((e) => ({ ...e }));
  /** @type {{ticker:string, reason:string}[]} */
  let pendingExits = (resume?.pendingExits ?? []).map((e) => ({ ...e }));
  const trades = [];
  const equityCurve = [];

  let peak = resume?.peak ?? cfg.startingEquity;
  let brake = resume?.brake ?? false;
  let session = resume?.session ?? 0;

  /** Per-session snapshots for the forward log; null when tracing is off. */
  const traceSessions = trace ? [] : null;
  /** Fills and closes for the session being processed, flushed into its snapshot at the close. */
  let dayFills = [];
  let dayClosed = [];

  const exposureNow = () => positions.reduce((s, p) => s + p.shares * p.lastPrice, 0);

  const closePosition = (pos, price, date, reason) => {
    const exec = fill(price, 'sell', cfg);
    cash += pos.shares * exec - cfg.costs.commissionPerOrder;
    const pnl = (price - pos.entryPrice) * pos.shares - cfg.costs.commissionPerOrder * 2;
    const trade = {
      ticker: pos.ticker,
      entryDate: pos.entryDate,
      entryPrice: r4(pos.entryPrice),
      exitDate: date,
      exitPrice: r2(price),
      shares: pos.shares,
      reason,
      pnl: r2(pnl),
      rMultiple: pos.riskPerShare > 0 ? r2(pnl / (pos.riskPerShare * pos.shares)) : 0,
      holdBars: pos.barsHeld,
    };
    trades.push(trade);
    if (traceSessions) {
      dayFills.push({
        ticker: pos.ticker,
        side: 'sell',
        qty: r4(pos.shares),
        // `ref` is the bar price the order touched, `price` is what it actually got after
        // slippage, so a reader can see both and reconcile cash from `value`.
        ref: r4(price),
        price: r4(exec),
        value: r2(pos.shares * exec),
        // stop/target are standing intraday orders; everything else was queued at a close.
        from: reason === 'stop' || reason === 'target' ? reason : 'queue',
        reason,
      });
      dayClosed.push(trade);
    }
    positions = positions.filter((p) => p !== pos);
  };

  const queueExit = (ticker, reason) => {
    if (pendingExits.some((e) => e.ticker === ticker)) return;
    pendingExits.push({ ticker, reason });
  };

  for (const date of calendar) {
    // --- 1. Fills decided at the previous close ------------------------------
    for (const ex of pendingExits) {
      const pos = positions.find((p) => p.ticker === ex.ticker);
      const i = prep[ex.ticker]?.idx.get(date);
      if (!pos || i == null) continue;
      closePosition(pos, prep[ex.ticker].bars[i].open, date, ex.reason);
    }
    pendingExits = [];

    for (const pe of pendingEntries) {
      if (positions.length >= P.topK) break;
      if (positions.some((p) => p.ticker === pe.ticker)) continue;
      const i = prep[pe.ticker]?.idx.get(date);
      if (i == null) continue;

      const refPrice = prep[pe.ticker].bars[i].open;
      const price = fill(refPrice, 'buy', cfg);
      const equity = cash + exposureNow();
      if (equity <= 0) continue;

      const grossCap = ((equity * cfg.risk.maxExposurePct) / 100) * corrScaleFor(date);
      const headroom = Math.max(0, grossCap - exposureNow());

      // Volatility scaling: calm names get a larger share of the book than wild ones.
      let volScale = 1;
      if (P.volTargetPct > 0) {
        const volNow = prep[pe.ticker].series.vol[i];
        if (Number.isFinite(volNow) && volNow > 0) {
          const lo = P.volMinScale > 0 ? P.volMinScale : 0.5;
          const hi = P.volMaxScale > 0 ? P.volMaxScale : 1.5;
          volScale = Math.min(hi, Math.max(lo, P.volTargetPct / 100 / volNow));
        }
      }

      const perName = (grossCap / Math.max(1, P.topK)) * volScale;
      const riskDollars = ((equity * cfg.risk.riskPerTradePct) / 100) * volScale;

      const byRisk = pe.stopDistance > 0 ? riskDollars / pe.stopDistance : 0;
      const byExposure = Math.min(headroom, perName) / price;
      const shares = Math.floor(Math.min(byRisk, byExposure) * 10_000) / 10_000;
      const notional = shares * price;
      if (shares <= 0 || notional < cfg.risk.minNotional) continue;

      cash -= notional + cfg.costs.commissionPerOrder;
      if (traceSessions) {
        dayFills.push({
          ticker: pe.ticker,
          side: 'buy',
          qty: r4(shares),
          ref: r4(refPrice),
          price: r4(price),
          value: r2(shares * price),
          from: 'queue',
          reason: 'entry',
        });
      }
      positions.push({
        ticker: pe.ticker,
        shares,
        entryPrice: price,
        entryDate: date,
        stop: price - pe.stopDistance,
        target: P.targetR > 0 ? price + pe.stopDistance * P.targetR : null,
        riskPerShare: pe.stopDistance,
        barsHeld: 0,
        lastPrice: prep[pe.ticker].bars[i].close,
      });
    }
    pendingEntries = [];

    // --- 2. Intraday stop / target -------------------------------------------
    for (const pos of [...positions]) {
      const i = prep[pos.ticker]?.idx.get(date);
      if (i == null) continue;
      const bar = prep[pos.ticker].bars[i];
      pos.barsHeld += 1;
      pos.lastPrice = bar.close;

      if (bar.low <= pos.stop) {
        closePosition(pos, Math.min(bar.open, pos.stop), date, 'stop');
        continue;
      }
      if (pos.target != null && bar.high >= pos.target) {
        closePosition(pos, Math.max(bar.open, pos.target), date, 'target');
        continue;
      }
    }

    // --- 3. Mark the account, accrue interest, update the breaker -------------
    const exposure = exposureNow();
    const borrowed = Math.max(0, exposure - cash);
    if (borrowed > 0) cash -= borrowed * (cfg.risk.marginAprPct / 100) / 252;

    const equity = cash + exposure;
    peak = Math.max(peak, equity);
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (!brake && dd >= P.ddBrakePct) brake = true;
    else if (brake && dd <= P.ddBrakePct / 2) brake = false;

    equityCurve.push({ date, equity: r2(equity), exposure: r2(exposure), corrScale: r2(corrScaleFor(date) * 100) / 100 });

    // --- 4. Decisions at the close -------------------------------------------
    const bi = benchIdx.get(date);
    const regimeOk = bi != null && Number.isFinite(benchSma[bi]) && bench[bi].close > benchSma[bi];

    // Per-name trend break and time stop are checked every session.
    for (const pos of positions) {
      const i = prep[pos.ticker]?.idx.get(date);
      if (i == null) continue;
      const s = prep[pos.ticker].series;
      const close = prep[pos.ticker].bars[i].close;
      if (Number.isFinite(s.smaTrend[i]) && close < s.smaTrend[i]) {
        queueExit(pos.ticker, 'trend');
      } else if (P.maxHoldDays > 0 && pos.barsHeld >= P.maxHoldDays) {
        queueExit(pos.ticker, 'time');
      }
    }

    // Correlation trim: when names move together the book is riskier than its size suggests, so
    // the weakest holdings are sold until exposure is back inside the scaled cap.
    //
    // Known coupling: this is gated on the rule being enabled, not on the cap actually being
    // reduced, so at a scale of 1.0 the book can still be trimmed (and the trim suppresses that
    // session's rebalance). Switching the rule off is the only exactly inert setting. See
    // reports/bot2-multiple-testing.md — this is why a signal-free cap moves the result too.
    const exposureNow2 = exposureNow();
    const corrCap =
      (((cash + exposureNow2) * cfg.risk.maxExposurePct) / 100) * corrScaleFor(date);
    const needsTrim = corrOn && exposureNow2 > corrCap + 0.01;

    if (brake) {
      for (const pos of positions) queueExit(pos.ticker, 'brake');
    } else if (!regimeOk) {
      for (const pos of positions) queueExit(pos.ticker, 'regime');
    } else if (needsTrim) {
      const held = positions
        .map((pos) => {
          const i = prep[pos.ticker]?.idx.get(date);
          return { pos, mom: i == null ? -Infinity : prep[pos.ticker].series.mom[i] };
        })
        .sort((a, b) => (Number.isFinite(a.mom) ? a.mom : -Infinity) - (Number.isFinite(b.mom) ? b.mom : -Infinity));
      let projected = exposureNow2;
      for (const h of held) {
        if (projected <= corrCap + 0.01) break;
        queueExit(h.pos.ticker, 'corr');
        projected -= h.pos.shares * h.pos.lastPrice;
      }
    } else if (session % P.rebalanceDays === 0) {
      const ranked = [];
      for (const t of tickers) {
        const i = prep[t].idx.get(date);
        if (i == null) continue;
        const { bars, series } = prep[t];
        const bar = bars[i];
        const mom = series.mom[i];
        const trend = series.smaTrend[i];
        const atrNow = series.atr[i];
        if (!Number.isFinite(mom) || mom <= 0) continue;
        if (!Number.isFinite(trend) || bar.close <= trend) continue;
        if (!Number.isFinite(atrNow) || atrNow <= 0) continue;
        ranked.push({ ticker: t, score: mom, atr: atrNow });
      }
      ranked.sort((a, b) => b.score - a.score);
      const target = ranked.slice(0, P.topK);
      const targetSet = new Set(target.map((c) => c.ticker));

      for (const pos of positions) {
        if (!targetSet.has(pos.ticker)) queueExit(pos.ticker, 'rotate');
      }
      for (const c of target) {
        if (positions.some((p) => p.ticker === c.ticker)) continue;
        if (pendingExits.some((e) => e.ticker === c.ticker)) continue;
        if (pendingEntries.some((e) => e.ticker === c.ticker)) continue;
        pendingEntries.push({
          ticker: c.ticker,
          stopDistance: P.stopAtrMult * c.atr,
          score: c.score,
        });
      }
    }

    if (traceSessions) {
      const signals = [];
      for (const t of tickers) {
        const i = prep[t].idx.get(date);
        if (i == null) continue;
        const bar = prep[t].bars[i];
        const s = prep[t].series;
        const mom = s.mom[i];
        const trend = s.smaTrend[i];
        const atrNow = s.atr[i];
        const aboveTrend = Number.isFinite(trend) ? bar.close > trend : null;
        signals.push({
          ticker: t,
          close: r2(bar.close),
          momPct: Number.isFinite(mom) ? r2(mom * 100) : null,
          aboveTrend,
          eligible:
            Number.isFinite(mom) &&
            mom > 0 &&
            aboveTrend === true &&
            Number.isFinite(atrNow) &&
            atrNow > 0,
        });
      }
      signals.sort((a, b) => (b.momPct ?? -Infinity) - (a.momPct ?? -Infinity));
      signals.forEach((s, k) => {
        s.rank = k + 1;
      });

      traceSessions.push({
        date,
        session,
        regime: regimeOk ? 'on' : 'off',
        brake,
        equity: r2(equity),
        cash: r2(cash),
        exposure: r2(exposure),
        positions: positions.map((p) => ({
          ticker: p.ticker,
          shares: r4(p.shares),
          entryDate: p.entryDate,
          entryPrice: r4(p.entryPrice),
          stop: r4(p.stop),
          target: p.target == null ? null : r4(p.target),
          riskPerShare: r4(p.riskPerShare),
          lastPrice: r4(p.lastPrice),
          barsHeld: p.barsHeld,
        })),
        signals,
        /** The basket the ranking points at today, whether or not it is allowed to be bought. */
        basket: signals.filter((s) => s.eligible).slice(0, P.topK).map((s) => s.ticker),
        /** What will actually be submitted at the next open. */
        orders: [
          ...pendingExits.map((e) => ({ ticker: e.ticker, side: 'sell', reason: e.reason })),
          ...pendingEntries.map((e) => ({
            ticker: e.ticker,
            side: 'buy',
            stopDistance: r4(e.stopDistance),
          })),
        ],
        fills: dayFills,
        closed: dayClosed,
      });
      dayFills = [];
      dayClosed = [];
    }

    session += 1;
  }

  const last = calendar[calendar.length - 1];
  for (const pos of [...positions]) {
    const i = prep[pos.ticker]?.idx.get(last);
    if (i == null) continue;
    closePosition(pos, prep[pos.ticker].bars[i].close, last, 'end');
  }

  return { trades, equityCurve, calendar, params: P, sessions: traceSessions };
}
