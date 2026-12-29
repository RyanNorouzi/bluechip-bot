/**
 * Single source of truth for account size, risk limits, strategy parameters and costs.
 * Every number here is deliberate; change them one at a time and re-run the backtest.
 */

export const config = {
  /** Starting paper equity in dollars. */
  startingEquity: 575,

  /** Liquid, dividend-paying large caps. Keep the list small enough to monitor by hand. */
  universe: [
    'AAPL', 'MSFT', 'JNJ', 'KO', 'PG',
    'XOM', 'JPM', 'V', 'HD', 'MCD',
    'CAT', 'UNH',
  ],

  /** Long-only regime filter: no new longs while the index is below its 200-day average. */
  regime: {
    ticker: 'SPY',
    smaPeriod: 200,
  },

  strategy: {
    smaFast: 50,
    smaSlow: 200,
    smaPull: 20,
    rsiPeriod: 14,
    rsiMin: 30,
    rsiMax: 65,
    atrPeriod: 14,

    /** A pullback counts when a low in the last N bars came within this % of the 20-day SMA. */
    pullbackLookback: 3,
    pullbackTouchPct: 0.5,

    /** Don't chase: skip if price is more than this % above the 20-day SMA at signal time. */
    maxExtensionPct: 4,

    /** Initial stop = entry - stopAtrMult * ATR; target = entry + targetR * risk per share. */
    stopAtrMult: 2.5,
    targetR: 3,

    /**
     * Require the previous close to be at/below the 20-day average, so entry happens on a real
     * reclaim rather than mid-run. Cuts whipsaw re-entries.
     */
    requireCrossover: true,

    /**
     * Trend-break exit: 50 = close below 50-day, 200 = close below 200-day.
     * Tested: 200 exits every variant worse in both samples. Keep 50.
     */
    trendExitSma: 50,

    /**
     * Trail the stop at highestHigh - N * ATR once in profit. 0 disables trailing (fixed stop).
     * Tested: trailing 3 ATR cut returns in both samples; leave off unless you re-verify.
     */
    trailingAtrMult: 0,

    /**
     * Turnover controls. Diagnostics: median hold was 5 bars and 77% of trades exited on a
     * single close below the 50-day, so these exist to stop shaking positions out in noise.
     */
    /** Require N consecutive closes below the exit average before the trend exit fires. */
    exitConfirmBars: 1,
    /** Suppress the trend exit for the first N bars; the hard stop still applies. */
    minHoldBars: 0,
    /** Trend exit only when the position is above entry; losers are left to the stop. */
    trendExitOnlyInProfit: false,
    /** Bars to wait before re-entering the same ticker after an exit. */
    reentryCooldownBars: 0,
    /**
     * Minimum distance above the 50-day exit level at entry, in percent.
     * Entries near that level are exited by the first normal wobble: fills 0.15% above it
     * averaged -0.28R, while fills 3.25% above it averaged +1.17R.
     */
    minEntryDistancePct: 2,

    /** Time stop: close the position after this many trading days regardless. */
    maxHoldBars: 60,
  },

  risk: {
    /** Fraction of equity risked between entry and stop, per trade. */
    riskPerTradePct: 1.5,
    maxPositions: 4,

    /** Hard cap on gross exposure as a % of equity. 160 = 1.6x (margin used, but not 2x). */
    maxExposurePct: 160,

    /** Broker maintenance requirement (Reg T is typically 25%). */
    maintenanceMarginPct: 25,

    /** Refuse new entries when equity cushion above maintenance falls below this. */
    minCushionPct: 35,

    /** Annual margin interest charged on borrowed cash. */
    marginAprPct: 9,

    /** Halt new entries for the rest of the day if equity drops this much intraday. */
    maxDailyLossPct: 3,

    /** Don't open positions smaller than this (fees/spread make them pointless). */
    minNotional: 25,
  },

  /**
   * Day trading: buy an opening-range breakout, be flat before the close.
   * Runs on hourly bars because that is all the public endpoint will give for a multi-year
   * window (30m is limited to 60 days). No overnight exposure means no gap risk and no
   * margin interest — but also 7 bars a session, so intrabar path is unresolved (see engine).
   */
  dayTrade: {
    interval: '60m',
    /** Days of intraday history to request; 730 is the endpoint's limit at 60m. */
    historyDays: 730,

    /** Opening range = the first N bars of the session (1 = the 09:30-10:30 bar). */
    openingBars: 1,
    /** Entry needs a bar close this % above the opening-range high. 0 = at the high. */
    breakoutBufferPct: 0,
    /** Stop = opening-range low, but never wider than this many intraday ATRs... */
    stopAtrMult: 1,
    /** ...and never tighter than this % of the entry price. */
    minStopPct: 0.15,
    /** Target in multiples of the stop distance. */
    targetR: 2,

    /** Simultaneous intraday positions (they still share one account's buying power). */
    maxConcurrent: 2,

    /**
     * Day-trading buying power. Reg T allows 4x intraday only for pattern-day-trader accounts
     * (equity >= $25,000); below that it is 2x with a 3-round-trip budget per 5 sessions.
     *
     * Deliberately held at 100% (cash) despite 2x being legal: `npm run daytrade:sweep` ran the
     * ladder 100/150/200/300/400% and profit fell at every step (−24% → −67%), with a leverage
     * to-return correlation of −0.98 across both halves of the sample. When buying power (not
     * the risk budget) sets position size, margin multiplies a negative expectancy. Raise this
     * only after the rule shows a positive edge at 1x.
     */
    maxExposurePctUnderPdt: 100,
    maxExposurePctPdt: 400,
    pdtMinEquity: 25_000,
    pdtRoundTripsPer5Sessions: 3,
    /** Enforce the 3-per-5-sessions budget. Turning this off is fantasy at this balance. */
    enforcePdtLimit: true,
  },

  costs: {
    /** Half-spread + slippage per side, in basis points. 5 bps = 0.05%. */
    slippageBps: 5,
    /** Commission per order in dollars. Most blue-chip brokers are 0. */
    commissionPerOrder: 0,
  },

  data: {
    /** Years of daily history to pull. */
    years: 5,
    /** Reuse the on-disk cache for this many hours before refetching. */
    cacheHours: 4,
  },
};

export const paths = {
  data: 'data',
  state: 'state/paper.json',
  reports: 'reports',
};
