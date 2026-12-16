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

With a third argument `--seeds 1,2,3` it instead writes TA-Lib's output on those extra synthetic seeds to the
output directory as extra_seeds.json (evidence only; not committed).
"""
import hashlib, json, os, sys

import numpy as np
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


def main():
    fixture_path, out_dir = sys.argv[1], sys.argv[2]
    if len(sys.argv) > 4 and sys.argv[3] == "--seeds":
        return extra_seeds(out_dir, [int(x) for x in sys.argv[4].split(",")])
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
