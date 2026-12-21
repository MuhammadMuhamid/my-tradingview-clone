import { INTERVAL_MS, type Candle, type Interval } from "../types/market";
import type {
  EquityAdjustmentMode, EquityCorporateAction, EquitySessionMode, EquitySessionPhase,
  MarketCalendarDay,
} from "./provider";

const ET_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});

function formatEtDate(epochMs: number): string {
  const parts = Object.fromEntries(ET_DATE.formatToParts(new Date(epochMs))
    .filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/*
 * R25 perf: this ran (Intl formatToParts) for every bar of an equity history,
 * twice or more per bar. Since 1970 New York's offset from UTC is a whole number
 * of hours and changes only on an hour boundary, so every instant of one UTC hour has
 * the same New York date: the date is kept per UTC hour.
 */
const HOUR_MS = 3_600_000;
const etDateByHour = new Map<number, string>();
export function equityCalendarDate(epochMs: number): string {
  // Before 1970 is never cached: New York kept local mean time (−4:56:02) until 1883.
  if (!Number.isFinite(epochMs) || epochMs < 0) return formatEtDate(epochMs);
  const hour = Math.floor(epochMs / HOUR_MS);
  let date = etDateByHour.get(hour);
  if (date === undefined) {
    if (etDateByHour.size >= 200_000) etDateByHour.clear();
    date = formatEtDate(epochMs);
    etDateByHour.set(hour, date);
  }
  return date;
}

/*
 * R25 perf: every bar looked its trading day up with `days.find` (a scan of up
 * to ~1,700 days for a 4.5-year chart) and re-parsed that day's open/close
 * strings: quadratic, and on the API thread. One index per calendar array, the
 * instants parsed on first use (so an invalid one still throws only when a bar
 * needs it, as before). An array that changed since it was indexed is re-indexed.
 */
interface IndexedDay { day: MarketCalendarDay; open?: number; close?: number }
const dayIndexes = new WeakMap<readonly MarketCalendarDay[], { length: number; first?: MarketCalendarDay;
  last?: MarketCalendarDay; byDate: Map<string, IndexedDay> }>();
function dayOn(days: readonly MarketCalendarDay[], date: string): IndexedDay | undefined {
  let index = dayIndexes.get(days);
  if (!index || index.length !== days.length || index.first !== days[0] || index.last !== days[days.length - 1]) {
    const byDate = new Map<string, IndexedDay>();
    // `find` returns the FIRST day with that date; keep the first, as it did.
    for (const day of days) if (!byDate.has(day.date)) byDate.set(day.date, { day });
    index = { length: days.length, first: days[0], last: days[days.length - 1], byDate };
    dayIndexes.set(days, index);
  }
  return index.byDate.get(date);
}
const openOf = (d: IndexedDay): number => d.open ??= instant(d.day.open, "market open");
const closeOf = (d: IndexedDay): number => d.close ??= instant(d.day.close, "market close");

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
  const day = dayOn(days, equityCalendarDate(epochMs));
  if (!day) return "closed";
  const open = openOf(day);
  const close = closeOf(day);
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
 * trading, so an extended/all-session chart keeps it (B-08 / X-15). That bar
 * also holds 09:00–09:30 pre-market prints, so a REGULAR-session chart at 1h
 * and above is not built from it: the history route folds 15m bars into
 * open-anchored buckets instead (`foldRegularSessionBars`).
 */
export function intradayBarInSession(openTime: number, stepMs: number, mode: EquitySessionMode,
  days: readonly MarketCalendarDay[]): boolean {
  // Every phase lies inside one New York calendar date (04:00–20:00 ET), and
  // an intraday bucket starts on that date, so only the bar's own day counts.
  const date = equityCalendarDate(openTime);
  const day = dayOn(days, date);
  if (!day) return false;
  const end = openTime + stepMs;
  const open = openOf(day), close = closeOf(day);
  const ranges = { pre: [open - 5.5 * HOUR, open], regular: [open, close], after: [close, open + 10.5 * HOUR] } as const;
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
 * Regular-session intraday buckets are anchored to the session OPEN, as
 * TradingView draws US stocks with regular trading hours: a 1h chart has bars
 * at 09:30, 10:30 … 15:30 ET (the last one 30 minutes long, ending at the
 * close), 2h at 09:30, 11:30, 13:30, 15:30, and 4h at 09:30 and 13:30. On an
 * early-close day the last bucket ends at the provider's close. Sub-hour
 * intervals that divide 30 minutes land on the same instants as the UTC grid,
 * because the open is always on a half hour.
 *
 * A clock-aligned 09:00 hourly bar cannot be regular-session-only: it holds
 * 09:00–09:30 pre-market prints. The history route and the live relay both
 * use this one function, so the same bar is the same bar on either path
 * (review F2).
 *
 * Returns null when `epochMs` is not inside a regular session on `days`.
 */
export function regularSessionBucket(epochMs: number, stepMs: number,
  days: readonly MarketCalendarDay[]): { open: number; end: number } | null {
  const day = dayOn(days, equityCalendarDate(epochMs));
  if (!day) return null;
  const open = openOf(day);
  const close = closeOf(day);
  if (epochMs < open || epochMs >= close) return null;
  const bucket = open + Math.floor((epochMs - open) / stepMs) * stepMs;
  return { open: bucket, end: Math.min(bucket + stepMs, close) };
}

/** Whether a regular-session chart at this interval needs open-anchored buckets (not the UTC grid). */
export function needsSessionAnchoredBuckets(stepMs: number): boolean {
  return stepMs > 30 * 60_000 && stepMs < 86_400_000;
}

/**
 * Fold regular-session source bars (e.g. 15m, which tile 09:30 exactly) into
 * open-anchored buckets (see `regularSessionBucket`). A source bar outside the
 * regular session is dropped, never folded in. `complete` is true only when
 * every source slot of the bucket is present AND the bucket has ended at
 * `asOfMs` (R22-01: a whole bucket still forming is not finished).
 */
export function foldRegularSessionBars(source: readonly Candle[], interval: Interval, stepMs: number, sourceStepMs: number,
  days: readonly MarketCalendarDay[], asOfMs: number = Date.now()): (Candle & { complete: boolean; sourceBarCount: number; expectedSourceBarCount: number })[] {
  const out: (Candle & { complete: boolean; sourceBarCount: number; expectedSourceBarCount: number })[] = [];
  let current: (typeof out)[number] | null = null;
  for (const bar of [...source].sort((a, b) => a.openTime - b.openTime)) {
    const bucket = regularSessionBucket(bar.openTime, stepMs, days);
    if (!bucket || bar.openTime + sourceStepMs > bucket.end) continue;
    if (!current || current.openTime !== bucket.open) {
      current = { ...bar, interval, openTime: bucket.open, closeTime: bucket.end - 1, complete: false,
        sourceBarCount: 1, expectedSourceBarCount: Math.round((bucket.end - bucket.open) / sourceStepMs) };
      out.push(current);
      continue;
    }
    current.high = Math.max(current.high, bar.high);
    current.low = Math.min(current.low, bar.low);
    current.close = bar.close;
    current.volume += bar.volume;
    if (bar.quoteVolume !== undefined) current.quoteVolume = (current.quoteVolume ?? 0) + bar.quoteVolume;
    if (bar.tradeCount !== undefined) current.tradeCount = (current.tradeCount ?? 0) + bar.tradeCount;
    current.sourceBarCount += 1;
  }
  for (const bar of out) bar.complete = asOfMs > bar.closeTime && bar.sourceBarCount === bar.expectedSourceBarCount;
  return out;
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
  mode: EquityAdjustmentMode): { bars: Candle[]; actionIds: string[]; incompleteSplits: EquityCorporateAction[] } {
  let bars = rawBars.map((bar) => ({ ...bar }));
  const used: string[] = [];
  const incompleteSplits: EquityCorporateAction[] = [];
  if (mode === "raw") return { bars, actionIds: used, incompleteSplits };
  for (const action of [...actions].filter((item) => actionApplies(mode, item))
      .sort((a, b) => a.exDate.localeCompare(b.exDate) || a.id.localeCompare(b.id))) {
    const prior = bars.filter((bar) => equityCalendarDate(bar.openTime) < action.exDate);
    if (prior.length === 0) continue;
    if (action.dataQuality !== "complete") {
      /*
       * Review H2: skipping it silently would leave a split inside split-adjusted
       * bars — a 4:1 split read as a 75% crash. A split the provider has not
       * finished publishing is not applied and is returned in `incompleteSplits`;
       * `readCanonicalBars` refuses it (`incompleteSplitMessage`), or the engine
       * does once it knows which bars it keeps. An incomplete dividend (a ~1%
       * step) is still left out, as before.
       */
      if (action.type === "split") incompleteSplits.push(action);
      continue;
    }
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
  return { bars, actionIds: used, incompleteSplits };
}

/**
 * OWNER17 CH-01: the date a CHART's adjusted bars are anchored at — today
 * (UTC, never earlier than New York's date). Every chart, study and Pine
 * indicator read of the same instrument then scales history to the same
 * latest prices, whatever window it asked for. A backtest does not use this:
 * it keeps its own window's anchor (`readSessionWindow`), as before.
 */
export function chartAdjustmentAnchor(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * OWNER17 CH-01 review M1: a dividend this read would apply whose reference
 * close is NOT in the read.
 *
 * A cash dividend's factor is (close − cash) ÷ close, where `close` is the last
 * raw close before its ex-date (`replayCorporateActions`). A read anchored at
 * today (`adjustThrough`) also sees dividends after its own window, and then
 * the only close it holds is its window's last bar — possibly years earlier —
 * which scales history by the wrong factor. Splits carry their own ratio and
 * are unaffected. Returns the first such dividend, for a refusal in words.
 */
export function dividendOutsideWindow(actions: readonly EquityCorporateAction[], mode: EquityAdjustmentMode,
  windowEndDate: string): EquityCorporateAction | null {
  if (mode !== "dividend" && mode !== "all") return null;
  return [...actions].sort((a, b) => a.exDate.localeCompare(b.exDate)).find((action) => action.type === "dividend"
    && action.dataQuality === "complete" && Number.isFinite(action.cashAmount) && action.exDate > windowEndDate) ?? null;
}

/** The refusal for a dividend whose reference close is after the read's window (review M1). */
export function dividendOutsideWindowMessage(action: Pick<EquityCorporateAction, "providerSymbol" | "exDate">,
  windowEndDate: string): string {
  return `Dividend-adjusted ${action.providerSymbol} prices for a range that ends ${windowEndDate} need the close `
    + `before the ${action.exDate} dividend, which is after this range, so they cannot be built here. Choose Raw or `
    + `Split-adjusted, or a range that reaches ${action.exDate}.`;
}

/** The refusal for a split the provider marks incomplete (review H2). */
export function incompleteSplitMessage(action: Pick<EquityCorporateAction, "providerSymbol" | "exDate">): string {
  return `${action.providerSymbol} has a split on ${action.exDate} that the provider marks as incomplete, so `
    + "split-adjusted prices across that date cannot be built. Choose a range that does not include it, or try again "
    + "once the provider has finished publishing it.";
}

export class EquitySemanticError extends Error {
  readonly status = 422;
}

export function assertEquityPricePurpose(adjustment: EquityAdjustmentMode,
  purpose: "chart" | "study" | "backtest" | "alert" | "execution", session: EquitySessionMode): void {
  if ((purpose === "execution" || purpose === "alert") && adjustment !== "raw") {
    throw new EquitySemanticError(`${purpose} prices must be raw; adjusted bars cannot silently substitute for ${purpose} evaluation`);
  }
  if (purpose === "alert" && session !== "regular") {
    throw new EquitySemanticError("equity alerts are regular-session-only until extended-hours alert evaluation is explicitly supported");
  }
}
