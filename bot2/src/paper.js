/**
 * Bot 2 — forward paper log.
 *
 * The point of this file is to produce evidence the backtest cannot: a record of what the bot
 * decided *before* it could know the answer. A backtest is re-runnable, so its results are always
 * conditional on the search that produced the parameters. A log is not — once written, a record
 * stays written.
 *
 * What makes that true, and how each part is enforced rather than assumed:
 *
 *   1. Append-only and chained. Records go to a JSONL file and nothing is rewritten. Each carries
 *      `prev` (the previous record's hash) and its own `hash`, so an edited, reordered or deleted
 *      record breaks the chain and `verifyLog` names the one that failed. The head is also mirrored
 *      outside the file (in `state/brain.json`) because a chain cannot see its own missing tail.
 *   2. Frozen policy. The genesis record pins the parameter and account-config hashes. Retraining
 *      changes the brain, and extending the log anyway would quietly turn a forward record into a
 *      backtest of whichever parameters came last, so it refuses instead.
 *   3. The account continues; it is never re-derived. Each append resumes from the last record's
 *      cash, holdings, rebalance clock, peak and queued orders. That matters because the market
 *      data does not sit still: an adjusted price series shifts every time a dividend goes ex, and
 *      a log rebuilt from today's prices would silently reshuffle every equity value before it.
 *      What was recorded stays recorded; only new sessions are added.
 *   4. `forward` is earned. A session is `forward: true` only when no later session's bar existed
 *      at write time — the one case where its orders provably predate their fills. Sessions filled
 *      in after a gap are kept with `forward: false` and counted separately.
 *
 * `replayCheck` is the separate question — "does today's data still reproduce the decisions that
 * were recorded?" — exposed as `paper --verify`. It compares the names bought and sold, not the
 * sizes, and it never writes anything.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { runBot2 } from './engine.js';
import { renderFreshness as renderFreshnessBlock } from './freshness.js';

export const LOG_VERSION = 1;

/** Keys that belong to the record envelope rather than to the trading payload. */
const ENVELOPE = ['type', 'version', 'seq', 'date', 'loggedAt', 'forward', 'prev', 'hash'];

const HERE = path.dirname(fileURLToPath(import.meta.url));

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * Key-sorted JSON, so a hash depends on values and not on insertion order. Without this, merely
 * rebuilding a record with the same fields in a different order would look like tampering.
 */
export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
    .join(',')}}`;
}

/** Identity of the trading policy: parameters plus the config that decides what a fill costs. */
export function policyHashes({ params, cfg }) {
  return {
    paramsHash: sha(stableStringify(params)).slice(0, 16),
    configHash: sha(
      stableStringify({
        startingEquity: cfg.startingEquity,
        benchmark: cfg.benchmark,
        universe: cfg.universe,
        risk: cfg.risk,
        costs: cfg.costs,
      }),
    ).slice(0, 16),
  };
}

/**
 * Fingerprint of the rules themselves — the code, not the account.
 *
 * Deliberately narrow: parameters and the trading config are already hashed by `policyHashes`,
 * so what is left to pin is the logic in `engine.js` (and the indicators it leans on). Hashing the
 * whole of `config.js` instead made a change to, say, a file *path* look like a change to the
 * strategy, and a warning that fires for bookkeeping is a warning people learn to ignore.
 *
 * It is reported per run rather than treated as a hard stop: a comment edit should not invalidate
 * a log, but a real change should show up rather than pass silently.
 */
export function engineFingerprint() {
  const files = [path.join(HERE, 'engine.js'), path.join(HERE, '..', '..', 'src', 'indicators.js')];
  const parts = files.map((f) => {
    try {
      return fs.readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  });
  return sha(parts.join('\u0000')).slice(0, 16);
}

export function hashRecord(rec) {
  const { hash, ...rest } = rec;
  return sha(stableStringify(rest));
}

export function sealRecord(rec, prevHash) {
  const body = { ...rec, prev: prevHash ?? null };
  return { ...body, hash: hashRecord(body) };
}

export function readLog(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const lines = raw.split('\n').filter((l) => l.trim());
  return lines.map((line, i) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`${file}: line ${i + 1} is not valid JSON`);
    }
  });
}

/**
 * Check the chain. With `anchor` ({length, head} kept outside the file) a truncated tail is
 * detectable too.
 */
export function verifyLog(records, { anchor = null } = {}) {
  if (!records.length) return { ok: false, records: 0, problem: 'log is empty' };
  const genesis = records[0];
  if (genesis.type !== 'genesis') {
    return {
      ok: false,
      records: records.length,
      index: 0,
      problem: 'the first record is not a genesis record',
    };
  }
  if (genesis.version !== LOG_VERSION) {
    return {
      ok: false,
      records: records.length,
      index: 0,
      problem: `log version ${genesis.version} is not ${LOG_VERSION}`,
    };
  }

  let prev = null;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if ((rec.prev ?? null) !== prev) {
      return {
        ok: false,
        records: records.length,
        index: i,
        problem: `record ${i} does not chain to record ${i - 1}`,
      };
    }
    if (hashRecord(rec) !== rec.hash) {
      return {
        ok: false,
        records: records.length,
        index: i,
        problem: `record ${i} has changed since it was written`,
      };
    }
    prev = rec.hash;
  }

  if (anchor && Number.isFinite(anchor.length)) {
    if (records.length < anchor.length) {
      return {
        ok: false,
        records: records.length,
        problem:
          `the log holds ${records.length} records but ${anchor.length} were written — ` +
          'records are missing',
      };
    }
    if (records.length === anchor.length && anchor.head && anchor.head !== prev) {
      return {
        ok: false,
        records: records.length,
        problem: 'the log was rewritten after its last recorded head',
      };
    }
  }

  return { ok: true, records: records.length, head: prev };
}

/** The trading payload of a session record, without its envelope. */
function sessionBody(s) {
  return {
    session: s.session,
    regime: s.regime,
    brake: s.brake,
    equity: s.equity,
    cash: s.cash,
    exposure: s.exposure,
    positions: s.positions,
    signals: s.signals,
    basket: s.basket,
    orders: s.orders,
    fills: s.fills,
    closed: s.closed,
  };
}

/**
 * Engine state that continues the logged account. `session + 1` keeps the rebalance cadence on the
 * same clock, and the orders queued at the last close go back into the queue so they fill at the
 * next open exactly as they would have.
 */
function resumeState(records, base) {
  const sessions = records.filter((r) => r.type === 'session');
  const last = sessions[sessions.length - 1];
  if (!last) return null;

  const peak = sessions.reduce((m, s) => Math.max(m, s.equity), base);
  const orders = last.orders ?? [];
  return {
    cash: last.cash,
    peak,
    brake: Boolean(last.brake),
    session: last.session + 1,
    positions: (last.positions ?? []).map((p) => ({ ...p })),
    pendingEntries: orders
      .filter((o) => o.side === 'buy')
      .map((o) => ({ ticker: o.ticker, stopDistance: o.stopDistance ?? 0, score: 0 })),
    pendingExits: orders
      .filter((o) => o.side === 'sell')
      .map((o) => ({ ticker: o.ticker, reason: o.reason ?? 'queue' })),
  };
}

/**
 * Extend the log to the data frontier.
 *
 * The first run writes a genesis record and one session at the frontier. Later runs resume the
 * logged account and append only the sessions that are missing, so nothing already written can be
 * changed by a restated price history.
 *
 * @returns {{records:any[], genesis:any, appended:any[], warnings:string[], frontier:string,
 *   sessions:any[], startDate:string, current:boolean}}
 */
/** A lock this old was left by a run that died; ignore it rather than block forever. */
const LOCK_STALE_MS = 15 * 60_000;

/**
 * One writer at a time.
 *
 * Now that the log extends itself on a schedule, two runs can overlap — a scheduled tick at 18:00
 * and a manual `npm run paper` at 18:01 both read the file, both see the same last session, and
 * both append it. The lock is a file created exclusively; the loser waits for the next tick, which
 * costs nothing because the tick is idempotent.
 */
function withLogLock(file, fn) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  let acquired = false;
  for (let attempt = 0; attempt < 2 && !acquired; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      fs.closeSync(fd);
      acquired = true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const age = Date.now() - fs.statSync(lock).mtimeMs;
      if (age < LOCK_STALE_MS) {
        throw new Error(
          `${lock} is held by another run (${Math.round(age / 1000)}s old). Nothing was written; ` +
            'the next tick will pick it up.',
        );
      }
      fs.unlinkSync(lock);
    }
  }
  if (!acquired) throw new Error(`could not take ${lock}`);
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lock);
    } catch {
      /* already gone */
    }
  }
}

export function advancePaperLog(options) {
  const { file = 'state/paper-log.jsonl' } = options;
  return withLogLock(file, () => appendSessions(options));
}

function appendSessions({
  barsByTicker,
  params,
  cfg,
  file = 'state/paper-log.jsonl',
  now = new Date(),
  since = null,
  anchor = null,
}) {
  const bench = barsByTicker?.[cfg.benchmark];
  if (!bench?.length) throw new Error(`missing benchmark ${cfg.benchmark}`);

  const calendar = bench.map((b) => b.date);
  const frontier = calendar[calendar.length - 1];

  const existing = readLog(file);
  if (existing.length) {
    const check = verifyLog(existing, { anchor });
    if (!check.ok) {
      throw new Error(
        `paper log is not usable — ${check.problem}. It is append-only on purpose: ` +
          'investigate before starting a new one with `paper --new`.',
      );
    }
  }

  const genesis = existing[0] ?? null;
  const hashes = policyHashes({ params, cfg });
  const warnings = [];
  if (genesis) {
    if (genesis.paramsHash !== hashes.paramsHash) {
      throw new Error(
        `the paper log is pinned to parameters ${genesis.paramsHash} but the brain now has ` +
          `${hashes.paramsHash}. A forward record stops being forward as soon as the policy ` +
          'changes underneath it — retrain in a separate log (`paper --new`) or restore the brain.',
      );
    }
    if (genesis.configHash !== hashes.configHash) {
      throw new Error(
        `the paper log is pinned to a different account configuration (${genesis.configHash} vs ` +
          `${hashes.configHash}). Changing starting equity, costs or the universe mid-log would ` +
          'make earlier records describe a different account.',
      );
    }
  }

  const logged = existing.filter((r) => r.type === 'session');
  const lastLogged = logged.length ? logged[logged.length - 1].date : null;

  if (lastLogged && lastLogged >= frontier) {
    return {
      records: existing,
      genesis,
      appended: [],
      warnings,
      frontier,
      sessions: [],
      startDate: genesis.startDate,
      current: true,
    };
  }

  const resume = resumeState(existing, cfg.startingEquity);
  const startDate = resume
    ? calendar.find((d) => d > lastLogged)
    : since && since <= frontier
      ? since
      : frontier;

  const res = runBot2({
    barsByTicker,
    params,
    cfg,
    startDate,
    trace: true,
    minSessions: 1,
    resume,
  });

  const stored = new Set(logged.map((r) => r.date));
  const appended = [];
  const records = [...existing];
  let prevHash = existing.length ? existing[existing.length - 1].hash : null;

  if (!genesis) {
    const g = sealRecord(
      {
        type: 'genesis',
        version: LOG_VERSION,
        loggedAt: now.toISOString(),
        startDate,
        ...hashes,
        engineHash: engineFingerprint(),
        startingEquity: cfg.startingEquity,
        benchmark: cfg.benchmark,
        universe: [...cfg.universe],
        note:
          'Forward paper record. Sessions marked forward:true were written before any later bar ' +
          'existed, so their orders could not have been informed by their own fills.',
      },
      null,
    );
    records.push(g);
    appended.push(g);
    prevHash = g.hash;
  }

  for (const s of res.sessions) {
    if (stored.has(s.date)) continue;
    const rec = sealRecord(
      {
        type: 'session',
        version: LOG_VERSION,
        seq: records.length,
        date: s.date,
        loggedAt: now.toISOString(),
        // True only when the data has nothing after this session: the orders below are a
        // prediction, not a description.
        forward: s.date === frontier,
        ...sessionBody(s),
      },
      prevHash,
    );
    records.push(rec);
    appended.push(rec);
    prevHash = rec.hash;
  }

  if (appended.length) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, appended.map((r) => `${JSON.stringify(r)}\n`).join(''));
  }

  return { records, genesis: records[0], appended, warnings, frontier, sessions: res.sessions, startDate, current: false };
}

/**
 * "Does today's data still reproduce the decisions that were recorded?"
 *
 * Names, not sizes: a restated price that nudges a share count is not a different decision, while
 * a different ticker bought or sold is. It never writes anything.
 */
export function replayCheck({ barsByTicker, params, cfg, file }) {
  const records = readLog(file);
  if (!records.length) return { checked: 0, differences: [] };
  const check = verifyLog(records);
  if (!check.ok) throw new Error(`cannot replay an unusable log — ${check.problem}`);

  const genesis = records[0];
  const res = runBot2({
    barsByTicker,
    params,
    cfg,
    startDate: genesis.startDate,
    trace: true,
    minSessions: 1,
  });

  const decisions = (rec) =>
    [
      ...(rec.orders ?? []).map((o) => `${o.side}:${o.ticker}`),
      ...(rec.fills ?? []).map((f) => `${f.side}:${f.ticker}`),
    ]
      .sort()
      .join(',');

  const stored = new Map(records.filter((r) => r.type === 'session').map((r) => [r.date, r]));
  const differences = [];
  let checked = 0;
  for (const s of res.sessions) {
    const rec = stored.get(s.date);
    if (!rec) continue;
    checked += 1;
    const a = decisions(rec);
    const b = decisions(s);
    if (a !== b) differences.push({ date: s.date, logged: a || '—', replayed: b || '—' });
  }
  return { checked, differences };
}

/**
 * Statistics for what the log actually holds.
 *
 * Deliberately no Sharpe. A forward log starts with a handful of sessions, and a ratio over twelve
 * days invites exactly the over-reading that `reports/bot2-multiple-testing.md` is about. Return,
 * drawdown, closed trades and the pre-registered count are statements about the record; a
 * risk-adjusted ratio would be a statement about the future.
 */
export function paperStats(records, cfg) {
  const genesis = records.find((r) => r.type === 'genesis') ?? null;
  const sessions = records.filter((r) => r.type === 'session');
  const base = genesis?.startingEquity ?? cfg.startingEquity;

  if (!sessions.length) {
    return { empty: true, genesis, sessions: 0, base, forward: 0, catchUp: 0 };
  }

  const last = sessions[sessions.length - 1];
  const forward = sessions.filter((s) => s.forward);
  const catchUp = sessions.length - forward.length;

  const curve = [{ date: null, equity: base }, ...sessions.map((s) => ({ date: s.date, equity: s.equity }))];
  let peak = -Infinity;
  let maxDD = 0;
  for (const p of curve) {
    peak = Math.max(peak, p.equity);
    if (peak > 0) maxDD = Math.max(maxDD, (peak - p.equity) / peak);
  }

  const firstForward = sessions.findIndex((s) => s.forward);
  const forwardBase = firstForward <= 0 ? base : sessions[firstForward - 1].equity;

  const trades = sessions.flatMap((s) => s.closed ?? []);
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));

  return {
    empty: false,
    genesis,
    sessions: sessions.length,
    forward: forward.length,
    catchUp,
    firstDate: sessions[0].date,
    lastDate: last.date,
    base,
    equity: last.equity,
    cash: last.cash,
    exposure: last.exposure,
    exposurePct: last.equity > 0 ? (last.exposure / last.equity) * 100 : 0,
    returnPct: last.equity > 0 ? (last.equity / base - 1) * 100 : 0,
    forwardBase,
    forwardReturnPct: last.equity > 0 ? (last.equity / forwardBase - 1) * 100 : 0,
    maxDrawdownPct: maxDD * 100,
    positions: last.positions ?? [],
    nextOrders: last.orders ?? [],
    basket: last.basket ?? [],
    regime: last.regime,
    trades: trades.length,
    winRatePct: trades.length ? (wins.length / trades.length) * 100 : 0,
    expectancyR: trades.length ? trades.reduce((s, t) => s + t.rMultiple, 0) / trades.length : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? null : 0,
    realizedPnl: trades.reduce((s, t) => s + t.pnl, 0),
    settledFills: sessions.reduce((n, s) => n + (s.fills ?? []).length, 0),
  };
}

const money = (n) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
const sign = (n, d = 2) => `${n >= 0 ? '+' : ''}${n.toFixed(d)}`;

/**
 * The comparison section: the same money in SPY over the log's own window.
 *
 * Kept as its own block rather than a column in the table above because a gap is only meaningful
 * next to the two numbers it came from, and because a missing benchmark is a normal state (no
 * cache, a stale cache, a session without a close) that should read as "not measured" rather than
 * quietly vanish from a report whose whole job is to say what is and is not known.
 */
function renderGapBlock(gap) {
  if (!gap) {
    return [
      '## Gap to SPY',
      '',
      'Not measured — the comparison was never attempted for this report.',
      '',
    ];
  }
  if (!gap.ok) {
    return [
      '## Gap to SPY',
      '',
      `Not measured — ${gap.reason}. The log is still the record it was; the comparison needs a`,
      'cached close for every session in it, and half a yardstick is worse than none.',
      '',
    ];
  }

  const window = gap.from === gap.to ? gap.from : `${gap.from} → ${gap.to}`;
  const lines = [
    '## Gap to SPY',
    '',
    `Both sides start from the same dollar — the account's equity, and that money bought into` +
      ` ${gap.ticker} at the first session's close. The index is read from \`data/${gap.ticker}.json\`,` +
      ' never fetched, so a line that is not there is missing rather than stale.',
    '',
    '| | |',
    '| --- | ---: |',
    `| Bot, ${window} | ${sign(gap.botPct)}% |`,
    `| ${gap.ticker}, same window | ${sign(gap.benchPct)}% |`,
    `| **Cumulative gap** | **${sign(gap.gapPp)} pp** |`,
    `| Weekly checkpoints | ${gap.weeks} · flags after ${gap.flagWeeks} behind |`,
    '',
  ];

  // The history, not just today: a gap that closed and reopened reads differently from one that
  // has been widening for a month, and six points fit on a line.
  if (gap.weeks > 1) {
    const recent = gap.weekly.slice(-6);
    lines.push(
      `${recent.length < gap.weeks ? `Last ${recent.length} of ${gap.weeks} weekly closes` : 'Weekly closes'}: ` +
        recent.map((p) => `${p.date.slice(5)} ${sign(p.gapPp)} pp`).join(' · '),
      '',
    );
  }

  if (gap.flagged) {
    lines.push(
      `> **Behind ${gap.ticker} ${gap.streak.weeks} weeks running** — the cumulative gap has been` +
        ` negative at every weekly close since ${gap.streak.since}, now ${sign(gap.gapPp)} pp (worst` +
        ` ${sign(gap.streak.worstPp)} pp). A month of trailing a rising index is either sizing or the` +
        ' wrong names; read the positions and the regime line above before changing the policy.',
      '',
    );
  }

  return lines;
}

/**
 * The terminal's version of the block above: one line, in the column of the paper summary it sits
 * in (`Equity:`, `Account:`), so a manual run does not need the report open to know where the
 * account stands against the index.
 *
 * Same number, same subtraction as `reports/bot2-forward.md` and the weekly digest — the gap comes
 * from `trackGap` and is only formatted here, so a manual run and the nightly one cannot disagree.
 * A benchmark that could not be read is printed with its reason rather than skipped: a summary that
 * silently drops the comparison reads like a week that matched the index.
 */
export function renderGapLine(gap) {
  // Padded to 9 so the value starts where the other labelled lines' values do.
  const label = `vs ${gap?.ticker ?? 'SPY'}:`.padEnd(9);
  if (!gap) return `${label} not measured — no sessions to compare yet`;
  if (!gap.ok) return `${label} not measured — ${gap.reason}`;
  const weeks = `${gap.weeks} week${gap.weeks === 1 ? '' : 's'}`;
  let line = `${label} ${sign(gap.benchPct)}% same window · cumulative gap ${sign(gap.gapPp)} pp over ${weeks}`;
  // Only when the run is long enough to be a finding — one red week is noise, not a trend.
  if (gap.flagged) line += ` · behind ${gap.streak.weeks} weeks running`;
  return line;
}

/**
 * The block `npm run paper` and `paper --status` print for a human: what the log holds, where the
 * account stands, what it is holding, and what it will do at the next open.
 *
 * Returns text rather than printing, so the layout is a thing a test can pin instead of something
 * only a terminal run can show. The CLI is a one-line wrapper around it; the columns (`Equity:`,
 * `Account:`, the gap line) are aligned by literal padding, which is exactly what drifts silently
 * when someone adds a longer label.
 */
export function renderPaperSummary({ records, stats, file, warnings = [], gap = null }) {
  const last = records[records.length - 1];
  const lines = [
    `Log:      ${file}  (${records.length} records, head ${last.hash.slice(0, 12)})`,
    `Genesis:  ${stats.genesis.loggedAt.slice(0, 10)} at ${stats.genesis.startDate}, ` +
      `params ${stats.genesis.paramsHash}, config ${stats.genesis.configHash}`,
  ];

  if (stats.empty) {
    lines.push('', 'No sessions logged yet — the next run after a close records the first one.');
    return lines.join('\n');
  }

  lines.push(
    `Sessions: ${stats.sessions} (${stats.forward} forward, ${stats.catchUp} catch-up)  ` +
      `${stats.firstDate} → ${stats.lastDate}`,
    `Equity:   ${money(stats.equity)}  ${sign(stats.returnPct)}% since genesis  ` +
      `(forward-only ${sign(stats.forwardReturnPct)}%)  max DD −${stats.maxDrawdownPct.toFixed(2)}%`,
    `Account:  ${money(stats.cash)} cash, ${money(stats.exposure)} exposure ` +
      `(${stats.exposurePct.toFixed(0)}%), regime ${String(stats.regime).toUpperCase()}`,
    renderGapLine(gap),
  );

  if (stats.trades) {
    lines.push(
      `Closed:   ${stats.trades} trades, win ${stats.winRatePct.toFixed(0)}%, ` +
        `${sign(stats.expectancyR)}R expectancy, ${money(stats.realizedPnl)} realised`,
    );
  }

  for (const p of stats.positions) {
    lines.push(
      `  hold    ${p.ticker.padEnd(6)} ${String(p.shares).padStart(9)} sh  ` +
        `entry ${money(p.entryPrice)}  last ${money(p.lastPrice)}  stop ${money(p.stop)}  ${p.barsHeld} bars`,
    );
  }

  if (stats.basket?.length) {
    lines.push(`Basket:   ${stats.basket.join(', ')}`);
  }

  const orders = stats.nextOrders.length
    ? stats.nextOrders.map((o) => `${o.side} ${o.ticker}${o.reason ? ` (${o.reason})` : ''}`).join('; ')
    : stats.regime === 'off'
      ? 'none — regime off, so the basket was not bought'
      : 'none — no rotation due and no exit triggered';
  lines.push(`Next open: ${orders}`);

  for (const w of warnings) lines.push('', `WARNING: ${w}`);

  return lines.join('\n');
}

/** Markdown summary written next to the other Bot 2 reports. */
export function renderForwardReport({ stats, records, file, warnings = [], freshness = null, gap = null }) {
  const g = stats.genesis;
  const lines = [
    '# Bot 2 — forward paper log',
    '',
    `Log: \`${file}\`  ·  ${records.length} records  ·  head \`${records[records.length - 1].hash.slice(0, 12)}\``,
    '',
    'Generated by `npm run paper`. Records are append-only and hash-chained; nothing below is a',
    "backtest. A session marked **forward** was written before any later session's bar existed, so",
    'its orders could not have been informed by their own fills. Catch-up sessions (written late,',
    'after a gap) are counted separately — keep the log current for that count to mean anything.',
    '',
    `Genesis: ${g.loggedAt.slice(0, 10)}, first session ${g.startDate}, params \`${g.paramsHash}\`, ` +
      `config \`${g.configHash}\`, engine \`${g.engineHash}\`, starting equity ${money(g.startingEquity)}`,
    '',
  ];

  if (warnings.length) {
    lines.push('## Warnings', '', ...warnings.map((w) => `- ${w}`), '');
  }

  // Before the numbers: whether they are still being produced at all.
  if (freshness) {
    lines.push(renderFreshnessBlock(freshness));
  }

  if (stats.empty) {
    lines.push(
      '**No sessions logged yet.** Run `npm run paper` on a trading day after the close to record',
      "that session's signals and the orders for the next open.",
      '',
    );
    return lines.join('\n');
  }

  lines.push(
    '## Where it stands',
    '',
    '| | |',
    '| --- | ---: |',
    `| Sessions logged | ${stats.sessions} (${stats.forward} forward, ${stats.catchUp} catch-up) |`,
    `| Window | ${stats.firstDate} → ${stats.lastDate} |`,
    `| Equity | ${money(stats.equity)} (${sign(stats.returnPct)}% since genesis) |`,
    `| Forward-only return | ${sign(stats.forwardReturnPct)}% |`,
    `| Max drawdown | ${stats.maxDrawdownPct.toFixed(2)}% |`,
    `| Cash / exposure | ${money(stats.cash)} / ${money(stats.exposure)} (${stats.exposurePct.toFixed(0)}%) |`,
    `| Closed trades | ${stats.trades} · win ${stats.winRatePct.toFixed(0)}% · ${sign(stats.expectancyR)}R · ${money(stats.realizedPnl)} |`,
    `| Fills settled | ${stats.settledFills} |`,
    '',
    `Regime at the last close: **${String(stats.regime).toUpperCase()}**.`,
    '',
  );

  lines.push(...renderGapBlock(gap));

  if (stats.positions.length) {
    lines.push(
      '## Open positions',
      '',
      '| Ticker | Shares | Entry | Last | Stop | Target | Bars |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const p of stats.positions) {
      lines.push(
        `| ${p.ticker} | ${p.shares} | ${money(p.entryPrice)} | ${money(p.lastPrice)} | ` +
          `${money(p.stop)} | ${p.target == null ? '—' : money(p.target)} | ${p.barsHeld} |`,
      );
    }
    lines.push('');
  } else {
    lines.push('## Open positions', '', 'Flat.', '');
  }

  lines.push('## Orders for the next open', '');
  if (stats.nextOrders.length) {
    lines.push('| Ticker | Side | Why |', '| --- | --- | --- |');
    for (const o of stats.nextOrders) {
      lines.push(`| ${o.ticker} | ${o.side} | ${o.reason ?? 'rebalance entry'} |`);
    }
  } else if (stats.regime === 'off') {
    lines.push(
      `None. The regime filter is off, so no new risk was taken even though the ranking pointed at ` +
        `${stats.basket.join(', ') || 'nothing'}.`,
    );
  } else {
    lines.push('None — no rotation due and no exit triggered.');
  }
  lines.push('');

  lines.push(
    '## What this does and does not prove',
    '',
    '- It is genuinely out-of-sample: the records were written before their outcomes existed, and',
    '  the chain shows nothing was edited afterwards.',
    '- It is not statistically meaningful yet. A few weeks of sessions cannot separate this from',
    '  noise; the value is that the count only grows in one direction.',
    '- The policy is frozen at the genesis parameters. Retraining changes the brain, so it belongs',
    '  in a new log — `npm run paper -- --new` archives this one and starts again.',
    '- `npm run paper -- --verify` re-derives the log from genesis and reports any date where the',
    '  names bought or sold would now differ. It never rewrites a record.',
    '',
  );

  return lines.join('\n');
}

/**
 * Move an existing log aside so a new one can start under a new policy. Rename only — the old
 * records are kept exactly as written, which is the point of them.
 */
export function archivePaperLog(file, now = new Date()) {
  if (!fs.existsSync(file)) return null;
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dest = file.replace(/\.jsonl$/, `-${stamp}.jsonl`);
  fs.renameSync(file, dest);
  return dest;
}
