/**
 * The three windows of one run — in-sample, out-of-sample and the frozen
 * holdout — scored separately, or the reason the run cannot honestly split.
 * Moved from `backtester.ts` (PINEOPT-01) so the Pine worker thread, which
 * must not import the database, scores a search combination with the same
 * function as the native engine.
 */
import type { EquityPoint, BacktestMetrics } from "../types/backtest";
import type { BacktestSegments } from "./backtester";
import { computeSegmentMetrics } from "./metrics";
import { DEFAULT_HOLDOUT_FRACTION, splitWindows, type WindowSplit } from "./holdout";

/**
 * Review L3: a stock or FX run whose holdout window holds fewer bars than this
 * has no holdout score (the window can fall mostly on a weekend or holiday).
 */
export const MIN_SESSION_HOLDOUT_BARS = 10;

/** The three-window division of a finished run, or the reason there is none. */
export function computeSegments(
  covered: { startMs: number; endMs: number } | null,
  closed: Parameters<typeof computeSegmentMetrics>[0],
  equityCurve: EquityPoint[],
  initialCapital: number,
  qtyPctEquity: number,
  holdoutFraction: number | null | undefined,
  minHoldoutBars = 0,
  /**
   * PINEXS-01: "proportional" scores a percent-of-equity run by scaling each
   * window to `initialCapital` (see `computeSegmentMetrics`' `proportional`).
   * Only the Pine search passes it, for a run whose applied order size is a
   * percentage of equity. The native engine keeps its refusal: its sizing
   * can also be capped in cash, which proportional scaling would not honour.
   */
  rebase: "additive" | "proportional" = "additive",
): BacktestSegments {
  if (covered === null) {
    return { available: false, reason: "This run simulated no bars, so it has no window to divide." };
  }
  const proportional = rebase === "proportional" && qtyPctEquity > 0;
  if (qtyPctEquity > 0 && !proportional) {
    return {
      available: false,
      reason: "This run sizes each entry as a percentage of equity, so it compounds: "
        + "a later window's outcomes depend on how the earlier one performed, and scoring "
        + "the windows separately would produce numbers with no meaning. Re-run with a "
        + "fixed cash size to see the in-sample, out-of-sample and holdout split.",
    };
  }
  const fraction = holdoutFraction ?? undefined;
  let split: WindowSplit;
  try {
    split = splitWindows(covered, fraction === undefined ? {} : { holdoutFraction: fraction });
  } catch (error) {
    return { available: false, reason: (error as Error).message };
  }
  /** The account's equity just before `startMs`: the last point before it, else the starting capital. */
  const priorEquity = (startMs: number): number => {
    let prior = initialCapital;
    for (const p of equityCurve) {
      if (p.t >= startMs) break;
      prior = p.equity;
    }
    return prior;
  };
  const score = (
    w: { startMs: number; endMs: number }, inclusiveEnd = false,
  ): BacktestMetrics => computeSegmentMetrics(
    closed, equityCurve, initialCapital, w.startMs, w.endMs,
    proportional ? { qtyPctEquity, inclusiveEnd, proportional: { priorEquity: priorEquity(w.startMs) } }
      : { qtyPctEquity, inclusiveEnd },
  );
  // One equity point per simulated bar.
  const barsIn = (w: { startMs: number; endMs: number }, inclusiveEnd = false) => equityCurve
    .filter((p) => p.t >= w.startMs && (inclusiveEnd ? p.t <= w.endMs : p.t < w.endMs)).length;
  const bars = { inSample: barsIn(split.inSample), outOfSample: barsIn(split.outOfSample), holdout: barsIn(split.holdout, true) };
  if (bars.holdout < minHoldoutBars) {
    return {
      available: false,
      reason: `The holdout (the last ${Math.round((fraction ?? DEFAULT_HOLDOUT_FRACTION) * 100)}% of the dates) holds only `
        + `${bars.holdout} bar${bars.holdout === 1 ? "" : "s"} of trading on this market, fewer than ${minHoldoutBars}, `
        + "so it is not scored. Choose a longer range or a shorter timeframe.",
    };
  }
  return {
    available: true,
    split,
    inSample: score(split.inSample),
    outOfSample: score(split.outOfSample),
    // The LAST window closes at its end: `holdout.endMs` is the final simulated
    // bar, and a half-open window would score that bar in nothing at all while
    // it still counts toward the headline metrics.
    holdout: score(split.holdout, true),
    holdoutFraction: fraction ?? DEFAULT_HOLDOUT_FRACTION,
    bars,
    ...(proportional ? { rebase: "proportional" as const } : {}),
  };
}
