import { INTERVAL_MS, type Candle, type Interval } from "../types/market";
import type {
  EquityAdjustmentMode, EquityCorporateAction, EquitySessionMode, EquitySessionPhase,
  MarketCalendarDay,
} from "./provider";

const ET_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});

export function equityCalendarDate(epochMs: number): string {
  const parts = Object.fromEntries(ET_DATE.formatToParts(new Date(epochMs))
    .filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function instant(value: string, label: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`invalid ${label} instant: ${JSON.stringify(value)}`);
  return parsed;
}

export function validateMarketCalendar(days: readonly MarketCalendarDay[]): MarketCalendarDay[] {
  const seen = new Set<string>();
  return [...days].sort((a, b) => a.date.localeCompare(b.date)).map((day) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day.date) || equityCalendarDate(instant(day.open, "market open")) !== day.date ||
        equityCalendarDate(instant(day.close, "market close")) !== day.date || instant(day.open, "market open") >= instant(day.close, "market close")) {
      throw new Error(`invalid US equity calendar day: ${JSON.stringify(day)}`);
    }
    if (seen.has(day.date)) throw new Error(`duplicate US equity calendar day: ${day.date}`);
    seen.add(day.date);
    return { date: day.date, open: new Date(instant(day.open, "market open")).toISOString(),
      close: new Date(instant(day.close, "market close")).toISOString() };
  });
}

/**
 * Alpaca's calendar gives exact regular-session instants, including DST and
 * early closes. Pre-market is exactly 04:00 ET (5.5h before the 09:30 open)
 * and after-hours ends at 20:00 ET (10.5h after that open). Deriving both from
 * the provider open preserves the day's actual UTC offset without a home-grown
 * timezone table.
 */
export function equitySessionPhase(epochMs: number,
  days: readonly MarketCalendarDay[]): EquitySessionPhase {
  const day = days.find((item) => item.date === equityCalendarDate(epochMs));
  if (!day) return "closed";
  const open = instant(day.open, "market open");
  const close = instant(day.close, "market close");
  const preOpen = open - 5.5 * 3_600_000;
  const afterClose = open + 10.5 * 3_600_000;
  if (epochMs >= open && epochMs < close) return "regular";
  if (epochMs >= preOpen && epochMs < open) return "pre";
  if (epochMs >= close && epochMs < afterClose) return "after";
  return "closed";
}

export function phaseIncluded(phase: EquitySessionPhase, mode: EquitySessionMode): boolean {
  if (phase === "closed") return false;
  if (mode === "all") return true;
  if (mode === "regular") return phase === "regular";
  return phase === "pre" || phase === "after";
}

/** Daily-and-above bars are one provider aggregate per trading date, not intraday buckets. */
export function isDailyOrAbove(interval: Interval): boolean {
  return INTERVAL_MS[interval] >= 86_400_000;
}

const HOUR = 3_600_000;

/** The [start, end) instants of each session phase on one calendar day. */
function phaseRanges(day: MarketCalendarDay): Record<Exclude<EquitySessionPhase, "closed">, [number, number]> {
  const open = instant(day.open, "market open");
  const close = instant(day.close, "market close");
  return { pre: [open - 5.5 * HOUR, open], regular: [open, close], after: [close, open + 10.5 * HOUR] };
}

function modePhases(mode: EquitySessionMode): readonly Exclude<EquitySessionPhase, "closed">[] {
  return mode === "regular" ? ["regular"] : mode === "extended" ? ["pre", "after"] : ["pre", "regular", "after"];
}

/**
 * Whether an intraday bar [openTime, openTime + step) holds any trading of a
 * phase the mode includes. Classified by OVERLAP, not by the bar's start: a
 * clock-aligned 09:00 ET hourly bar carries 09:30–10:00 regular-session
 * trading, so a regular-session chart keeps it (B-08 / X-15). That bar also
 * holds 09:00–09:30 pre-market prints; that is the provider's aggregation and
 * is not split here.
 */
export function intradayBarInSession(openTime: number, stepMs: number, mode: EquitySessionMode,
  days: readonly MarketCalendarDay[]): boolean {
  // Every phase lies inside one New York calendar date (04:00–20:00 ET), and
  // an intraday bucket starts on that date, so only the bar's own day counts.
  const date = equityCalendarDate(openTime);
  const day = days.find((item) => item.date === date);
  if (!day) return false;
  const end = openTime + stepMs;
  const ranges = phaseRanges(day);
  return modePhases(mode).some((phase) => {
    const [from, to] = ranges[phase];
    return openTime < to && end > from;
  });
}

/**
 * The bars a session mode keeps.
 *
 * Daily-and-above bars are exempt from the intraday filter: Alpaca stamps a
 * daily bar at 00:00 America/New_York of its trading date, which no session
 * phase contains, so the old start-time filter dropped every one. They are
 * kept when their trading date is on the provider calendar.
 */
export function filterEquitySessionBars(rows: readonly Candle[], mode: EquitySessionMode,
  days: readonly MarketCalendarDay[], interval?: Interval): Candle[] {
  const step = interval ? INTERVAL_MS[interval] : null;
  if (interval && isDailyOrAbove(interval)) {
    const dates = new Set(days.map((day) => day.date));
    return rows.filter((row) => dates.has(equityCalendarDate(row.openTime)));
  }
  return rows.filter((row) => step === null
    ? phaseIncluded(equitySessionPhase(row.openTime, days), mode)
    : intradayBarInSession(row.openTime, step, mode, days));
}

/**
 * Closed nights, weekends and holidays never enter the denominator.
 *
 * Intraday: the clock-aligned buckets that start inside [startMs, endMs] and
 * overlap an included phase — the same rule `filterEquitySessionBars` keeps
 * bars by, so a complete series is complete. Daily: one per trading date
 * whose 00:00 ET stamp (open − 9.5 h) lies in [startMs, endMs].
 */
export function expectedEquityBars(days: readonly MarketCalendarDay[], interval: Interval,
  startMs: number, endMs: number, mode: EquitySessionMode): number {
  const step = INTERVAL_MS[interval];
  if (isDailyOrAbove(interval)) {
    return days.filter((day) => {
      const stamp = instant(day.open, "market open") - 9.5 * HOUR;
      return stamp >= startMs && stamp <= endMs;
    }).length;
  }
  const buckets = new Set<number>();
  for (const day of days) {
    const ranges = phaseRanges(day);
    for (const phase of modePhases(mode)) {
      const [from, to] = ranges[phase];
      for (let bucket = Math.floor(from / step) * step; bucket < to; bucket += step) {
        if (bucket >= startMs && bucket <= endMs) buckets.add(bucket);
      }
    }
  }
  return buckets.size;
}

function actionApplies(mode: EquityAdjustmentMode, action: EquityCorporateAction): boolean {
  return mode === "all" || (mode === "split" && action.type === "split") ||
    (mode === "dividend" && action.type === "dividend");
}

/**
 * Deterministic replay from raw bars. Splits scale historical OHLC inversely
 * and volume directly. Cash dividends use the last raw close before ex-date
 * as the explicit reference, then scale earlier OHLC by (close-cash)/close.
 */
export function replayCorporateActions(rawBars: readonly Candle[], actions: readonly EquityCorporateAction[],
  mode: EquityAdjustmentMode): { bars: Candle[]; actionIds: string[] } {
  let bars = rawBars.map((bar) => ({ ...bar }));
  const used: string[] = [];
  if (mode === "raw") return { bars, actionIds: used };
  for (const action of [...actions].filter((item) => actionApplies(mode, item))
      .sort((a, b) => a.exDate.localeCompare(b.exDate) || a.id.localeCompare(b.id))) {
    if (action.dataQuality !== "complete") continue;
    const prior = bars.filter((bar) => equityCalendarDate(bar.openTime) < action.exDate);
    if (prior.length === 0) continue;
    let priceFactor: number | null = null;
    let volumeFactor = 1;
    if (action.type === "split" && Number.isFinite(action.splitRatio) && action.splitRatio! > 0) {
      priceFactor = 1 / action.splitRatio!;
      volumeFactor = action.splitRatio!;
    } else if (action.type === "dividend" && Number.isFinite(action.cashAmount) && action.cashAmount! >= 0) {
      const reference = prior[prior.length - 1]!.close;
      const factor = (reference - action.cashAmount!) / reference;
      if (Number.isFinite(factor) && factor > 0) priceFactor = factor;
    }
    if (priceFactor === null) continue;
    bars = bars.map((bar) => equityCalendarDate(bar.openTime) < action.exDate ? {
      ...bar, open: bar.open * priceFactor!, high: bar.high * priceFactor!,
      low: bar.low * priceFactor!, close: bar.close * priceFactor!, volume: bar.volume * volumeFactor,
    } : bar);
    used.push(action.id);
  }
  return { bars, actionIds: used };
}

export class EquitySemanticError extends Error {
  readonly status = 422;
}

export function assertEquityPricePurpose(adjustment: EquityAdjustmentMode,
  purpose: "chart" | "study" | "alert" | "execution", session: EquitySessionMode): void {
  if ((purpose === "execution" || purpose === "alert") && adjustment !== "raw") {
    throw new EquitySemanticError(`${purpose} prices must be raw; adjusted bars cannot silently substitute for ${purpose} evaluation`);
  }
  if (purpose === "alert" && session !== "regular") {
    throw new EquitySemanticError("equity alerts are regular-session-only until extended-hours alert evaluation is explicitly supported");
  }
}
