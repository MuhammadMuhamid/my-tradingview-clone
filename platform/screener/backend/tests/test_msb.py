"""Market Structure Break — the structure logic of EmreKb's MSB-OB script."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from app.indicators import msb


def _bars(path: list[float], wick: float = 0.2) -> pd.DataFrame:
    close = np.asarray(path, dtype="float64")
    return pd.DataFrame({
        "open": close, "high": close + wick, "low": close - wick,
        "close": close, "volume": 1.0,
    })


def _zig(points: list[float], steps: int = 12) -> list[float]:
    out: list[float] = []
    for a, b in zip(points, points[1:]):
        out.extend(np.linspace(a, b, steps, endpoint=False))
    out.append(points[-1])
    return out


def test_a_lower_low_through_the_buffer_breaks_structure_bearish():
    # Rising swings, then a collapse well below the last higher low, then a
    # bounce so the zigzag registers the new low.
    path = _zig([100, 110, 104, 116, 108, 122, 112, 90, 100, 95], steps=12)
    out = msb.structure(_bars(path), length=5, fib=0.33)
    assert out["market"] == "bear"
    assert out["bars_since_msb"] is not None
    assert out["msb_count"] >= 1


def test_a_higher_high_through_the_buffer_breaks_structure_bullish():
    path = _zig([120, 110, 116, 104, 112, 98, 108, 130, 120, 125], steps=12)
    out = msb.structure(_bars(path), length=5, fib=0.33)
    assert out["market"] == "bull"


def test_after_an_msb_the_next_needs_a_fresh_high_and_a_fresh_low(btc_1h):
    """The script's valuewhen/ta.change guard, ported. Between consecutive MSBs
    there must be at least one new swing high and one new swing low pushed
    after the bar following the earlier MSB."""
    for length in (9, 15, 20):
        tr = msb.structure(btc_1h, length, 0.33, trace=True)
        flips = tr["flips"]
        assert len(flips) >= 2, "fixture should produce several MSBs"
        for a, b in zip(flips, flips[1:]):
            kinds = {k for t, k in tr["pushes"] if a + 1 < t <= b}
            assert kinds == {"H", "L"}, (length, a, b, kinds)


def test_the_guard_suppresses_msbs_the_unguarded_rule_would_fire(btc_1h):
    import inspect
    src = inspect.getsource(msb.structure)
    src = src.replace("hold = (last_l0 == l0) or (last_h0 == h0)", "hold = False")
    src = src.replace("def structure(", "def unguarded(")
    ns: dict = {}
    exec(src, msb.__dict__, ns)
    guarded = msb.structure(btc_1h, 9, 0.33)["msb_count"]
    unguarded = ns["unguarded"](btc_1h, 9, 0.33)["msb_count"]
    assert guarded < unguarded


@pytest.mark.parametrize("length", [9, 15, 20])
def test_break_distance_is_positive_while_price_has_room(btc_1h, length):
    out = msb.structure(btc_1h, length, 0.33)
    close = float(btc_1h["close"].iloc[-1])
    rng = abs(out["h0"] - out["l0"]) * 0.33
    if out["market"] == "bull":
        level = out["l0"] - rng
        assert out["dist_to_break_pct"] == pytest.approx((close - level) / close * 100)
    else:
        level = out["h0"] + rng
        assert out["dist_to_break_pct"] == pytest.approx((level - close) / close * 100)
    assert out["break_level"] == pytest.approx(level)


def test_lengths_are_chosen_per_timeframe(btc_1h):
    params = {"lengths": {"15m": [15, 9], "5m": [20]}}
    assert set(msb.compute(btc_1h, params, timeframe="15m")) == {"zz15", "zz9"}
    assert set(msb.compute(btc_1h, params, timeframe="5m")) == {"zz20"}
    assert msb.compute(btc_1h, params, timeframe="1h") == {}


def test_longer_zigzag_finds_fewer_swings(btc_1h):
    short = msb.structure(btc_1h, 9, 0.33, trace=True)
    long_ = msb.structure(btc_1h, 20, 0.33, trace=True)
    assert len(long_["highs"]) < len(short["highs"])
