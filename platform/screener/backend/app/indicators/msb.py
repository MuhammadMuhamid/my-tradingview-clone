"""Market Structure Break — ported from "Market Structure Break & Order Block"
(EmreKb, MPL-2.0, v5 source supplied). Only the structure logic is ported; the
order-block boxes are drawing, not state, and nothing reads them.

Per bar, exactly as the script does it:

* `to_up = high >= ta.highest(len)`, `to_down = low <= ta.lowest(len)`.
* A zigzag `trend` flips down on `to_down` and up on `to_up`.
* On a flip up, the lowest low since the bar after the last `to_up` is pushed as
  a swing low; on a flip down, the highest high since the last `to_down` is
  pushed as a swing high. `h0, h1, l0, l1` are the last two of each.
* `market` flips bear when `l0 < l1 - |h0 - l1| * fib`, and bull when
  `h0 > h1 + |h1 - l0| * fib` — a new swing that breaks the previous one by a
  Fibonacci buffer (0.33 of the leg by default).

The guard. The script also holds `market` while either `l0` or `h0` is unchanged
since the last MSB, through `ta.valuewhen(ta.change(market) != 0, ...)`. That
`ta.change` is called *before* `market` is updated on the bar, and Pine's `ta.*`
functions keep the history of the values passed on each call — so it sees the
previous bar's flip, one bar late. The upshot, ported faithfully: after an MSB,
the next one cannot fire until a fresh swing high **and** a fresh swing low have
both formed.

What the screener reports per zigzag length:

* `market` and `bars_since_msb` — has structure broken, and how long ago.
* `break_level` / `dist_to_break_pct` — the level the *opposite* MSB is measured
  against with the current swings: bull -> `l0 - |h0 - l0| * fib`, bear ->
  `h0 + |h0 - l0| * fib`. Distance is in percent of price, **positive while price
  still has room, negative once price is already past it**. Past the level is not
  yet an MSB: the script only confirms one when the zigzag registers the swing.
"""

from __future__ import annotations

import math

import numpy as np
import pandas as pd

from .base import clean, require_bars

DEFAULTS = {
    "fib_factor": 0.33,
    #: Zigzag lengths per timeframe. Slots not listed compute nothing.
    "lengths": {"15m": [15, 9], "5m": [20]},
}


def structure(df: pd.DataFrame, length: int, fib: float, trace: bool = False) -> dict:
    high = df["high"].to_numpy(dtype="float64")
    low = df["low"].to_numpy(dtype="float64")
    n = len(df)

    hh = pd.Series(high).rolling(length, min_periods=length).max().to_numpy()
    ll = pd.Series(low).rolling(length, min_periods=length).min().to_numpy()
    with np.errstate(invalid="ignore"):
        to_up = high >= hh           # NaN comparisons are False, as `na` is in Pine
        to_down = low <= ll

    nan = math.nan
    highs: list[float] = [nan] * 5   # `array.new_float(5)` starts as five na
    lows: list[float] = [nan] * 5

    trend_prev = 1
    last_up = last_down = -1         # latest bar index with to_up / to_down
    market_prev = None               # final market on the previous bar
    rec_prev = None                  # value ta.change(market) saw last bar
    last_l0 = last_h0 = nan
    market_hist = np.empty(n, dtype=np.int8)
    pushes: list[tuple[int, str]] = []          # (bar, "H" | "L"), for tests

    for t in range(n):
        # ta.barssince(to_up[1]): bars since a bar whose *previous* bar was to_up.
        up_since = t - (last_up + 1) if last_up >= 0 else None
        down_since = t - (last_down + 1) if last_down >= 0 else None

        trend = trend_prev
        if trend == 1 and to_down[t]:
            trend = -1
        elif trend == -1 and to_up[t]:
            trend = 1

        if t > 0 and trend != trend_prev:          # ta.change(trend) != 0
            if trend == 1:
                span = up_since if (up_since is not None and up_since > 0) else 1
                lows.append(float(low[max(0, t - span + 1): t + 1].min()))
                pushes.append((t, "L"))
            else:
                span = down_since if (down_since is not None and down_since > 0) else 1
                highs.append(float(high[max(0, t - span + 1): t + 1].max()))
                pushes.append((t, "H"))

        h0, h1 = highs[-1], highs[-2]
        l0, l1 = lows[-1], lows[-2]

        market = 1 if market_prev is None else market_prev    # nz(market[1], 1)
        rec = market                                          # what ta.change sees
        if rec_prev is not None and rec != rec_prev:          # fires a bar late
            last_l0, last_h0 = l0, h0
        hold = (last_l0 == l0) or (last_h0 == h0)             # na == x is false
        if not hold:
            if market == 1 and l0 < l1 and l0 < l1 - abs(h0 - l1) * fib:
                market = -1
            elif market == -1 and h0 > h1 and h0 > h1 + abs(h1 - l0) * fib:
                market = 1

        market_hist[t] = market
        market_prev, rec_prev, trend_prev = market, rec, trend
        if to_up[t]:
            last_up = t
        if to_down[t]:
            last_down = t

    flips = np.flatnonzero(market_hist[1:] != market_hist[:-1]) + 1
    bars_since = int(n - 1 - flips[-1]) if len(flips) else None
    state = int(market_hist[-1])

    h0, l0 = highs[-1], lows[-1]
    level = dist = None
    if not (math.isnan(h0) or math.isnan(l0)):
        rng = abs(h0 - l0) * fib
        close = float(df["close"].iloc[-1])
        if state == 1:
            level = l0 - rng
            dist = (close - level) / close * 100.0
        else:
            level = h0 + rng
            dist = (level - close) / close * 100.0

    out = {
        "length": length,
        "market": "bull" if state == 1 else "bear",
        "bars_since_msb": bars_since,
        "msb_count": int(len(flips)),
        "h0": h0, "h1": highs[-2], "l0": l0, "l1": lows[-2],
        "break_level": level,
        "dist_to_break_pct": dist,
    }
    if trace:
        out.update(flips=[int(f) for f in flips], pushes=pushes,
                   market_hist=market_hist, highs=highs[5:], lows=lows[5:])
    return out


def compute(df: pd.DataFrame, params: dict | None = None, timeframe: str | None = None) -> dict:
    p = {**DEFAULTS, **(params or {})}
    lengths = (p.get("lengths") or {}).get(timeframe or "", [])
    if not lengths:
        return {}
    require_bars(df, max(lengths) * 3)
    fib = float(p["fib_factor"])
    return {f"zz{int(L)}": clean(structure(df, int(L), fib)) for L in lengths}
