"use client";
/**
 * TA-04 "sessions" batch: studies that need to know what time it is where an
 * exchange is, which a community port computing on bar indices cannot do well.
 *
 * All maths is in `lib/ta/batches/sessions`. Every study here is a session or
 * calendar accumulation, so its value at a bar depends on how far back the
 * current period started, which in bars depends on the chart interval: they
 * are all `unbounded` and computed over the whole loaded series.
 *
 * Studies that need a time of day (sessions, opening range, previous session,
 * relative volume at time) draw nothing on daily or longer bars and say so in
 * their description.
 */
import type { NativeInput, NativeStudyDef, PlotDef } from "@/lib/native/registry";
import { resolutionMs, type Resolution } from "@/lib/resolution";
import type { Candle } from "@/lib/types";
import {
  ACCENT, AMBER, DOWN, MUTED, UP, VIOLET, num, ohlcv, resolveSource, str,
} from "@/lib/native/shared";
import {
  averageDailyRange, openingRange, opensAtPeriodStart, parseClock, periodKeys,
  periodOpenHighLow, periodTwap, periodVwap, previousSessionHlc, relativeVolumeAtTime,
  sessionIds, sessionRunningHighLow, type PeriodAnchor,
} from "@/lib/ta/batches/sessions";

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

/** Every quarter hour of the day, "00:00" … "23:45". */
export const CLOCK_OPTIONS: readonly { value: string; label: string }[] = Array.from(
  { length: 96 }, (_, i) => {
    const text = `${String(Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}`;
    return { value: text, label: text };
  });

const tzInput = (key: string, defval: string, group?: string): NativeInput => ({
  kind: "select", key, title: "Time zone", defval, options: SESSION_TIME_ZONES,
  tooltip: "Session times are read on this zone's wall clock, daylight saving included.",
  ...(group ? { group } : {}),
});

const clockInput = (key: string, title: string, defval: string, group?: string): NativeInput => ({
  kind: "select", key, title, defval, options: CLOCK_OPTIONS,
  ...(group ? { group } : {}),
});

const ANCHOR_OPTIONS = [
  { value: "session", label: "Session" },
  { value: "day", label: "Day" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
  { value: "quarter", label: "Quarter" },
  { value: "year", label: "Year" },
] as const;

/** One bar's length, or NaN for a resolution this build cannot read. */
function barMs(interval: Resolution): number {
  try {
    return resolutionMs(interval);
  } catch {
    return NaN;
  }
}

const times = (candles: readonly Candle[]) => candles.map((c) => c.openTime);

function anchorKeys(candles: readonly Candle[], params: Record<string, unknown>, interval: Resolution) {
  const anchor = (typeof params.anchor === "string" ? params.anchor : "session") as PeriodAnchor;
  const tz = typeof params.tz === "string" ? params.tz : "UTC";
  const start = parseClock(typeof params.sessionStart === "string" ? params.sessionStart : "00:00");
  return periodKeys(times(candles), anchor, tz, barMs(interval), start);
}

const anchorInputs: readonly NativeInput[] = [
  {
    kind: "select", key: "anchor", title: "Anchor period", defval: "session", options: ANCHOR_OPTIONS,
    tooltip: "Session resets at Session start; Day at midnight; Week on Monday; all in the chosen zone.",
  },
  clockInput("sessionStart", "Session start", "00:00"),
  tzInput("tz", "UTC"),
];

// ── 1. Anchored VWAP ────────────────────────────────────────────────────────

const VWAP_BAND_PLOTS: PlotDef[] = [1, 2, 3].flatMap((k) => [
  { id: `upper${k}`, title: `Upper band #${k}`, style: "line" as const, color: UP, hiddenByDefault: k > 1 },
  { id: `lower${k}`, title: `Lower band #${k}`, style: "line" as const, color: UP, hiddenByDefault: k > 1 },
]);

export const anchoredVwapStudy: NativeStudyDef = {
  id: "vwap_anchored",
  name: "VWAP (anchored period, bands)",
  aliases: ["anchored vwap", "vwap bands", "weekly vwap", "monthly vwap", "vwap stdev", "AVWAP"],
  category: "volume",
  overlay: true,
  description: "Volume-weighted average price reset each session, day, week, month, quarter or year, with ±σ bands.",
  inputs: [
    { kind: "source", key: "source", title: "Source", defval: "hlc3" },
    ...anchorInputs,
    { kind: "number", key: "mult1", title: "Bands multiplier #1", defval: 1, min: 0, max: 10, step: 0.1, integer: false, group: "Bands" },
    { kind: "number", key: "mult2", title: "Bands multiplier #2", defval: 2, min: 0, max: 10, step: 0.1, integer: false, group: "Bands" },
    { kind: "number", key: "mult3", title: "Bands multiplier #3", defval: 3, min: 0, max: 10, step: 0.1, integer: false, group: "Bands" },
  ],
  plots: [{ id: "vwap", title: "VWAP", style: "line", color: AMBER, width: 2 }, ...VWAP_BAND_PLOTS],
  fills: [{ id: "band1", firstPlotId: "upper1", secondPlotId: "lower1", color: "rgba(46,189,133,0.06)" }],
  precision: null,
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval, sources }) => {
    const src = resolveSource(candles, str(params, "source", "hlc3"), sources);
    const { volume } = ohlcv(candles);
    const keys = anchorKeys(candles, params, interval);
    const r = periodVwap(src, volume, keys,
      [num(params, "mult1", 1), num(params, "mult2", 2), num(params, "mult3", 3)]);
    return {
      plots: {
        vwap: r.vwap,
        upper1: r.upper[0]!, lower1: r.lower[0]!,
        upper2: r.upper[1]!, lower2: r.lower[1]!,
        upper3: r.upper[2]!, lower3: r.lower[2]!,
      },
    };
  },
};

// ── 2. TWAP ─────────────────────────────────────────────────────────────────

export const twapStudy: NativeStudyDef = {
  id: "twap",
  name: "TWAP",
  aliases: ["time weighted average price", "time-weighted average price"],
  category: "moving-average",
  overlay: true,
  description: "Time-weighted average price: the plain average of price since the anchor period began.",
  inputs: [{ kind: "source", key: "source", title: "Source", defval: "ohlc4" }, ...anchorInputs],
  plots: [{ id: "twap", title: "TWAP", style: "line", color: VIOLET, width: 2 }],
  precision: null,
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval, sources }) => {
    const src = resolveSource(candles, str(params, "source", "ohlc4"), sources);
    return { plots: { twap: periodTwap(src, anchorKeys(candles, params, interval)) } };
  },
};

// ── 3. Trading Sessions ─────────────────────────────────────────────────────

/** TradingView's own Trading Sessions defaults: each exchange's hours in its own zone. */
const SESSIONS = [
  { id: "asia", title: "Asia (Tokyo)", start: "09:00", end: "15:00", tz: "Asia/Tokyo", color: "#f0b90b", fill: "rgba(240,185,11,0.08)" },
  { id: "london", title: "London", start: "08:00", end: "16:30", tz: "Europe/London", color: "#4f8cff", fill: "rgba(79,140,255,0.08)" },
  { id: "ny", title: "New York", start: "09:30", end: "16:00", tz: "America/New_York", color: "#f6465d", fill: "rgba(246,70,93,0.08)" },
] as const;

export const tradingSessionsStudy: NativeStudyDef = {
  id: "trading_sessions",
  name: "Trading Sessions",
  aliases: ["sessions", "forex sessions", "asia london new york", "session boxes", "killzones"],
  category: "levels",
  overlay: true,
  description: "Shades the Asia, London and New York sessions between each session's high and low so far. Needs intraday bars.",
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
    const { high, low } = ohlcv(candles);
    const ms = barMs(interval);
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

// ── 4. Opening Range ────────────────────────────────────────────────────────

export const openingRangeStudy: NativeStudyDef = {
  id: "opening_range",
  name: "Opening Range",
  aliases: ["ORB", "opening range breakout", "initial balance", "OR high", "OR low"],
  category: "levels",
  overlay: true,
  description: "High, low and midpoint of the first minutes after the session opens, held for the day. Needs bars that divide the range.",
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
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval }) => {
    const { high, low } = ohlcv(candles);
    const r = openingRange(high, low, times(candles), parseClock(str(params, "sessionStart", "09:30")),
      num(params, "minutes", 30), str(params, "tz", "America/New_York"), barMs(interval));
    return { plots: { high: r.high, low: r.low, mid: r.mid } };
  },
};

// ── 5. Relative Volume at Time ──────────────────────────────────────────────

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
    const { volume } = ohlcv(candles);
    const rvol = relativeVolumeAtTime(volume, times(candles),
      parseClock(str(params, "sessionStart", "00:00")), str(params, "tz", "UTC"), barMs(interval),
      num(params, "length", 10), str(params, "mode", "cumulative") !== "regular");
    return {
      plots: { rvol },
      colors: { rvol: rvol.map((v) => (Number.isNaN(v) ? null : v >= 1 ? ACCENT : MUTED)) },
    };
  },
};

// ── 6. ADR ──────────────────────────────────────────────────────────────────

export const adrStudy: NativeStudyDef = {
  id: "adr",
  name: "Average Daily Range",
  aliases: ["ADR", "ADR%", "daily range", "average day range"],
  category: "volatility",
  overlay: false,
  description: "Average high-to-low range of the last completed days, in price or as a percent of the low.",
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
    const { high, low } = ohlcv(candles);
    const ms = barMs(interval);
    const tz = str(params, "tz", "UTC");
    const keys = periodKeys(times(candles), "day", tz, ms);
    return {
      plots: {
        adr: averageDailyRange(high, low, keys, num(params, "length", 14),
          str(params, "unit", "price") === "percent", opensAtPeriodStart(times(candles), tz, ms)),
      },
    };
  },
};

// ── 7. Multi-Time Period open / high / low ──────────────────────────────────

export const multiTimePeriodStudy: NativeStudyDef = {
  id: "mtp_ohl",
  name: "Multi-Time Period Open / High / Low",
  aliases: ["multi time period", "MTP", "daily open", "weekly open", "monthly open", "day high low", "current period"],
  category: "levels",
  overlay: true,
  description: "The current day's, week's or month's open, and its high and low so far. Previous Period shows the last completed one.",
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
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval }) => {
    const { open, high, low } = ohlcv(candles);
    const keys = periodKeys(times(candles), str(params, "anchor", "day") as PeriodAnchor,
      str(params, "tz", "UTC"), barMs(interval));
    const r = periodOpenHighLow(open, high, low, keys);
    return { plots: { open: r.open, high: r.high, low: r.low } };
  },
};

// ── 8. Previous session high / low / close ──────────────────────────────────

export const previousSessionStudy: NativeStudyDef = {
  id: "prev_session_hlc",
  name: "Previous Session High / Low / Close",
  aliases: ["previous session", "prior session", "PSH", "PSL", "RTH high low", "yesterday high low"],
  category: "levels",
  overlay: true,
  description: "The last completed trading session's high, low and close, shown once it has closed. Needs intraday bars.",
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
  unbounded: true,
  warmup: () => 0,
  compute: ({ candles, params, interval }) => {
    const { high, low, close } = ohlcv(candles);
    const ms = barMs(interval);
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
  anchoredVwapStudy,
  twapStudy,
  tradingSessionsStudy,
  openingRangeStudy,
  relativeVolumeAtTimeStudy,
  adrStudy,
  multiTimePeriodStudy,
  previousSessionStudy,
];
