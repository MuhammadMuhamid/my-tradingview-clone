"""
TA-05 structure studies, written from their published definitions, NOT from
lib/ta/batches/structure.ts or lib/ta/core.ts.

Stdlib only. Each study follows the TradingView script text it is named after:

  - Zig Zag / Auto Fib Extension / Auto Pitchfork: the zig-zag of TradingView's
    "Auto Fib Retracement" script: a pivot is the extreme of 2*floor(depth/2)+1
    bars (strict on the older side, non-strict on the newer side, as the
    script's two loops are written), the threshold is ATR(10)/close*100*dev,
    a same-direction pivot that is more extreme moves the last point, an
    opposite pivot past the threshold starts a new leg. The first "line" is a
    point that follows the most extreme pivot (`linesCount <= 1` moves both
    ends), so the first real point is where the second leg starts.
  - Williams Fractals: the built-in script's loops (n bars after strictly
    lower; before: 0..4 bars may equal, then n strictly lower), shown at the
    confirming bar p + n.
  - RSI Divergence: the built-in "Divergence Indicator" script: ta.rsi (Wilder
    RMA seeded with an SMA), ta.pivotlow/pivothigh (strict), valuewhen(…, 1),
    _inRange(found[1]) via barssince, value stored at the confirming bar.
  - Auto Trendlines: the definition in the study's help text: strict swing
    points (left older, right newer bars), a rising line through two
    consecutive swing lows (second higher), a falling line through two
    consecutive swing highs (second lower), newest lines first.
  - Fib extension level m = C + (B - A) * m; Andrews median line from P1
    through the midpoint of P2 and P3, tines parallel through P2 and P3.

  python3 -I tests/fixtures/ta05/ref_structure.py tests/fixtures/nearusdt-1h.json tests/fixtures/ta05

Writes one JSON per case (null = na).
"""
import hashlib
import json
import math
import sys

NAN = float("nan")


def isnan(x):
    return isinstance(x, float) and math.isnan(x)


# ── Pine primitives, from the Pine reference manual ─────────────────────────

def rma(src, length):
    """ta.rma: na until `length` consecutive values exist, seeded with their SMA."""
    out = [NAN] * len(src)
    prev = NAN
    run = []
    for i, v in enumerate(src):
        if isnan(prev):
            if isnan(v):
                run = []
                continue
            run.append(v)
            if len(run) == length:
                prev = sum(run) / length
                out[i] = prev
            elif len(run) > length:
                run.pop(0)
            continue
        if isnan(v):
            out[i] = prev
            continue
        prev = prev + (v - prev) / length
        out[i] = prev
    return out


def rsi(src, length):
    up = [NAN] + [max(src[i] - src[i - 1], 0.0) for i in range(1, len(src))]
    dn = [NAN] + [max(src[i - 1] - src[i], 0.0) for i in range(1, len(src))]
    ru, rd = rma(up, length), rma(dn, length)
    out = []
    for u, d in zip(ru, rd):
        if isnan(u) or isnan(d):
            out.append(NAN)
        elif d == 0:
            out.append(100.0)
        elif u == 0:
            out.append(0.0)
        else:
            out.append(100.0 - 100.0 / (1.0 + u / d))
    return out


def atr(h, l, c, length):
    tr = [h[0] - l[0]] + [max(h[i] - l[i], abs(h[i] - c[i - 1]), abs(l[i] - c[i - 1])) for i in range(1, len(c))]
    return rma(tr, length)


def pivot_found_at(src, t, left, right, is_high):
    """ta.pivothigh/pivotlow evaluated at bar t: is t - right a strict pivot?"""
    p = t - right
    if p - left < 0:
        return False
    v = src[p]
    if isnan(v):
        return False
    for k in range(p - left, t + 1):
        if k == p:
            continue
        w = src[k]
        if isnan(w):
            return False
        if is_high and not v > w:
            return False
        if not is_high and not v < w:
            return False
    return True


# ── Zig Zag (Auto Fib Retracement's) ────────────────────────────────────────

def zigzag_points(h, l, c, deviation, depth):
    w = max(2, depth // 2)
    a = atr(h, l, c, 10)
    lines = []  # each: [x1, y1, x2, y2, is_high]

    def pivot(src, i, is_high):
        if 2 * w > i:
            return None
        p = src[i - w]
        for k in range(0, w):          # the w newer bars: none beyond p
            if (src[i - k] > p) if is_high else (src[i - k] < p):
                return None
        for k in range(w + 1, 2 * w + 1):  # the w older bars: strictly inside
            if (src[i - k] >= p) if is_high else (src[i - k] <= p):
                return None
        return (i - w, p)

    def found(is_high, point, threshold):
        idx, price = point
        if not lines:
            lines.append([idx, price, idx, price, is_high])
            return
        last = lines[-1]
        if last[4] == is_high:
            if (price > last[3]) if is_high else (price < last[3]):
                if len(lines) <= 1:
                    last[0], last[1] = idx, price
                last[2], last[3] = idx, price
            return
        dev = 100.0 * (price - last[3]) / abs(last[3])
        # A leg up must rise by the threshold, a leg down fall by it.
        if (is_high and dev >= threshold) or (not is_high and dev <= -threshold):
            lines.append([last[2], last[3], idx, price, is_high])

    for i in range(len(c)):
        threshold = a[i] / c[i] * 100.0 * deviation if not isnan(a[i]) else NAN
        ph = pivot(h, i, True)
        if ph:
            found(True, ph, threshold)
        pl = pivot(l, i, False)
        if pl:
            found(False, pl, threshold)

    if len(lines) < 2:
        return []
    pts = [(lines[1][0], lines[1][1], not lines[1][4])]
    for ln in lines[1:]:
        pts.append((ln[2], ln[3], ln[4]))
    return [{"index": i, "price": p, "isHigh": hi, "confirmIndex": i + w} for i, p, hi in pts]


# ── Williams Fractals ───────────────────────────────────────────────────────

def williams(h, l, n):
    N = len(h)
    up, down = [NAN] * N, [NAN] * N

    def frac(src, p, is_up):
        v = src[p]
        lt = (lambda x: x < v) if is_up else (lambda x: x > v)
        le = (lambda x: x <= v) if is_up else (lambda x: x >= v)
        get = lambda j: src[j] if 0 <= j < N else NAN
        # "downFrontier": the n newer bars strictly lower.
        if not all(lt(get(p + i)) for i in range(1, n + 1)):
            return False
        # "upFrontier0..4": f older bars may equal, then n strictly lower.
        for f in range(0, 5):
            if all(le(get(p - j)) for j in range(1, f + 1)) and all(lt(get(p - f - i)) for i in range(1, n + 1)):
                return True
        return False

    for t in range(n, N):
        p = t - n
        if frac(h, p, True):
            up[t] = h[p]
        if frac(l, p, False):
            down[t] = l[p]
    return {"up": up, "down": down}


# ── RSI divergence ──────────────────────────────────────────────────────────

def divergence(close, h, l, length, lb_l, lb_r, r_lo, r_hi):
    osc = rsi(close, length)
    N = len(close)
    out = {"rsi": osc, "bull": [NAN] * N, "hiddenBull": [NAN] * N, "bear": [NAN] * N, "hiddenBear": [NAN] * N}
    for kind, src_px in (("low", l), ("high", h)):
        is_high = kind == "high"
        found = [pivot_found_at(osc, t, lb_l, lb_r, is_high) for t in range(N)]
        prev = None  # (osc at pivot, price at pivot) of the last found pivot
        last_found_bar = None
        for t in range(N):
            if found[t]:
                o, px = osc[t - lb_r], src_px[t - lb_r]
                # barssince(found[1]) at t: bars since the last bar j <= t-1 with found[j].
                in_range = last_found_bar is not None and r_lo <= (t - 1 - last_found_bar) <= r_hi
                if prev is not None and in_range:
                    po, ppx = prev
                    if not is_high:
                        if px < ppx and o > po:
                            out["bull"][t] = o
                        if px > ppx and o < po:
                            out["hiddenBull"][t] = o
                    else:
                        if px > ppx and o < po:
                            out["bear"][t] = o
                        if px < ppx and o > po:
                            out["hiddenBear"][t] = o
                prev = (o, px)
                last_found_bar = t
    return out


# ── Auto trendlines ─────────────────────────────────────────────────────────

def trendlines(h, l, left, right, count):
    N = len(h)
    pts = []
    for p in range(left, N - right):
        if all(h[p] > h[k] for k in range(p - left, p + right + 1) if k != p):
            pts.append((p, h[p], "high"))
        if all(l[p] < l[k] for k in range(p - left, p + right + 1) if k != p):
            pts.append((p, l[p], "low"))
    ups, downs = [], []
    last_low = last_high = None
    for p, price, kind in pts:
        if kind == "low":
            if last_low and price > last_low[1]:
                ups.append((last_low[0], last_low[1], p, price))
            last_low = (p, price)
        else:
            if last_high and price < last_high[1]:
                downs.append((last_high[0], last_high[1], p, price))
            last_high = (p, price)
    plots = {}
    for name, lst in (("up", ups), ("down", downs)):
        newest = list(reversed(lst[-count:]))
        for k in range(3):
            series = [NAN] * N
            if k < len(newest):
                x1, y1, x2, y2 = newest[k]
                for i in range(x1, N):
                    series[i] = y1 + (y2 - y1) * (i - x1) / (x2 - x1)
            plots[f"{name}{k + 1}"] = series
    return plots


# ── Fib extension and pitchfork from the last three zig-zag points ─────────

EXT_LEVELS = ["0", "0.236", "0.382", "0.5", "0.618", "0.786", "1", "1.272", "1.414",
              "1.618", "2", "2.618", "3.618", "4.236"]


def fib_id(text):
    return "fib_" + text.replace(".", "_")


def fib_ext(points, N):
    a, b, c = points[-3:]
    plots = {}
    for text in EXT_LEVELS:
        m = float(text)
        price = c["price"] + (b["price"] - a["price"]) * m
        plots[fib_id(text)] = [price if i >= c["index"] else NAN for i in range(N)]
    return plots


def pitchfork(points, N):
    p1, p2, p3 = points[-3:]
    mid_i = (p2["index"] + p3["index"]) / 2
    mid_p = (p2["price"] + p3["price"]) / 2
    slope = (mid_p - p1["price"]) / (mid_i - p1["index"])
    hi, lo = (p2, p3) if p2["isHigh"] else (p3, p2)
    line = lambda p, i: p["price"] + slope * (i - p["index"])
    return {
        "median": [line(p1, i) if i >= p1["index"] else NAN for i in range(N)],
        "upper": [line(hi, i) if i >= hi["index"] else NAN for i in range(N)],
        "lower": [line(lo, i) if i >= lo["index"] else NAN for i in range(N)],
    }


def main():
    src_file, out_dir = sys.argv[1], sys.argv[2]
    raw = open(src_file, "rb").read()
    sha = hashlib.sha256(raw).hexdigest()
    bars = json.loads(raw)["bars"]
    h = [float(b[2]) for b in bars]
    l = [float(b[3]) for b in bars]
    c = [float(b[4]) for b in bars]
    N = len(c)

    def write(name, study, params, plots=None, points=None):
        body = {"case": name, "study": study, "params": params, "interval": "1h",
                "fixture": {"file": "nearusdt-1h.json", "sha256": sha}}
        if plots is not None:
            body["plots"] = {k: [None if isnan(v) else v for v in s] for k, s in plots.items()}
        if points is not None:
            body["points"] = points
        with open(f"{out_dir}/{name}.json", "w") as f:
            json.dump(body, f)

    for dev, depth, name in ((3, 10, "zigzag_default"), (3, 30, "zigzag_depth30"), (1.5, 6, "zigzag_fine")):
        pts = zigzag_points(h, l, c, dev, depth)
        assert len(pts) >= 3, name
        write(name, "zigzag", {"deviation": dev, "depth": depth}, points=pts)
        if name == "zigzag_default":
            write("fibext_default", "auto_fib_ext", {"deviation": dev, "depth": depth}, plots=fib_ext(pts, N))
            write("pitchfork_default", "auto_pitchfork", {"deviation": dev, "depth": depth}, plots=pitchfork(pts, N))
        if name == "zigzag_fine":
            write("fibext_fine", "auto_fib_ext", {"deviation": dev, "depth": depth}, plots=fib_ext(pts, N))
            write("pitchfork_fine", "auto_pitchfork", {"deviation": dev, "depth": depth}, plots=pitchfork(pts, N))

    write("fractals_2", "williams_fractals", {"periods": 2}, plots=williams(h, l, 2))
    write("fractals_3", "williams_fractals", {"periods": 3}, plots=williams(h, l, 3))
    write("rsi_div_default", "rsi_divergence",
          {"length": 14, "left": 5, "right": 5, "rangeLower": 5, "rangeUpper": 60},
          plots=divergence(c, h, l, 14, 5, 5, 5, 60))
    write("rsi_div_short", "rsi_divergence",
          {"length": 9, "left": 3, "right": 2, "rangeLower": 2, "rangeUpper": 40},
          plots=divergence(c, h, l, 9, 3, 2, 2, 40))
    write("trendlines_default", "auto_trendlines", {"left": 10, "right": 10, "count": 2},
          plots=trendlines(h, l, 10, 10, 2))
    write("trendlines_short", "auto_trendlines", {"left": 5, "right": 3, "count": 3},
          plots=trendlines(h, l, 5, 3, 3))


if __name__ == "__main__":
    main()
