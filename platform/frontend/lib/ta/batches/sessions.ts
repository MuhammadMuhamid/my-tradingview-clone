/* ────────────────────────────────────────────────────────────────────────────
 * SESSION- AND CALENDAR-AWARE STUDIES (TA-04 batch "sessions")
 *
 * Pure calculation: arrays in, arrays out, NaN where a value does not exist.
 * No imports of any kind, so this file can be mirrored byte for byte into
 * `backend/src/ta/batches/` for alerts and the Screener later.
 *
 * ── Time ──────────────────────────────────────────────────────────────────
 *
 * Every bar is identified by its OPEN time in UTC epoch milliseconds, as the
 * venues stamp them. A session or a calendar period is a fact about a WALL
 * CLOCK in some time zone, so each open time is converted to that zone's
 * local wall-clock time with the platform's own time-zone database
 * (`Intl.DateTimeFormat`). Daylight saving is therefore whatever the IANA
 * rules say for that date. No offset is written down anywhere in this file.
 *
 * Bars of one day or longer are dated by their own UTC date and the zone is
 * not applied. A daily bar is the venue's day, and moving it into another
 * zone would put Monday's bar on Sunday.
 *
 * ── What "no lookahead" means here ─────────────────────────────────────────
 *
 * The value at bar i is computed only from bars 0..i. A running session high
 * includes the current bar and nothing after it. A previous session's levels
 * appear only from the first bar AFTER that session ended. Running any of
 * these functions on a prefix of the series gives exactly the values of the
 * full run for that prefix. Nothing repaints.
 *
 * ── Partial first period ───────────────────────────────────────────────────
 *
 * The loaded history usually starts in the middle of a day or session. Its
 * first period is incomplete, so studies whose answer is a SUMMARY of a whole
 * period (previous-session levels, ADR, relative volume history, opening
 * range) do not use it unless bar 0 opens exactly at the period's start.
 * Running studies (VWAP, TWAP, current period open/high/low) show it as it is,
 * as TradingView does.
 * ════════════════════════════════════════════════════════════════════════════ */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Offsets only change on a quarter-hour boundary in the IANA database (since 1970). */
const OFFSET_BUCKET_MS = 15 * MINUTE_MS;

// ── time zones ──────────────────────────────────────────────────────────────

interface ZoneCache {
  format: Intl.DateTimeFormat;
  offsets: Map<number, number>;
}

const ZONES = new Map<string, ZoneCache | null>();

function zone(tz: string): ZoneCache | null {
  let cached = ZONES.get(tz);
  if (cached !== undefined) return cached;
  try {
    cached = {
      format: new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hourCycle: "h23",
        year: "numeric", month: "numeric", day: "numeric",
        hour: "numeric", minute: "numeric", second: "numeric",
      }),
      offsets: new Map(),
    };
  } catch {
    cached = null;
  }
  ZONES.set(tz, cached);
  return cached;
}

/** True when the platform knows this IANA zone name. */
export function isTimeZone(tz: string): boolean {
  return zone(tz) !== null;
}

/**
 * Offset of `tz` from UTC at instant `t`, in ms (local = UTC + offset).
 * NaN for an unknown zone or a non-finite time.
 */
export function zoneOffsetMs(t: number, tz: string): number {
  if (!Number.isFinite(t)) return NaN;
  if (tz === "UTC") return 0;
  const z = zone(tz);
  if (!z) return NaN;
  const bucket = Math.floor(t / OFFSET_BUCKET_MS) * OFFSET_BUCKET_MS;
  const hit = z.offsets.get(bucket);
  if (hit !== undefined) return hit;
  const part: Record<string, number> = {};
  for (const p of z.format.formatToParts(new Date(bucket))) {
    if (p.type !== "literal") part[p.type] = Number(p.value);
  }
  const hour = part.hour === 24 ? 0 : part.hour!;
  const wall = Date.UTC(part.year!, part.month! - 1, part.day!, hour, part.minute!, part.second!);
  const offset = wall - bucket;
  if (z.offsets.size > 200_000) z.offsets.clear();
  z.offsets.set(bucket, offset);
  return offset;
}

/**
 * The wall-clock time of each bar's open in `tz`, expressed as if that wall
 * clock were UTC (so `new Date(x).getUTCHours()` is the local hour).
 * Bars of a day or longer keep their own UTC date.
 */
export function localTimes(openTimes: readonly number[], tz: string, intervalMs: number): number[] {
  if (intervalMs >= DAY_MS) return openTimes.map((t) => (Number.isFinite(t) ? t : NaN));
  return openTimes.map((t) => t + zoneOffsetMs(t, tz));
}

/** "09:30" → 570. NaN for anything that is not a 24-hour HH:MM. */
export function parseClock(text: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) return NaN;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h <= 23 && min <= 59 ? h * 60 + min : NaN;
}

// ── calendar periods ────────────────────────────────────────────────────────

export type PeriodAnchor = "session" | "day" | "week" | "month" | "quarter" | "year";

/** The shortest length each anchor can have, to refuse bars longer than it. */
const ANCHOR_MIN_MS: Record<PeriodAnchor, number> = {
  session: DAY_MS, day: DAY_MS, week: 7 * DAY_MS, month: 28 * DAY_MS,
  quarter: 89 * DAY_MS, year: 365 * DAY_MS,
};

/**
 * A key per bar naming the period it belongs to; NaN where there is none.
 *
 * `session` is a day that starts at `sessionStartMin` local minutes rather
 * than at midnight (17:00 New York is the FX and CME trading day). Weeks start
 * on Monday 00:00 local. Bars longer than the anchor have no period (NaN):
 * a weekly bar does not belong to one day.
 */
export function periodKeys(
  openTimes: readonly number[], anchor: PeriodAnchor, tz: string,
  intervalMs: number, sessionStartMin = 0,
): number[] {
  const n = openTimes.length;
  const out = new Array<number>(n).fill(NaN);
  const minMs = ANCHOR_MIN_MS[anchor];
  if (minMs === undefined || !(intervalMs > 0) || intervalMs > minMs) return out;
  const daily = intervalMs >= DAY_MS;
  const start = anchor === "session" && !daily ? sessionStartMin * MINUTE_MS : 0;
  if (!Number.isFinite(start)) return out;
  const local = localTimes(openTimes, tz, intervalMs);
  let last = -Infinity;
  for (let i = 0; i < n; i++) {
    const l = local[i]!;
    if (!Number.isFinite(l)) continue;
    out[i] = Math.max(last, periodKey(l, anchor, start));
    last = out[i]!;
  }
  return out;
}

/**
 * The period one local wall-clock time is in.
 *
 * `periodKeys` never lets a key go BACKWARDS: when daylight saving ends the
 * local clock repeats an hour, and a session that starts inside that hour
 * would otherwise reset, step back into yesterday, and reset again.
 */
function periodKey(l: number, anchor: PeriodAnchor, start: number): number {
  if (anchor === "session" || anchor === "day") return Math.floor((l - start) / DAY_MS);
  if (anchor === "week") {
    const d = Math.floor(l / DAY_MS);
    // 1970-01-01 was a Thursday: (d + 3) mod 7 is 0 on a Monday.
    return d - (((d + 3) % 7) + 7) % 7;
  }
  const date = new Date(l);
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  return anchor === "month" ? y * 12 + m : anchor === "quarter" ? y * 4 + Math.floor(m / 3) : y;
}

// ── anchored VWAP and TWAP ──────────────────────────────────────────────────

/**
 * VWAP that resets whenever the period key changes, and the volume-weighted
 * standard deviation of the source about it (TradingView's `ta.vwap` with a
 * stdev multiplier: bands are vwap ± k·σ).
 *
 *   vwap = Σ(v·p) / Σv,   σ = √max(0, Σ(v·p²)/Σv − vwap²)
 *
 * The sums are taken about the period's first price, which is the same
 * quantity in exact arithmetic and keeps σ from cancelling to noise at prices
 * near 10⁵. A bar with a NaN price or volume adds nothing and carries the
 * running value. NaN until the period has volume, and wherever the key is NaN.
 */
export function periodVwap(
  src: readonly number[], volume: readonly number[], keys: readonly number[],
): { vwap: number[]; sigma: number[] } {
  const n = src.length;
  const vwap = new Array<number>(n).fill(NaN);
  const sigma = new Array<number>(n).fill(NaN);
  let key = NaN;
  let shift = NaN;
  let sv = 0;
  let sdv = 0;
  let sd2v = 0;
  for (let i = 0; i < n; i++) {
    const k = keys[i]!;
    if (Number.isNaN(k)) { key = NaN; continue; }
    if (k !== key) { key = k; shift = NaN; sv = 0; sdv = 0; sd2v = 0; }
    const p = src[i]!;
    const v = volume[i]!;
    if (Number.isFinite(p) && Number.isFinite(v)) {
      if (Number.isNaN(shift)) shift = p;
      const d = p - shift;
      sv += v;
      sdv += v * d;
      sd2v += v * d * d;
    }
    if (!(sv > 0)) continue;
    const mean = sdv / sv;
    vwap[i] = shift + mean;
    sigma[i] = Math.sqrt(Math.max(0, sd2v / sv - mean * mean));
  }
  return { vwap, sigma };
}

/** Time-weighted average price: the plain mean of `src` since the period began. */
export function periodTwap(src: readonly number[], keys: readonly number[]): number[] {
  const n = src.length;
  const out = new Array<number>(n).fill(NaN);
  let key = NaN;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const k = keys[i]!;
    if (Number.isNaN(k)) { key = NaN; continue; }
    if (k !== key) { key = k; sum = 0; count = 0; }
    const p = src[i]!;
    if (Number.isFinite(p)) { sum += p; count++; }
    if (count > 0) out[i] = sum / count;
  }
  return out;
}

/** The current period's open, and its high and low so far. */
export function periodOpenHighLow(
  open: readonly number[], high: readonly number[], low: readonly number[],
  keys: readonly number[],
): { open: number[]; high: number[]; low: number[] } {
  const n = open.length;
  const o = new Array<number>(n).fill(NaN);
  const h = new Array<number>(n).fill(NaN);
  const l = new Array<number>(n).fill(NaN);
  let key = NaN;
  let po = NaN;
  let ph = NaN;
  let pl = NaN;
  for (let i = 0; i < n; i++) {
    const k = keys[i]!;
    if (Number.isNaN(k)) { key = NaN; continue; }
    if (k !== key) { key = k; po = NaN; ph = NaN; pl = NaN; }
    if (Number.isNaN(po) && Number.isFinite(open[i]!)) po = open[i]!;
    if (Number.isFinite(high[i]!)) ph = Number.isNaN(ph) ? high[i]! : Math.max(ph, high[i]!);
    if (Number.isFinite(low[i]!)) pl = Number.isNaN(pl) ? low[i]! : Math.min(pl, low[i]!);
    o[i] = po;
    h[i] = ph;
    l[i] = pl;
  }
  return { open: o, high: h, low: l };
}

// ── session windows ─────────────────────────────────────────────────────────

/**
 * Which session each bar is in, by its open time on the local wall clock:
 * a session id where the bar opens inside [start, end), NaN outside.
 *
 * `end <= start` is a session that crosses local midnight (22:00–07:00); it
 * takes the id of the day it started on. `end == start` is a 24-hour session.
 * Bars of a day or longer cannot be inside an intraday session: NaN.
 */
export function sessionIds(
  openTimes: readonly number[], startMin: number, endMin: number, tz: string, intervalMs: number,
): number[] {
  const n = openTimes.length;
  const out = new Array<number>(n).fill(NaN);
  if (!(intervalMs > 0) || intervalMs >= DAY_MS) return out;
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin)) return out;
  const local = localTimes(openTimes, tz, intervalMs);
  const wraps = endMin <= startMin;
  let last = -Infinity;
  let open = false;
  for (let i = 0; i < n; i++) {
    const l = local[i]!;
    if (!Number.isFinite(l)) continue;
    const day = Math.floor(l / DAY_MS);
    const minute = (l - day * DAY_MS) / MINUTE_MS;
    let id = NaN;
    if (!wraps) {
      if (minute >= startMin && minute < endMin) id = day;
    } else if (minute >= startMin) {
      id = day;
    } else if (minute < endMin) {
      id = day - 1;
    }
    // When daylight saving ends the local clock repeats an hour. A bar in the
    // repeat must not reopen a session that has already closed.
    if (id < last || (id === last && !open)) id = NaN;
    if (!Number.isNaN(id)) last = id;
    open = !Number.isNaN(id);
    out[i] = id;
  }
  return out;
}

/** The session's high and low so far, NaN outside a session. */
export function sessionRunningHighLow(
  high: readonly number[], low: readonly number[], ids: readonly number[],
): { high: number[]; low: number[] } {
  const n = high.length;
  const h = new Array<number>(n).fill(NaN);
  const l = new Array<number>(n).fill(NaN);
  let id = NaN;
  let ph = NaN;
  let pl = NaN;
  for (let i = 0; i < n; i++) {
    const s = ids[i]!;
    if (Number.isNaN(s)) { id = NaN; continue; }
    if (s !== id) { id = s; ph = NaN; pl = NaN; }
    if (Number.isFinite(high[i]!)) ph = Number.isNaN(ph) ? high[i]! : Math.max(ph, high[i]!);
    if (Number.isFinite(low[i]!)) pl = Number.isNaN(pl) ? low[i]! : Math.min(pl, low[i]!);
    h[i] = ph;
    l[i] = pl;
  }
  return { high: h, low: l };
}

/**
 * The last COMPLETED session's high, low and close.
 *
 * A session is complete at the first bar that is not in it. Its levels are
 * published from that bar on and held until the next session completes. The
 * session that holds bar 0 is skipped unless bar 0 opens exactly at its start
 * (`firstComplete`), because it is otherwise a fragment.
 */
export function previousSessionHlc(
  high: readonly number[], low: readonly number[], close: readonly number[],
  ids: readonly number[], firstComplete: boolean,
): { high: number[]; low: number[]; close: number[] } {
  const n = high.length;
  const outH = new Array<number>(n).fill(NaN);
  const outL = new Array<number>(n).fill(NaN);
  const outC = new Array<number>(n).fill(NaN);
  let id = NaN;
  let valid = false;
  let ch = NaN;
  let cl = NaN;
  let cc = NaN;
  let pubH = NaN;
  let pubL = NaN;
  let pubC = NaN;
  for (let i = 0; i < n; i++) {
    const s = ids[i]!;
    if (s !== id && !Number.isNaN(id)) {
      // The session `id` ended before this bar opened.
      if (valid) { pubH = ch; pubL = cl; pubC = cc; }
      id = NaN;
    }
    if (!Number.isNaN(s) && s !== id) {
      id = s;
      valid = i > 0 || firstComplete;
      ch = NaN; cl = NaN; cc = NaN;
    }
    if (!Number.isNaN(s)) {
      if (Number.isFinite(high[i]!)) ch = Number.isNaN(ch) ? high[i]! : Math.max(ch, high[i]!);
      if (Number.isFinite(low[i]!)) cl = Number.isNaN(cl) ? low[i]! : Math.min(cl, low[i]!);
      if (Number.isFinite(close[i]!)) cc = close[i]!;
    }
    outH[i] = pubH;
    outL[i] = pubL;
    outC[i] = pubC;
  }
  return { high: outH, low: outL, close: outC };
}

// ── opening range ───────────────────────────────────────────────────────────

/**
 * The high, low and midpoint of the first `minutes` of each session day.
 *
 * A session day runs from `startMin` local to the same time next day. A bar is
 * in the range when it opens at or after the start and CLOSES at or before
 * start + minutes, so the range never contains trading from after it ended.
 * Inside the window the values are the range so far; after it they are held
 * until the next session day. A day whose window has no bar at exactly the
 * start is NaN (data gap or misaligned bars), and so is every day when the
 * bar is longer than the range or does not divide it.
 */
export function openingRange(
  high: readonly number[], low: readonly number[], openTimes: readonly number[],
  startMin: number, minutes: number, tz: string, intervalMs: number,
): { high: number[]; low: number[]; mid: number[] } {
  const n = high.length;
  const outH = new Array<number>(n).fill(NaN);
  const outL = new Array<number>(n).fill(NaN);
  const outM = new Array<number>(n).fill(NaN);
  const windowMs = minutes * MINUTE_MS;
  if (!(intervalMs > 0) || intervalMs >= DAY_MS || !(windowMs >= intervalMs)) {
    return { high: outH, low: outL, mid: outM };
  }
  if (windowMs % intervalMs !== 0 || !Number.isFinite(startMin)) {
    return { high: outH, low: outL, mid: outM };
  }
  const local = localTimes(openTimes, tz, intervalMs);
  const startMs = startMin * MINUTE_MS;
  let day = NaN;
  let started = false;
  let rh = NaN;
  let rl = NaN;
  for (let i = 0; i < n; i++) {
    const l = local[i]!;
    if (!Number.isFinite(l)) continue;
    const d = Math.floor((l - startMs) / DAY_MS);
    // The repeated hour when daylight saving ends belongs to the day it
    // follows: it is past the window, so the range is held.
    const back = d < day;
    const elapsed = l - startMs - d * DAY_MS;
    if (!back && d !== day) { day = d; started = false; rh = NaN; rl = NaN; }
    const inWindow = !back && elapsed + intervalMs <= windowMs;
    if (inWindow) {
      if (elapsed === 0) started = true;
      if (started) {
        if (Number.isFinite(high[i]!)) rh = Number.isNaN(rh) ? high[i]! : Math.max(rh, high[i]!);
        if (Number.isFinite(low[i]!)) rl = Number.isNaN(rl) ? low[i]! : Math.min(rl, low[i]!);
      }
    }
    if (started && Number.isFinite(rh) && Number.isFinite(rl)) {
      outH[i] = rh;
      outL[i] = rl;
      outM[i] = (rh + rl) / 2;
    }
  }
  return { high: outH, low: outL, mid: outM };
}

// ── relative volume at time ─────────────────────────────────────────────────

/**
 * Volume against the average volume at the same time of day over the previous
 * `length` sessions.
 *
 * A session runs from `startMin` local to the same time next day; "the same
 * time" is the same wall-clock offset from the session's start. `cumulative`
 * compares volume since the session began with the same running total in past
 * sessions (TradingView's default); otherwise one bar's volume with the same
 * bar's. A past session counts at a time only if it has a bar opening exactly
 * then; the latest `length` such sessions are averaged. Only completed
 * sessions are history. NaN until `length` exist, and on bars of a day or
 * longer, where there is no time of day.
 */
export function relativeVolumeAtTime(
  volume: readonly number[], openTimes: readonly number[], startMin: number, tz: string,
  intervalMs: number, length: number, cumulative: boolean,
): number[] {
  const n = volume.length;
  const out = new Array<number>(n).fill(NaN);
  if (!(intervalMs > 0) || intervalMs >= DAY_MS || !(length >= 1) || !Number.isFinite(startMin)) {
    return out;
  }
  const local = localTimes(openTimes, tz, intervalMs);
  const startMs = startMin * MINUTE_MS;
  const history = new Map<number, number[]>();
  let day = NaN;
  let valid = false;
  let current: [number, number][] = [];
  let running = 0;
  const commit = () => {
    if (!valid) return;
    for (const [key, value] of current) {
      let list = history.get(key);
      if (!list) { list = []; history.set(key, list); }
      list.push(value);
    }
  };
  for (let i = 0; i < n; i++) {
    const l = local[i]!;
    if (!Number.isFinite(l)) continue;
    const d = Math.floor((l - startMs) / DAY_MS);
    if (d < day) {
      // The repeated hour when daylight saving ends: its volume is today's,
      // but it has no "same time" in other sessions to compare with.
      if (Number.isFinite(volume[i]!)) running += volume[i]!;
      continue;
    }
    const key = l - startMs - d * DAY_MS;
    if (d !== day) {
      if (!Number.isNaN(day)) commit();
      day = d;
      valid = i > 0 || key === 0;
      current = [];
      running = 0;
    }
    const v = volume[i]!;
    if (!Number.isFinite(v)) continue;
    running += v;
    const value = cumulative ? running : v;
    current.push([key, value]);
    const past = history.get(key);
    if (!past || past.length < length) continue;
    let sum = 0;
    for (let j = past.length - length; j < past.length; j++) sum += past[j]!;
    const avg = sum / length;
    if (avg > 0) out[i] = value / avg;
  }
  return out;
}

// ── average daily range ─────────────────────────────────────────────────────

/**
 * Average daily range over the previous `length` COMPLETED days.
 *
 *   price:   mean(H − L)
 *   percent: 100 · mean((H − L) / L)   — the "ADR%" traders quote
 *
 * The day in progress is never included, so a daily chart and an hourly
 * chart give the same number for the same day. `dayKeys` comes from
 * `periodKeys(..., "day", ...)`. The day holding bar 0 is skipped unless
 * `firstComplete`.
 */
export function averageDailyRange(
  high: readonly number[], low: readonly number[], dayKeys: readonly number[],
  length: number, percent: boolean, firstComplete: boolean,
): number[] {
  const n = high.length;
  const out = new Array<number>(n).fill(NaN);
  if (!(length >= 1)) return out;
  const ranges: number[] = [];
  let day = NaN;
  let valid = false;
  let dh = NaN;
  let dl = NaN;
  for (let i = 0; i < n; i++) {
    const k = dayKeys[i]!;
    if (Number.isNaN(k)) continue;
    if (k !== day) {
      if (!Number.isNaN(day) && valid && Number.isFinite(dh) && Number.isFinite(dl)) {
        ranges.push(percent ? (dl > 0 ? (100 * (dh - dl)) / dl : NaN) : dh - dl);
      }
      day = k;
      valid = i > 0 || firstComplete;
      dh = NaN;
      dl = NaN;
    }
    if (Number.isFinite(high[i]!)) dh = Number.isNaN(dh) ? high[i]! : Math.max(dh, high[i]!);
    if (Number.isFinite(low[i]!)) dl = Number.isNaN(dl) ? low[i]! : Math.min(dl, low[i]!);
    if (ranges.length < length) continue;
    let sum = 0;
    for (let j = ranges.length - length; j < ranges.length; j++) sum += ranges[j]!;
    out[i] = Number.isFinite(sum) ? sum / length : NaN;
  }
  return out;
}

/** Whether bar 0 opens exactly at the start of its day/session (local wall clock). */
export function opensAtPeriodStart(
  openTimes: readonly number[], tz: string, intervalMs: number, startMin = 0,
): boolean {
  if (openTimes.length === 0) return false;
  const l = localTimes(openTimes.slice(0, 1), tz, intervalMs)[0]!;
  if (!Number.isFinite(l)) return false;
  if (intervalMs >= DAY_MS) return true;
  const startMs = startMin * MINUTE_MS;
  const d = Math.floor((l - startMs) / DAY_MS);
  return l - startMs - d * DAY_MS === 0;
}
