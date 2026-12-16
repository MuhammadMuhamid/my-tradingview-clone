"""TA-06 independent reference implementations (stdlib only; run with `python3 -I`).

Written from the published definitions cited per study (TradingView's built-in
scripts and Help Center articles, and the original authors), NOT from the
Trading Scene TypeScript. The shared primitives (SMA, EMA, RMA, stdev, ATR,
highest/lowest) are imported from TA-01's `../ta01/ref_ta.py`, whose driver
asserts they reproduce TradingView's own read-outs at the parity bar to 1e-9;
this script re-runs that self-check before writing anything.

Where this file deliberately computes something a DIFFERENT way from the
TypeScript, so the two cannot share a mistake:
  - correlation: two-pass Pearson on the window, not covariance/stdev series;
  - rank correlation: ranks from a sorted copy with tie groups, not counting;
  - chop zone angle: atan(|slope|) in degrees, not acos(1/hypot);
  - median: statistics-free sort and the published nearest-rank ordinal;
  - WMA / VWMA: explicit weighted sums.

Usage: python3 -I ref_ta06.py <fixture.json> <out_dir>
"""
import datetime, hashlib, json, math, os, sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "ta01"))
import ref_ta as R  # noqa: E402  (TA-01 primitives, self-checked against TradingView)

NAN = float("nan")
isnan = math.isnan
sma, ema, rma, highest, lowest, stdev_pop, change, atr, div = (
    R.sma, R.ema, R.rma, R.highest, R.lowest, R.stdev_pop, R.change, R.atr, R.div)


def wma(x, n):
    out = [NAN] * len(x)
    norm = n * (n + 1) / 2
    for i in range(n - 1, len(x)):
        w = x[i - n + 1:i + 1]  # oldest .. newest; newest weight n
        if any(isnan(v) for v in w):
            continue
        out[i] = sum((k + 1) * v for k, v in enumerate(w)) / norm
    return out


def vwma(x, v, n):
    out = [NAN] * len(x)
    for i in range(n - 1, len(x)):
        xs, vs = x[i - n + 1:i + 1], v[i - n + 1:i + 1]
        den = sum(vs)
        if den == 0:
            continue
        out[i] = sum(a * b for a, b in zip(xs, vs)) / den
    return out


def ma(kind, x, n, v):
    return {"SMA": sma, "EMA": ema, "RMA": rma, "WMA": wma}[kind](x, n) if kind != "VWMA" else vwma(x, v, n)


# ---------------------------------------------------------------- studies
def net_volume(c, v):
    # TradingView: change(close) > 0 ? volume : change(close) < 0 ? -volume : 0.
    # Bar 0 has no prior close: na here (TradingView prints 0).
    out = [NAN]
    for i in range(1, len(c)):
        d = c[i] - c[i - 1]
        out.append(v[i] if d > 0 else (-v[i] if d < 0 else 0.0))
    return {"nv": out}


def volume_index(c, v, negative, ema_len=255):
    # TradingView built-in NVI / PVI: nRes := cond ? nz(nRes[1]) + roc(close,1) : nz(nRes[1]),
    # cond = volume < volume[1] (NVI) or volume > volume[1] (PVI).
    # Initial value 1000: Help Center NVI/PVI, "This indicator uses 1000."
    out, acc = [], 1000.0
    for i in range(len(c)):
        if i > 0:
            cond = v[i] < v[i - 1] if negative else v[i] > v[i - 1]
            if cond:
                acc += 100.0 * (c[i] - c[i - 1]) / c[i - 1]
        out.append(acc)
    return {"index": out, "ema": ema(out, ema_len)}


def klinger(h, l, c, v, fast=34, slow=55, sig=13):
    tp = [(a + b + d) / 3 for a, b, d in zip(h, l, c)]
    sv = [NAN] + [(v[i] if tp[i] - tp[i - 1] >= 0 else -v[i]) for i in range(1, len(c))]
    kvo = [a - b for a, b in zip(ema(sv, fast), ema(sv, slow))]
    return {"kvo": kvo, "signal": ema(kvo, sig)}


def pvo(v, fast=12, slow=26, sig=9):
    f, s = ema(v, fast), ema(v, slow)
    line = [div(100 * (a - b), b) for a, b in zip(f, s)]
    sg = ema(line, sig)
    return {"pvo": line, "signal": sg, "hist": [a - b for a, b in zip(line, sg)]}


def trend_strength(c, n=14):
    # Pearson correlation of close with bar_index over n bars (two-pass).
    out = [NAN] * len(c)
    for i in range(n - 1, len(c)):
        ys = c[i - n + 1:i + 1]
        xs = list(range(i - n + 1, i + 1))
        mx, my = sum(xs) / n, sum(ys) / n
        sxy = sum((a - mx) * (b - my) for a, b in zip(xs, ys))
        sxx = sum((a - mx) ** 2 for a in xs)
        syy = sum((b - my) ** 2 for b in ys)
        if syy == 0:
            continue
        out[i] = max(-1.0, min(1.0, sxy / math.sqrt(sxx * syy)))
    return {"tsi": out}


def relative_volatility(c, n=10, m=14):
    # Dorsey (1993) / TradingView: stdev credited to the up side on a rising close.
    sd = stdev_pop(c, n)
    ch = change(c)
    up = [NAN if isnan(s) or isnan(d) else (0.0 if d <= 0 else s) for s, d in zip(sd, ch)]
    dn = [NAN if isnan(s) or isnan(d) else (0.0 if d > 0 else s) for s, d in zip(sd, ch)]
    u, d = ema(up, m), ema(dn, m)
    return {"rvi": [div(100 * a, a + b) for a, b in zip(u, d)]}


def pmo(c, first=35, second=20, sig=10):
    # TradingView built-in: csf(src, len) := (src - nz(csf[1])) * (2/len) + nz(csf[1]);
    # i = src / nz(src[1], src) * 100 - 100; pmo = csf(10 * csf(i, 35), 20).
    a1, a2 = 2.0 / first, 2.0 / second
    s1 = s2 = 0.0
    out = []
    for k in range(len(c)):
        prev = c[k - 1] if k > 0 else c[k]
        i = c[k] / prev * 100 - 100
        s1 = (i - s1) * a1 + s1
        s2 = (10 * s1 - s2) * a2 + s2
        out.append(s2)
    return {"pmo": out, "signal": ema(out, sig)}


def avg_ranks_asc(values):
    # rank 1 = smallest; ties share the average of their positions (sorted tie groups)
    order = sorted(range(len(values)), key=lambda j: values[j])
    ranks = [0.0] * len(values)
    pos = 0
    while pos < len(order):
        end = pos
        while end + 1 < len(order) and values[order[end + 1]] == values[order[pos]]:
            end += 1
        r = (pos + 1 + end + 1) / 2
        for q in range(pos, end + 1):
            ranks[order[q]] = r
        pos = end + 1
    return ranks


def pearson(x, y):
    # two-pass, from first principles; None when either side has no variance
    n = len(x)
    mx, my = sum(x) / n, sum(y) / n
    sxy = sum((a - mx) * (b - my) for a, b in zip(x, y))
    sxx = sum((a - mx) ** 2 for a in x)
    syy = sum((b - my) ** 2 for b in y)
    if sxx == 0 or syy == 0:
        return None
    return sxy / math.sqrt(sxx * syy)


def rci(c, n=10):
    # TradingView Help (RCI): rank prices (ties averaged), then the CORRELATION COEFFICIENT
    # of the price ranks with the bar indices, x100. Computed here oldest-first with
    # ascending ranks (the TS uses newest-first, descending ranks: same coefficient).
    # A flat window has no rank variance: na.
    out = [NAN] * len(c)
    for i in range(n - 1, len(c)):
        oldest_first = c[i - n + 1:i + 1]
        r = pearson(list(range(1, n + 1)), avg_ranks_asc(oldest_first))
        out[i] = NAN if r is None else r * 100
    return out


def smi_ergodic(c, long_len=20, short_len=5, sig=5):
    # Pine ta.tsi(close, short, long) = ema(ema(chg, long), short) / ema(ema(|chg|, long), short)
    ch = change(c)
    ab = [NAN if isnan(x) else abs(x) for x in ch]
    num = ema(ema(ch, long_len), short_len)
    den = ema(ema(ab, long_len), short_len)
    erg = [div(a, b) for a, b in zip(num, den)]
    sg = ema(erg, sig)
    return {"erg": erg, "signal": sg, "osc": [a - b for a, b in zip(erg, sg)]}


def cci(x, n):
    out = [NAN] * len(x)
    for i in range(n - 1, len(x)):
        w = x[i - n + 1:i + 1]
        m = sum(w) / n
        md = sum(abs(v - m) for v in w) / n
        if md == 0:
            continue
        out[i] = (x[i] - m) / (0.015 * md)
    return out


def woodies(c, turbo=6, n=14):
    c14, ct = cci(c, n), cci(c, turbo)
    side = []
    for i, v in enumerate(c14):
        if isnan(v):
            side.append(NAN)
            continue
        prev = [c14[i - k] if i - k >= 0 else NAN for k in range(1, 6)]
        up = all((not isnan(p)) and p > 0 for p in prev)
        down = all((not isnan(p)) and p < 0 for p in prev)
        side.append(1.0 if up else -1.0 if down else (1.0 if v < 0 else -1.0))
    return {"cci": c14, "turbo": ct, "side": side}


def bbtrend(c, s=20, lg=50, k=2.0):
    ms, ss = sma(c, s), stdev_pop(c, s)
    ml, sl = sma(c, lg), stdev_pop(c, lg)
    out = []
    for a, b, p, q in zip(ms, ss, ml, sl):
        if any(isnan(z) for z in (a, b, p, q)):
            out.append(NAN)
            continue
        lo = abs((a - k * b) - (p - k * q))
        hi = abs((a + k * b) - (p + k * q))
        out.append((lo - hi) / a * 100)
    return {"bbtrend": out}


def chop_zone(h, l, c):
    e = ema(c, 34)
    hh, ll = highest(h, 30), lowest(l, 30)
    out = [NAN]
    for i in range(1, len(c)):
        if any(isnan(z) for z in (e[i], e[i - 1], hh[i], ll[i])) or hh[i] == ll[i]:
            out.append(NAN)
            continue
        avg = (h[i] + l[i] + c[i]) / 3
        span = 25 / (hh[i] - ll[i]) * ll[i]
        y = (e[i - 1] - e[i]) / avg * span
        ang = math.floor(math.degrees(math.atan(abs(y))) + 0.5)  # Pine math.round: half up
        out.append(-ang if y > 0 else float(ang))
    return {"angle": out}


def ma_cross(c, v, s=9, lg=21, kind="SMA"):
    a, b = ma(kind, c, s, v), ma(kind, c, lg, v)
    cross = [NAN]
    for i in range(1, len(c)):
        over = a[i] > b[i] and a[i - 1] <= b[i - 1]
        under = a[i] < b[i] and a[i - 1] >= b[i - 1]
        cross.append(a[i] if over or under else NAN)
    return {"short": a, "long": b, "cross": cross}


def ma_ribbon(c, v, kinds=("SMA", "SMA", "SMA", "SMA"), lens=(20, 50, 100, 200)):
    return {f"ma{k + 1}": ma(kinds[k], c, lens[k], v) for k in range(4)}


def median_bands(h, l, c, n=3, atr_len=14, mult=2.0):
    src = [(a + b) / 2 for a, b in zip(h, l)]
    rank = math.ceil(50 / 100 * n)  # nearest-rank ordinal
    med = [NAN] * len(src)
    for i in range(n - 1, len(src)):
        med[i] = sorted(src[i - n + 1:i + 1])[rank - 1]
    a = atr(h, l, c, atr_len)
    return {"median": med, "ema": ema(med, n),
            "upper": [m + mult * x for m, x in zip(med, a)],
            "lower": [m - mult * x for m, x in zip(med, a)]}


# ---------------------------------------------------------------- driver
def main():
    fixture_path, out_dir = sys.argv[1], sys.argv[2]
    raw = open(fixture_path, "rb").read()
    rows = json.loads(raw)["rows"]
    t = [r[0] for r in rows]
    o, h, l, c, v = ([float(r[k]) for r in rows] for k in (1, 2, 3, 4, 5))
    parity_ms = int(datetime.datetime(2026, 9, 13, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    at = t.index(parity_ms)

    tv = {  # TradingView read-outs, tests/tradingViewNumericParity.test.ts
        "RSI(50)": (R.rsi(c, 50)[at], 48.82358308299586),
        "EMA(21)": (ema(c, 21)[at], 77553.56632697293),
        "EMA(200)": (ema(c, 200)[at], 74991.1771549055),
        "SMA(20)": (sma(c, 20)[at], 77391.46100000011),
        "BB upper": (sma(c, 20)[at] + 2 * stdev_pop(c, 20)[at], 78274.92031282127),
        "ADX(14,14)": (R.adx(h, l, c, 14, 14)[at], 22.083166920871562),
    }
    worst = max(abs(a - b) / max(1, abs(b)) for a, b in tv.values())
    assert worst < 1e-9, tv
    # RCI tie cases worked by hand (Pearson on average ranks), and a flat window.
    assert abs(rci([1, 2, 2, 3], 4)[3] - 100 * 4.5 / math.sqrt(5 * 4.5)) < 1e-12
    assert abs(rci([5] * 9 + [6], 10)[9] - 100 * 22.5 / math.sqrt(82.5 * 22.5)) < 1e-12  # 52.22
    assert isnan(rci([5] * 10, 10)[9])

    N = 300
    meta = {"path": "platform/frontend/tests/fixtures/binance-btcusdt-4h.json",
            "sha256": hashlib.sha256(raw).hexdigest(), "bars_in_fixture": len(rows),
            "vector_bars": f"rows[0:{N}], computed causally from row 0",
            "parity_bar": {"index": at, "openTime": parity_ms}}

    S = {}

    def add(sid, name, citation, params, plots, notes=""):
        S[sid] = dict(name=name, citation=citation, params=params, plots=plots, notes=notes)

    TVH = "TradingView Help Center / built-in script: "
    add("net_volume", "Net Volume", [TVH + "Net Volume"], {}, net_volume(c, v),
        "nv = change(close) > 0 ? volume : change(close) < 0 ? -volume : 0; bar 0 na (no prior close).")
    add("nvi", "Negative Volume Index", [TVH + "Negative Volume Index (NVI)", "Fosback, Stock Market Logic (1976)"],
        {"emaLength": 255}, volume_index(c, v, True), "Running sum of ROC(close,1) on bars with volume < volume[1]; starts at 1000 (Help Center: \"This indicator uses 1000\"); EMA 255.")
    add("pvi", "Positive Volume Index", [TVH + "Positive Volume Index (PVI)"],
        {"emaLength": 255}, volume_index(c, v, False), "As NVI with volume > volume[1].")
    add("klinger", "Klinger Oscillator", [TVH + "Klinger Oscillator (built-in uses signed volume by change(hlc3) >= 0)"],
        {"fast": 34, "slow": 55, "signal": 13}, klinger(h, l, c, v), "sv = change(hlc3) >= 0 ? volume : -volume (bar 0 na); kvo = EMA34(sv) - EMA55(sv); signal = EMA13(kvo).")
    add("pvo", "Percentage Volume Oscillator", [TVH + "Percentage Volume Oscillator (PVO)", "StockCharts ChartSchool PVO"],
        {"fast": 12, "slow": 26, "signal": 9}, pvo(v), "PVO = 100*(EMA12(V)-EMA26(V))/EMA26(V); signal EMA9; hist = PVO - signal.")
    add("trend_strength", "Trend Strength Index", [TVH + "Trend Strength Index"], {"length": 14, "source": "close"},
        trend_strength(c), "Pearson correlation of close with bar_index over 14 bars.")
    add("relative_volatility", "Relative Volatility Index", [TVH + "Relative Volatility Index", "Dorsey, TASC June 1993"],
        {"length": 10, "emaLength": 14, "source": "close"}, relative_volatility(c),
        "up = EMA14(change<=0 ? 0 : stdev10), down = EMA14(change>0 ? 0 : stdev10); RVI = 100*up/(up+down); inputs na until stdev exists.")
    add("bbtrend", "BBTrend", [TVH + "BBTrend", "John Bollinger, BBTrend (2012)"],
        {"shortLength": 20, "longLength": 50, "mult": 2, "source": "close"}, bbtrend(c),
        "(|lowerS - lowerL| - |upperS - upperL|) / middleS * 100, SMA bands, population stdev.")
    add("chop_zone", "Chop Zone", [TVH + "Chop Zone"], {}, chop_zone(h, l, c),
        "angle = round(deg(atan(|y|))) signed negative when EMA34 fell; y = (ema[1]-ema)/hlc3 * 25/(HH30-LL30)*LL30.")
    add("pmo", "Price Momentum Oscillator", [TVH + "Price Momentum Oscillator (PMO)", "Carl Swenlin, DecisionPoint"],
        {"firstLength": 35, "secondLength": 20, "signal": 10, "source": "close"}, pmo(c),
        "Custom smoothing alpha 2/len seeded at 0 (part of the definition); signal = EMA10.")
    add("rci", "Rank Correlation Index", [TVH + "Rank Correlation Index (RCI)", "Pine ta.rci"],
        {"length": 10, "source": "close"}, {"rci": rci(c, 10)}, "Pearson correlation of average price ranks (ties averaged) with bar order, x100; flat window na.")
    add("rci_ribbon", "RCI Ribbon", [TVH + "RCI Ribbon"], {"shortLength": 10, "middleLength": 30, "longLength": 50, "source": "close"},
        {"short": rci(c, 10), "middle": rci(c, 30), "long": rci(c, 50)})
    erg = smi_ergodic(c)
    add("smi_ergodic", "SMI Ergodic Indicator", [TVH + "SMI Ergodic Indicator", "William Blau, Momentum, Direction and Divergence (1995)"],
        {"longLength": 20, "shortLength": 5, "signal": 5, "source": "close"}, {"erg": erg["erg"], "signal": erg["signal"]},
        "erg = ta.tsi(close, 5, 20) (unscaled, -1..1); signal = EMA5(erg).")
    add("smi_ergodic_osc", "SMI Ergodic Oscillator", [TVH + "SMI Ergodic Oscillator"],
        {"longLength": 20, "shortLength": 5, "signal": 5, "source": "close"}, {"osc": erg["osc"]}, "osc = erg - signal.")
    add("woodies_cci", "Woodies CCI", [TVH + "Woodies CCI"], {"turboLength": 6, "length": 14, "source": "close"},
        woodies(c), "CCI14 and CCI6 of close; side: last 5 > 0 -> 1, last 5 < 0 -> -1, else (cci14 < 0 ? 1 : -1) as published.")
    add("ma_cross", "MA Cross", [TVH + "MA Cross"], {"shortLength": 9, "longLength": 21, "maType": "SMA", "source": "close"},
        ma_cross(c, v), "SMA9/SMA21; cross = short where ta.cross(short, long).")
    add("ma_ribbon", "Moving Average Ribbon", [TVH + "Moving Average Ribbon"], {"lengths": [20, 50, 100, 200], "types": ["SMA"] * 4},
        ma_ribbon(c, v))
    add("ma_ribbon_types", "Moving Average Ribbon (EMA/RMA/WMA/VWMA)", [TVH + "Moving Average Ribbon"],
        {"lengths": [20, 50, 30, 40], "types": ["EMA", "RMA", "WMA", "VWMA"]},
        ma_ribbon(c, v, ("EMA", "RMA", "WMA", "VWMA"), (20, 50, 30, 40)), "Non-default variant: each average type once.")
    add("median", "Median", [TVH + "Median"], {"source": "hl2", "length": 3, "atrLength": 14, "atrMult": 2},
        median_bands(h, l, c), "median = percentile_nearest_rank(hl2, 3, 50); ema = EMA3(median); bands = median ± 2*ATR14.")

    def clean(xs):
        return [None if isnan(x) else round(x, 12) for x in xs]

    for sid, d in S.items():
        doc = {"study": sid, "name": d["name"], "citation": d["citation"], "params": d["params"], "notes": d["notes"],
               "fixture": meta,
               "first_valid_index": {p: next((i for i, x in enumerate(s) if not isnan(x)), None) for p, s in d["plots"].items()},
               "at_parity_bar": {p: (None if isnan(s[at]) else s[at]) for p, s in d["plots"].items()},
               "tolerance": "1e-9 relative; null = na",
               "plots": {p: clean(s[:N]) for p, s in d["plots"].items()}}
        with open(os.path.join(out_dir, f"{sid}.json"), "w") as f:
            json.dump(doc, f, indent=0)
    print(json.dumps({"selfcheck_worst_rel": worst, "studies": list(S)}))


if __name__ == "__main__":
    main()
