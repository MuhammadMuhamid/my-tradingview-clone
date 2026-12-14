"""Auto Fib Retracement — ported from TradingView's built-in (v6 source supplied).

The levels hang off the **last zigzag leg**, and the zigzag is TradingView's
`ZigZag/7` library. Its rules, as ported here:

* `depth` is halved: a pivot needs `L = max(2, floor(depth / 2))` bars on each
  side. With the user's Depth 30 that is 15.
* A pivot high at bar `p` is confirmed on bar `p + L`, once `L` newer bars have
  not exceeded it (ties allowed) and the `L` older bars were all strictly lower
  (ties not allowed). Lows mirror that. Highs are tested before lows on a bar.
* The deviation threshold is **dynamic**, recomputed every bar as
  `atr(10) / close * 100 * Deviation`, using the bar on which the pivot is
  *confirmed*, not the pivot bar itself.
* A pivot in the same direction as the last one only extends it, and only if it
  is more extreme. A pivot in the opposite direction starts a new leg only if it
  moved at least the threshold, in percent, from the last pivot's price.

The script then draws, with Reverse off:
`start = last.end`, `end = last.start`,
`height = (start > end ? -1 : 1) * |start - end|`, `level(m) = start + height*m`.
So level 0 sits on the most recent pivot and level 1 on the one before.

TradingView raises a runtime error with fewer than two pivots; here that is a
blank result, never a guess.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
from numpy.lib.stride_tricks import sliding_window_view

from .. import ta
from .base import clean, require_bars

#: The user's settings panel: Deviation 3, Depth 30, Reverse off, and the seven
#: ticked levels. 0.65 and every extension are unticked there.
DEFAULTS = {
    "deviation": 3.0,
    "depth": 30,
    "reverse": False,
    "levels": [0.0, 0.236, 0.382, 0.5, 0.618, 0.786, 1.0],
    "atr_length": 10,
}


def _confirmed_pivots(values: np.ndarray, L: int, is_high: bool) -> np.ndarray:
    """Boolean per bar `t`: a pivot at `t - L` is confirmed on bar `t`."""
    n = len(values)
    out = np.zeros(n, dtype=bool)
    if n < 2 * L + 1:
        return out
    # Window k covers bars k .. k + 2L; its pivot candidate is bar k + L,
    # confirmed on bar k + 2L.
    win = sliding_window_view(values, 2 * L + 1)
    centre = win[:, L]
    older = win[:, :L]
    newer = win[:, L + 1:]
    if is_high:
        ok = (newer.max(axis=1) <= centre) & (older.max(axis=1) < centre)
    else:
        ok = (newer.min(axis=1) >= centre) & (older.min(axis=1) > centre)
    out[2 * L:] = ok
    return out


def zigzag(df: pd.DataFrame, deviation: float, depth: int, atr_length: int = 10) -> list[dict]:
    """The zigzag's pivots, oldest first: `{start, end, is_high}` with bar indexes."""
    L = max(2, depth // 2)
    high = df["high"].to_numpy(dtype="float64")
    low = df["low"].to_numpy(dtype="float64")
    close = df["close"].to_numpy(dtype="float64")
    thr = (ta.atr(df, atr_length).to_numpy(dtype="float64") / close) * 100.0 * deviation

    hi_on = _confirmed_pivots(high, L, True)
    lo_on = _confirmed_pivots(low, L, False)

    pivots: list[dict] = []

    def found(is_high: bool, idx: int, price: float, t: int) -> None:
        if not pivots:
            pivots.append({"start": (idx, price), "end": (idx, price), "is_high": is_high})
            return
        last = pivots[-1]
        last_price = last["end"][1]
        if last["is_high"] == is_high:
            if (is_high and price > last_price) or (not is_high and price < last_price):
                last["end"] = (idx, price)
            return
        threshold = thr[t]
        if np.isnan(threshold):
            return                    # Pine: comparing against na is false
        dev = (price - last_price) / last_price * 100.0
        if (not last["is_high"] and dev >= threshold) or (last["is_high"] and dev <= -threshold):
            pivots.append({"start": last["end"], "end": (idx, price), "is_high": is_high})

    for t in np.flatnonzero(hi_on | lo_on):
        if hi_on[t]:
            found(True, int(t - L), float(high[t - L]), int(t))
        if lo_on[t]:
            found(False, int(t - L), float(low[t - L]), int(t))
    return pivots


def _label(m: float) -> str:
    return "0" if m == 0 else "1" if m == 1 else f"{m:g}"


def compute(df: pd.DataFrame, params: dict | None = None) -> dict:
    p = {**DEFAULTS, **(params or {})}
    depth = int(p["depth"])
    require_bars(df, max(2, depth // 2) * 2 + 2)

    pivots = zigzag(df, float(p["deviation"]), depth, int(p["atr_length"]))
    empty = {"levels": {}, "nearest": None, "nearest_dist_pct": None,
             "leg": None, "retracement": None, "pivots": len(pivots)}
    if len(pivots) < 2:
        return clean(empty)

    last = pivots[-1]
    start_price = last["start"][1] if p["reverse"] else last["end"][1]
    end_price = last["end"][1] if p["reverse"] else last["start"][1]
    height = (-1.0 if start_price > end_price else 1.0) * abs(start_price - end_price)
    if height == 0:
        return clean(empty)

    levels = {_label(float(m)): start_price + height * float(m) for m in p["levels"]}
    close = float(df["close"].iloc[-1])
    dists = {name: (close - price) / price * 100.0 for name, price in levels.items()}
    nearest = min(dists, key=lambda k: abs(dists[k]))

    return clean({
        "levels": levels,
        "nearest": nearest,
        "nearest_dist_pct": dists[nearest],
        # The leg the levels are drawn on: "up" ended at a high, "down" at a low.
        "leg": "up" if last["is_high"] else "down",
        # Where the close sits in fib terms: 0 at the latest pivot, 1 at the one
        # before. 0.5 is halfway back; above 1 means the leg is fully undone.
        "retracement": (close - start_price) / height,
        "leg_start_price": end_price,
        "leg_end_price": start_price,
        "leg_end_bars_ago": len(df) - 1 - last["end"][0],
        "pivots": len(pivots),
    })
