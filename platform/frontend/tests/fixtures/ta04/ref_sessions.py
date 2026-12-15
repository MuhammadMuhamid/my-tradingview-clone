"""
TA-04 session studies, written from their definitions, NOT from lib/ta/batches.

Stdlib only. Time zones come from Python's zoneinfo (the IANA database as the
OS or tzdata ships it), not from the browser's Intl, so the two
implementations share no time-zone code. Sums use math.fsum, never a shifted
accumulator, so the VWAP deviation is computed the textbook way.

  python3 -I tests/fixtures/ta04/ref_sessions.py tests/fixtures/nearusdt-1h.json tests/fixtures/ta04

Writes one JSON per case: every plot over every bar (null = na).
"""
import hashlib
import json
import math
import sys
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

HOUR = 3_600_000


def local(t_ms, tz):
    return datetime.fromtimestamp(t_ms / 1000, tz=timezone.utc).astimezone(ZoneInfo(tz))


def minutes(text):
    h, m = text.split(":")
    return int(h) * 60 + int(m)


def session_date(t_ms, tz, start_min):
    """The calendar date of the trading day a bar opens in: local time minus the start."""
    lt = local(t_ms, tz).replace(tzinfo=None)
    return (lt - timedelta(minutes=start_min)).date()


def period_key(t_ms, anchor, tz, start_min):
    if anchor == "session":
        return session_date(t_ms, tz, start_min)
    d = local(t_ms, tz).date()
    if anchor == "week":
        return d - timedelta(days=d.weekday())
    if anchor == "month":
        return (d.year, d.month)
    raise ValueError(anchor)


def src_of(b, name):
    o, h, l, c = b["o"], b["h"], b["l"], b["c"]
    return {"hlc3": (h + l + c) / 3, "ohlc4": (o + h + l + c) / 4, "close": c}[name]


# ── VWAP and TWAP ───────────────────────────────────────────────────────────

def vwap_case(bars, anchor, tz, start, mode, mults):
    keys = [period_key(b["t"], anchor, tz, minutes(start)) for b in bars]
    out = {"vwap": []}
    for k in (1, 2, 3):
        out[f"upper{k}"] = []
        out[f"lower{k}"] = []
    members = []
    for i, b in enumerate(bars):
        if i == 0 or keys[i] != keys[i - 1]:
            members = []
        members.append((src_of(b, "hlc3"), b["v"]))
        sv = math.fsum(v for _, v in members)
        if sv <= 0:
            for series in out.values():
                series.append(None)
            continue
        w = math.fsum(p * v for p, v in members) / sv
        var = math.fsum(v * (p - w) ** 2 for p, v in members) / sv
        sigma = math.sqrt(max(0.0, var))
        out["vwap"].append(w)
        for k, m in zip((1, 2, 3), mults):
            d = m * (sigma if mode == "stdev" else w * 0.01)
            out[f"upper{k}"].append(w + d)
            out[f"lower{k}"].append(w - d)
    return out


def twap_case(bars, anchor, tz, start):
    keys = [period_key(b["t"], anchor, tz, minutes(start)) for b in bars]
    out = []
    members = []
    for i, b in enumerate(bars):
        if i == 0 or keys[i] != keys[i - 1]:
            members = []
        members.append(src_of(b, "ohlc4"))
        out.append(math.fsum(members) / len(members))
    return {"twap": out}


# ── sessions ────────────────────────────────────────────────────────────────

def in_session(t_ms, tz, start, end):
    lt = local(t_ms, tz)
    m = lt.hour * 60 + lt.minute
    s, e = minutes(start), minutes(end)
    return s <= m < e  # none of the defaults crosses midnight


def sessions_case(bars):
    spec = [("asia", "09:00", "15:00", "Asia/Tokyo"), ("london", "08:00", "16:30", "Europe/London"),
            ("ny", "09:30", "16:00", "America/New_York")]
    out = {}
    for sid, start, end, tz in spec:
        hi, lo = [], []
        cur_h = cur_l = None
        prev_in = False
        for b in bars:
            now_in = in_session(b["t"], tz, start, end)
            if not now_in:
                hi.append(None)
                lo.append(None)
                prev_in = False
                continue
            if not prev_in:
                cur_h, cur_l = b["h"], b["l"]
            else:
                cur_h, cur_l = max(cur_h, b["h"]), min(cur_l, b["l"])
            hi.append(cur_h)
            lo.append(cur_l)
            prev_in = True
        out[f"{sid}_high"] = hi
        out[f"{sid}_low"] = lo
    return out


def previous_session_case(bars, start, end, tz):
    """Levels of the last COMPLETED session, from the first bar after it closed."""
    s0 = local(bars[0]["t"], tz)
    first_partial = in_session(bars[0]["t"], tz, start, end) and \
        (s0.hour * 60 + s0.minute) != minutes(start)
    hi, lo, cl = [], [], []
    pub = (None, None, None)
    cur = None
    prev_in = False
    seen_first = False
    for b in bars:
        now_in = in_session(b["t"], tz, start, end)
        if prev_in and not now_in:
            if cur is not None:
                pub = cur
            cur = None
        if now_in:
            if not prev_in:
                skip = first_partial and not seen_first
                seen_first = True
                cur = None if skip else (b["h"], b["l"], b["c"])
            elif cur is not None:
                cur = (max(cur[0], b["h"]), min(cur[1], b["l"]), b["c"])
        else:
            seen_first = True
        prev_in = now_in
        hi.append(pub[0])
        lo.append(pub[1])
        cl.append(pub[2])
    return {"high": hi, "low": lo, "close": cl}


def opening_range_case(bars, start, tz, length_min, interval_ms):
    """Bars that open at or after the start and CLOSE by start + length."""
    out = {"high": [], "low": [], "mid": []}
    day = None
    rng = None
    for b in bars:
        lt = local(b["t"], tz).replace(tzinfo=None)
        d = session_date(b["t"], tz, minutes(start))
        start_dt = datetime(d.year, d.month, d.day) + timedelta(minutes=minutes(start))
        if d != day:
            day, rng = d, None
            started = lt == start_dt
        elapsed = lt - start_dt
        if started and elapsed + timedelta(milliseconds=interval_ms) <= timedelta(minutes=length_min):
            rng = (b["h"], b["l"]) if rng is None else (max(rng[0], b["h"]), min(rng[1], b["l"]))
        if rng is None:
            for k in out:
                out[k].append(None)
        else:
            out["high"].append(rng[0])
            out["low"].append(rng[1])
            out["mid"].append((rng[0] + rng[1]) / 2)
    return out


def rvol_case(bars, length, cumulative):
    """UTC days; the first (partial) day is not history."""
    by_day = []
    for i, b in enumerate(bars):
        d = session_date(b["t"], "UTC", 0)
        if not by_day or by_day[-1][0] != d:
            by_day.append((d, []))
        by_day[-1][1].append(i)
    out = [None] * len(bars)
    first_partial = local(bars[0]["t"], "UTC").hour != 0 or local(bars[0]["t"], "UTC").minute != 0
    value_at = {}  # (day index, offset) -> value
    for di, (d, idx) in enumerate(by_day):
        run = 0.0
        for i in idx:
            lt = local(bars[i]["t"], "UTC")
            off = lt.hour * 60 + lt.minute
            run += bars[i]["v"]
            value_at[(di, off)] = run if cumulative else bars[i]["v"]
    for di, (d, idx) in enumerate(by_day):
        history_days = [k for k in range(di) if not (k == 0 and first_partial)]
        for i in idx:
            lt = local(bars[i]["t"], "UTC")
            off = lt.hour * 60 + lt.minute
            past = [value_at[(k, off)] for k in history_days if (k, off) in value_at]
            if len(past) < length:
                continue
            avg = math.fsum(past[-length:]) / length
            if avg > 0:
                out[i] = value_at[(di, off)] / avg
    return {"rvol": out}


def adr_case(bars, length, percent):
    days = []
    for i, b in enumerate(bars):
        d = session_date(b["t"], "UTC", 0)
        if not days or days[-1]["d"] != d:
            days.append({"d": d, "h": b["h"], "l": b["l"], "first": i})
        else:
            days[-1]["h"] = max(days[-1]["h"], b["h"])
            days[-1]["l"] = min(days[-1]["l"], b["l"])
    t0 = local(bars[0]["t"], "UTC")
    skip_first = (t0.hour, t0.minute) != (0, 0)
    out = [None] * len(bars)
    for di, day in enumerate(days):
        done = [x for k, x in enumerate(days[:di]) if not (k == 0 and skip_first)]
        if len(done) < length:
            continue
        last = done[-length:]
        if percent:
            val = 100 * math.fsum((x["h"] - x["l"]) / x["l"] for x in last) / length
        else:
            val = math.fsum(x["h"] - x["l"] for x in last) / length
        end = days[di + 1]["first"] if di + 1 < len(days) else len(bars)
        for i in range(day["first"], end):
            out[i] = val
    return {"adr": out}


def mtp_case(bars, anchor):
    keys = [period_key(b["t"], anchor, "UTC", 0) for b in bars]
    out = {"open": [], "high": [], "low": []}
    for i, b in enumerate(bars):
        if i == 0 or keys[i] != keys[i - 1]:
            o, h, l = b["o"], b["h"], b["l"]
        else:
            h, l = max(h, b["h"]), min(l, b["l"])
        out["open"].append(o)
        out["high"].append(h)
        out["low"].append(l)
    return out


CASES = [
    ("vwap_default", "vwap", {}, lambda B: vwap_case(B, "session", "UTC", "00:00", "stdev", (1, 2, 3))),
    ("vwap_week", "vwap", {"anchor": "week"}, lambda B: vwap_case(B, "week", "UTC", "00:00", "stdev", (1, 2, 3))),
    ("vwap_ny1700_pct", "vwap",
     {"anchor": "session", "sessionStart": "17:00", "tz": "America/New_York", "bandMode": "percent", "mult1": 0.5},
     lambda B: vwap_case(B, "session", "America/New_York", "17:00", "percent", (0.5, 2, 3))),
    ("vwap_month", "vwap", {"anchor": "month"}, lambda B: vwap_case(B, "month", "UTC", "00:00", "stdev", (1, 2, 3))),
    ("twap_default", "twap", {}, lambda B: twap_case(B, "session", "UTC", "00:00")),
    ("twap_week", "twap", {"anchor": "week"}, lambda B: twap_case(B, "week", "UTC", "00:00")),
    ("trading_sessions", "trading_sessions", {}, sessions_case),
    ("prev_session_hlc", "prev_session_hlc", {},
     lambda B: previous_session_case(B, "09:30", "16:00", "America/New_York")),
    ("prev_session_london", "prev_session_hlc",
     {"sessionStart": "08:00", "sessionEnd": "16:30", "tz": "Europe/London"},
     lambda B: previous_session_case(B, "08:00", "16:30", "Europe/London")),
    ("opening_range_london_60", "opening_range", {"sessionStart": "08:00", "tz": "Europe/London", "minutes": 60},
     lambda B: opening_range_case(B, "08:00", "Europe/London", 60, HOUR)),
    ("opening_range_tokyo_180", "opening_range", {"sessionStart": "09:00", "tz": "Asia/Tokyo", "minutes": 180},
     lambda B: opening_range_case(B, "09:00", "Asia/Tokyo", 180, HOUR)),
    ("rvol_cumulative", "rvol_at_time", {}, lambda B: rvol_case(B, 10, True)),
    ("rvol_regular", "rvol_at_time", {"mode": "regular", "length": 5}, lambda B: rvol_case(B, 5, False)),
    ("adr_price", "adr", {}, lambda B: adr_case(B, 14, False)),
    ("adr_percent", "adr", {"unit": "percent", "length": 5}, lambda B: adr_case(B, 5, True)),
    ("mtp_day", "mtp_ohl", {}, lambda B: mtp_case(B, "session")),
    ("mtp_week", "mtp_ohl", {"anchor": "week"}, lambda B: mtp_case(B, "week")),
    ("mtp_month", "mtp_ohl", {"anchor": "month"}, lambda B: mtp_case(B, "month")),
]


def main(fixture_path, out_dir):
    raw = open(fixture_path, "rb").read()
    rows = json.loads(raw)["bars"]
    bars = [{"t": r[0], "o": r[1], "h": r[2], "l": r[3], "c": r[4], "v": r[5]} for r in rows]
    sha = hashlib.sha256(raw).hexdigest()
    for name, study, params, fn in CASES:
        plots = fn(bars)
        with open(f"{out_dir}/{name}.json", "w") as f:
            json.dump({"case": name, "study": study, "params": params, "interval": "1h",
                       "fixture": {"file": "nearusdt-1h.json", "sha256": sha}, "plots": plots}, f)
    print(f"wrote {len(CASES)} cases")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
