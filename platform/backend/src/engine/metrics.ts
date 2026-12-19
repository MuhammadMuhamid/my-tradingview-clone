import type { BacktestMetrics, EquityPoint, TradeRecord } from "../types/backtest";
import type { ClosedLeg } from "./broker";
import { ACTIVE_CORRECTIONS, type CorrectionSet } from "./corrections";

export function computeMetrics(
  closed: ClosedLeg[],
  equityCurve: EquityPoint[],
  initialCapital: number,
  commissionPaid: number,
  corrections: CorrectionSet = ACTIVE_CORRECTIONS
): BacktestMetrics {
  let grossProfit = 0;
  let grossLoss = 0;
  let wins = 0;
  let losses = 0;
  let scratches = 0;
  let pctSum = 0;
  let barsSum = 0;
  for (const t of closed) {
    const pnl = t.pnl ?? 0;
    /*
     * BE-10: a trade closing at EXACTLY zero is neither a win nor a loss, but
     * the test `pnl > 0` counted it as a loss — inflating `losingTrades` and
     * deflating `winRatePct`. Definitional rather than arithmetically wrong,
     * which is why it is behind a flag: turning it on changes published win
     * rates wherever an exact-zero trade exists.
     */
    if (pnl > 0) {
      grossProfit += pnl;
      wins++;
    } else if (corrections.zeroPnlIsScratch && pnl === 0) {
      scratches++;
    } else {
      grossLoss += -pnl;
      losses++;
    }
    /*
     * BE-05: `pnlPct` is raw price change while every neighbouring metric is
     * net of commission, so `avgTradePct` overstates per-trade edge by the
     * round-trip cost — about 0.2 percentage points at 0.1 % per side, which on
     * a strategy averaging +0.3 %/trade is most of the edge.
     *
     * The correction reads the commission the broker already attributed to this
     * leg, so it needs no cost model of its own and cannot disagree with one.
     */
    if (corrections.netAvgTrade) {
      const notional = t.entryPrice * Math.abs(t.qty);
      const netPct = notional > 0 ? ((t.pnl ?? 0) / notional) * 100 : (t.pnlPct ?? 0);
      pctSum += netPct;
    } else {
      pctSum += t.pnlPct ?? 0;
    }
    barsSum += t.exitBar - t.entryBar;
  }
  const netProfit = grossProfit - grossLoss;
  let maxDrawdownPct = 0;
  for (const pt of equityCurve) {
    if (pt.drawdownPct > maxDrawdownPct) maxDrawdownPct = pt.drawdownPct;
  }
  const total = closed.length;
  // With `zeroPnlIsScratch` off, `scratches` stays zero and every figure below
  // is bit-for-bit what it was.
  const decided = total - scratches;
  return {
    netProfit,
    netProfitPct: initialCapital !== 0 ? (netProfit / initialCapital) * 100 : 0,
    grossProfit,
    grossLoss,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
    totalTrades: total,
    winningTrades: wins,
    losingTrades: losses,
    // The win rate is over DECIDED trades: a scratch is excluded from the
    // denominator as well as the numerator, or excluding it from one only would
    // move the rate for the wrong reason.
    winRatePct: decided > 0 ? (wins / decided) * 100 : 0,
    maxDrawdownPct,
    avgTradePct: total > 0 ? pctSum / total : 0,
    avgBarsInTrade: total > 0 ? barsSum / total : 0,
    commissionPaid,
  };
}

/**
 * Metrics for a sub-window of a single backtest run — used to score in-sample
 * and out-of-sample segments separately without re-running the strategy.
 *
 * Valid ONLY because position sizing is fixed cash (qty_pct_equity = 0): trade
 * outcomes do not depend on account equity, so a later segment is unaffected by
 * how the earlier one performed. Each segment is rebased to `initialCapital`
 * and its drawdown is measured against its OWN running peak, using the stored
 * intrabar-low equity so the figure stays comparable to a full-run drawdown.
 */
export function computeSegmentMetrics(
  closed: ClosedLeg[],
  equityCurve: EquityPoint[],
  initialCapital: number,
  fromMs: number,
  toMs: number,
  opts: {
    /**
     * Include `toMs` itself.
     *
     * The windows are half-open so that a bar on a boundary belongs to exactly
     * one of them — right for the two internal edges, and wrong for the last.
     * `splitWindows` sets `holdout.endMs` to the final simulated bar's time, so
     * that bar's equity point, and any trade exiting on it, were scored in NO
     * window while still counting toward the headline metrics. The final
     * window closes at its end.
     */
    inclusiveEnd?: boolean;
    corrections?: CorrectionSet;
    /**
     * The `qty_pct_equity` the run used. Required for `assertSegmentValidity`
     * to do anything — a segment split is only meaningful under fixed-cash
     * sizing, and that precondition was documented in a comment and never
     * checked while `qty_pct_equity` remained a searchable live parameter.
     */
    qtyPctEquity?: number;
    /**
     * PINEXS-01: score a percent-of-equity run by PROPORTIONAL rebasing
     * instead of the additive one. Every point and leg of the window is
     * multiplied by `initialCapital / priorEquity`, where `priorEquity` is the
     * account's equity just before the window opens (the previous window's
     * last point, or `initialCapital` for the first). When each entry is sized
     * as a fixed percentage of the equity at that moment, the run from that
     * point on is the same run started with `priorEquity` scaled up or down,
     * so this gives exactly the window as if it began with `initialCapital`
     * (up to whole-unit rounding and minimum-order rules). Only a caller that
     * knows the run sized by percent of equity passes it; with it, the
     * fixed-cash precondition above does not apply.
     */
    proportional?: { priorEquity: number };
  } = {}
): BacktestMetrics {
  const corrections = opts.corrections ?? ACTIVE_CORRECTIONS;
  const within = (t: number): boolean => opts.inclusiveEnd === true ? t <= toMs : t < toMs;

  /*
   * BE-06, first half: assert the validity precondition instead of documenting
   * it. Under percent-of-equity sizing a later segment's outcomes DEPEND on how
   * the earlier one performed, so rebasing each segment to `initialCapital`
   * produces a number with no interpretation. Failing loudly is the only honest
   * option — a silently meaningless OOS figure is what selection then optimises
   * against.
   */
  const proportional = opts.proportional;
  if (proportional !== undefined && !(proportional.priorEquity > 0)) {
    throw new Error(`computeSegmentMetrics: proportional rebasing needs a positive prior equity, got ${proportional.priorEquity}`);
  }
  if (proportional === undefined && corrections.assertSegmentValidity && (opts.qtyPctEquity ?? 0) > 0) {
    throw new Error(
      `computeSegmentMetrics is valid only under fixed-cash sizing, but this run ` +
      `used qty_pct_equity=${opts.qtyPctEquity}. Segment (IS/OOS) metrics from a ` +
      "compounding run are meaningless; re-run with qty_pct_equity pinned to 0."
    );
  }

  /*
   * BE-06, second half: attribute a boundary-straddling trade by its EXIT.
   *
   * Membership was by entry time alone, so a trade opened on the last
   * in-sample bar and closed weeks into the out-of-sample window counted
   * WHOLLY as in-sample — and its out-of-sample price action, which is the
   * thing the split exists to hold back, contributed to the in-sample score.
   * Attributing by exit puts the trade in the window whose data decided it.
   */
  const scale = proportional === undefined ? 1 : initialCapital / proportional.priorEquity;
  const picked = corrections.assertSegmentValidity
    ? closed.filter((t) => {
        // A leg with no exit time is still open, so it belongs to no closed
        // segment. Falling back to the entry time would put it in the earlier
        // window on the strength of a decision that has not been made yet.
        const exit = t.exitTime;
        return exit !== null && exit !== undefined && exit >= fromMs && within(exit);
      })
    : closed.filter((t) => t.entryTime >= fromMs && within(t.entryTime));
  // Proportional: money amounts scale with the account; prices and percentages do not.
  const legs = proportional === undefined ? picked : picked.map((t) => ({
    ...t, qty: t.qty * scale, pnl: t.pnl === null ? null : t.pnl * scale, commission: (t.commission ?? 0) * scale,
  }));
  const pts = equityCurve.filter((p) => p.t >= fromMs && within(p.t));
  const base = pts.length > 0 ? pts[0]!.equity : initialCapital;
  let peak = initialCapital;
  const seg: EquityPoint[] = [];
  for (const p of pts) {
    const equity = proportional === undefined ? initialCapital + (p.equity - base) : p.equity * scale;
    const low = proportional === undefined ? initialCapital + ((p.low ?? p.equity) - base) : (p.low ?? p.equity) * scale;
    if (equity > peak) peak = equity;
    seg.push({
      t: p.t,
      equity,
      drawdownPct: peak > 0 ? ((peak - Math.min(equity, low)) / peak) * 100 : 0,
    });
  }
  const commission = legs.reduce((s, t) => s + (t.commission ?? 0), 0);
  const out = computeMetrics(legs, seg, initialCapital, commission, corrections);
  // Exit-reason tally, counted per ENTRY (partial TPs close one entry as several
  // legs, so a leg-based rate would misrepresent the trade).
  //
  // An entry counts as "stopped at a loss" only if it was stopped AND THE WHOLE
  // TRADE finished net-negative. Keying off the stopped LEG's P&L instead made
  // the rate overlap the win rate — a trade could bank TP1+TP2, have its runner
  // stopped for a smaller loss, finish up, and still be counted as a losing
  // stop-out. Measured on PUMPUSDT that inflated the figure to 56.1% against a
  // 59.8% win rate (116% combined) when only 40% of trades actually lost.
  // With this definition slLossRatePct can never exceed (100 - winRatePct).
  const byEntry = groupByEntry(legs);
  let stopped = 0, slLoss = 0, slProfit = 0, tpHit = 0, otherLoss = 0;
  for (const e of byEntry.values()) {
    if (e.stopped) {
      stopped++;
      // Losing stop-out vs a stop that still finished green (partials or the
      // trailing stop rescued it).
      if (e.pnl < 0) slLoss++; else slProfit++;
    }
    if (e.tp) tpHit++;
    if (!(e.pnl > 0) && !e.stopped) otherLoss++;
  }
  // Win rate and profit factor must share the SAME denominator as `trades`,
  // which is ENTRIES. computeMetrics scores legs, so with partial TPs on it
  // reported a leg win rate beside an entry count — measured 10.6 points apart
  // on ZEC. Leg-based values are kept for reference.
  const entry = entryFiguresOf(byEntry);
  out.legWinRatePct = out.winRatePct;
  out.legProfitFactor = out.profitFactor;
  out.winningTrades = entry.winningEntries;
  out.losingTrades = entry.losingEntries;
  out.winRatePct = entry.entryWinRatePct;
  out.profitFactor = entry.entryProfitFactor;
  Object.assign(out, entry);

  const n = byEntry.size;
  out.entries = n;
  out.slEntries = stopped;
  out.slLossEntries = slLoss;
  out.slProfitEntries = slProfit;
  out.tpEntries = tpHit;
  out.slRatePct = n > 0 ? (stopped / n) * 100 : 0;
  out.slLossRatePct = n > 0 ? (slLoss / n) * 100 : 0;
  out.slProfitRatePct = n > 0 ? (slProfit / n) * 100 : 0;
  // Losing entries that never touched the stop -- they exited at the take-profit
  // (or another exit rule) and STILL finished red once costs were taken. On a
  // wide-tick symbol the round trip can exceed a small R:R target: measured on
  // RIFUSDT 5m, 2 ticks is ~0.217% per side, so 5 of 49 losers were TP exits.
  // This is the term that makes the accounting close exactly:
  //   winRatePct + slLossRatePct + otherLossRatePct === 100
  out.otherLossEntries = otherLoss;
  out.otherLossRatePct = n > 0 ? (otherLoss / n) * 100 : 0;
  return out;
}

/** One entry's legs, folded together. */
interface EntryGroup {
  stopped: boolean;
  tp: boolean;
  /** Net P&L of every leg that closed this entry. */
  pnl: number;
  /** Entry notional summed over the legs, for a per-entry return. */
  notional: number;
  entryBar: number;
  lastExitBar: number;
}

/** Legs grouped by the entry that opened them (one position at a time, so the entry bar names it). */
function groupByEntry(legs: readonly ClosedLeg[]): Map<number, EntryGroup> {
  const byEntry = new Map<number, EntryGroup>();
  for (const t of legs) {
    const e = byEntry.get(t.entryBar) ?? {
      stopped: false, tp: false, pnl: 0, notional: 0, entryBar: t.entryBar, lastExitBar: t.exitBar,
    };
    const reason = String(t.exitReason ?? "");
    if (reason === "SL") e.stopped = true;
    else if (reason.startsWith("TP")) e.tp = true;
    e.pnl += t.pnl ?? 0;
    e.notional += t.entryPrice * Math.abs(t.qty);
    if (t.exitBar > e.lastExitBar) e.lastExitBar = t.exitBar;
    byEntry.set(t.entryBar, e);
  }
  return byEntry;
}

/**
 * The trade figures counted per ENTRY, under names that say so.
 *
 * ── Why both populations are stored, and why these have their own names ──
 *
 * `computeMetrics` scores exit LEGS, and that is a contract other code relies
 * on: the walk-forward selection reads `winRatePct` and `profitFactor` as
 * leg-based (`optimizer/selection.ts`, `OPT-04`). `computeSegmentMetrics`, on
 * the other hand, overwrites the same two fields with entry-based values. So a
 * result page that printed the headline beside its windows showed 242 trades
 * at a 17.4 % win rate — legs — above windows of 68 / 148 / 26 trades (legs
 * again) whose win rates were computed over 60 / 128 / 20 ENTRIES. Every row
 * mixed two denominators and no row said which.
 *
 * Changing what `winRatePct` means on the headline would silently move every
 * consumer that reads it, so it is left alone. These fields are added beside
 * it, on the headline and on every window, so a reader can be shown one
 * population everywhere and told which one it is.
 *
 * An entry is a win when the legs that closed it net positive; a scratch
 * entry counts as a loss, exactly as the window scoring has always counted it.
 */
export interface EntryFigures {
  entries: number;
  winningEntries: number;
  losingEntries: number;
  entryWinRatePct: number;
  /** Null when no entry lost (including when there were no entries). */
  entryProfitFactor: number | null;
  /** Mean net return per entry, as a % of that entry's notional. */
  avgEntryPct: number;
  /** Mean bars from entry to the entry's last exit. */
  avgBarsPerEntry: number;
}

function entryFiguresOf(byEntry: Map<number, EntryGroup>): EntryFigures {
  let wins = 0, gp = 0, gl = 0, pctSum = 0, barsSum = 0;
  for (const e of byEntry.values()) {
    if (e.pnl > 0) { wins++; gp += e.pnl; } else gl += -e.pnl;
    pctSum += e.notional > 0 ? (e.pnl / e.notional) * 100 : 0;
    barsSum += e.lastExitBar - e.entryBar;
  }
  const n = byEntry.size;
  return {
    entries: n,
    winningEntries: wins,
    losingEntries: n - wins,
    entryWinRatePct: n > 0 ? (wins / n) * 100 : 0,
    entryProfitFactor: gl > 0 ? gp / gl : null,
    avgEntryPct: n > 0 ? pctSum / n : 0,
    avgBarsPerEntry: n > 0 ? barsSum / n : 0,
  };
}

/** Entry-based figures for a set of closed legs — the headline's half of the pair above. */
export function entryFigures(legs: readonly ClosedLeg[]): EntryFigures {
  return entryFiguresOf(groupByEntry(legs));
}

/** Downsample the equity curve for storage/charting, keeping first/last points. */
/**
 * The stored (display) equity curve, at most about `maxPoints` points.
 *
 * R20-03A (owner V5: "preserve extrema when downsampling"): this used to keep
 * every Nth point, so a trough between two kept points vanished and a report
 * drawn from the stored curve could show a shallower drawdown than the run's
 * own (full-curve) figure. Now each bucket keeps, in time order, its highest
 * equity, its lowest point (by intrabar low) and its deepest drawdown, plus the
 * first and last points. Every metric is still computed from the FULL curve
 * before this (nativeRun, the Pine worker); only what is stored changes.
 */
export function downsampleEquity(curve: EquityPoint[], maxPoints = 2000): EquityPoint[] {
  if (curve.length <= maxPoints) return curve;
  // Up to three points per bucket: size the buckets so the total stays within maxPoints.
  const step = Math.ceil(curve.length / Math.max(1, Math.floor((maxPoints - 2) / 3)));
  const keep = new Set<number>([0, curve.length - 1]);
  for (let start = 0; start < curve.length; start += step) {
    const end = Math.min(curve.length, start + step);
    let hi = start, lo = start, dd = start;
    for (let i = start + 1; i < end; i++) {
      const p = curve[i]!;
      if (p.equity > curve[hi]!.equity) hi = i;
      if ((p.low ?? p.equity) < (curve[lo]!.low ?? curve[lo]!.equity)) lo = i;
      if (p.drawdownPct > curve[dd]!.drawdownPct) dd = i;
    }
    keep.add(hi); keep.add(lo); keep.add(dd);
  }
  return [...keep].sort((a, b) => a - b).map((i) => curve[i]!);
}

export function toTradeRecords(closed: ClosedLeg[]): TradeRecord[] {
  return closed.map(({ entryBar: _e, exitBar: _x, ...t }) => t);
}
