"""Bollinger Bands — ported from TradingView's built-in (v6 source supplied).

`basis = ma(src, length)`, `dev = mult * ta.stdev(src, length)`. `ta.stdev` is
the population deviation (ddof=0), which `ta.stdev` here already matches.

The question the screener asks is "how close is price to the upper or lower
band", so the headline output is the **nearer** band and the signed distance
from the close to it, in percent of that band — the same sign convention as the
pivot columns: positive means the close is above the band.

  near the upper band from inside  -> small negative ("Up -0.3")
  through the upper band           -> positive        ("Up +0.4")
  near the lower band from inside  -> small positive  ("Low +0.2")
  through the lower band           -> negative        ("Low -0.5")

`pct_b` is TradingView's %B: 0 at the lower band, 1 at the upper.
"""

from __future__ import annotations

import pandas as pd

from .. import ta
from .base import clean, require_bars, require_volume

DEFAULTS = {"length": 20, "ma_type": "SMA", "source": "close", "mult": 2.0}


def _ma(src: pd.Series, length: int, kind: str, df: pd.DataFrame) -> pd.Series:
    if kind == "SMA":
        return ta.sma(src, length)
    if kind == "EMA":
        return ta.ema(src, length)
    if kind == "SMMA (RMA)":
        return ta.rma(src, length)
    if kind == "WMA":
        weights = pd.Series(range(1, length + 1), dtype="float64")
        return src.rolling(length, min_periods=length).apply(
            lambda w: (w * weights.values).sum() / weights.sum(), raw=True)
    if kind == "VWMA":
        require_volume(df)
        vol = df["volume"].astype("float64")
        return ta.sma(src * vol, length) / ta.sma(vol, length)
    raise ValueError(f"unknown Bollinger basis MA type: {kind!r}")


def compute(df: pd.DataFrame, params: dict | None = None) -> dict:
    p = {**DEFAULTS, **(params or {})}
    length, mult = int(p["length"]), float(p["mult"])
    require_bars(df, length + 1)

    src = ta.source(df, p["source"])
    basis = _ma(src, length, p["ma_type"], df)
    dev = mult * ta.stdev(src, length)
    upper, lower = basis + dev, basis - dev

    close = float(df["close"].iloc[-1])
    up, lo, mid = ta.last(upper), ta.last(lower), ta.last(basis)
    if up is None or lo is None:
        return clean({"upper": None, "lower": None, "basis": None,
                      "nearest": None, "nearest_dist_pct": None})

    def dist(level: float) -> float:
        return (close - level) / level * 100.0

    up_pct, lo_pct = dist(up), dist(lo)
    nearest = "Up" if abs(up_pct) <= abs(lo_pct) else "Low"
    width = up - lo

    return clean({
        "upper": up,
        "lower": lo,
        "basis": mid,
        "upper_dist_pct": up_pct,
        "lower_dist_pct": lo_pct,
        "nearest": nearest,
        "nearest_dist_pct": up_pct if nearest == "Up" else lo_pct,
        "pct_b": None if width == 0 else (close - lo) / width,
        "bandwidth_pct": None if not mid else width / mid * 100.0,
    })
