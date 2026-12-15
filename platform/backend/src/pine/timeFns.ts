/**
 * Calendar/time builtins for the Pine interpreter: `timestamp`, `str.format_time`,
 * and the bar-time components (`year`, `month`, `dayofmonth`, `dayofweek`,
 * `hour`, `minute`, `second`).
 *
 * Timezones follow the Pine reference: either UTC/GMT notation ("UTC-5",
 * "GMT+0530", "UTC+05:30") or an IANA name ("America/New_York"), with daylight
 * saving applied from the IANA database for the instant concerned. The default
 * timezone is the exchange's (`syminfo.timezone`), which the caller supplies.
 *
 * Errors are plain `Error`s with a user-facing sentence; the interpreter
 * re-tags them with the call's line.
 */

type Zone = { kind: "fixed"; offsetMin: number; name: string } | { kind: "iana"; name: string; fmt: Intl.DateTimeFormat };

const ZONES = new Map<string, Zone>();

/** Resolve a Pine timezone argument. Throws a plain sentence on an unknown zone. */
export function resolveZone(raw: string): Zone {
  const tz = raw.trim();
  const cached = ZONES.get(tz);
  if (cached) return cached;
  let zone: Zone;
  const fixed = /^(?:(?:UTC|GMT)\s*)?([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(tz);
  if (/^(UTC|GMT|Z)$/i.test(tz)) {
    zone = { kind: "fixed", offsetMin: 0, name: "UTC" };
  } else if (fixed) {
    const sign = fixed[1] === "-" ? -1 : 1;
    const h = Number(fixed[2]), m = Number(fixed[3] ?? 0);
    if (h > 14 || m > 59) throw new Error(`unsupported timezone '${raw}'`);
    zone = { kind: "fixed", offsetMin: sign * (h * 60 + m), name: tz };
  } else {
    try {
      const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hourCycle: "h23",
        year: "numeric", month: "numeric", day: "numeric",
        hour: "numeric", minute: "numeric", second: "numeric",
      });
      fmt.format(0);
      zone = { kind: "iana", name: tz, fmt };
    } catch {
      throw new Error(`unsupported timezone '${raw}' — use an IANA name such as "America/New_York" or "UTC+5"`);
    }
  }
  ZONES.set(tz, zone);
  return zone;
}

/** Offset of `zone` from UTC at the instant `utcMs`, in minutes. */
export function offsetMinutes(zone: Zone, utcMs: number): number {
  if (zone.kind === "fixed") return zone.offsetMin;
  const parts: Record<string, number> = {};
  for (const p of zone.fmt.formatToParts(new Date(utcMs))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  const wall = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour! % 24, parts.minute!, parts.second!);
  const whole = utcMs - (((utcMs % 1000) + 1000) % 1000);
  return Math.round((wall - whole) / 60_000);
}

export interface LocalTime {
  year: number; month: number; day: number; hour: number; minute: number; second: number; ms: number;
  /** Pine numbering: 1 = Sunday … 7 = Saturday (`dayofweek.sunday` = 1). */
  dayOfWeek: number;
  dayOfYear: number;
  offsetMin: number;
}

/** Wall-clock fields of `utcMs` in `zone`. */
export function localTime(utcMs: number, zone: Zone): LocalTime {
  const offsetMin = offsetMinutes(zone, utcMs);
  const d = new Date(utcMs + offsetMin * 60_000);
  const year = d.getUTCFullYear();
  return {
    year, month: d.getUTCMonth() + 1, day: d.getUTCDate(),
    hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), ms: d.getUTCMilliseconds(),
    dayOfWeek: d.getUTCDay() + 1,
    dayOfYear: Math.floor((Date.UTC(year, d.getUTCMonth(), d.getUTCDate()) - Date.UTC(year, 0, 1)) / 86_400_000) + 1,
    offsetMin,
  };
}

/**
 * UNIX ms of a wall-clock time in `zone`. Out-of-range fields roll over the way
 * calendar arithmetic does (month 13 is January of the next year). In a
 * daylight-saving gap or overlap the earlier offset's reading is used.
 */
export function zonedToUtc(zone: Zone, y: number, mo: number, d: number, h: number, mi: number, s: number): number {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  if (zone.kind === "fixed") return wall - zone.offsetMin * 60_000;
  let guess = wall - offsetMinutes(zone, wall) * 60_000;
  guess = wall - offsetMinutes(zone, guess) * 60_000;
  return guess;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September",
  "October", "November", "December"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * `timestamp(dateString)`: RFC 2822 ("20 Feb 2020 15:30:00 +0200") or ISO 8601
 * ("2020-02-20T15:30:00+02:00"). Pine reference: with no time, 00:00; with no
 * timezone, GMT+0 (this overload does NOT use the exchange timezone).
 */
export function parseDateString(raw: string): number {
  const s = raw.trim();
  const offsetOf = (z: string | undefined): number => {
    if (!z || /^(Z|GMT|UTC)$/i.test(z)) return 0;
    const m = /^([+-])(\d{2}):?(\d{2})$/.exec(z)!;
    return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  };
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (iso) {
    const [, y, mo, d, h = "0", mi = "0", sec = "0", z] = iso;
    return Date.UTC(+y!, +mo! - 1, +d!, +h, +mi, +sec) - offsetOf(z) * 60_000;
  }
  const rfc = /^(?:[A-Za-z]{3},?\s+)?(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*(Z|GMT|UTC|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (rfc) {
    const [, d, mon, y, h = "0", mi = "0", sec = "0", z] = rfc;
    const mo = MONTHS.findIndex((m) => m.toLowerCase() === mon!.toLowerCase());
    if (mo >= 0) return Date.UTC(+y!, mo, +d!, +h, +mi, +sec) - offsetOf(z) * 60_000;
  }
  throw new Error(
    `timestamp: could not read the date '${raw}' — use "YYYY-MM-DDThh:mm:ss±hh:mm" or "DD MMM YYYY hh:mm:ss ±hhmm"`
  );
}

/**
 * `str.format_time(time, format, timezone)`. Letters follow Java
 * SimpleDateFormat, which the Pine reference documents: y, M, d, H, h, m, s,
 * S, a, Z, plus E (day name), D (day of year), k, K and z (zone name). Text in
 * single quotes is literal; '' is a quote. Any other letter is refused by name
 * rather than echoed.
 */
export function formatTime(utcMs: number, format: string, zone: Zone): string {
  const t = localTime(utcMs, zone);
  const pad = (v: number, n: number): string => String(v).padStart(n, "0");
  const off = t.offsetMin;
  const offAbs = Math.abs(off);
  const zoneNameOf = (): string => {
    if (zone.kind === "iana") {
      const name = new Intl.DateTimeFormat("en-US", { timeZone: zone.name, timeZoneName: "short" })
        .formatToParts(new Date(utcMs)).find((p) => p.type === "timeZoneName")?.value;
      if (name && /^[A-Z]{2,5}$/.test(name)) return name;
    } else if (off === 0) return "UTC";
    return `GMT${off < 0 ? "-" : "+"}${pad(Math.floor(offAbs / 60), 2)}:${pad(offAbs % 60, 2)}`;
  };
  let out = "";
  for (let i = 0; i < format.length;) {
    const ch = format[i]!;
    if (ch === "'") {
      if (format[i + 1] === "'") { out += "'"; i += 2; continue; }
      // Quoted literal; '' inside it is one quote (Java SimpleDateFormat).
      i++;
      while (i < format.length) {
        if (format[i] === "'") {
          if (format[i + 1] === "'") { out += "'"; i += 2; continue; }
          i++;
          break;
        }
        out += format[i++];
      }
      continue;
    }
    if (!/[A-Za-z]/.test(ch)) { out += ch; i++; continue; }
    let n = 1;
    while (format[i + n] === ch) n++;
    i += n;
    switch (ch) {
      case "y": out += n === 2 ? pad(t.year % 100, 2) : pad(t.year, n); break;
      case "M": out += n >= 4 ? MONTHS_LONG[t.month - 1] : n === 3 ? MONTHS[t.month - 1] : pad(t.month, n); break;
      case "d": out += pad(t.day, n); break;
      case "D": out += pad(t.dayOfYear, n); break;
      case "E": out += n >= 4 ? DAYS_LONG[t.dayOfWeek - 1] : DAYS[t.dayOfWeek - 1]; break;
      case "a": out += t.hour < 12 ? "AM" : "PM"; break;
      case "H": out += pad(t.hour, n); break;
      case "k": out += pad(t.hour === 0 ? 24 : t.hour, n); break;
      case "K": out += pad(t.hour % 12, n); break;
      case "h": out += pad(t.hour % 12 === 0 ? 12 : t.hour % 12, n); break;
      case "m": out += pad(t.minute, n); break;
      case "s": out += pad(t.second, n); break;
      case "S": out += pad(t.ms, n); break;
      case "Z": out += `${off < 0 ? "-" : "+"}${pad(Math.floor(offAbs / 60), 2)}${pad(offAbs % 60, 2)}`; break;
      case "z": out += zoneNameOf(); break;
      default:
        throw new Error(`str.format_time: the format letter '${ch}' is not supported (quote literal text with ')`);
    }
  }
  return out;
}
