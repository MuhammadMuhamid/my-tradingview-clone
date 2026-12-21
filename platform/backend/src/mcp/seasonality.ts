/**
 * Seasonality (R23 C2): what an instrument's own completed DAILY bars did in
 * each calendar year and month. Pure — no fetch, no clock of its own.
 *
 * Rules, each visible in the result so the view can say them:
 *
 * - Dates are MARKET dates (`marketDay` with the instrument's calendar
 *   convention): UTC days for crypto, New York dates for U.S. stocks, OANDA's
 *   17:00 New York day for FX/metals — the same dates the chart's daily bars
 *   carry. Only bars whose market date is before today's are used: the
 *   forming bar never enters a figure.
 * - Annual paths share one calendar axis: day of year on a leap-year template
 *   (1 March is always day 60), so years line up by date, not by bar count.
 *   A missing or closed day is simply absent from a path; nothing is filled.
 * - A path is the percentage change from the PREVIOUS year's last close. When
 *   that close is not in the data (the first year loaded, or a gap across the
 *   year end) the path starts from the year's first close and is marked
 *   partial with the date it starts — a part-year never passes as a year.
 * - A month's return is last close of the month over last close of the month
 *   before. Both closes must sit at their month's end (the last day for a
 *   24/7 market; within four calendar days for a market with trading hours,
 *   which closes on weekends and holidays). Otherwise the month is EXCLUDED
 *   with the reason; the current month is PARTIAL (to the latest close).
 *   Only complete months enter the statistics.
 * - Missing days are counted for 24/7 markets only (a closed day on a session
 *   market is not missing data). A count above zero is disclosed; a month
 *   whose two endpoint closes exist is still computed, because a return from
 *   close to close does not depend on the days between.
 *
 * Nothing here forecasts: the statistics describe past months, nothing more.
 */
import { marketDay, type CalendarConvention } from "../data/resolution";

const DAY_MS = 86_400_000;
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
/** Days before each month on a leap-year template. */
const LEAP_OFFSETS = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];
/** How far before a month's end its last close may be, for a market with trading hours. */
const SESSION_END_TOLERANCE_DAYS = 4;

export interface DailyBar { openTime: number; close: number }

export interface SeasonalityInput {
  bars: readonly DailyBar[];
  calendar: CalendarConvention;
  nowMs: number;
  /** A market with trading hours (stocks, FX, metals): closed days are expected. */
  sessionMarket: boolean;
}

export type PathBasis = "prior_year_close" | "first_close";
export type YearFlag = "current_year" | "starts_late" | "ends_early";

export interface YearPath {
  year: number;
  basis: PathBasis;
  /** The close every point is measured from, and its market date. */
  basisClose: number;
  basisDate: string;
  /** x = day of year on the leap template (0 = 1 Jan, 365 = 31 Dec); pct in percent. */
  points: { x: number; date: string; pct: number }[];
  firstDate: string;
  lastDate: string;
  /** Why this year is not a full calendar year of data, or empty when it is. */
  flags: YearFlag[];
  /** The whole year's return, percent — only for a complete year. */
  returnPct: number | null;
  /** 24/7 markets: calendar days of the covered span without a bar. */
  missingDays: number;
}

export type MonthStatus = "complete" | "partial" | "excluded";

export interface MonthCell {
  year: number;
  /** 0 = January. */
  month: number;
  status: MonthStatus;
  /** Percent; null when excluded. */
  returnPct: number | null;
  reason: string | null;
  missingDays: number;
}

export interface MonthStats {
  month: number;
  count: number;
  mean: number | null;
  median: number | null;
  /** Share of complete months with a positive return, percent. */
  positivePct: number | null;
  min: number | null;
  max: number | null;
}

export interface Seasonality {
  /** First and last market dates used (YYYY-MM-DD), or null with no usable bars. */
  start: string | null;
  end: string | null;
  years: YearPath[];
  cells: MonthCell[];
  stats: MonthStats[];
  /** Bars dropped: non-finite or non-positive close, or a second bar on one date. */
  droppedBars: number;
  /** The forming bar (today's market date), left out. */
  formingExcluded: boolean;
}

interface Day { day: number; y: number; m: number; d: number; close: number }

function civil(day: number): { y: number; m: number; d: number } {
  const date = new Date(day * DAY_MS);
  return { y: date.getUTCFullYear(), m: date.getUTCMonth(), d: date.getUTCDate() };
}

export function isoDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
}

/** Day of year on the leap-year template: 1 March is 60 in every year. */
export function templateDay(m: number, d: number): number {
  return LEAP_OFFSETS[m]! + d - 1;
}

function monthEndDay(y: number, m: number): number {
  return Math.floor(Date.UTC(y, m + 1, 0) / DAY_MS);
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Completed, de-duplicated, dated bars in ascending order. */
function usableDays(input: SeasonalityInput): { days: Day[]; dropped: number; forming: boolean } {
  const today = marketDay(input.nowMs, input.calendar);
  const byDay = new Map<number, Day>();
  let dropped = 0;
  let forming = false;
  for (const bar of input.bars) {
    if (!Number.isFinite(bar.close) || bar.close <= 0 || !Number.isFinite(bar.openTime)) { dropped++; continue; }
    const day = marketDay(bar.openTime, input.calendar);
    if (day >= today) { forming = true; continue; }
    if (byDay.has(day)) { dropped++; continue; }
    const { y, m, d } = civil(day);
    byDay.set(day, { day, y, m, d, close: bar.close });
  }
  return { days: [...byDay.values()].sort((a, b) => a.day - b.day), dropped, forming };
}

export function seasonality(input: SeasonalityInput): Seasonality {
  const { days, dropped, forming } = usableDays(input);
  const tolerance = input.sessionMarket ? SESSION_END_TOLERANCE_DAYS : 0;
  const today = marketDay(input.nowMs, input.calendar);
  const { y: thisYear, m: thisMonth } = civil(today);
  const empty: Seasonality = { start: null, end: null, years: [], cells: [], stats: statsOf([]),
    droppedBars: dropped, formingExcluded: forming };
  if (days.length === 0) return empty;

  // Last bar of every (year, month) present.
  const monthLast = new Map<string, Day>();
  const monthCount = new Map<string, number>();
  for (const day of days) {
    const key = `${day.y}-${day.m}`;
    monthLast.set(key, day);
    monthCount.set(key, (monthCount.get(key) ?? 0) + 1);
  }
  const atMonthEnd = (bar: Day | undefined): boolean =>
    bar !== undefined && monthEndDay(bar.y, bar.m) - bar.day <= tolerance;

  // ── years ──
  const byYear = new Map<number, Day[]>();
  for (const day of days) {
    const list = byYear.get(day.y) ?? [];
    list.push(day);
    byYear.set(day.y, list);
  }
  const years: YearPath[] = [];
  for (const [year, list] of [...byYear.entries()].sort((a, b) => a[0] - b[0])) {
    const prior = monthLast.get(`${year - 1}-11`);
    const fromPrior = atMonthEnd(prior);
    const basisDay = fromPrior ? prior! : list[0]!;
    const flags: YearFlag[] = [];
    if (!fromPrior) flags.push("starts_late");
    const last = list[list.length - 1]!;
    if (year === thisYear) flags.push("current_year");
    else if (!atMonthEnd(monthLast.get(`${year}-11`))) flags.push("ends_early");
    const first = list[0]!;
    // Through 31 Dec for a past year (trailing gaps count), through yesterday for this one.
    const spanEnd = year === thisYear ? today - 1 : Math.floor(Date.UTC(year, 11, 31) / DAY_MS);
    const missingDays = input.sessionMarket ? 0 : Math.max(0, (spanEnd - first.day + 1) - list.length);
    years.push({
      year, basis: fromPrior ? "prior_year_close" : "first_close",
      basisClose: basisDay.close, basisDate: isoDay(basisDay.day),
      points: list.map((day) => ({ x: templateDay(day.m, day.d), date: isoDay(day.day),
        pct: (day.close / basisDay.close - 1) * 100 })),
      firstDate: isoDay(first.day), lastDate: isoDay(last.day), flags,
      returnPct: flags.length === 0 ? (last.close / basisDay.close - 1) * 100 : null,
      missingDays,
    });
  }

  // ── months ──
  const cells: MonthCell[] = [];
  const firstDay = days[0]!;
  for (let y = firstDay.y, m = firstDay.m; y < thisYear || (y === thisYear && m <= thisMonth);) {
    const key = `${y}-${m}`;
    const end = monthLast.get(key);
    const prevKey = m === 0 ? `${y - 1}-11` : `${y}-${m - 1}`;
    const start = monthLast.get(prevKey);
    const current = y === thisYear && m === thisMonth;
    const count = monthCount.get(key) ?? 0;
    const span = current ? Math.max(0, (end ? end.day : today - 1) - Math.floor(Date.UTC(y, m, 1) / DAY_MS) + 1)
      : daysInMonth(y, m);
    const missingDays = input.sessionMarket ? 0 : Math.max(0, span - count);
    let cell: MonthCell;
    if (!atMonthEnd(start)) {
      cell = { year: y, month: m, status: "excluded", returnPct: null, missingDays,
        reason: start ? `previous month's last close is ${isoDay(start.day)}, not at its month end`
          : "no close for the end of the previous month" };
    } else if (!end) {
      cell = { year: y, month: m, status: "excluded", returnPct: null, missingDays,
        reason: current ? "no completed bar this month yet" : "no bars this month" };
    } else if (current) {
      cell = { year: y, month: m, status: "partial", returnPct: (end.close / start!.close - 1) * 100, missingDays,
        reason: `month in progress: to ${isoDay(end.day)}` };
    } else if (!atMonthEnd(end)) {
      cell = { year: y, month: m, status: "excluded", returnPct: null, missingDays,
        reason: `last close is ${isoDay(end.day)}, not at the month end` };
    } else {
      cell = { year: y, month: m, status: "complete", returnPct: (end.close / start!.close - 1) * 100, missingDays,
        reason: missingDays > 0 ? `${missingDays} day${missingDays === 1 ? "" : "s"} without a bar inside the month` : null };
    }
    cells.push(cell);
    if (m === 11) { y++; m = 0; } else m++;
  }

  return { start: isoDay(firstDay.day), end: isoDay(days[days.length - 1]!.day), years, cells,
    stats: statsOf(cells), droppedBars: dropped, formingExcluded: forming };
}

function statsOf(cells: readonly MonthCell[]): MonthStats[] {
  return MONTHS.map((_, month) => {
    const values = cells.filter((c) => c.month === month && c.status === "complete" && c.returnPct !== null)
      .map((c) => c.returnPct!);
    if (values.length === 0) return { month, count: 0, mean: null, median: null, positivePct: null, min: null, max: null };
    return {
      month, count: values.length,
      mean: values.reduce((a, b) => a + b, 0) / values.length,
      median: median(values),
      positivePct: (values.filter((v) => v > 0).length / values.length) * 100,
      min: Math.min(...values), max: Math.max(...values),
    };
  });
}

/** Daily bars to request: ten calendar years and a margin, bounded. */
export const SEASONALITY_BARS = 3700;

// ── R25 §3E: the average trajectory and point lookups for the seasonal chart ──
//
// Pure additions; nothing above changes. A year's value on template day `x`
// is its close on the latest market date at or before `x` (the cumulative
// change AS OF that date — on a weekend, a holiday or 29 February in a
// non-leap year it is the last close before it, never an interpolation).
// Before a year's first close it is 0 %: the basis is the previous year's
// last close, which is where every complete year starts.

/** A year's cumulative change as of template day `x`, with the market date it comes from. */
/** A year has a value at `day` only over the dates it covers (not before a part-year's first close, not after the year in progress). */
export function yearCovers(v: YearPath, day: number): boolean {
  return day >= (v.basis === "prior_year_close" ? 0 : v.points[0]!.x) && (v.flags.length === 0 || day <= v.points[v.points.length - 1]!.x);
}

/**
 * R25 review A2-1: the crosshair readout at ONE calendar day. The pointer is snapped once, and that
 * day is used for every year row, the Average and the label — never the raw fractional position for
 * some rows and the rounded day for others.
 */
export function seasonalReadout(years: readonly YearPath[], average: readonly { x: number; pct: number }[] | null, pointerDay: number): {
  day: number; rows: Array<{ year: number | "average"; pct: number }>;
} {
  const day = Math.max(0, Math.min(365, Math.round(pointerDay)));
  const rows: Array<{ year: number | "average"; pct: number }> = [];
  for (const v of years) {
    if (!yearCovers(v, day)) continue;
    const at = valueAt(v, day);
    if (at) rows.push({ year: v.year, pct: at.pct });
  }
  const avg = average?.[day];
  if (avg) rows.push({ year: "average", pct: avg.pct });
  return { day, rows };
}

export function valueAt(year: YearPath, x: number): { pct: number; date: string | null } | null {
  let found: YearPath["points"][number] | null = null;
  for (const p of year.points) { if (p.x <= x) found = p; else break; }
  if (found) return { pct: found.pct, date: found.date };
  if (year.basis === "prior_year_close" && year.points.length > 0) return { pct: 0, date: year.basisDate };
  return null;
}

/**
 * Years whose path can enter an average: COMPLETE calendar years only —
 * measured from the previous year's last close, ending at the year's end, not
 * the year in progress (`flags` empty) — inside the chosen range.
 */
export function averageEligible(years: readonly YearPath[], from: number, to: number): YearPath[] {
  return years.filter((y) => y.year >= from && y.year <= to && y.flags.length === 0 && y.points.length > 0);
}

/**
 * The mean of the eligible years' cumulative change on every template day
 * (0 … 365, 29 Feb included). Null when fewer than two years are eligible: a
 * one-year "average" is just that year.
 */
export function averagePath(eligible: readonly YearPath[]): { x: number; pct: number }[] | null {
  if (eligible.length < 2) return null;
  const out: { x: number; pct: number }[] = [];
  for (let x = 0; x <= 365; x++) {
    let sum = 0;
    for (const y of eligible) sum += valueAt(y, x)!.pct;
    out.push({ x, pct: sum / eligible.length });
  }
  return out;
}

/** "Mar 1" for a template day (leap template: day 59 is 29 Feb). */
export function templateLabel(x: number): string {
  let m = 11;
  while (m > 0 && LEAP_OFFSETS[m]! > x) m--;
  return `${MONTHS[m]} ${x - LEAP_OFFSETS[m]! + 1}`;
}

/**
 * R26 §2: the Seasonals headline — the year in progress against the average of the complete years at the
 * SAME calendar date, the best and worst complete year, and the sample behind the average (part-years and
 * the year in progress are counted, never averaged).
 */
export interface SeasonalSummary {
  current: { year: number; pct: number; asOf: string; x: number } | null;
  /** The average of the eligible years on the current year's latest date (null without ≥ 2 complete years). */
  averageAtDate: number | null;
  best: { year: number; pct: number } | null;
  worst: { year: number; pct: number } | null;
  complete: number[];
  partial: number[];
  up: number;
}
export function seasonalSummary(inRange: readonly YearPath[], eligible: readonly YearPath[], average: readonly { x: number; pct: number }[] | null): SeasonalSummary {
  const cur = inRange.find((y) => y.flags.includes("current_year") && y.points.length > 0) ?? null;
  const last = cur ? cur.points[cur.points.length - 1]! : null;
  const full = eligible.filter((y) => y.returnPct !== null);
  const sorted = [...full].sort((a, b) => b.returnPct! - a.returnPct!);
  return {
    current: cur && last ? { year: cur.year, pct: last.pct, asOf: last.date, x: last.x } : null,
    averageAtDate: last && average ? average[last.x]?.pct ?? null : null,
    best: sorted.length ? { year: sorted[0]!.year, pct: sorted[0]!.returnPct! } : null,
    worst: sorted.length > 1 ? { year: sorted[sorted.length - 1]!.year, pct: sorted[sorted.length - 1]!.returnPct! } : null,
    complete: full.map((y) => y.year),
    partial: inRange.filter((y) => y.flags.length > 0 && !y.flags.includes("current_year")).map((y) => y.year),
    up: full.filter((y) => y.returnPct! > 0).length,
  };
}
