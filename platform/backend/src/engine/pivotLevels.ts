/**
 * Pivot point levels from a completed period's high, low, close and open.
 *
 * Shared by the built-in "Pivot Points Standard" indicator and by pivot alerts,
 * so a level an alert fires on is by construction the level the chart drew —
 * two implementations of the same arithmetic would eventually disagree, and the
 * user would be told price reached a line that is not where they can see it.
 *
 * Fibonacci is the type the user works from. It defines P and three levels
 * either side; S4/S5 and R4/R5 do not exist for it, which is why the level list
 * is per-type rather than a fixed eleven.
 *
 * ── Why this file is now a re-export ───────────────────────────────────────
 *
 * "By construction" used to mean "the browser has no pivot code at all", which
 * held only while the chart drew no pivots. Wave C draws them, so the
 * arithmetic moved verbatim into `src/ta/core.ts` — the canonical layer
 * mirrored byte for byte into the browser — and this module re-exports it.
 * Every existing importer is untouched, and `tests/taParity.test.ts` asserts
 * the two names are the same function object rather than two that agree today.
 */
export {
  PIVOT_TYPES, isPivotType, pivotLevels, nearestLevel, levelByName,
  type PivotType, type Period, type PivotLevel,
} from "../ta/core";
import { pivotPeriodBounds } from "../ta/core";
import { isInterval } from "../types/market";

// ── Pivot alert anchors (R26-D1) ────────────────────────────────────────────


/**
 * Calendar anchors a pivot alert may watch: ISO week (Monday 00:00 UTC),
 * calendar month, quarter and year — the periods the chart's Pivot Points
 * Standard draws with Weekly / Monthly / Quarterly / Yearly or "Auto" above
 * 15 minutes. They are not stored intervals: the runner folds them from closed
 * 1d bars on `pivotPeriodBounds`, the edges the chart uses.
 */
export const CALENDAR_PIVOT_ANCHORS = ["1w", "1M", "3M", "12M"] as const;
export type CalendarPivotAnchor = (typeof CALENDAR_PIVOT_ANCHORS)[number];
/** Stored intervals a pivot alert may watch (the dialog's Daily / 12h / 6h / 4h). */
export const INTERVAL_PIVOT_ANCHORS = ["1d", "12h", "6h", "4h"] as const;
export const PIVOT_ALERT_ANCHORS = [...INTERVAL_PIVOT_ANCHORS, ...CALENDAR_PIVOT_ANCHORS] as const;

export const isCalendarPivotAnchor = (v: string): v is CalendarPivotAnchor =>
  (CALENDAR_PIVOT_ANCHORS as readonly string[]).includes(v);
/**
 * What the runner can watch: any stored interval (alerts made before the
 * dialog narrowed its list keep working) or a calendar anchor.
 */
export const isPivotAlertAnchor = (v: string): boolean => isInterval(v) || isCalendarPivotAnchor(v);

/** How the alert text names an anchor: "1d" stays "1d"; "1M" is "monthly", never readable as one minute. */
export function pivotAnchorLabel(anchor: string): string {
  return ({ "1w": "weekly", "1M": "monthly", "3M": "quarterly", "12M": "yearly" } as Record<string, string>)[anchor] ?? anchor;
}

/** Completed calendar periods kept per alert anchor (the newest closed one, and the one before it). */
export const CALENDAR_PERIODS_KEPT = 2;
const NOMINAL_DAYS: Record<CalendarPivotAnchor, number> = { "1w": 7, "1M": 31, "3M": 92, "12M": 366 };
/** Daily bars to read so that `CALENDAR_PERIODS_KEPT` whole periods are covered, plus the forming one. */
export const dailyBarsForAnchor = (anchor: CalendarPivotAnchor): number =>
  NOMINAL_DAYS[anchor] * (CALENDAR_PERIODS_KEPT + 1);

export interface FoldedAnchorPeriod {
  open: number; high: number; low: number; close: number;
  /** The period's calendar start and its end − 1 ms (UTC). */
  openTime: number; closeTime: number;
}

/**
 * Whole COMPLETED calendar periods from closed daily bars, oldest first.
 *
 * A period counts only when it has ended (`end <= nowMs`) and, on a 24/7
 * market (`continuous`), when its last day's bar is in the read — a week
 * folded a second after Sunday's close but before that bar arrived would be
 * six days of it. The oldest group is dropped when the read starts after its
 * calendar start (a period cut by the read window is not the period). A
 * session market's period simply holds its trading days.
 */
export function foldCalendarAnchor(daily: readonly { openTime: number; closeTime: number; open: number; high: number;
  low: number; close: number }[], anchor: CalendarPivotAnchor, options: { nowMs: number; continuous: boolean }
): FoldedAnchorPeriod[] {
  const out: (FoldedAnchorPeriod & { firstOpen: number; lastClose: number; end: number })[] = [];
  for (const bar of daily) {
    if (!(bar.closeTime < options.nowMs)) continue; // a forming day is never part of a period
    const { start, end } = pivotPeriodBounds(bar.openTime, anchor);
    const current = out[out.length - 1];
    if (current && current.openTime === start) {
      current.high = Math.max(current.high, bar.high);
      current.low = Math.min(current.low, bar.low);
      current.close = bar.close;
      current.lastClose = bar.closeTime;
      continue;
    }
    out.push({ open: bar.open, high: bar.high, low: bar.low, close: bar.close, openTime: start, closeTime: end - 1,
      firstOpen: bar.openTime, lastClose: bar.closeTime, end });
  }
  if (out.length > 0 && out[0]!.firstOpen > out[0]!.openTime) out.shift();
  return out
    .filter((p) => p.end <= options.nowMs && (!options.continuous || p.lastClose + 1 >= p.end))
    .map(({ open, high, low, close, openTime, closeTime }) => ({ open, high, low, close, openTime, closeTime }));
}

/** The start of the anchor period containing `t`: a stored interval's epoch grid, or the calendar edge. */
export function anchorPeriodStart(t: number, anchor: string, intervalMs: number | undefined): number {
  if (isCalendarPivotAnchor(anchor)) return pivotPeriodBounds(t, anchor).start;
  return intervalMs ? Math.floor(t / intervalMs) * intervalMs : t;
}
