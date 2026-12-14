"""Bollinger Bands and Auto Fib Retracement — the two per-slot additions."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from app import ta
from app.indicators import autofib, bollinger


# --- Bollinger -----------------------------------------------------------


def test_bands_are_sma_plus_minus_two_population_stdev(btc_1h):
    out = bollinger.compute(btc_1h)
    window = btc_1h["close"].iloc[-20:]
    basis = window.mean()
    dev = 2.0 * window.std(ddof=0)       # ta.stdev is population, not sample
    assert out["basis"] == pytest.approx(basis)
    assert out["upper"] == pytest.approx(basis + dev)
    assert out["lower"] == pytest.approx(basis - dev)


def test_nearest_band_is_the_closer_one_and_signed_like_the_pivots(btc_1h):
    out = bollinger.compute(btc_1h)
    close = float(btc_1h["close"].iloc[-1])
    up = (close - out["upper"]) / out["upper"] * 100
    lo = (close - out["lower"]) / out["lower"] * 100
    assert out["nearest"] == ("Up" if abs(up) <= abs(lo) else "Low")
    assert out["nearest_dist_pct"] == pytest.approx(up if out["nearest"] == "Up" else lo)


def test_a_close_through_the_upper_band_reads_positive():
    closes = [100.0] * 30 + [130.0]
    df = pd.DataFrame({"open": closes, "high": closes, "low": closes,
                       "close": closes, "volume": 1.0})
    out = bollinger.compute(df)
    assert out["nearest"] == "Up"
    assert out["nearest_dist_pct"] > 0
    assert out["pct_b"] > 1


# --- Auto Fib --------------------------------------------------------------


def _naive_zigzag(df, deviation, depth):
    """Bar-by-bar port of TradingView's ZigZag/7, straight from the library's
    loops — the reference the vectorised version must reproduce exactly."""
    L = max(2, depth // 2)
    h, l, c = df.high.values, df.low.values, df.close.values
    thr = ta.atr(df, 10).values / c * 100 * deviation
    piv = []

    def find(src, t, is_high):
        if not L * 2 <= t:
            return None
        pp = src[t - L]
        for i in range(0, L):
            v = src[t - i]
            if (is_high and v > pp) or (not is_high and v < pp):
                return None
        for i in range(L + 1, 2 * L + 1):
            v = src[t - i]
            if (is_high and v >= pp) or (not is_high and v <= pp):
                return None
        return (t - L, float(pp))

    def found(is_high, pt, t):
        if not piv:
            piv.append({"start": pt, "end": pt, "is_high": is_high})
            return
        last = piv[-1]
        if last["is_high"] == is_high:
            if (is_high and pt[1] > last["end"][1]) or (not is_high and pt[1] < last["end"][1]):
                last["end"] = pt
            return
        if np.isnan(thr[t]):
            return
        dev = (pt[1] - last["end"][1]) / last["end"][1] * 100
        if (not last["is_high"] and dev >= thr[t]) or (last["is_high"] and dev <= -thr[t]):
            piv.append({"start": last["end"], "end": pt, "is_high": is_high})

    for t in range(len(df)):
        a = find(h, t, True)
        if a:
            found(True, a, t)
        b = find(l, t, False)
        if b:
            found(False, b, t)
    return piv


@pytest.mark.parametrize("depth", [10, 30])
@pytest.mark.parametrize("deviation", [1.0, 3.0])
def test_vectorised_zigzag_matches_the_bar_by_bar_library(btc_1h, depth, deviation):
    fast = autofib.zigzag(btc_1h, deviation, depth)
    slow = _naive_zigzag(btc_1h, deviation, depth)
    assert len(fast) >= 2
    assert fast == slow


def test_level_zero_sits_on_the_latest_pivot_and_one_on_the_previous(btc_1h):
    out = autofib.compute(btc_1h)
    piv = autofib.zigzag(btc_1h, 3.0, 30)
    assert out["levels"]["0"] == pytest.approx(piv[-1]["end"][1])
    assert out["levels"]["1"] == pytest.approx(piv[-1]["start"][1])


def test_only_the_ticked_levels_are_drawn(btc_1h):
    out = autofib.compute(btc_1h)
    assert set(out["levels"]) == {"0", "0.236", "0.382", "0.5", "0.618", "0.786", "1"}


def test_retracement_puts_the_close_on_the_fib_scale(btc_1h):
    out = autofib.compute(btc_1h)
    close = float(btc_1h["close"].iloc[-1])
    lv = out["levels"]
    implied = lv["0"] + (lv["1"] - lv["0"]) * out["retracement"]
    assert implied == pytest.approx(close)


def test_fewer_than_two_pivots_is_blank_not_a_guess():
    flat = pd.DataFrame({"open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0,
                         "volume": 1.0}, index=range(200))
    out = autofib.compute(flat)
    assert out["nearest"] is None and out["levels"] == {}
