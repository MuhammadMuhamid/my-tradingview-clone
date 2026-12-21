/**
 * Standard pivot table for the Technicals view (R23 C1): Classic, Fibonacci,
 * Camarilla, Woodie and DeMark, R3…S3, from the genuine previous COMPLETED
 * period. Pivots are outside the Technical Ratings — they cast no vote.
 *
 * Definitions: https://www.tradingview.com/support/solutions/43000521824-pivot-points-standard/
 * (checked 2026-12-20). Classic, Fibonacci, Camarilla and Woodie are the
 * canonical `pivotLevels` in `lib/ta/core` — the same arithmetic the chart's
 * Pivot Points study and the pivot alerts use — so there is one implementation.
 * Woodie is the documented variant: previous high and low with the CURRENT
 * period's open, and is unavailable until that open exists. DeMark has only
 * P, R1 and S1; its other rows are undefined and shown as such.
 *
 * Auto period, as TradingView's built-in Pivot Points Standard source resolves
 * it (`autoAnchor`; the chart study's `pivotPeriodFor` uses the same rule):
 * chart timeframe ≤ 15 minutes → daily pivots; above 15 minutes and below a
 * day → weekly; 1D → monthly; weekly and monthly → yearly (R26-D1; was
 * monthly, from the help page's "1 day and above" summary).
 */
import { pivotLevels, type Period } from "../ta/core";

export type PivotMethod = "Classic" | "Fibonacci" | "Camarilla" | "Woodie" | "DeMark";
export const PIVOT_METHODS: readonly PivotMethod[] = ["Classic", "Fibonacci", "Camarilla", "Woodie", "DeMark"];
export const PIVOT_ROWS = ["R3", "R2", "R1", "P", "S1", "S2", "S3"] as const;
export type PivotRow = (typeof PIVOT_ROWS)[number];

export interface PivotColumn {
  method: PivotMethod;
  /** Level → price; a row the method does not define is absent. */
  levels: Partial<Record<PivotRow, number>>;
  /** Why the whole column is unavailable, when it is. */
  unavailable?: string;
}

/** DeMark: X by the previous period's own open/close relation; P = X/4, R1 = X/2 − L, S1 = X/2 − H. */
export function demarkLevels(prev: Period): Partial<Record<PivotRow, number>> {
  const { open: o, high: h, low: l, close: c } = prev;
  if (![o, h, l, c].every(Number.isFinite)) return {};
  const x = c === o ? h + l + 2 * c : c > o ? 2 * h + l + c : h + 2 * l + c;
  return { P: x / 4, R1: x / 2 - l, S1: x / 2 - h };
}

function fromCore(period: Period, method: Exclude<PivotMethod, "DeMark">): Partial<Record<PivotRow, number>> {
  const out: Partial<Record<PivotRow, number>> = {};
  for (const lv of pivotLevels(period, method)) {
    if ((PIVOT_ROWS as readonly string[]).includes(lv.name)) out[lv.name as PivotRow] = lv.price;
  }
  return out;
}

/**
 * Every column of the table. `currentOpen` is the open of the period these
 * levels govern; null when it has not started (Woodie then has no levels).
 */
export function standardPivotTable(prev: Period, currentOpen: number | null): PivotColumn[] {
  return PIVOT_METHODS.map((method): PivotColumn => {
    if (method === "DeMark") return { method, levels: demarkLevels(prev) };
    if (method === "Woodie") {
      if (currentOpen === null || !Number.isFinite(currentOpen)) {
        return { method, levels: {}, unavailable: "Needs the current period's open" };
      }
      return { method, levels: fromCore({ ...prev, open: currentOpen }, "Woodie") };
    }
    return { method, levels: fromCore(prev, method) };
  });
}

export type PivotPeriod = "1d" | "1W" | "1M" | "12M";
export const PIVOT_PERIOD_LABEL: Record<PivotPeriod, string> = {
  "1d": "Daily", "1W": "Weekly", "1M": "Monthly", "12M": "Yearly",
};

/** The documented Auto pivot period for a chart timeframe of `intervalMs`. */
export function autoPivotPeriod(intervalMs: number): PivotPeriod {
  if (intervalMs <= 15 * 60_000) return "1d";
  if (intervalMs < 86_400_000) return "1W";
  if (intervalMs < 7 * 86_400_000) return "1M";
  return "12M";
}

export interface PeriodBar {
  openTime: number; closeTime: number;
  open: number; high: number; low: number; close: number;
  /** Calendar bars: daily bars found / trading days in the period, when fewer. */
  sourceBarCount?: number; expectedSourceBarCount?: number;
}

/**
 * The previous completed period and the current one's open, from bars OF the
 * pivot period (daily, weekly or monthly bars), as of `nowMs`.
 *
 * A bar whose close time has passed is complete. If the newest bar is still
 * forming it is the current period and the one before it is the source; if the
 * newest bar has closed, it is the source and the current period has no open
 * yet (Woodie unavailable). Null when no completed period exists.
 */
export function previousCompletedPeriod(
  bars: readonly PeriodBar[], nowMs: number,
): { prev: PeriodBar; currentOpen: number | null; currentStart: number | null } | null {
  if (bars.length === 0) return null;
  const last = bars[bars.length - 1]!;
  if (last.closeTime < nowMs) return { prev: last, currentOpen: null, currentStart: null };
  const prev = bars[bars.length - 2];
  if (!prev || prev.closeTime >= nowMs) return null;
  return { prev, currentOpen: last.open, currentStart: last.openTime };
}
