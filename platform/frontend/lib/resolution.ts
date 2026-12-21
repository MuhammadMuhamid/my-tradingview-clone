/**
 * What a chart is set to, and where its bars honestly come from.
 *
 * ── The problem this exists to solve ───────────────────────────────────────
 *
 * A chart resolution used to be exactly one of eleven strings, because those
 * were the eleven Binance kline intervals the candle store held. Anything else
 * — 45 minutes, 30 seconds, 3 hours — did not exist, and the only way to add
 * one would have been to invent bars.
 *
 * Inventing bars is the failure mode this module is built to make impossible.
 * A 30-second candle assembled from one-minute candles is not a 30-second
 * candle: its high is the minute's high, its close is the minute's close, and
 * half of them would be a straight repetition of the other half. A 45-minute
 * candle assembled from hourly candles is the same lie at a different scale.
 *
 * So every resolution here is either something the venue publishes, or an
 * EXACT WHOLE MULTIPLE of something the venue publishes. There is no third
 * category, and `parseResolution` returns null rather than admit one.
 *
 * ── Why the arithmetic is duplicated ───────────────────────────────────────
 *
 * This file exists twice, byte for byte: `frontend/lib/resolution.ts` and
 * `backend/src/data/resolution.ts`. The server folds source bars into the
 * resolution the chart asked for when it answers a history request; the
 * browser folds the SAME source bars again when they arrive as live kline
 * frames, because a derived resolution has no stream of its own. If those two
 * folds disagreed by so much as a boundary, the last bar on the screen would
 * change shape the moment history reloaded. They cannot disagree if they are
 * the same code, and `frontend/tests/resolution.test.ts` fails the build if the
 * two copies ever stop being identical.
 *
 * That is also why nothing here is imported. A module that has to be storable
 * twice cannot depend on either side's module graph.
 *
 * ── The rules, stated once ─────────────────────────────────────────────────
 *
 *   native      a resolution the venue publishes as klines and this platform
 *               stores. `factor` is 1 and `source` is the resolution itself.
 *   derived     `factor` whole consecutive `source` bars, where `source` is the
 *               COARSEST native resolution that divides the target exactly.
 *               Coarsest, because 45m from three 15m bars is the same answer
 *               as 45m from forty-five 1m bars and costs fifteen times less.
 *   boundaries  a bar opens at `floor(t / ms) * ms` in epoch UTC and closes at
 *               `open + ms - 1`. Deterministic, venue-agnostic, and identical
 *               to how Binance itself anchors every interval up to a day.
 *   sub-minute  only ever folded from `1s`, which Binance publishes as a real
 *               kline back to 2017 — never from `1m`.
 *
 * ── Calendar resolutions (owner decision, 2026-12-17) ─────────────────────
 *
 * This header used to end "The day is the ceiling": weeks, months and quarters
 * were refused because their length varies and their anchor is a market
 * policy rather than arithmetic. The owner's decision of 2026-12-17 supersedes
 * that: the chart offers weekly, monthly, quarterly and yearly bars, built
 * from the venue's REAL DAILY BARS by CALENDAR — never as fixed 7×/30×1d
 * multiples and never from missing days. The contract:
 *
 *   ids         `1W` `2W` (ISO weeks, Monday-anchored) and `1M` `2M` `3M`
 *               `4M` `6M` `12M` (calendar months; 3M is the quarter, 12M the
 *               year). Uppercase on purpose: `1M` is a month and `1m` is a
 *               minute, and the parser is case-sensitive so neither can be
 *               read as the other. Nothing else is a calendar id.
 *   anchor      a week opens on MONDAY (ISO 8601). A multi-week bar counts
 *               weeks from Monday 1970-01-05; a multi-month bar from January,
 *               so 3M is Jan–Mar, Apr–Jun… and 12M is the calendar year.
 *   calendar    every daily bar is assigned to the date it belongs to in the
 *               market's own convention (`CalendarConvention`): UTC for
 *               crypto; America/New_York exchange dates for U.S. equities
 *               (holidays are simply absent); the 17:00 New York trading day
 *               OANDA's own `D` bars use for FX and metals. The bar opens at
 *               the start of its period's first DATE in that convention, from
 *               the calendar, not from whichever bar happens to be first.
 *   values      first open, max high, min low, last close; volume is the sum
 *               of the source volumes that exist (none if the source has none).
 *               Split adjustment is whatever the daily series carried.
 *   complete    a period whose end is still ahead of `asOfMs` is INCOMPLETE —
 *               the forming bar. There is no expected-day count: a holiday
 *               week is complete with four days in it.
 *   `ms`        for a calendar plan this is a NOMINAL upper bound (7 days per
 *               week, 31 per month) used only to size history windows. It is
 *               never a boundary: periods come from `calendarPeriod`.
 *
 * Calendar ids are a CHART family. The backtester, Optimize, the Screener and
 * Alerts run on fixed stored intervals (`types.INTERVAL_MS`) and refuse them
 * in words rather than mapping a week onto seven days.
 */
/** A chart resolution: a native interval id, or a truthful multiple of one. */
export type Resolution = string;

export const SECOND_MS = 1_000;
export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/**
 * The resolutions Binance publishes as Spot klines AND this platform stores.
 *
 * Every one of these was verified against the configured official market-data
 * host rather than taken from documentation — see
 * `evidence/P1A_CHART_SHELL_INTERVALS.md`. Binance also publishes `3d`, `1w`
 * and `1M`; they are deliberately absent. A calendar bar is folded here from
 * `1d` by the market's own calendar (see the header), never taken from one
 * venue's weekly kline, whose anchor is that venue's policy.
 */
export const NATIVE_RESOLUTIONS: readonly string[] = [
  "1s", "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h", "1d",
];

/** One bar's duration, per native resolution. */
export const NATIVE_RESOLUTION_MS: Readonly<Record<string, number>> = {
  "1s": 1_000,
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "6h": 21_600_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
};

/** How a resolution is written and what it is made of. */
export interface ResolutionPlan {
  /** The canonical id. `"60m"` and `"1h"` both resolve to `"1h"`. */
  id: Resolution;
  /** One bar's duration in milliseconds. */
  ms: number;
  /** The native resolution its bars are folded from. Itself, when native. */
  source: string;
  /** How many whole source bars make one bar. 1 when native. */
  factor: number;
  /** True when the venue publishes this resolution directly. */
  native: boolean;
  /** The unit the canonical id is written in. `W` week, `M` month. */
  unit: "s" | "m" | "h" | "d" | CalendarUnit;
  /** How many of that unit. */
  count: number;
  /**
   * Set on a calendar resolution (`1W`, `1M`, `3M`, `12M`…). Its bars are
   * calendar periods of `1d` bars (`calendarPeriod`, `foldBars`), and `ms` /
   * `factor` are nominal upper bounds for sizing windows, never boundaries.
   */
  calendar?: true;
}

/** A calendar unit: `W` an ISO (Monday) week, `M` a calendar month. */
export type CalendarUnit = "W" | "M";

/**
 * The calendar ids this chart offers, by unit. Months divide the year so every
 * multi-month bar starts in January's cycle (3M = quarters, 12M = the year).
 */
export const CALENDAR_COUNTS: Readonly<Record<CalendarUnit, readonly number[]>> = {
  W: [1, 2],
  M: [1, 2, 3, 4, 6, 12],
};

/** Nominal (upper-bound) days per calendar unit — window sizing only. */
const CALENDAR_NOMINAL_DAYS: Readonly<Record<CalendarUnit, number>> = { W: 7, M: 31 };

/**
 * The largest count each unit accepts.
 *
 * Not arbitrary: one more of any of them is exactly one of the next unit up, so
 * a higher ceiling could only produce a second spelling of a resolution that
 * already has a canonical one. `60s` IS `1m`; `24h` IS `1d`.
 */
export const MAX_COUNT: Readonly<Record<"s" | "m" | "h" | "d", number>> = {
  s: 59, m: 1439, h: 23, d: 1,
};

const UNIT_MS: Readonly<Record<"s" | "m" | "h" | "d", number>> = {
  s: SECOND_MS, m: MINUTE_MS, h: HOUR_MS, d: DAY_MS,
};

/** The upper bound on a resolution: one day. */
export const MAX_RESOLUTION_MS = DAY_MS;

/**
 * How a duration is spelled: the largest unit that divides it exactly.
 *
 * This is what makes the identity single. A chart on 3,600,000 ms is on `1h`
 * whether the user typed `1h`, `60m` or `3600s`, so its history request, its
 * live stream, its Replay clip, its studies, its labels and its persisted pane
 * state all name the same thing — and two panes on it share one loaded window
 * instead of two.
 */
export function canonicalResolutionId(ms: number): string | null {
  if (!Number.isInteger(ms) || ms <= 0 || ms > MAX_RESOLUTION_MS) return null;
  if (ms % DAY_MS === 0) return `${ms / DAY_MS}d`;
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS}h`;
  if (ms % MINUTE_MS === 0) return `${ms / MINUTE_MS}m`;
  if (ms % SECOND_MS === 0) return `${ms / SECOND_MS}s`;
  // Sub-second. Binance's finest kline is one second, so there is nothing
  // truthful to fold from and no reason to invent a spelling for it.
  return null;
}

/**
 * The coarsest native resolution whose bars tile this duration exactly.
 *
 * Exactness is the whole test. A source that does not divide the target would
 * put a bar boundary inside a bucket, which is the moment a fold stops being
 * arithmetic and starts being an estimate.
 */
export function sourceFor(ms: number): { source: string; factor: number } | null {
  let best: { source: string; factor: number } | null = null;
  for (const candidate of NATIVE_RESOLUTIONS) {
    const step = NATIVE_RESOLUTION_MS[candidate]!;
    if (step > ms || ms % step !== 0) continue;
    if (best === null || step > NATIVE_RESOLUTION_MS[best.source]!) {
      best = { source: candidate, factor: ms / step };
    }
  }
  return best;
}

/**
 * Read a resolution, or refuse it.
 *
 * Returns null — never a guess and never a nearest match — for anything that
 * cannot be built out of whole venue bars. A caller that gets null must say the
 * resolution is unavailable; substituting a neighbouring one is precisely the
 * silent identity change this module exists to prevent.
 */
export function parseResolution(raw: unknown): ResolutionPlan | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  /*
   * Lowercase units only, and `M` is why.
   *
   * Everywhere this product's users have seen an interval written — TradingView
   * included — `1M` means one MONTH and `1m` means one minute. A parser that
   * lowercased the unit before reading it would take `1M` from a saved layout,
   * a deep link or a hand-typed entry and silently produce a one-minute chart:
   * the single worst outcome available to a module whose whole job is that a
   * resolution never changes identity without being told. So the ambiguity is
   * refused outright rather than resolved by guessing which one was meant.
   */
  const calendar = /^([0-9]{1,2})([WM])$/.exec(text);
  if (calendar) {
    const count = Number(calendar[1]);
    const unit = calendar[2] as CalendarUnit;
    // One spelling per period: `01M` and `13M` are refused, not normalised.
    if (!CALENDAR_COUNTS[unit].includes(count) || `${count}${unit}` !== text) return null;
    const factor = count * CALENDAR_NOMINAL_DAYS[unit];
    return {
      id: text, ms: factor * DAY_MS, source: "1d", factor, native: false,
      unit, count, calendar: true,
    };
  }
  const match = /^([0-9]{1,6})([smhd])$/.exec(text);
  if (!match) return null;
  const count = Number(match[1]);
  const unit = match[2] as "s" | "m" | "h" | "d";
  if (!Number.isInteger(count) || count <= 0) return null;
  if (count > MAX_COUNT[unit]) return null;

  const ms = count * UNIT_MS[unit];
  const id = canonicalResolutionId(ms);
  if (id === null) return null;
  // A non-canonical spelling is refused rather than silently rewritten: two
  // ids for one resolution would split the history cache, the live gate and the
  // persisted pane state three ways for no benefit.
  if (id !== text) return null;

  const canonicalUnit = id.slice(-1) as "s" | "m" | "h" | "d";
  const canonicalCount = Number(id.slice(0, -1));

  if (NATIVE_RESOLUTION_MS[id] !== undefined) {
    return {
      id, ms, source: id, factor: 1, native: true,
      unit: canonicalUnit, count: canonicalCount,
    };
  }
  const from = sourceFor(ms);
  /* istanbul ignore next — 1s and 1m divide every id this far in. */
  if (from === null) return null;
  return {
    id, ms, source: from.source, factor: from.factor, native: false,
    unit: canonicalUnit, count: canonicalCount,
  };
}

export function isResolution(raw: unknown): raw is Resolution {
  return parseResolution(raw) !== null;
}

export function isNativeResolution(raw: unknown): boolean {
  const plan = parseResolution(raw);
  return plan !== null && plan.native;
}

/** True for a calendar resolution (`1W`, `1M`, `3M`, `12M`…). */
export function isCalendarResolution(raw: unknown): boolean {
  return parseResolution(raw)?.calendar === true;
}

/**
 * Why a consumer that runs on fixed stored intervals (backtests, Optimize,
 * alerts, deployments) refuses a calendar id — in words, never by mapping a
 * week onto seven days. Null when `raw` is not a calendar id.
 */
export function calendarRefusal(raw: unknown, consumer: string): string | null {
  const plan = parseResolution(raw);
  if (!plan?.calendar) return null;
  const subject = consumer.charAt(0).toUpperCase() + consumer.slice(1);
  return `${subject} cannot run on ${plan.id} (${describeResolution(plan.id)}) bars: calendar bars are a ` +
    "chart timeframe built from daily bars, and only fixed timeframes up to 1D can be used here — " +
    "pick 1D or shorter";
}

/**
 * One bar's duration, for a resolution already known to be valid.
 *
 * For a calendar resolution this is the NOMINAL upper bound (see the header):
 * right for sizing a window or a step, wrong for placing a boundary — use
 * `resolutionPeriodOpen` / `calendarPeriod` for that.
 *
 * Throws on an unknown id rather than returning a plausible number: every
 * arithmetic caller — the history window, the freshness check, the replay
 * horizon, the drawing layer's time snapping — would otherwise place bars on a
 * grid that does not exist.
 */
export function resolutionMs(raw: Resolution): number {
  const plan = parseResolution(raw);
  if (plan === null) throw new Error(`not a resolution: ${String(raw)}`);
  return plan.ms;
}

/** The open time of the bucket containing `ms`, on the epoch-UTC grid. */
export function bucketOpenTime(ms: number, stepMs: number): number {
  return Math.floor(ms / stepMs) * stepMs;
}

/**
 * The open time of the bar containing `ms`: the epoch-UTC grid for a fixed
 * resolution, the calendar period (in `calendar`, UTC by default) otherwise.
 */
export function resolutionPeriodOpen(
  ms: number, plan: ResolutionPlan, calendar: CalendarConvention = UTC_CALENDAR
): number {
  return plan.calendar ? calendarPeriod(ms, plan, calendar).openTime : bucketOpenTime(ms, plan.ms);
}

/** How a resolution is said out loud — for a menu row or an aria-label. */
export function describeResolution(raw: Resolution): string {
  const plan = parseResolution(raw);
  if (plan === null) return String(raw);
  if (plan.unit === "M" && plan.count === 3) return "3 months (quarter)";
  if (plan.unit === "M" && plan.count === 12) return "12 months (year)";
  const noun = { s: "second", m: "minute", h: "hour", d: "day", W: "week", M: "month" }[plan.unit];
  return `${plan.count} ${noun}${plan.count === 1 ? "" : "s"}`;
}

/**
 * Why a resolution is trustworthy, in one sentence.
 *
 * Shown wherever a derived resolution is offered, because "45m" on a toolbar
 * says nothing about whether it was folded or invented, and the difference is
 * the entire point.
 */
export function explainResolution(raw: Resolution): string {
  const plan = parseResolution(raw);
  if (plan === null) return `${String(raw)} is not a resolution this venue can serve`;
  if (plan.native) return `${plan.id} bars come from the venue directly`;
  if (plan.unit === "W") {
    const period = plan.count === 1 ? "calendar weeks" : `${plan.count}-week periods`;
    return `${plan.id} bars are ${period} (weeks start Monday, in the market's own time zone) ` +
      "built from the venue's daily bars; the current one is still forming";
  }
  if (plan.unit === "M") {
    const period = plan.count === 12 ? "calendar years" : plan.count === 3 ? "calendar quarters"
      : plan.count === 1 ? "calendar months" : `${plan.count}-month periods`;
    return `${plan.id} bars are ${period} built from the venue's daily bars, in the market's ` +
      "own time zone; the current one is still forming";
  }
  return `${plan.id} bars are ${plan.factor} whole ${plan.source} bars, aggregated`;
}

/** The bar shape this module folds. Both `Candle` types satisfy it. */
export interface FoldableBar {
  symbol: string;
  interval: string;
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume?: number;
  tradeCount?: number;
  closeTime: number;
  /**
   * The bar is FINISHED: its close has passed at the fold's as-of AND it holds
   * every source bar it spans. False for the bar still forming (native or
   * derived, R22-01) and for a closed bucket short of source bars; the counts
   * below say which. Readers that cut closed bars by time keep doing so.
   */
  complete?: boolean;
  sourceBarCount?: number;
  expectedSourceBarCount?: number;
}

/**
 * Fold source bars into the resolution's own bars.
 *
 * The arithmetic, and the whole of it:
 *
 *   open    the first source bar's open
 *   high    the maximum source high
 *   low     the minimum source low
 *   close   the last source bar's close
 *   volume  the sum
 *
 * Exact, because the source bars tile the bucket exactly — that is what
 * `sourceFor` guarantees and why nothing here interpolates, forward-fills or
 * weights anything.
 *
 * `openTime` and `closeTime` come from the GRID, not from the bars present. A
 * bucket whose first source bar is missing (the venue publishes no kline for a
 * minute in which nothing traded on a thin pair) still opens where the grid
 * says it opens; it is a bar with less inside it, not a bar in a different
 * place. Anything else would make a series whose boundaries depended on
 * liquidity.
 *
 * The newest bucket is normally incomplete, and is returned anyway — that is
 * the forming bar, and it is what a live chart draws. Its `closeTime` is the
 * grid's, so `asOf > closeTime` remains the single definition of "this bar has
 * closed" for a derived resolution and a native one alike — and `complete`
 * (R22-01) applies exactly that test, so a forming bar is never flagged
 * finished, not even a native one or a bucket whose source bars are all in.
 *
 * Source bars must be ascending by `openTime`, which every caller's source is:
 * the repository orders them and the live gate refuses out-of-order frames.
 */
/**
 * R25 (P0 data integrity): an EMPTY-INTERVAL FILLER bar — zero volume and one
 * price (open = high = low = close). Coinbase Exchange's candles endpoint,
 * asked with `start`/`end`, synthesises one for every interval in which
 * nothing traded, priced at the PREVIOUS BAR'S OPEN — not even its close
 * (1m BTC-USDT 2026-12-21 10:31 O 45,176.42 C 45,125.94 → fillers 10:32–10:34
 * at 45,176.42); asked without a range it omits them. The read normalizes
 * that price to the last close (`normalizeEmptyIntervalPrices`, backend
 * marketCatalog). It is not a trade and must never be
 * read as one: folded into a 30m bar it became that bar's open (and sometimes
 * high/low/close), up to 1.48% off the traded open (BTC/USDT 12-19 18:00).
 */
export function isEmptyIntervalFiller(bar: { open: number; high: number; low: number; close: number; volume: number }): boolean {
  return bar.volume === 0 && bar.open === bar.high && bar.high === bar.low && bar.low === bar.close;
}

export function foldBars<T extends FoldableBar>(
  source: readonly T[], plan: ResolutionPlan,
  options: {
    calendar?: CalendarConvention; asOfMs?: number; tradingDays?: TradingDays;
    /**
     * The source marks no-trade intervals with filler bars (`isEmptyIntervalFiller`).
     * A filler still COUNTS as a source bar — the interval is known, it simply
     * had no trades, so it is not a hole — but its price is never part of the
     * bucket's open/high/low/close. A bucket of fillers only is itself a filler
     * (the caller drops those: no trades, no bar).
     */
    emptyFiller?: boolean;
  } = {}
): FoldableBar[] {
  if (plan.calendar) {
    // No default convention: folding a New York market's days on the UTC
    // calendar would move every Monday into the previous week's bar.
    if (!options.calendar) throw new Error(`${plan.id} needs the market's calendar convention`);
    return foldCalendarBars(source, plan, options.calendar, options.asOfMs ?? Date.now(), options.tradingDays);
  }
  const asOfMs = options.asOfMs ?? Date.now();
  if (plan.factor === 1) return source.map((bar) => ({
    ...bar, interval: plan.id, complete: asOfMs > bar.closeTime,
    sourceBarCount: 1, expectedSourceBarCount: 1,
  }));
  const out: FoldableBar[] = [];
  const spans = new Map<number, { first: number; last: number }>();
  let current: FoldableBar | null = null;
  /** The current bucket has had a traded (non-filler) source bar. */
  let traded = false;
  const sourceStep = NATIVE_RESOLUTION_MS[plan.source]!;
  let previousOpen: number | null = null;
  for (const bar of source) {
    if (bar.openTime % sourceStep !== 0) {
      throw new Error(`off-grid ${plan.source} source bar at ${bar.openTime}`);
    }
    if (previousOpen !== null && bar.openTime <= previousOpen) {
      throw new Error(`duplicate or out-of-order ${plan.source} source bar at ${bar.openTime}`);
    }
    previousOpen = bar.openTime;
    const openTime = bucketOpenTime(bar.openTime, plan.ms);
    if (current === null || current.openTime !== openTime) {
      current = {
        symbol: bar.symbol,
        interval: plan.id,
        openTime,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        closeTime: openTime + plan.ms - 1,
        complete: false,
        sourceBarCount: 1,
        expectedSourceBarCount: plan.factor,
      };
      if (bar.quoteVolume !== undefined) current.quoteVolume = bar.quoteVolume;
      if (bar.tradeCount !== undefined) current.tradeCount = bar.tradeCount;
      out.push(current);
      spans.set(openTime, { first: bar.openTime, last: bar.openTime });
      traded = !(options.emptyFiller && isEmptyIntervalFiller(bar));
      continue;
    }
    if (options.emptyFiller) {
      const filler = isEmptyIntervalFiller(bar);
      current.sourceBarCount = (current.sourceBarCount ?? 0) + 1;
      spans.get(openTime)!.last = bar.openTime;
      if (filler) continue; // known interval, no trades: no price, no volume
      if (!traded) {
        // The first TRADED bar of the bucket opens it; the fillers before it said nothing.
        current.open = bar.open; current.high = bar.high; current.low = bar.low;
        current.close = bar.close; current.volume = bar.volume;
        if (bar.quoteVolume !== undefined) current.quoteVolume = bar.quoteVolume;
        if (bar.tradeCount !== undefined) current.tradeCount = bar.tradeCount;
        traded = true;
        continue;
      }
      if (bar.high > current.high) current.high = bar.high;
      if (bar.low < current.low) current.low = bar.low;
      current.close = bar.close;
      current.volume += bar.volume;
      if (bar.quoteVolume !== undefined) current.quoteVolume = (current.quoteVolume ?? 0) + bar.quoteVolume;
      if (bar.tradeCount !== undefined) current.tradeCount = (current.tradeCount ?? 0) + bar.tradeCount;
      continue;
    }
    if (bar.high > current.high) current.high = bar.high;
    if (bar.low < current.low) current.low = bar.low;
    current.close = bar.close;
    current.volume += bar.volume;
    current.sourceBarCount = (current.sourceBarCount ?? 0) + 1;
    spans.get(openTime)!.last = bar.openTime;
    if (bar.quoteVolume !== undefined) {
      current.quoteVolume = (current.quoteVolume ?? 0) + bar.quoteVolume;
    }
    if (bar.tradeCount !== undefined) {
      current.tradeCount = (current.tradeCount ?? 0) + bar.tradeCount;
    }
  }
  for (const bar of out) {
    const count = bar.sourceBarCount ?? 0;
    const span = spans.get(bar.openTime)!;
    bar.complete = asOfMs > bar.closeTime && count === plan.factor && span.first === bar.openTime &&
      span.last === bar.openTime + (plan.factor - 1) * sourceStep;
  }
  return out;
}

/**
 * A bar built from fewer source bars than it spans — a hole, not a bar still
 * forming. Judged on the counts, never on `complete`, which is also false for
 * a whole bar that has not closed yet at the fold's as-of (R22-01).
 */
export function shortOfSourceBars(
  bar: { openTime: number; sourceBarCount?: number; expectedSourceBarCount?: number }
): boolean {
  return bar.expectedSourceBarCount !== undefined && (bar.sourceBarCount ?? 0) < bar.expectedSourceBarCount;
}

/**
 * How many source bars are needed to produce `bars` bars of this resolution.
 *
 * One extra bucket's worth, because a window that starts mid-bucket loses its
 * first, partial bucket — asking for exactly `bars * factor` would reliably
 * return one bar fewer than the caller asked for.
 */
export function sourceBarsNeeded(plan: ResolutionPlan, bars: number): number {
  return plan.factor === 1 ? bars : bars * plan.factor + plan.factor;
}

/* ── Calendar periods (owner decision 2026-12-17; see the header) ──────────── */

/**
 * Which calendar date a market's daily bar belongs to.
 *
 * `timeZone` is the IANA zone whose dates are the market's trading dates, and
 * `dayStartMinutes` is when that market's trading day starts relative to local
 * midnight: 0 for a calendar day, -420 for OANDA's `D` bars, which open at
 * 17:00 New York on the evening BEFORE the date they trade.
 */
export interface CalendarConvention {
  timeZone: string;
  dayStartMinutes: number;
}

/** Crypto, and any 24/7 market: the UTC calendar day. */
export const UTC_CALENDAR: CalendarConvention = { timeZone: "UTC", dayStartMinutes: 0 };

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

/** Local wall-clock minus UTC at the instant `utcMs`, in milliseconds. */
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  if (timeZone === "UTC") return 0;
  let format = zoneFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    });
    zoneFormats.set(timeZone, format);
  }
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(new Date(utcMs))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  const wall = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour! % 24,
    parts.minute!, parts.second!);
  return wall - Math.floor(utcMs / 1000) * 1000;
}

/** The UTC instant at which the wall clock in `timeZone` reads `wallMs`. */
function wallToUtc(wallMs: number, timeZone: string): number {
  const guess = wallMs - zoneOffsetMs(wallMs, timeZone);
  return wallMs - zoneOffsetMs(guess, timeZone);
}

/** The market date (days since 1970-01-01) a bar opening at `utcMs` trades on. */
export function marketDay(utcMs: number, calendar: CalendarConvention): number {
  const shifted = utcMs - calendar.dayStartMinutes * MINUTE_MS;
  return Math.floor((shifted + zoneOffsetMs(shifted, calendar.timeZone)) / DAY_MS);
}

/** When the market's trading day `day` (days since 1970-01-01) starts, in UTC. */
function marketDayStart(day: number, calendar: CalendarConvention): number {
  return wallToUtc(day * DAY_MS + calendar.dayStartMinutes * MINUTE_MS, calendar.timeZone);
}

/** 1970-01-05, the first Monday of the epoch, as a day number. */
const FIRST_MONDAY_DAY = 4;

/** The first day of the period containing `day`, and of the next one. */
function periodDays(day: number, unit: CalendarUnit, count: number): { start: number; next: number } {
  if (unit === "W") {
    const week = Math.floor((day - FIRST_MONDAY_DAY) / 7);
    const bucket = Math.floor(week / count) * count;
    return { start: FIRST_MONDAY_DAY + bucket * 7, next: FIRST_MONDAY_DAY + (bucket + count) * 7 };
  }
  const date = new Date(day * DAY_MS);
  const month = date.getUTCFullYear() * 12 + date.getUTCMonth();
  const bucket = Math.floor(month / count) * count;
  const first = (index: number) => Date.UTC(Math.floor(index / 12), index % 12, 1) / DAY_MS;
  return { start: first(bucket), next: first(bucket + count) };
}

/**
 * The calendar period containing `ms`, in the market's convention.
 *
 *   startTime  where its CONTENT starts: the start of its first trading date
 *              (17:00 New York the evening before, for OANDA).
 *   closeTime  1 ms before the next period's content starts.
 *   openTime   the bar's STAMP: local midnight of its first date, so a period
 *              is labelled by its own trading period — OANDA's March bar reads
 *              1 March, not 28 February 17:00, and a January bar falls in its
 *              own year for yearly pivots (review F3). For every market whose
 *              trading day starts at midnight the two are the same instant.
 */
export function calendarPeriod(
  ms: number, plan: ResolutionPlan, calendar: CalendarConvention
): { openTime: number; startTime: number; closeTime: number } {
  if (!plan.calendar) throw new Error(`${plan.id} is not a calendar resolution`);
  const { start, next } = periodDays(marketDay(ms, calendar), plan.unit as CalendarUnit, plan.count);
  return {
    openTime: wallToUtc(start * DAY_MS, calendar.timeZone),
    startTime: marketDayStart(start, calendar),
    closeTime: marketDayStart(next, calendar) - 1,
  };
}

/** The market date (`YYYY-MM-DD`) a bar opening at `ms` trades on, in the market's convention. */
export function marketDateOf(ms: number, calendar: CalendarConvention): string {
  return new Date(marketDay(ms, calendar) * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The ordinal of the calendar period containing `ms` (weeks since the first
 * Monday of 1970, or months since year 0, divided by the multiple), so two
 * bars are a whole number of PERIODS apart — a month is not 31 days (F4).
 */
export function calendarPeriodIndex(ms: number, plan: ResolutionPlan, calendar: CalendarConvention): number {
  if (!plan.calendar) throw new Error(`${plan.id} is not a calendar resolution`);
  const day = marketDay(ms, calendar);
  if (plan.unit === "W") return Math.floor(Math.floor((day - FIRST_MONDAY_DAY) / 7) / plan.count);
  const date = new Date(day * DAY_MS);
  return Math.floor((date.getUTCFullYear() * 12 + date.getUTCMonth()) / plan.count);
}

/**
 * Which market dates (days since 1970-01-01) are trading days — what a
 * calendar bar is expected to hold. Review F1: a closed period with fewer
 * daily bars than trading days is flagged, never served as complete.
 */
export type TradingDays = (day: number) => boolean;

/** A 24/7 market: every calendar day trades. */
export const EVERY_DAY: TradingDays = () => true;

/** Exchange dates from an official calendar (`YYYY-MM-DD`, e.g. Alpaca's). */
export function tradingDaysFromDates(dates: readonly string[]): TradingDays {
  const days = new Set(dates.map((date) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS)));
  return (day) => days.has(day);
}

/** Monday–Friday trading dates, less fixed closures given as [month 1-12, day]. */
export function weekdayTradingDays(closures: readonly (readonly [number, number])[] = []): TradingDays {
  return (day) => {
    const weekday = (day + 4) % 7; // 1970-01-01 was a Thursday; 0 = Sunday
    if (weekday === 0 || weekday === 6) return false;
    const date = new Date(day * DAY_MS);
    return !closures.some(([month, dom]) => date.getUTCMonth() + 1 === month && date.getUTCDate() === dom);
  };
}

/**
 * Daily bars in, calendar bars out — see the header for the whole contract.
 *
 * Each daily bar goes to the period of the DATE it trades on. Nothing is
 * filled in: a holiday is a day with no bar, and a period with no daily bar
 * at all has no bar. `complete` is false while the period is still running at
 * `asOfMs`.
 */
function foldCalendarBars<T extends FoldableBar>(
  source: readonly T[], plan: ResolutionPlan, calendar: CalendarConvention, asOfMs: number,
  tradingDays?: TradingDays
): FoldableBar[] {
  const out: FoldableBar[] = [];
  let current: FoldableBar | null = null;
  // How many trading days a period holds, when the market's days are known.
  const expectedIn = (ms: number): number | undefined => {
    if (!tradingDays) return undefined;
    const { start, next } = periodDays(marketDay(ms, calendar), plan.unit as CalendarUnit, plan.count);
    let count = 0;
    for (let day = start; day < next; day += 1) if (tradingDays(day)) count += 1;
    return count;
  };
  let previousOpen: number | null = null;
  for (const bar of source) {
    if (previousOpen !== null && bar.openTime <= previousOpen) {
      throw new Error(`duplicate or out-of-order ${plan.source} source bar at ${bar.openTime}`);
    }
    previousOpen = bar.openTime;
    const period = calendarPeriod(bar.openTime, plan, calendar);
    if (current === null || current.openTime !== period.openTime) {
      current = {
        symbol: bar.symbol, interval: plan.id, openTime: period.openTime,
        open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume,
        closeTime: period.closeTime, complete: asOfMs > period.closeTime, sourceBarCount: 1,
      };
      const expected = expectedIn(bar.openTime);
      if (expected !== undefined) current.expectedSourceBarCount = expected;
      if (bar.quoteVolume !== undefined) current.quoteVolume = bar.quoteVolume;
      if (bar.tradeCount !== undefined) current.tradeCount = bar.tradeCount;
      out.push(current);
      continue;
    }
    if (bar.high > current.high) current.high = bar.high;
    if (bar.low < current.low) current.low = bar.low;
    current.close = bar.close;
    // Only volumes that exist are summed; a source without volume stays without.
    if (Number.isFinite(bar.volume)) {
      current.volume = Number.isFinite(current.volume) ? current.volume + bar.volume : bar.volume;
    }
    if (bar.quoteVolume !== undefined) current.quoteVolume = (current.quoteVolume ?? 0) + bar.quoteVolume;
    if (bar.tradeCount !== undefined) current.tradeCount = (current.tradeCount ?? 0) + bar.tradeCount;
    current.sourceBarCount = (current.sourceBarCount ?? 0) + 1;
  }
  // A finished period with fewer daily bars than trading days is drawn (one
  // hole does not refuse a whole weekly chart) but never called complete.
  for (const bar of out) {
    if (bar.expectedSourceBarCount !== undefined && (bar.sourceBarCount ?? 0) < bar.expectedSourceBarCount) {
      bar.complete = false;
    }
  }
  return out;
}

/**
 * What a compact candle response adds for a calendar resolution: each bar's
 * close (periods differ in length) and, for a bar holding fewer daily bars
 * than its period has trading days, `[openTime, present, expected]` (F1).
 */
export function calendarWireFields(rows: readonly FoldableBar[]): {
  closeTimes: number[]; partialDays?: [number, number, number][];
} {
  const partialDays = rows.flatMap((row): [number, number, number][] =>
    row.expectedSourceBarCount !== undefined && (row.sourceBarCount ?? 0) < row.expectedSourceBarCount
      ? [[row.openTime, row.sourceBarCount ?? 0, row.expectedSourceBarCount]] : []);
  return { closeTimes: rows.map((row) => row.closeTime), ...(partialDays.length > 0 ? { partialDays } : {}) };
}

/**
 * The plain sentence for a finished calendar bar built from fewer trading days
 * than its period has ("Built from 3 of 5 trading days"), or null.
 */
export function partialCalendarBarNote(
  bar: { closeTime: number; sourceBarCount?: number; expectedSourceBarCount?: number }, asOfMs: number
): string | null {
  const { sourceBarCount: present, expectedSourceBarCount: expected } = bar;
  if (present === undefined || expected === undefined || present >= expected || asOfMs <= bar.closeTime) return null;
  return `Built from ${present} of ${expected} trading days`;
}
