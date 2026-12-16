"""TA-08 reference vectors: written by TA-Lib, pandas-ta-classic and numpy, NOT by our TypeScript.

  primary   TA-Lib (C library, BSD-3-Clause; Python wrapper `TA-Lib` 0.8.4), or
            pandas-ta-classic 0.9.0 (MIT) where TA-Lib has no such function, or
            numpy.polyfit (least squares) for the Standard Error Bands.

Run with the campaign oracle venv (ORACLE/requirements.lock.txt):

  <venv>/bin/python -I tests/fixtures/ta08/gen_ta08.py tests/fixtures/binance-btcusdt-4h.json tests/fixtures/ta08

Same format as TA-07's vectors. The two `*_flat` vectors run on a synthetic series with a 100-bar
stretch of identical bars (written into the vector as `bars`), for REVIEW-TA-07 F4: what KDJ and the
Premier Stochastic do after a window with no range.
"""
import datetime, hashlib, json, math, os, sys, warnings

import numpy as np
import pandas as pd
import talib
import pandas_ta_classic as pta

warnings.filterwarnings("ignore")
np.seterr(all="ignore")

N = 400
SPECS = []
TL = "TA-Lib " + talib.__version__ + " "
PT = "pandas-ta-classic " + pta.version + " (talib=False) "


def spec(study, name, params, plots, citation, notes="", primary=None, bars=N, file=None, data=None, mask=None,
         converged_from=0):
    SPECS.append(dict(study=study, file=file or study, name=name, params=params, plots=plots, citation=citation,
                      notes=notes, bars=bars, data=data, mask=mask, converged_from=converged_from,
                      primary=primary or ("TA-Lib " + talib.__version__)))


def sebands(c, n=21, k=2.0, smooth=3):
    """numpy.polyfit per window: the regression end point and sqrt(SSE/(n-2))."""
    end = np.full(len(c), np.nan); se = np.full(len(c), np.nan); x = np.arange(n, dtype=float)
    for i in range(n - 1, len(c)):
        y = c[i - n + 1:i + 1]
        (b, a), res, *_ = np.polyfit(x, y, 1, full=True)
        end[i] = a + b * (n - 1)
        se[i] = math.sqrt(res[0] / (n - 2)) if len(res) else 0.0
    m = pd.Series(end).rolling(smooth).mean().to_numpy()
    u = pd.Series(end + k * se).rolling(smooth).mean().to_numpy()
    lo = pd.Series(end - k * se).rolling(smooth).mean().to_numpy()
    return m, u, lo, se


spec("asi", "Accumulative Swing Index", {"limitMove": 3},
     {"asi": lambda d: talib.ASI(d.o, d.h, d.l, d.c, 3.0), "si": lambda d: talib.SI(d.o, d.h, d.l, d.c, 3.0)},
     [TL + "ASI / SI", "J. Welles Wilder, New Concepts in Technical Trading Systems (1978)"],
     "SI = 50 (C - C1 + (C - O)/2 + (C1 - O1)/4) / R * K / T; ASI its running sum from bar 0. "
     "OpenAlgo's MIT port (oa-asi.js) agrees exactly (EVIDENCE/ta08/oa_crosscheck.json).")
spec("bias", "BIAS", {"length": 26, "source": "close"},
     {"bias": lambda d: 100 * pta.bias(d.C, 26)}, [PT + "bias (x100: percent)"],
     "100 * (close / SMA(close, 26) - 1). OpenAlgo's oa-bias.js agrees to 1e-12 where both have a full window.",
     primary=PT.strip())
spec("gator", "Gator Oscillator",
     {"jawLength": 13, "jawShift": 8, "teethLength": 8, "teethShift": 5, "lipsLength": 5, "lipsShift": 3},
     {"upper": lambda d: talib.GATOR(d.h, d.l, 13, 8, 8, 5, 5, 3)[0], "lower": lambda d: talib.GATOR(d.h, d.l, 13, 8, 8, 5, 5, 3)[1]},
     [TL + "GATOR", "Bill Williams, New Trading Dimensions (1998)"],
     "upper = |jaw[i-3] - teeth[i]|, lower = -|teeth[i-2] - lips[i]|, SMMAs of hl2: TA-Lib's values are the "
     "undisplaced ones, which the chart draws 5 (upper) and 3 (lower) bars forward, as MT4's Gator. "
     "OpenAlgo's oa-gator.js uses hlc3 and another displacement, so it is not a cross-check here. TA-Lib seeds its "
     "SMMAs differently from Pine's SMA seed (ours, as core.rma and the Alligator study); the two agree to 1e-9 from "
     "bar 174, so the test compares values from bar 180 (na positions everywhere).", converged_from=180)
spec("relative_volume", "Relative Volume", {"length": 20},
     {"rvol": lambda d: talib.RVOL(d.v, 20)}, [TL + "RVOL"],
     "volume / SMA(volume, 20) of the 20 bars before this one.")
spec("ehlers_highpass", "Ehlers High-Pass Filter", {"length": 20, "poles": "1", "source": "close"},
     {"hp": lambda d: talib.SWAK_HP(d.c, 20)}, [TL + "SWAK_HP", "John Ehlers, Swiss Army Knife Indicator, TASC Jan 2006"],
     "One-pole high-pass from Ehlers' Swiss Army Knife.")
spec("ehlers_highpass", "Ehlers High-Pass Filter (two poles)", {"length": 20, "poles": "2", "source": "close"},
     {"hp": lambda d: talib.SWAK_2PHP(d.c, 20)}, [TL + "SWAK_2PHP", "John Ehlers, Swiss Army Knife Indicator, TASC Jan 2006"],
     "Two-pole high-pass from Ehlers' Swiss Army Knife.", file="ehlers_highpass_2p")
spec("ttm_trend", "TTM Trend", {"length": 6},
     {"trend": lambda d: pta.ttm_trend(d.H, d.L, d.C, 6).iloc[:, 0]}, [PT + "ttm_trend", "John Carter, Mastering the Trade (2005)"],
     "+1 when close > the average hl2 of the 6 bars before this one, else -1 (pandas-ta-classic, citing the "
     "prorealcode listing). OpenAlgo's oa-ttmtrend.js is a different indicator (the sign of an EMA(hlc3) slope), not a cross-check.",
     primary=PT.strip())
spec("standard_error_bands", "Standard Error Bands", {"length": 21, "mult": 2, "smoothing": 3, "source": "close"},
     {"middle": lambda d: sebands(d.c)[0], "upper": lambda d: sebands(d.c)[1], "lower": lambda d: sebands(d.c)[2],
      "stderr": lambda d: sebands(d.c)[3]},
     ["numpy " + np.__version__ + " polyfit (least squares) per 21-bar window", "Jon Andersen, Standard Error Bands, TASC Sep 1996"],
     "Regression end point +/- 2 standard errors sqrt(SSE/(n-2)), each smoothed by SMA(3); stderr unsmoothed. "
     "OpenAlgo's oa-stderr.js agrees exactly on the standard error where its window is full.",
     primary="numpy " + np.__version__ + " polyfit")


# ── F4: a series with 100 identical bars ───────────────────────────────────────────────────
def flat_series(n=400):
    i = np.arange(n, dtype=float)
    c = 100 + 10 * np.sin(i / 7) + 3 * np.sin(i / 3.1)
    h = c + 1 + 0.5 * np.abs(np.sin(i)); l = c - 1 - 0.5 * np.abs(np.cos(i))
    o = np.concatenate([[c[0]], c[:-1]])
    for a in (o, h, l, c):
        a[150:250] = c[149]
    v = 1000 + 100 * np.abs(np.sin(i / 5))
    t = 1_700_000_000_000 + 3_600_000 * np.arange(n)
    return [[int(t[k]), float(o[k]), float(h[k]), float(l[k]), float(c[k]), float(v[k])] for k in range(n)]


FLAT = flat_series()


def no_range(d, n):
    hh = pd.Series(d.h).rolling(n).max().to_numpy(); ll = pd.Series(d.l).rolling(n).min().to_numpy()
    return hh == ll


spec("kdj", "KDJ after a flat stretch", {"length": 9, "kSmooth": 3, "dSmooth": 3},
     {"k": lambda d: talib.KDJ(d.h, d.l, d.c, 9, 3, 13, 3, 13)[0], "d": lambda d: talib.KDJ(d.h, d.l, d.c, 9, 3, 13, 3, 13)[1],
      "j": lambda d: talib.KDJ(d.h, d.l, d.c, 9, 3, 13, 3, 13)[2]},
     [TL + "KDJ"], "Synthetic bars (in `bars`); 150-249 identical. Bars whose 9-bar window has no range are "
     "masked na (product rule); TA-Lib keeps smoothing on RSV 0 there, so the values after the flat test the state.",
     file="kdj_flat", data=FLAT, mask=lambda d: no_range(d, 9))
spec("premier_stoch", "Premier Stochastic after a flat stretch", {"length": 8, "smoothing": 5},
     {"pso": lambda d: talib.PSO(d.h, d.l, d.c, 8, 5)}, [TL + "PSO"],
     "Synthetic bars; TA-Lib smooths on %K 50 inside a window with no range. Those bars are masked na.",
     file="premier_stoch_flat", data=FLAT, mask=lambda d: no_range(d, 8))


class Data:
    def __init__(self, rows):
        self.t = [r[0] for r in rows]
        for k, j in (("o", 1), ("h", 2), ("l", 3), ("c", 4), ("v", 5)):
            arr = np.array([float(r[j]) for r in rows], dtype=float)
            setattr(self, k, arr)
            setattr(self, k.upper(), pd.Series(arr))


def as_array(x):
    if isinstance(x, (pd.Series, pd.DataFrame)):
        x = x.to_numpy(dtype=float)
    return np.asarray(x, dtype=float)


def first_valid(a):
    idx = np.flatnonzero(~np.isnan(a))
    return int(idx[0]) if idx.size else None


def main():
    fixture_path, out_dir = sys.argv[1], sys.argv[2]
    only = set(sys.argv[3].split(",")) if len(sys.argv) > 3 else None
    raw = open(fixture_path, "rb").read()
    btc = Data(json.loads(raw)["rows"])
    parity_ms = int(datetime.datetime(2026, 9, 13, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    at = btc.t.index(parity_ms)
    for s in SPECS:
        if only and s["file"] not in only:
            continue
        d = Data(s["data"]) if s["data"] else btc
        plots = {}
        for pid, fn in s["plots"].items():
            a = as_array(fn(d)).copy()
            a[np.isinf(a)] = np.nan
            if s["mask"] is not None:
                a[s["mask"](d)] = np.nan
            plots[pid] = a
        doc = {"study": s["study"], "name": s["name"], "reference": s["primary"], "citation": s["citation"],
               "params": s["params"], "notes": s["notes"],
               "first_valid_index": {p: first_valid(a) for p, a in plots.items()},
               "converged_from": s["converged_from"],
               "tolerance": "1e-9 relative; null = na",
               "plots": {p: [None if math.isnan(x) else float(x) for x in a[:s["bars"]]] for p, a in plots.items()}}
        if s["data"]:
            doc["bars"] = s["data"]
        else:
            doc["fixture"] = {"path": "platform/frontend/tests/fixtures/binance-btcusdt-4h.json",
                              "sha256": hashlib.sha256(raw).hexdigest(), "bars_in_fixture": len(btc.t),
                              "vector_bars": f"rows[0:{s['bars']}], computed causally from row 0",
                              "parity_bar": {"index": at, "openTime": parity_ms}}
            doc["at_parity_bar"] = {p: (None if math.isnan(a[at]) else float(a[at])) for p, a in plots.items()}
        with open(os.path.join(out_dir, f"{s['file']}.json"), "w") as f:
            json.dump(doc, f, indent=0)
        print(s["file"], json.dumps(doc["first_valid_index"]))


if __name__ == "__main__":
    main()
