"""TA-09 reference vectors: candlestick patterns written by TA-Lib's CDL* functions, NOT by our TypeScript.

  TA-Lib (C library, BSD-3-Clause; Python wrapper `TA-Lib` 0.8.4), campaign ORACLE venv:

  <venv>/bin/python -I tests/fixtures/ta09/gen_ta09.py tests/fixtures/binance-btcusdt-4h.json tests/fixtures/ta09

Two bar sets:
  btc    the 2000 BTCUSDT 4h bars every TA vector uses (prices with cents);
  synth  60 000 synthetic bars in whole numbers from a Park-Miller generator (seed below), with
         frequent gaps, dojis, shadowless candles and exact ties, so that rare patterns occur and
         every "<" vs "<=" edge is exercised. The test regenerates the same bars in TypeScript
         (`synthBars` in tests/ta09ReferenceVectors.test.ts) and checks their checksum first.
Each pattern's output is stored sparsely (see "notes" in the JSON).

Also writes one vector per other TA-09 study (cpr, cti, natr, adxr, tsf, ravi) in TA-07/08's format.

With a third argument `--seeds 1,2,3` it instead writes TA-Lib's output on those extra synthetic seeds to the
output directory as extra_seeds.json (evidence only; not committed).
"""
import hashlib, json, os, sys

import datetime, math

import numpy as np
import pandas as pd
import talib
import talib.abstract

PM_M = 2147483647
SEED = 20261216
N_SYNTH = 60000


def synth_bars(n=N_SYNTH, seed=SEED):
    """Whole-number OHLC. Keep in step with synthBars() in the TypeScript test."""
    state = [seed]

    def rnd(k):  # 0 .. k-1
        state[0] = (state[0] * 48271) % PM_M
        return state[0] % k

    rows = []
    pc = 100000
    pb = 0  # previous body, signed
    for _ in range(n):
        g = rnd(100)
        if g < 45:
            gap = 0
        elif g < 70:  # open back inside the previous body
            gap = -rnd(abs(pb) + 1) * (1 if pb > 0 else -1)
        else:
            gap = (rnd(300) + 1) * (1 if rnd(2) else -1)
        o = pc + gap
        kind = rnd(100)
        if kind < 15:
            body = rnd(3) - 1
        elif kind < 45:
            body = (rnd(40) + 1) * (1 if rnd(2) else -1)
        elif kind < 80:
            body = (rnd(160) + 40) * (1 if rnd(2) else -1)
        else:
            body = (rnd(400) + 200) * (1 if rnd(2) else -1)
        c = o + body
        us = 0 if rnd(100) < 35 else rnd(300) + 1
        ls = 0 if rnd(100) < 35 else rnd(300) + 1
        rows.append([o, max(o, c) + us, min(o, c) - ls, c])
        pc = c
        pb = body
    return rows


PATTERNS = [
    ("cdl_doji", "CDLDOJI", {}), ("cdl_doji_star", "CDLDOJISTAR", {}),
    ("cdl_dragonfly_doji", "CDLDRAGONFLYDOJI", {}), ("cdl_gravestone_doji", "CDLGRAVESTONEDOJI", {}),
    ("cdl_long_legged_doji", "CDLLONGLEGGEDDOJI", {}), ("cdl_hammer", "CDLHAMMER", {}),
    ("cdl_hanging_man", "CDLHANGINGMAN", {}), ("cdl_inverted_hammer", "CDLINVERTEDHAMMER", {}),
    ("cdl_shooting_star", "CDLSHOOTINGSTAR", {}), ("cdl_engulfing", "CDLENGULFING", {}),
    ("cdl_harami", "CDLHARAMI", {}), ("cdl_harami_cross", "CDLHARAMICROSS", {}),
    ("cdl_piercing", "CDLPIERCING", {}), ("cdl_dark_cloud_cover", "CDLDARKCLOUDCOVER", {"penetration": 0.5}),
    ("cdl_morning_star", "CDLMORNINGSTAR", {"penetration": 0.3}),
    ("cdl_evening_star", "CDLEVENINGSTAR", {"penetration": 0.3}),
    ("cdl_morning_doji_star", "CDLMORNINGDOJISTAR", {"penetration": 0.3}),
    ("cdl_evening_doji_star", "CDLEVENINGDOJISTAR", {"penetration": 0.3}),
    ("cdl_three_white_soldiers", "CDL3WHITESOLDIERS", {}), ("cdl_three_black_crows", "CDL3BLACKCROWS", {}),
    ("cdl_three_inside", "CDL3INSIDE", {}), ("cdl_three_outside", "CDL3OUTSIDE", {}),
    ("cdl_marubozu", "CDLMARUBOZU", {}), ("cdl_spinning_top", "CDLSPINNINGTOP", {}),
    ("cdl_kicking", "CDLKICKING", {}), ("cdl_abandoned_baby", "CDLABANDONEDBABY", {"penetration": 0.3}),
    ("cdl_tristar", "CDLTRISTAR", {}), ("cdl_three_methods", "CDLRISEFALL3METHODS", {}),
    ("cdl_tasuki_gap", "CDLTASUKIGAP", {}), ("cdl_belt_hold", "CDLBELTHOLD", {}),
    ("cdl_three_line_strike", "CDL3LINESTRIKE", {}), ("cdl_on_neck", "CDLONNECK", {}),
]
# Non-default penetration, to check the input is wired: (study, function, params).
EXTRA = [("cdl_morning_star", "CDLMORNINGSTAR", {"penetration": 0.6}),
         ("cdl_dark_cloud_cover", "CDLDARKCLOUDCOVER", {"penetration": 0.2})]


CODE = {100: "a", -100: "b", 80: "c", -80: "d"}


def run(fn, rows, params):
    """Sparse and compact: '<bars since the previous hit><a|b|c|d>' per hit, a/b/c/d = +100/-100/+80/-80."""
    a = [np.array([float(r[k]) for r in rows]) for k in range(4)]
    out = getattr(talib, fn)(*a, **params)
    text, prev = [], 0
    for i in np.flatnonzero(out):
        text.append(f"{int(i) - prev}{CODE[int(out[i])]}")
        prev = int(i)
    return "".join(text)


def extra_seeds(out_dir, seeds):
    doc = {}
    for seed in seeds:
        rows = synth_bars(seed=seed)
        doc[str(seed)] = {fn + json.dumps(params, sort_keys=True): run(fn, rows, params) for _, fn, params in PATTERNS + EXTRA}
    with open(os.path.join(out_dir, "extra_seeds.json"), "w") as f:
        json.dump(doc, f, separators=(",", ":"))


# ── TA-09 studies other than candlesticks: per-study vectors in TA-07/08's format ────────────────
TL = "TA-Lib " + talib.__version__ + " "
VSPECS = []


def vspec(study, name, params, plots, citation, notes="", primary=None, converged_from=0, mask=None, ours_first=None):
    VSPECS.append(dict(study=study, name=name, params=params, plots=plots, citation=citation, notes=notes,
                       primary=primary or ("TA-Lib " + talib.__version__), converged_from=converged_from, mask=mask,
                       ours_first=ours_first))


def daily_cpr(d):
    """TA-Lib CPR on UTC-day bars aggregated from the 4h bars, then held on every 4h bar of the next day."""
    day = (np.array(d.t) // 86_400_000).astype(np.int64)
    keys, start = np.unique(day, return_index=True)
    end = np.r_[start[1:], len(day)]
    dh = np.array([d.h[a:b].max() for a, b in zip(start, end)])
    dl = np.array([d.l[a:b].min() for a, b in zip(start, end)])
    dc = np.array([d.c[b - 1] for a, b in zip(start, end)])
    up, mid, lo = talib.CPR(dh, dl, dc)
    idx = np.searchsorted(keys, day)
    return up[idx], mid[idx], lo[idx]


def flat(d, n):
    return (pd.Series(d.c).rolling(n).max() == pd.Series(d.c).rolling(n).min()).to_numpy()


vspec("cpr", "Central Pivot Range", {"anchor": "1d"},
      {"upper": lambda d: daily_cpr(d)[0], "pivot": lambda d: daily_cpr(d)[1], "lower": lambda d: daily_cpr(d)[2]},
      [TL + "CPR on UTC-day bars aggregated from the 4h fixture", "Frank Ochoa, Secrets of a Pivot Boss (2010)"],
      "Pivot = (H+L+C)/3 of the previous day, BC = (H+L)/2, TC = 2*Pivot - BC; upper/lower = max/min(TC, BC). "
      "TA-Lib's CPR reads the previous BAR, so it runs on daily bars (pandas-free aggregation in this script) and each "
      "4h bar of a day carries that day's value.")
vspec("cti", "Correlation Trend Indicator", {"length": 20, "source": "close"}, {"cti": lambda d: talib.CTI(d.c, 20)},
      [TL + "CTI", "John Ehlers, Correlation As A Trend Indicator, TASC May 2020"],
      "Pearson correlation of the last 20 closes with a straight line. TA-Lib reports 0 on a window with no range; "
      "ours is na there (product rule) - masked here; the BTC bars have none.", mask=lambda d: flat(d, 20))
vspec("natr", "Normalized ATR", {"length": 14}, {"natr": lambda d: talib.NATR(d.h, d.l, d.c, 14)}, [TL + "NATR"],
      "100 * ATR(14) / close. TA-Lib's ATR starts at bar 14 from the mean of TR[1..14]; ours is the chart's ATR "
      "(Pine's, TR[0] = high - low, RMA seeded by SMA at bar 13). Wilder's smoothing forgets the seed; agree to 1e-9 "
      "by bar 320, compared from 340. Ours has its first value at bar 13 (Pine's ATR), TA-Lib's at 14.",
      converged_from=340, ours_first={"natr": 13})
vspec("adxr", "ADX Rating", {"length": 14}, {"adxr": lambda d: talib.ADXR(d.h, d.l, d.c, 14)}, [TL + "ADXR",
      "J. Welles Wilder, New Concepts in Technical Trading Systems (1978)"],
      "(ADX + ADX 13 bars ago) / 2. ADX is the chart's ADX (Pine seeding); TA-Lib seeds Wilder's sums differently, "
      "agree to 1e-9 by bar 330, compared from 360.", converged_from=360)
vspec("tsf", "Time Series Forecast", {"length": 14, "source": "close"}, {"tsf": lambda d: talib.TSF(d.c, 14)}, [TL + "TSF"],
      "The 14-bar least-squares line extended one bar ahead: intercept + slope * 14.")
vspec("ravi", "Range Action Verification Index", {"shortLength": 7, "longLength": 65, "source": "close"},
      {"ravi": lambda d: 100 * np.abs(pd.Series(d.c).rolling(7).mean() - pd.Series(d.c).rolling(65).mean())
       / np.abs(pd.Series(d.c).rolling(65).mean())},
      ["pandas " + pd.__version__ + " rolling means", "Tushar Chande, Beyond Technical Analysis (2001)"],
      "100 * |SMA(7) - SMA(65)| / SMA(65). Plain pandas; OpenAlgo's oa-ravi.js needs a host sma, so it is not an "
      "independent check and is not used.", primary="pandas " + pd.__version__)


class Data:
    def __init__(self, rows):
        self.t = [r[0] for r in rows]
        for k, j in (("o", 1), ("h", 2), ("l", 3), ("c", 4), ("v", 5)):
            setattr(self, k, np.array([float(r[j]) for r in rows], dtype=float))


def write_vectors(raw, out_dir, n=400):
    d = Data(json.loads(raw)["rows"])
    parity_ms = int(datetime.datetime(2026, 9, 13, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    at = d.t.index(parity_ms)
    for s in VSPECS:
        plots = {}
        for pid, fn in s["plots"].items():
            a = np.asarray(fn(d), dtype=float).copy()
            a[np.isinf(a)] = np.nan
            if s["mask"] is not None:
                a[s["mask"](d)] = np.nan
            plots[pid] = a
        first = lambda a: (int(np.flatnonzero(~np.isnan(a))[0]) if (~np.isnan(a)).any() else None)
        doc = {"study": s["study"], "name": s["name"], "reference": s["primary"], "citation": s["citation"],
               "params": s["params"], "notes": s["notes"],
               "fixture": {"path": "platform/frontend/tests/fixtures/binance-btcusdt-4h.json",
                           "sha256": hashlib.sha256(raw).hexdigest(), "bars_in_fixture": len(d.t),
                           "vector_bars": f"rows[0:{n}], computed causally from row 0",
                           "parity_bar": {"index": at, "openTime": parity_ms}},
               "first_valid_index": {p: first(a) for p, a in plots.items()},
               "ours_first_valid": s["ours_first"],
               "converged_from": s["converged_from"],
               "at_parity_bar": {p: (None if math.isnan(a[at]) else float(a[at])) for p, a in plots.items()},
               "tolerance": "1e-9 relative from converged_from; null = na",
               "plots": {p: [None if math.isnan(x) else float(x) for x in a[:n]] for p, a in plots.items()}}
        with open(os.path.join(out_dir, f"{s['study']}.json"), "w") as f:
            json.dump(doc, f, indent=0)
        print(s["study"], json.dumps(doc["first_valid_index"]))


def main():
    fixture_path, out_dir = sys.argv[1], sys.argv[2]
    if len(sys.argv) > 4 and sys.argv[3] == "--seeds":
        return extra_seeds(out_dir, [int(x) for x in sys.argv[4].split(",")])
    if len(sys.argv) > 3 and sys.argv[3] == "--full":  # evidence: all 2000 bars of each study vector
        return write_vectors(open(fixture_path, "rb").read(), out_dir, n=2000)
    write_vectors(open(fixture_path, "rb").read(), out_dir)
    raw = open(fixture_path, "rb").read()
    btc = [r[1:5] for r in json.loads(raw)["rows"]]
    syn = synth_bars()
    syn_text = ";".join(",".join(str(v) for v in r) for r in syn)
    doc = {
        "reference": "TA-Lib " + talib.__version__ + " CDL* (C library BSD-3-Clause, via the Python wrapper)",
        "talib_c": talib.__ta_version__.decode() if isinstance(talib.__ta_version__, bytes) else str(talib.__ta_version__),
        "notes": "Sparse: '<bars since the previous hit, or the bar index for the first><code>' for every bar where TA-Lib "
                 "reports the pattern; code a=+100 (bullish), b=-100 (bearish), c=+80, d=-80 (the weaker Engulfing/Harami). "
                 "Default candle settings. Every other bar is 0.",
        "btc": {"path": "platform/frontend/tests/fixtures/binance-btcusdt-4h.json",
                "sha256": hashlib.sha256(raw).hexdigest(), "bars": len(btc)},
        "synth": {"generator": "Park-Miller (x*48271 mod 2^31-1)", "seed": SEED, "bars": N_SYNTH,
                  "sha256_of_o,h,l,c;": hashlib.sha256(syn_text.encode()).hexdigest()},
        "patterns": [],
    }
    for study, fn, params in PATTERNS + EXTRA:
        b = run(fn, btc, params)
        s = run(fn, syn, params)
        doc["patterns"].append({"study": study, "function": fn, "params": params,
                                "lookback": talib.abstract.Function(fn, **params).lookback, "btc": b, "synth": s})
        hits = lambda t: sum(ch in "abcd" for ch in t)
        print(f"{fn:22s} {str(params):22s} btc {hits(b):4d}  synth {hits(s):5d}")
    with open(os.path.join(out_dir, "candlestick_patterns.json"), "w") as f:
        json.dump(doc, f, separators=(",", ":"))


if __name__ == "__main__":
    main()
