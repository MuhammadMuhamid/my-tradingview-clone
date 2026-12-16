"""TA-07 reference vectors: written by TA-Lib and pandas-ta-classic, NOT by our TypeScript.

Every study added by TA-07 (lib/ta/batches/ta07.ts) is checked against the output of an
independent, published library run on the same bars:

  primary   TA-Lib (C library, BSD-3-Clause; Python wrapper `TA-Lib` 0.8.4)
  cross     pandas-ta-classic 0.9.0 (MIT), called with talib=False so it runs its OWN code

The `cross` column is not what the test asserts; it records whether the two libraries agree,
so a reader can tell "our port matches the reference" from "the reference is one of several
conventions". Where they disagree the vector says which convention we follow and why.

Run with the campaign oracle venv (numpy, pandas, TA-Lib, pandas-ta-classic pinned in
ORACLE/requirements.lock.txt):

  <venv>/bin/python -I tests/fixtures/ta07/gen_ta07.py tests/fixtures/binance-btcusdt-4h.json tests/fixtures/ta07

Format is TA-06's: rows[0:300] of every plot (null = na), the value at the parity bar over all
2000 bars, and the first bar with a value.
"""
import datetime, hashlib, json, math, os, sys, warnings

import numpy as np
import pandas as pd
import talib
import pandas_ta_classic as pta

warnings.filterwarnings("ignore")
np.seterr(all="ignore")

N = 300
SPECS = []


def spec(study, name, params, plots, citation, notes="", cross=None, mask_before=0, primary=None):
    """plots: {plot_id: callable(d) -> array}; cross: {plot_id: callable(d) -> array} (pandas-ta-classic).
    mask_before: bars the primary library fills with a placeholder inside its lookback (written as na).
    primary: name of the library `plots` calls, when it is not TA-Lib."""
    SPECS.append(dict(study=study, name=name, params=params, plots=plots, citation=citation, notes=notes,
                      cross=cross or {}, mask_before=mask_before,
                      primary=primary or ("TA-Lib " + talib.__version__)))


TL = "TA-Lib " + talib.__version__ + " "
PT = "pandas-ta-classic " + pta.version + " (talib=False) "

# ── batch 1: adaptive and classic moving averages, bands, Hilbert cycle studies ─────────────
spec("t3", "T3 Moving Average", {"length": 5, "vfactor": 0.7, "source": "close"},
     {"t3": lambda d: talib.T3(d.c, 5, 0.7)}, [TL + "T3", "Tim Tillson, TASC Jan 1998"],
     "GD(x)=EMA(x)(1+v)-EMA(EMA(x))v applied three times; each EMA seeded by the SMA of its first window.",
     cross={"t3": lambda d: pta.t3(d.C, 5, 0.7, talib=False)})
spec("trima", "Triangular Moving Average", {"length": 20, "source": "close"},
     {"trima": lambda d: talib.TRIMA(d.c, 20)}, [TL + "TRIMA"],
     "SMA of an SMA: odd n -> SMA((n+1)/2) twice; even n -> SMA(n/2+1) of SMA(n/2).",
     cross={"trima": lambda d: pta.trima(d.C, 20, talib=False)})
spec("zlema", "Zero Lag EMA", {"length": 20, "source": "close"},
     {"zlema": lambda d: talib.ZLEMA(d.c, 20)}, [TL + "ZLEMA", "Ehlers & Way, Zero Lag (2010)"],
     "EMA(2*src - src[lag]), lag = floor((n-1)/2).", cross={"zlema": lambda d: pta.zlma(d.C, 20)})
spec("vidya", "Variable Index Dynamic Average", {"length": 20, "cmoLength": 9, "source": "close"},
     {"vidya": lambda d: talib.VIDYA(d.c, 20, 9)}, [TL + "VIDYA", "Tushar Chande, The New Technical Trader (1994)"],
     "alpha = 2/(n+1)*|CMO(9)|; CMO over a fixed 9 bars as in Chande and TradingView's published VIDYA.",
     cross={"vidya": lambda d: pta.vidya(d.C, 20)})
spec("frama", "Fractal Adaptive Moving Average", {"length": 16},
     {"frama": lambda d: talib.FRAMA(d.h, d.l, 16)}, [TL + "FRAMA", "John Ehlers, FRAMA (2005)"],
     "Ehlers' fractal dimension from the two half-window and full-window high/low ranges, on hl2. "
     "(pandas-ta-classic 0.9.0 has no FRAMA; its later source does, and ta07.ts follows that loop.)")
spec("mama", "MESA Adaptive Moving Average", {"fastLimit": 0.5, "slowLimit": 0.05, "source": "close"},
     {"mama": lambda d: talib.MAMA(d.c, 0.5, 0.05)[0], "fama": lambda d: talib.MAMA(d.c, 0.5, 0.05)[1]},
     [TL + "MAMA", "John Ehlers, MESA Adaptive Moving Averages, TASC Sep 2001"],
     "Hilbert-transform phase rate sets alpha between the limits; FAMA = MAMA smoothed at alpha/2.",
     cross={"mama": lambda d: pta.mama(d.C, talib=False).iloc[:, 0], "fama": lambda d: pta.mama(d.C, talib=False).iloc[:, 1]})
spec("ht_trendline", "Hilbert Instantaneous Trendline", {"source": "close"},
     {"trendline": lambda d: talib.HT_TRENDLINE(d.c)}, [TL + "HT_TRENDLINE", "John Ehlers, Rocket Science for Traders (2001)"],
     "WMA(4) of the SMA over the smoothed dominant cycle period.",
     cross={"trendline": lambda d: pta.ht_trendline(d.C, talib=False)})
spec("super_smoother", "Ehlers Super Smoother", {"length": 10, "source": "close"},
     {"ssf": lambda d: talib.SSF(d.c, 10)}, [TL + "SSF", "John Ehlers, Cycle Analytics for Traders (2013)"],
     "Two-pole filter a=exp(-1.414*pi/n), input (src+src[1])/2; TA-Lib seeding (pandas-ta-classic omits the input average).",
     cross={"ssf": lambda d: pta.ssf(d.C, 10)})
spec("accbands", "Acceleration Bands", {"length": 20, "factor": 4},
     {"upper": lambda d: talib.ACCBANDS(d.h, d.l, d.c, 20)[0], "middle": lambda d: talib.ACCBANDS(d.h, d.l, d.c, 20)[1],
      "lower": lambda d: talib.ACCBANDS(d.h, d.l, d.c, 20)[2]},
     [TL + "ACCBANDS", "Price Headley, Big Trends in Trading (2002)"],
     "upper = SMA(high*(1+4(h-l)/(h+l))), lower = SMA(low*(1-4(h-l)/(h+l))), middle = SMA(close).",
     cross={"upper": lambda d: pta.accbands(d.H, d.L, d.C, 20, talib=False).iloc[:, 2],
            "middle": lambda d: pta.accbands(d.H, d.L, d.C, 20, talib=False).iloc[:, 1],
            "lower": lambda d: pta.accbands(d.H, d.L, d.C, 20, talib=False).iloc[:, 0]})
spec("ht_dcperiod", "Hilbert Dominant Cycle Period", {"source": "close"},
     {"period": lambda d: talib.HT_DCPERIOD(d.c)}, [TL + "HT_DCPERIOD", "John Ehlers, Rocket Science for Traders (2001)"],
     cross={"period": lambda d: pta.ht_dcperiod(d.C, talib=False)})
spec("ht_dcphase", "Hilbert Dominant Cycle Phase", {"source": "close"},
     {"phase": lambda d: talib.HT_DCPHASE(d.c)}, [TL + "HT_DCPHASE", "John Ehlers, Rocket Science for Traders (2001)"],
     cross={"phase": lambda d: pta.ht_dcphase(d.C, talib=False)})
spec("ht_phasor", "Hilbert Phasor Components", {"source": "close"},
     {"inphase": lambda d: talib.HT_PHASOR(d.c)[0], "quadrature": lambda d: talib.HT_PHASOR(d.c)[1]},
     [TL + "HT_PHASOR", "John Ehlers, Rocket Science for Traders (2001)"],
     cross={"inphase": lambda d: pta.ht_phasor(d.C, talib=False).iloc[:, 0],
            "quadrature": lambda d: pta.ht_phasor(d.C, talib=False).iloc[:, 1]})
spec("ht_sine", "Hilbert Sine Wave", {"source": "close"},
     {"sine": lambda d: talib.HT_SINE(d.c)[0], "leadsine": lambda d: talib.HT_SINE(d.c)[1]},
     [TL + "HT_SINE", "John Ehlers, Rocket Science for Traders (2001)"],
     cross={"sine": lambda d: pta.ht_sine(d.C, talib=False).iloc[:, 0],
            "leadsine": lambda d: pta.ht_sine(d.C, talib=False).iloc[:, 1]})
spec("ht_trendmode", "Hilbert Trend vs Cycle Mode", {"source": "close"},
     {"mode": lambda d: talib.HT_TRENDMODE(d.c).astype(float)}, [TL + "HT_TRENDMODE", "John Ehlers, Rocket Science for Traders (2001)"],
     "1 = trend, 0 = cycle. TA-Lib writes 0 inside its 63-bar lookback; the vector masks those bars as na.",
     cross={"mode": lambda d: pta.ht_trendmode(d.C, talib=False)}, mask_before=63)

# Specs for later batches are appended below by batch.
BATCH = {}


# ── driver ───────────────────────────────────────────────────────────────────────────────────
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
    d = Data(json.loads(raw)["rows"])
    parity_ms = int(datetime.datetime(2026, 9, 13, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    at = d.t.index(parity_ms)
    meta = {"path": "platform/frontend/tests/fixtures/binance-btcusdt-4h.json",
            "sha256": hashlib.sha256(raw).hexdigest(), "bars_in_fixture": len(d.t),
            "vector_bars": f"rows[0:{N}], computed causally from row 0",
            "parity_bar": {"index": at, "openTime": parity_ms}}
    summary = {}
    for s in SPECS:
        if only and s["study"] not in only:
            continue
        plots = {}
        for pid, fn in s["plots"].items():
            a = as_array(fn(d)).copy()
            a[np.isinf(a)] = np.nan
            a[: s["mask_before"]] = np.nan
            plots[pid] = a
        cross = {}
        for pid, fn in s["cross"].items():
            b = as_array(fn(d))
            a = plots[pid]
            both = ~np.isnan(a) & ~np.isnan(b)
            tail = both.copy()
            tail[: len(a) // 2] = False
            rel = np.abs(a - b) / np.maximum(1, np.abs(a))
            cross[pid] = {"library": PT.strip(), "first_valid": first_valid(b),
                          "max_rel_diff_all": float(rel[both].max()) if both.any() else None,
                          "max_rel_diff_second_half": float(rel[tail].max()) if tail.any() else None}
        doc = {"study": s["study"], "name": s["name"], "reference": s["primary"], "citation": s["citation"],
               "params": s["params"], "notes": s["notes"], "fixture": meta,
               "first_valid_index": {p: first_valid(a) for p, a in plots.items()},
               "at_parity_bar": {p: (None if math.isnan(a[at]) else float(a[at])) for p, a in plots.items()},
               "cross_check": cross,
               "tolerance": "1e-9 relative (Hilbert-transform studies 1e-8); null = na",
               "plots": {p: [None if math.isnan(x) else float(x) for x in a[:N]] for p, a in plots.items()}}
        with open(os.path.join(out_dir, f"{s['study']}.json"), "w") as f:
            json.dump(doc, f, indent=0)
        summary[s["study"]] = {"first": doc["first_valid_index"],
                               "cross": {p: (c["first_valid"], c["max_rel_diff_all"], c["max_rel_diff_second_half"])
                                         for p, c in cross.items()}}
    for k, v in summary.items():
        print(k, json.dumps(v))


if __name__ == "__main__":
    main()
