"use client";
/**
 * TA-04 "sessions" batch: studies that need to know what time it is where an
 * exchange is, which a community port computing on bar indices cannot do well.
 *
 * All maths is in `lib/ta/batches/sessions` (mirrored byte for byte in the
 * backend). Every study here is a session or calendar accumulation, so its
 * value at a bar depends on how far back the current period started, which in
 * bars depends on the chart interval: they are all `unbounded` and computed
 * over the whole loaded series.
 *
 * VWAP with an anchor period and bands is NOT here: it is the existing `vwap`
 * study in `tier1`, extended, because two VWAPs in one list would be one idea
 * twice. Anchored-to-a-bar VWAP is the chart's Anchored VWAP drawing tool.
 *
 * ── Saying so instead of drawing garbage ──────────────────────────────────
 *
 * A study that needs a time of day (sessions, opening range, previous session,
 * relative volume at time) has nothing to say on a daily chart. It draws
 * nothing and returns `unavailable` with the reason, which the indicator list
 * shows instead of "not enough history" — more history would never help.
 */
import type { NativeComputeOutput, NativeInput, NativeParams, NativeStudyDef } from "@/lib/native/registry";
import { resolutionMs, type Resolution } from "@/lib/resolution";
import type { Candle } from "@/lib/types";
import {
  ACCENT, AMBER, DOWN, MUTED, UP, VIOLET, num, ohlcv, resolveSource, str,
} from "@/lib/native/shared";
import {
  averageDailyRange, openingRange, opensAtPeriodStart, parseClock, periodKeys,
  periodOpenHighLow, periodTwap, previousSessionHlc, relativeVolumeAtTime,
  sessionIds, sessionRunningHighLow, type PeriodAnchor,
} from "@/lib/ta/batches/sessions";

const DAY_MS = 86_400_000;

// ── shared inputs ───────────────────────────────────────────────────────────

/** IANA zones offered for session times. Daylight saving comes from the zone's own rules. */
export const SESSION_TIME_ZONES = [
  { value: "UTC", label: "UTC" },
  { value: "America/New_York", label: "New York" },
  { value: "America/Chicago", label: "Chicago" },
  { value: "America/Los_Angeles", label: "Los Angeles" },
  { value: "Europe/London", label: "London" },
  { value: "Europe/Berlin", label: "Frankfurt / Berlin" },
  { value: "Europe/Zurich", label: "Zurich" },
  { value: "Asia/Dubai", label: "Dubai" },
  { value: "Asia/Karachi", label: "Karachi" },
  { value: "Asia/Kolkata", label: "Mumbai" },
  { value: "Asia/Singapore", label: "Singapore" },
  { value: "Asia/Hong_Kong", label: "Hong Kong" },
  { value: "Asia/Shanghai", label: "Shanghai" },
  { value: "Asia/Tokyo", label: "Tokyo" },
  { value: "Australia/Sydney", label: "Sydney" },
] as const;

const ZONE_LABEL = new Map<string, string>(SESSION_TIME_ZONES.map((z) => [z.value, z.label]));

/** Every quarter hour of the day, "00:00" … "23:45". */
export const CLOCK_OPTIONS: readonly { value: string; label: string }[] = Array.from(
  { length: 96 }, (_, i) => {
    const text = `${String(Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`;
    return { value: text, label: text };
  });

export const tzInput = (key: string, defval: string, group?: string): NativeInput => ({
  kind: "select", key, title: "Time zone", defval, options: SESSION_TIME_ZONES,
  tooltip: "Session times are read on this zone's wall clock, daylight saving included. Daily bars keep their own date.",
  ...(group ? { group } : {}),
});

export const clockInput = (key: string, title: string, defval: string, group?: string): NativeInput => ({
  kind: "select", key, title, defval, options: CLOCK_OPTIONS,
  ...(group ? { group } : {}),
});

/** One bar's length, or NaN for a resolution this build cannot read. */
export function barMs(interval: Resolution): number {
  try {
    return resolutionMs(interval);
  } catch {
    return NaN;
  }
}

const times = (candles: readonly Candle[]) => candles.map((c) => c.openTime);

/** All-NaN plots and the reason, for a study that does not apply here. */
function unavailable(n: number, plotIds: readonly string[], reason: string): NativeComputeOutput {
  const plots: Record<string, number[]> = {};
  for (const id of plotIds) plots[id] = new Array<number>(n).fill(NaN);
  return { plots, unavailable: reason };
}

const NEEDS_INTRADAY = "Needs intraday bars: there is no time of day on this chart.";
const UNKNOWN_INTERVAL = "This chart's interval cannot be read, so no period can be placed on it.";
const intradayReason = (ms: number) => (Number.isFinite(ms) ? NEEDS_INTRADAY : UNKNOWN_INTERVAL);

// ── anchor period (VWAP, TWAP) ──────────────────────────────────────────────

export const ANCHOR_OPTIONS = [
  { value: "session", label: "Session" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
  { value: "quarter", label: "Quarter" },
  { value: "year", label: "Year" },
] as const;

const ANCHOR_SPAN_MS: Record<string, number> = {
  session: DAY_MS, week: 7 * DAY_MS, month: 28 * DAY_MS, quarter: 89 * DAY_MS, year: 365 * DAY_MS,
};

/** Anchor, session start and zone: the period VWAP and TWAP reset on. */
export const anchorInputs = (group?: string): readonly NativeInput[] => [
  {
    kind: "select", key: "anchor", title: "Anchor period", defval: "session", options: ANCHOR_OPTIONS,
    tooltip: "Session restarts each day at Session start; Week on Monday; Month, Quarter and Year on the 1st — all on the chosen zone's clock.",
    ...(group ? { group } : {}),
  },
  clockInput("sessionStart", "Session start", "00:00", group),
  tzInput("tz", "UTC", group),
];

/**
 * The period key of every bar for the study's anchor inputs, or the reason
 * there is none: a bar longer than the period cannot belong to one.
 */
export function anchorKeys(
  candles: readonly Candle[], params: NativeParams, interval: Resolution,
): { keys: number[]; reason: string | null } {
  const anchor = str(params, "anchor", "session");
  const ms = barMs(interval);
  const span = ANCHOR_SPAN_MS[anchor] ?? DAY_MS;
  const keys = periodKeys(times(candles), anchor as PeriodAnchor, str(params, "tz", "UTC"), ms,
    parseClock(str(params, "sessionStart", "00:00")));
  const label = ANCHOR_OPTIONS.find((o) => o.value === anchor)?.label.toLowerCase() ?? anchor;
  return { keys, reason: periodReason(ms, span, label) };
}

/**
 * Why a period study cannot run on bars of `ms`, or null. An interval this
 * build cannot read is refused too: its period keys would all be empty, and a
 * study that silently draws nothing is the one thing it must not do.
 */
function periodReason(ms: number, span: number, label: string): string | null {
  if (!Number.isFinite(ms)) return UNKNOWN_INTERVAL;
  return ms > span ? `A ${label} anchor needs bars no longer than a ${label === "session" ? "day" : label}.` : null;
}

// ── 1. TWAP ─────────────────────────────────────────────────────────────────

export const twapStudy: NativeStudyDef = {
  id: "twap",
  name: "TWAP",
  aliases: ["time weighted average price", "time-weighted average price"],
  category: "moving-average",
  overlay: true,
  description: "Time-weighted average price: the plain average of each bar's price since the session, week or month began.",
  inputs: [{ kind: "source", key: "source", title: "Source", defval: "ohlc4" }, ...anchorInputs()],
  plots: [{ id: "twap", title: "TWAP", style: "line", color: VIOLET, width: 2 }],
  precision: null,
  // A period accumulation: its value depends on every bar since the reset.
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval, sources }) => {
    const { keys, reason } = anchorKeys(candles, params, interval);
    if (reason) return unavailable(candles.length, ["twap"], reason);
    const src = resolveSource(candles, str(params, "source", "ohlc4"), sources);
    return { plots: { twap: periodTwap(src, keys) } };
  },
};

// ── 2. Trading Sessions ─────────────────────────────────────────────────────

/** TradingView's own Trading Sessions defaults: each exchange's hours in its own zone. */
const SESSIONS = [
  { id: "asia", title: "Tokyo", start: "09:00", end: "15:00", tz: "Asia/Tokyo", color: "#f0b90b", fill: "rgba(240,185,11,0.08)" },
  { id: "london", title: "London", start: "08:00", end: "16:30", tz: "Europe/London", color: "#4f8cff", fill: "rgba(79,140,255,0.08)" },
  { id: "ny", title: "New York", start: "09:30", end: "16:00", tz: "America/New_York", color: "#f6465d", fill: "rgba(246,70,93,0.08)" },
] as const;

export const tradingSessionsStudy: NativeStudyDef = {
  id: "trading_sessions",
  name: "Trading Sessions",
  aliases: ["sessions", "forex sessions", "asia london new york", "tokyo session", "session boxes", "killzones"],
  category: "levels",
  overlay: true,
  description: "Shades the Tokyo, London and New York sessions between each session's high and low so far. Needs intraday bars.",
  inputs: SESSIONS.flatMap((s) => [
    clockInput(`${s.id}Start`, "Start", s.start, s.title),
    clockInput(`${s.id}End`, "End", s.end, s.title),
    tzInput(`${s.id}Tz`, s.tz, s.title),
  ]),
  plots: SESSIONS.flatMap((s) => [
    { id: `${s.id}_high`, title: `${s.title} high`, style: "stepline" as const, color: s.color },
    { id: `${s.id}_low`, title: `${s.title} low`, style: "stepline" as const, color: s.color },
  ]),
  fills: SESSIONS.map((s) => ({ id: s.id, firstPlotId: `${s.id}_high`, secondPlotId: `${s.id}_low`, color: s.fill })),
  precision: null,
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval }) => {
    const ms = barMs(interval);
    const plotIds = SESSIONS.flatMap((s) => [`${s.id}_high`, `${s.id}_low`]);
    if (!(ms < DAY_MS)) return unavailable(candles.length, plotIds, intradayReason(ms));
    const { high, low } = ohlcv(candles);
    const plots: Record<string, number[]> = {};
    for (const s of SESSIONS) {
      const ids = sessionIds(times(candles),
        parseClock(str(params, `${s.id}Start`, s.start)), parseClock(str(params, `${s.id}End`, s.end)),
        str(params, `${s.id}Tz`, s.tz), ms);
      const r = sessionRunningHighLow(high, low, ids);
      plots[`${s.id}_high`] = r.high;
      plots[`${s.id}_low`] = r.low;
    }
    return { plots };
  },
};

// ── 3. Opening Range ────────────────────────────────────────────────────────

export const openingRangeStudy: NativeStudyDef = {
  id: "opening_range",
  name: "Opening Range",
  aliases: ["ORB", "opening range breakout", "initial balance", "OR high", "OR low"],
  category: "levels",
  overlay: true,
  description: "High, low and midpoint of the first minutes after the session opens, built up as the range forms and then held for the day.",
  inputs: [
    clockInput("sessionStart", "Session start", "09:30"),
    tzInput("tz", "America/New_York"),
    {
      kind: "number", key: "minutes", title: "Range (minutes)", defval: 30, min: 1, max: 1440, integer: true,
      tooltip: "Must be a whole number of chart bars: a 30-minute range needs 1, 5, 15 or 30-minute bars.",
    },
  ],
  plots: [
    { id: "high", title: "OR high", style: "stepline", color: UP, width: 2 },
    { id: "low", title: "OR low", style: "stepline", color: DOWN, width: 2 },
    { id: "mid", title: "OR mid", style: "stepline", color: MUTED, dashed: true },
  ],
  precision: null,
  // Levels the bars are read against; a stale range far away must not refit the scale.
  autoscale: "exclude",
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval }) => {
    const ms = barMs(interval);
    const minutes = num(params, "minutes", 30);
    const plotIds = ["high", "low", "mid"];
    if (!(ms < DAY_MS)) return unavailable(candles.length, plotIds, intradayReason(ms));
    if (minutes * 60_000 < ms || (minutes * 60_000) % ms !== 0) {
      return unavailable(candles.length, plotIds,
        `A ${minutes}-minute range is not a whole number of bars on this chart.`);
    }
    const startText = str(params, "sessionStart", "09:30");
    const tz = str(params, "tz", "America/New_York");
    const { high, low } = ohlcv(candles);
    const r = openingRange(high, low, times(candles), parseClock(startText), minutes, tz, ms);
    const spansDays = candles.length > 0
      && candles[candles.length - 1]!.openTime - candles[0]!.openTime >= DAY_MS;
    if (spansDays && r.high.every((v) => Number.isNaN(v))) {
      return {
        plots: { high: r.high, low: r.low, mid: r.mid },
        unavailable: `No bar on this chart opens at ${startText} ${ZONE_LABEL.get(tz) ?? tz} time.`,
      };
    }
    return { plots: { high: r.high, low: r.low, mid: r.mid } };
  },
};

// ── 4. Relative Volume at Time ──────────────────────────────────────────────

export const relativeVolumeAtTimeStudy: NativeStudyDef = {
  id: "rvol_at_time",
  name: "Relative Volume at Time",
  aliases: ["RVOL", "relative volume", "rvol at time", "volume at time"],
  category: "volume",
  overlay: false,
  description: "Volume so far today against the average at the same time of day over past sessions; 1 = normal. Needs intraday bars.",
  inputs: [
    { kind: "number", key: "length", title: "Sessions", defval: 10, min: 1, max: 500, integer: true },
    {
      kind: "select", key: "mode", title: "Calculation", defval: "cumulative",
      options: [{ value: "cumulative", label: "Cumulative" }, { value: "regular", label: "Regular (per bar)" }],
      tooltip: "Cumulative compares volume since the session began; Regular compares one bar with the same bar.",
    },
    clockInput("sessionStart", "Session start", "00:00"),
    tzInput("tz", "UTC"),
  ],
  plots: [{ id: "rvol", title: "RVOL", style: "columns", color: MUTED }],
  levels: [{ id: "one", title: "1", value: 1, color: MUTED, dashed: true }],
  precision: 2,
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval }) => {
    const ms = barMs(interval);
    if (!(ms < DAY_MS)) return unavailable(candles.length, ["rvol"], intradayReason(ms));
    const { volume } = ohlcv(candles);
    const rvol = relativeVolumeAtTime(volume, times(candles),
      parseClock(str(params, "sessionStart", "00:00")), str(params, "tz", "UTC"), ms,
      num(params, "length", 10), str(params, "mode", "cumulative") !== "regular");
    return {
      plots: { rvol },
      colors: { rvol: rvol.map((v) => (Number.isNaN(v) ? null : v >= 1 ? ACCENT : MUTED)) },
    };
  },
};

// ── 5. ADR ──────────────────────────────────────────────────────────────────

export const adrStudy: NativeStudyDef = {
  id: "adr",
  name: "Average Daily Range",
  aliases: ["ADR", "ADR%", "average day range", "daily range"],
  category: "volatility",
  overlay: false,
  description: "Average high-to-low range of the last completed days (today is never included), in price or as a percent of the low.",
  inputs: [
    { kind: "number", key: "length", title: "Days", defval: 14, min: 1, max: 500, integer: true },
    {
      kind: "select", key: "unit", title: "Show as", defval: "price",
      options: [{ value: "price", label: "Price" }, { value: "percent", label: "Percent (ADR%)" }],
    },
    tzInput("tz", "UTC"),
  ],
  plots: [{ id: "adr", title: "ADR", style: "line", color: AMBER, width: 2 }],
  precision: null,
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval }) => {
    const ms = barMs(interval);
    if (!(ms <= DAY_MS)) {
      return unavailable(candles.length, ["adr"], Number.isFinite(ms) ? "Needs daily or shorter bars: a longer bar holds many days." : UNKNOWN_INTERVAL);
    }
    const { high, low } = ohlcv(candles);
    const tz = str(params, "tz", "UTC");
    const keys = periodKeys(times(candles), "day", tz, ms);
    const percent = str(params, "unit", "price") === "percent";
    return {
      plots: {
        adr: averageDailyRange(high, low, keys, num(params, "length", 14), percent,
          opensAtPeriodStart(times(candles), tz, ms)),
      },
    };
  },
};

// ── 6. Current period open / high / low ─────────────────────────────────────

export const currentPeriodStudy: NativeStudyDef = {
  id: "mtp_ohl",
  name: "Current Period Open / High / Low",
  aliases: ["daily open", "weekly open", "monthly open", "day high low", "current day high", "multi time period"],
  category: "levels",
  overlay: true,
  description: "This day's, week's or month's open, and its high and low so far. For the last completed period use Previous Period High / Low / Close.",
  inputs: [
    {
      kind: "select", key: "anchor", title: "Period", defval: "day",
      options: [{ value: "day", label: "Day" }, { value: "week", label: "Week" }, { value: "month", label: "Month" }],
    },
    tzInput("tz", "UTC"),
  ],
  plots: [
    { id: "open", title: "Period open", style: "stepline", color: MUTED, dashed: true },
    { id: "high", title: "Period high", style: "stepline", color: UP },
    { id: "low", title: "Period low", style: "stepline", color: DOWN },
  ],
  precision: null,
  // Levels: a week's or month's open far from today's bars must not refit the scale.
  autoscale: "exclude",
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval }) => {
    const anchor = str(params, "anchor", "day");
    const ms = barMs(interval);
    const span = ANCHOR_SPAN_MS[anchor === "day" ? "session" : anchor] ?? DAY_MS;
    const reason = periodReason(ms, span, anchor);
    if (reason) return unavailable(candles.length, ["open", "high", "low"], reason);
    const { open, high, low } = ohlcv(candles);
    const keys = periodKeys(times(candles), anchor as PeriodAnchor, str(params, "tz", "UTC"), ms);
    const r = periodOpenHighLow(open, high, low, keys);
    return { plots: { open: r.open, high: r.high, low: r.low } };
  },
};

// ── 7. Previous session high / low / close ──────────────────────────────────

export const previousSessionStudy: NativeStudyDef = {
  id: "prev_session_hlc",
  name: "Previous Session High / Low / Close",
  aliases: ["previous session", "prior session", "PSH", "PSL", "RTH high low", "session high low"],
  category: "levels",
  overlay: true,
  description: "The last completed session's high, low and close (for example New York 09:30–16:00), shown from the bar after it closed. Needs intraday bars.",
  inputs: [
    clockInput("sessionStart", "Session start", "09:30"),
    clockInput("sessionEnd", "Session end", "16:00"),
    tzInput("tz", "America/New_York"),
  ],
  plots: [
    { id: "high", title: "Previous session high", style: "stepline", color: DOWN },
    { id: "low", title: "Previous session low", style: "stepline", color: UP },
    { id: "close", title: "Previous session close", style: "stepline", color: MUTED, dashed: true },
  ],
  precision: null,
  autoscale: "exclude",
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval }) => {
    const ms = barMs(interval);
    if (!(ms < DAY_MS)) return unavailable(candles.length, ["high", "low", "close"], intradayReason(ms));
    const { high, low, close } = ohlcv(candles);
    const tz = str(params, "tz", "America/New_York");
    const start = parseClock(str(params, "sessionStart", "09:30"));
    const ids = sessionIds(times(candles), start, parseClock(str(params, "sessionEnd", "16:00")), tz, ms);
    const firstComplete = candles.length > 0
      && (Number.isNaN(ids[0]!) || opensAtPeriodStart(times(candles), tz, ms, start));
    const r = previousSessionHlc(high, low, close, ids, firstComplete);
    return { plots: { high: r.high, low: r.low, close: r.close } };
  },
};

export const SESSIONS_STUDIES: readonly NativeStudyDef[] = [
  twapStudy,
  tradingSessionsStudy,
  openingRangeStudy,
  relativeVolumeAtTimeStudy,
  adrStudy,
  currentPeriodStudy,
  previousSessionStudy,
];
