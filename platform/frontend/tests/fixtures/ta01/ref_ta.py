"""TA-01 independent reference implementations (stdlib only; run with `python3 -I`).

Written from the published formulas cited per study, NOT from the Trading Scene
TypeScript code. Pine `na` semantics are modelled with float('nan'):
arithmetic with nan -> nan, x/0 -> nan, recursive MAs (EMA/RMA) are seeded with
the SMA of the first `length` consecutive non-na inputs (Pine ta.ema / ta.rma).

Usage: python3 -I ref_ta.py <fixture.json> <out_dir>
"""
import hashlib, json, math, sys

NAN = float("nan")
isnan = math.isnan

# ---------------------------------------------------------------- primitives
def div(a, b):
    if isnan(a) or isnan(b) or b == 0:
        return NAN
    return a / b

def sma(x, n):
    out = [NAN] * len(x)
    for i in range(n - 1, len(x)):
        w = x[i - n + 1:i + 1]
        if any(isnan(v) for v in w):
            continue
        out[i] = sum(w) / n
    return out

def rsum(x, n):
    out = [NAN] * len(x)
    for i in range(n - 1, len(x)):
        w = x[i - n + 1:i + 1]
        if any(isnan(v) for v in w):
            continue
        out[i] = sum(w)
    return out

def _recursive(x, n, alpha):
    out = [NAN] * len(x)
    run, seed = 0, -1
    for i, v in enumerate(x):
        run = 0 if isnan(v) else run + 1
        if run >= n:
            seed = i
            break
    if seed < 0:
        return out
    prev = sum(x[seed - n + 1:seed + 1]) / n
    out[seed] = prev
    for i in range(seed + 1, len(x)):
        if isnan(x[i]):
            continue  # na input: emit na, keep state
        prev = alpha * x[i] + (1 - alpha) * prev
        out[i] = prev
    return out

def ema(x, n):
    return list(x) if n == 1 else _recursive(x, n, 2.0 / (n + 1))

def rma(x, n):
    return _recursive(x, n, 1.0 / n)

def highest(x, n):
    out = [NAN] * len(x)
    for i in range(n - 1, len(x)):
        w = [v for v in x[i - n + 1:i + 1] if not isnan(v)]
        if len(w) == n:
            out[i] = max(w)
    return out

def lowest(x, n):
    out = [NAN] * len(x)
    for i in range(n - 1, len(x)):
        w = [v for v in x[i - n + 1:i + 1] if not isnan(v)]
        if len(w) == n:
            out[i] = min(w)
    return out

def stdev_pop(x, n):
    out = [NAN] * len(x)
    for i in range(n - 1, len(x)):
        w = x[i - n + 1:i + 1]
        if any(isnan(v) for v in w):
            continue
        m = sum(w) / n
        out[i] = math.sqrt(sum((v - m) ** 2 for v in w) / n)
    return out

def change(x, n=1):
    return [NAN] * min(n, len(x)) + [x[i] - x[i - n] for i in range(n, len(x))]

def roc(x, n):
    return [NAN] * min(n, len(x)) + [div(100 * (x[i] - x[i - n]), x[i - n]) for i in range(n, len(x))]

def tr_series(h, l, c, handle_na):
    out = [NAN] * len(c)
    for i in range(len(c)):
        if i == 0:
            out[i] = h[0] - l[0] if handle_na else NAN
        else:
            pc = c[i - 1]
            out[i] = max(h[i] - l[i], abs(h[i] - pc), abs(l[i] - pc))
    return out

def atr(h, l, c, n):  # Pine ta.atr = rma(ta.tr(true), n)
    return rma(tr_series(h, l, c, True), n)

def rsi(x, n):
    ch = change(x)
    up = [NAN if isnan(v) else max(v, 0.0) for v in ch]
    dn = [NAN if isnan(v) else max(-v, 0.0) for v in ch]
    ru, rd = rma(up, n), rma(dn, n)
    out = []
    for u, d in zip(ru, rd):
        if isnan(u) or isnan(d):
            out.append(NAN)
        elif d == 0:
            out.append(100.0)
        elif u == 0:
            out.append(0.0)
        else:
            out.append(100 - 100 / (1 + u / d))
    return out

def accdist(h, l, c, v):  # Pine ta.accdist
    out, acc = [], 0.0
    for i in range(len(c)):
        rng = h[i] - l[i]
        mfm = 0.0 if (rng == 0 or (c[i] == h[i] and c[i] == l[i])) else ((c[i] - l[i]) - (h[i] - c[i])) / rng
        acc += mfm * v[i]
        out.append(acc)
    return out

def swma(x):  # Pine ta.swma: x[3]*1/6 + x[2]*2/6 + x[1]*2/6 + x*1/6
    out = [NAN] * len(x)
    for i in range(3, len(x)):
        out[i] = x[i - 3] / 6 + x[i - 2] * 2 / 6 + x[i - 1] * 2 / 6 + x[i] / 6
    return out

def adx(h, l, c, di, sm):  # used only to self-check against TradingView's read-out
    n = len(c)
    pdm, mdm = [NAN] * n, [NAN] * n
    for i in range(1, n):
        up, dn = h[i] - h[i - 1], l[i - 1] - l[i]
        pdm[i] = up if (up > dn and up > 0) else 0.0
        mdm[i] = dn if (dn > up and dn > 0) else 0.0
    t = rma(tr_series(h, l, c, True), di)
    p = [div(100 * a, b) for a, b in zip(rma(pdm, di), t)]
    m = [div(100 * a, b) for a, b in zip(rma(mdm, di), t)]
    dx = [div(100 * abs(a - b), a + b) for a, b in zip(p, m)]
    return rma(dx, sm)

# ---------------------------------------------------------------- studies
def alma(x, n=9, offset=0.85, sigma=6.0, floor=False):
    m = offset * (n - 1)
    if floor:
        m = math.floor(m)
    s = n / sigma
    w = [math.exp(-((i - m) ** 2) / (2 * s * s)) for i in range(n)]
    norm = sum(w)
    out = [NAN] * len(x)
    for t in range(n - 1, len(x)):
        # i = 0 weights the OLDEST bar of the window: series[n - 1 - i]
        vals = [x[t - (n - 1 - i)] for i in range(n)]
        if any(isnan(v) for v in vals):
            continue
        out[t] = sum(wi * vi for wi, vi in zip(w, vals)) / norm
    return out

def alligator(h, l):
    med = [(a + b) / 2 for a, b in zip(h, l)]
    return {"jaw": rma(med, 13), "teeth": rma(med, 8), "lips": rma(med, 5)}

def chandelier(h, l, c, n=22, mult=3.0):
    a = atr(h, l, c, n)
    hh, ll = highest(h, n), lowest(l, n)
    return {"long": [x - mult * y for x, y in zip(hh, a)],
            "short": [x + mult * y for x, y in zip(ll, a)]}

def chande_kroll(h, l, c, p=10, x=1.0, q=9):
    a = atr(h, l, c, p)
    fh = [u - x * v for u, v in zip(highest(h, p), a)]
    fl = [u + x * v for u, v in zip(lowest(l, p), a)]
    return {"highStop": highest(fh, q), "lowStop": lowest(fl, q)}

def volatility_stop(h, l, c, length=20, factor=2.0):
    src = c
    a = atr(h, l, c, length)
    tr_na = tr_series(h, l, c, False)
    stop_out, trend_out = [], []
    trend, mx, mn, stop = True, src[0], src[0], 0.0
    prev_trend = None  # na on bar 0
    for i in range(len(c)):
        atrm = a[i] * factor
        if isnan(atrm):
            atrm = tr_na[i]
        mx, mn = max(mx, src[i]), min(mn, src[i])
        cand = (max(stop, mx - atrm) if trend else min(stop, mn + atrm))
        if isnan(atrm) or isnan(stop):
            cand = NAN  # Pine math.max/min with na -> na
        stop = src[i] if isnan(cand) else cand
        trend = (src[i] - stop) >= 0.0
        ref = True if prev_trend is None else prev_trend
        if trend != ref:
            mx, mn = src[i], src[i]
            stop = (mx - atrm) if trend else (mn + atrm)
        prev_trend = trend
        stop_out.append(stop)
        trend_out.append(1.0 if trend else -1.0)
    return {"stop": stop_out, "trend": trend_out}

def chaikin_osc(h, l, c, v, fast=3, slow=10):
    ad = accdist(h, l, c, v)
    return {"osc": [a - b for a, b in zip(ema(ad, fast), ema(ad, slow))]}

def smi(h, l, c, k=10, d=3, e=3):
    hh, ll = highest(h, k), lowest(l, k)
    rng = [a - b for a, b in zip(hh, ll)]
    rel = [ci - (a + b) / 2 for ci, a, b in zip(c, hh, ll)]
    num = ema(ema(rel, d), d)
    den = ema(ema(rng, d), d)
    s = [div(200 * a, b) for a, b in zip(num, den)]
    return {"smi": s, "signal": ema(s, e)}

def percentrank_prev(x, n):
    """% of the previous n values (x[t-1]..x[t-n]) that are <= x[t]."""
    out = [NAN] * len(x)
    for t in range(n, len(x)):
        w = x[t - n:t]
        if isnan(x[t]) or any(isnan(v) for v in w):
            continue
        out[t] = 100.0 * sum(1 for v in w if v <= x[t]) / n
    return out

def connors_rsi(c, lenrsi=3, lenupdown=2, lenroc=100):
    ud, prev = [], NAN
    for i in range(len(c)):
        p = c[i - 1] if i > 0 else NAN
        is_eq = (not isnan(p)) and c[i] == p
        is_up = (not isnan(p)) and c[i] > p
        last = 0.0 if isnan(prev) else prev
        if is_eq:
            cur = 0.0
        elif is_up:
            cur = 1.0 if last <= 0 else last + 1
        else:  # falling, or bar 0 where c[1] is na (Pine: both comparisons false)
            cur = -1.0 if last >= 0 else last - 1
        ud.append(cur)
        prev = cur
    r1 = rsi(c, lenrsi)
    r2 = rsi(ud, lenupdown)
    pr = percentrank_prev(roc(c, 1), lenroc)
    out = []
    for a, b, d in zip(r1, r2, pr):
        out.append(NAN if (isnan(a) or isnan(b) or isnan(d)) else (a + b + d) / 3)
    return {"crsi": out, "streak": ud}

def ulcer(c, n=14):
    hh = highest(c, n)
    dd2 = [NAN if isnan(m) else (100 * (x - m) / m) ** 2 for x, m in zip(c, hh)]
    return {"ui": [NAN if isnan(s) else math.sqrt(s / n) for s in rsum(dd2, n)]}

def kst(c, r=(10, 15, 20, 30), s=(10, 10, 10, 15), sig=9):
    parts = [sma(roc(c, ri), si) for ri, si in zip(r, s)]
    k = [p1 + 2 * p2 + 3 * p3 + 4 * p4 for p1, p2, p3, p4 in zip(*parts)]
    return {"kst": k, "signal": sma(k, sig)}

def mass_index(h, l, length=10, ema_len=9):
    span = [a - b for a, b in zip(h, l)]
    e1 = ema(span, ema_len)
    e2 = ema(e1, ema_len)
    return {"mi": rsum([div(a, b) for a, b in zip(e1, e2)], length)}

def balance_of_power(o, h, l, c):
    return {"bop": [div(ci - oi, hi - li) for oi, hi, li, ci in zip(o, h, l, c)]}

def bull_bear_power(h, l, c, n=13):
    e = ema(c, n)
    bull = [a - b for a, b in zip(h, e)]
    bear = [a - b for a, b in zip(l, e)]
    return {"bbp": [a + b for a, b in zip(bull, bear)], "bull": bull, "bear": bear}

def rvgi(o, h, l, c, n=10):
    num = rsum(swma([a - b for a, b in zip(c, o)]), n)
    den = rsum(swma([a - b for a, b in zip(h, l)]), n)
    r = [div(a, b) for a, b in zip(num, den)]
    return {"rvi": r, "signal": swma(r)}

def ease_of_movement(h, l, v, n=14, divisor=10000):
    mid = [(a + b) / 2 for a, b in zip(h, l)]
    dm = change(mid)
    raw = [div(divisor * d * (hi - li), vi) for d, hi, li, vi in zip(dm, h, l, v)]
    return {"eom": sma(raw, n)}

# ---------------------------------------------------------------- driver
def main():
    fixture_path, out_dir = sys.argv[1], sys.argv[2]
    raw = open(fixture_path, "rb").read()
    fx = json.loads(raw)
    rows = fx["rows"]
    t = [r[0] for r in rows]
    o = [float(r[1]) for r in rows]
    h = [float(r[2]) for r in rows]
    l = [float(r[3]) for r in rows]
    c = [float(r[4]) for r in rows]
    v = [float(r[5]) for r in rows]
    import datetime
    parity_ms = int(datetime.datetime(2026, 9, 13, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    at = t.index(parity_ms)

    # ---- self-check of the primitives against TradingView's own read-out
    tv = {  # frontend/tests/tradingViewNumericParity.test.ts, read from TradingView 2026-09-13
        "RSI(50)": (rsi(c, 50)[at], 48.82358308299586),
        "EMA(21)": (ema(c, 21)[at], 77553.56632697293),
        "EMA(200)": (ema(c, 200)[at], 74991.1771549055),
        "SMA(20)": (sma(c, 20)[at], 77391.46100000011),
        "BB upper": (sma(c, 20)[at] + 2 * stdev_pop(c, 20)[at], 78274.92031282127),
        "ADX(14,14)": (adx(h, l, c, 14, 14)[at], 22.083166920871562),
    }
    selfcheck = {k: {"python": a, "tradingview": b, "rel": abs(a - b) / max(1, abs(b))} for k, (a, b) in tv.items()}
    worst = max(x["rel"] for x in selfcheck.values())
    assert worst < 1e-9, selfcheck

    N = 300
    fixture_meta = {
        "path": "platform/frontend/tests/fixtures/binance-btcusdt-4h.json",
        "sha256": hashlib.sha256(raw).hexdigest(),
        "symbol": fx.get("symbol"), "interval": fx.get("interval"), "bars_in_fixture": len(rows),
        "vector_bars": f"rows[0:{N}] (openTime {t[0]} .. {t[N-1]}); computed causally from row 0",
        "parity_bar": {"index": at, "openTime": parity_ms, "note": "value computed over the full fixture; the bar TradingView values were read at in tradingViewNumericParity.test.ts"},
    }

    S = {}
    def add(sid, name, citation, params, pane, plots, offsets=None, notes=""):
        S[sid] = dict(name=name, citation=citation, params=params, pane=pane, plots=plots,
                      offsets=offsets or {}, notes=notes)

    add("alma", "Arnaud Legoux Moving Average", [
        "TradingView Pine v6 reference, ta.alma(series, length, offset, sigma, floor)",
        "TradingView Help Center: Arnaud Legoux Moving Average"],
        {"length": 9, "offset": 0.85, "sigma": 6, "floor": False, "source": "close"}, "overlay",
        {"alma": alma(c)}, notes="w_i = exp(-(i-m)^2/(2 s^2)), m = offset*(length-1), s = length/sigma; i=0 weights the oldest bar.")
    add("alligator", "Williams Alligator", [
        "Bill Williams, Trading Chaos (1995); TradingView Help Center: Williams Alligator"],
        {"jaw": [13, 8], "teeth": [8, 5], "lips": [5, 3], "source": "hl2", "ma": "SMMA (= RMA seeded with SMA)"}, "overlay",
        alligator(h, l), offsets={"jaw": 8, "teeth": 5, "lips": 3},
        notes="Vectors are UNSHIFTED values at their own bar; each line is drawn `offset` bars to the right (plotOffsets).")
    add("chandelier", "Chandelier Exit", [
        "Chuck LeBeau; StockCharts ChartSchool 'Chandelier Exit': long = HH(22) - 3*ATR(22), short = LL(22) + 3*ATR(22)",
        "TradingView Help Center: Chandelier Exit"],
        {"length": 22, "mult": 3, "atr": "Wilder (RMA)", "extremes": "high/low"}, "overlay",
        chandelier(h, l, c),
        notes="Classic, non-ratcheting definition. TradingView's script offers 'use close for extremums' and a direction-ratcheted stop; confirm its defaults with a TV read-out before claiming parity.")
    add("chande_kroll", "Chande Kroll Stop", [
        "Tushar Chande & Stanley Kroll, The New Technical Trader (1994); TradingView Help Center: Chande Kroll Stop"],
        {"p": 10, "x": 1, "q": 9, "atr": "Wilder (RMA)"}, "overlay",
        chande_kroll(h, l, c),
        notes="highStop = highest(highest(high,p) - x*ATR(p), q); lowStop = lowest(lowest(low,p) + x*ATR(p), q). TradingView labels these 'Stop Short'/'Stop Long' - check label mapping in a TV read-out.")
    add("volatility_stop", "Volatility Stop", [
        "J. Welles Wilder, New Concepts in Technical Trading Systems (1978) - volatility system",
        "TradingView Help Center: Volatility Stop (built-in uses close, ATR length 20, multiplier 2)"],
        {"length": 20, "factor": 2, "source": "close"}, "overlay",
        volatility_stop(h, l, c),
        notes="Before ATR(20) exists the band uses the bar's true range (na on bar 0 -> stop = close). On a trend flip the extreme resets to the flip bar's close. trend = +1 long / -1 short (for colouring).")
    add("chaikin_osc", "Chaikin Oscillator", [
        "Marc Chaikin; StockCharts ChartSchool 'Chaikin Oscillator': EMA(ADL,3) - EMA(ADL,10)",
        "TradingView Help Center: Chaikin Oscillator"],
        {"fast": 3, "slow": 10}, "pane", chaikin_osc(h, l, c, v),
        notes="ADL is cumulative from the first bar of the loaded history, so absolute ADL depends on history start but the oscillator converges (EMA difference).")
    add("smi", "Stochastic Momentum Index", [
        "William Blau, 'Stochastic Momentum', Technical Analysis of Stocks & Commodities, Jan 1993",
        "TradingView Help Center: Stochastic Momentum Index (SMI)"],
        {"kLength": 10, "dLength": 3, "emaLength": 3}, "pane", smi(h, l, c),
        notes="SMI = 200 * EMA(EMA(close - (HH+LL)/2, d), d) / EMA(EMA(HH-LL, d), d); signal = EMA(SMI, emaLength). Levels +40/-40.")
    add("connors_rsi", "Connors RSI", [
        "Connors Research, 'An Introduction to ConnorsRSI' (2012)",
        "TradingView Help Center: Connors RSI (CRSI)"],
        {"rsiLength": 3, "streakLength": 2, "rankLength": 100}, "pane", connors_rsi(c),
        notes="CRSI = (RSI(close,3) + RSI(streak,2) + PercentRank(ROC(close,1),100)) / 3. PercentRank = % of the PREVIOUS 100 values <= current (Pine ta.percentrank convention as documented). Bar-0 streak = -1 (Pine: comparisons with na are false). Confirm the percentrank window with a TV read-out; our Pine interpreter's ta.percentrank uses length-1 prior values (interpreter.ts:2234).")
    add("ulcer", "Ulcer Index", [
        "Peter Martin & Byron McCann, The Investor's Guide to Fidelity Funds (1989); TradingView Help Center: Ulcer Index"],
        {"length": 14, "source": "close"}, "pane", ulcer(c),
        notes="UI = sqrt(sum_{14}(DD^2)/14), DD = 100*(close - highest(close,14))/highest(close,14).")
    add("kst", "Know Sure Thing", [
        "Martin Pring, 'Summed Rate of Change' (Stocks & Commodities, 1992); StockCharts ChartSchool 'Pring's Know Sure Thing'",
        "TradingView Help Center: Know Sure Thing (KST)"],
        {"roc": [10, 15, 20, 30], "sma": [10, 10, 10, 15], "signal": 9}, "pane", kst(c),
        notes="KST = SMA(ROC10,10) + 2*SMA(ROC15,10) + 3*SMA(ROC20,10) + 4*SMA(ROC30,15); ROC in percent; signal = SMA(KST,9).")
    add("mass_index", "Mass Index", [
        "Donald Dorsey, 'The Mass Index', Technical Analysis of Stocks & Commodities, June 1992",
        "TradingView Help Center: Mass Index (TradingView default sum length 10; Dorsey used 25)"],
        {"length": 10, "emaLength": 9}, "pane", mass_index(h, l),
        notes="MI = sum_{length}( EMA9(H-L) / EMA9(EMA9(H-L)) ). Reversal-bulge levels 27 / 26.5 apply to length 25.")
    add("bop", "Balance of Power", [
        "Igor Livshin, 'Balance of Market Power', Technical Analysis of Stocks & Commodities, Aug 2001",
        "TradingView Help Center: Balance of Power (BOP)"],
        {}, "pane", balance_of_power(o, h, l, c),
        notes="BOP = (close - open)/(high - low), unsmoothed; na when high == low.")
    add("bull_bear_power", "Bull Bear Power", [
        "Alexander Elder, Trading for a Living (1993) - Elder-ray",
        "TradingView Help Center: Bull Bear Power"],
        {"length": 13}, "pane", bull_bear_power(h, l, c),
        notes="bull = high - EMA(close,13), bear = low - EMA(close,13); TradingView plots their sum as one histogram (`bbp`).")
    add("rvgi", "Relative Vigor Index", [
        "John Ehlers, 'Relative Vigor Index', Technical Analysis of Stocks & Commodities, Jan 2002",
        "TradingView Help Center: Relative Vigor Index; Pine ta.swma"],
        {"length": 10}, "pane", rvgi(o, h, l, c),
        notes="RVI = sum_{10}(SWMA(close-open)) / sum_{10}(SWMA(high-low)); signal = SWMA(RVI); SWMA weights 1/6,2/6,2/6,1/6 over x[3],x[2],x[1],x.")
    add("eom", "Ease of Movement", [
        "Richard Arms, Volume Cycles in the Stock Market (1994); StockCharts ChartSchool 'Ease of Movement'",
        "TradingView Help Center: Ease of Movement (EOM), divisor 10000, length 14"],
        {"length": 14, "divisor": 10000}, "pane", ease_of_movement(h, l, v),
        notes="EOM = SMA(divisor * change(hl2) * (high-low) / volume, 14); na where volume == 0. StockCharts differs only by a constant scale (1e8 box ratio).")

    def clean(xs):
        return [None if (isinstance(x, float) and isnan(x)) else round(x, 12) for x in xs]

    index = {"fixture": fixture_meta, "selfcheck_vs_tradingview": selfcheck, "studies": {}}
    for sid, d in S.items():
        first_valid = {}
        for pid, series in d["plots"].items():
            fv = next((i for i, x in enumerate(series) if not isnan(x)), None)
            first_valid[pid] = fv
        doc = {
            "study": sid, "name": d["name"], "citation": d["citation"], "params": d["params"],
            "pane": d["pane"], "offsets": d["offsets"], "notes": d["notes"],
            "fixture": fixture_meta,
            "first_valid_index": first_valid,
            "at_parity_bar": {pid: (None if isnan(s[at]) else s[at]) for pid, s in d["plots"].items()},
            "tolerance": "1e-9 relative after warm-up; null = na (expected NaN position)",
            "plots": {pid: clean(s[:N]) for pid, s in d["plots"].items()},
        }
        with open(f"{out_dir}/{sid}.json", "w") as f:
            json.dump(doc, f, indent=1)
        index["studies"][sid] = {"file": f"EVIDENCE/ta01/{sid}.json", "first_valid_index": first_valid,
                                 "at_parity_bar": doc["at_parity_bar"]}
    with open(f"{out_dir}/index.json", "w") as f:
        json.dump(index, f, indent=1)
    print(json.dumps({"selfcheck_worst_rel": worst, "studies": list(S)}, indent=0))

if __name__ == "__main__":
    main()
