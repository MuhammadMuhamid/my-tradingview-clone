"""RSI — §4.2. Wilder's smoothing (`ta.rma`), matching the Pine reference."""

from __future__ import annotations

import pandas as pd

from .. import ta
from .base import clean, require_bars

DEFAULTS = {
    "length": 14,
    "source": "close",
    "oversold": 30.0,
    "overbought": 70.0,
    #: EMA drawn *on the RSI series*, not on price — the yellow line on the
    #: user's pane. RSI above it reads as momentum trending up.
    "ema_length": 21,
    #: A second, slower smoothing MA on the RSI — the "Smoothing MA: EMA,
    #: MA length 50" setting on the user's RSI pane.
    "ma_length": 50,
}


def _ema_on_rsi(series: pd.Series, length: int) -> tuple[pd.Series | None, float | None]:
    """EMA of the RSI series itself, reindexed back onto the bar index.

    The RSI opens with `length` NaNs, so its EMA needs that many bars again
    before it seeds. Not enough history is a blank line, not a zero.
    """
    valid = series.dropna()
    if len(valid) < length:
        return None, None
    line = ta.ema(valid, length).reindex(series.index)
    return line, ta.last(line)


def _side_and_cross(series: pd.Series, line: pd.Series | None, now, line_now):
    """Which side of `line` the RSI is on, and bars since it last swapped."""
    if now is None or line_now is None or line is None:
        return None, None
    above = series > line
    both = series.notna() & line.notna()
    crossed = above.ne(above.shift(1)) & both & both.shift(1).fillna(False)
    return ("bull" if now > line_now else "bear"), ta.bars_since(crossed)


def compute(df: pd.DataFrame, params: dict | None = None) -> dict:
    p = {**DEFAULTS, **(params or {})}
    length = int(p["length"])
    ema_length = int(p["ema_length"])
    ma_length = int(p["ma_length"])
    require_bars(df, length + 2)

    series = ta.rsi(ta.source(df, p["source"]), length)
    now = ta.last(series)
    prev = ta.last(series, 1)

    state = None
    if now is not None:
        if now < float(p["oversold"]):
            state = "oversold"
        elif now > float(p["overbought"]):
            state = "overbought"
        else:
            state = "neutral"

    rsi_ema, ema_now = _ema_on_rsi(series, ema_length)
    ema_state, bars_since_ema_cross = _side_and_cross(series, rsi_ema, now, ema_now)

    rsi_ma, ma_now = _ema_on_rsi(series, ma_length)
    ma_state, bars_since_ma_cross = _side_and_cross(series, rsi_ma, now, ma_now)

    # Candles the RSI has spent above its MA since it last crossed up, counting
    # the cross candle itself — so a cross on the latest closed bar reads 1, not
    # 0. 0 is reserved for "RSI is below the MA". Measured as the run length of
    # `rsi > ma` ending on the last bar, which also gives a number when the RSI
    # has been above for the whole visible history and no cross is on record.
    bars_above_ma = None
    if ma_state is not None:
        above = (series > rsi_ma).to_numpy()[::-1]
        bars_above_ma = int(above.argmin()) if not above.all() else int(above.sum())

    return clean({
        "rsi": now,
        "rsi_prev": prev,
        "slope": None if now is None or prev is None else now - prev,
        "state": state,
        "rsi_ema": ema_now,
        "ema_length": ema_length,
        "ema_dist": None if ema_state is None else now - ema_now,
        "ema_state": ema_state,
        "bars_since_ema_cross": bars_since_ema_cross,
        "rsi_ma": ma_now,
        "ma_length": ma_length,
        "ma_state": ma_state,
        "bars_since_ma_cross": bars_since_ma_cross,
        "bars_above_ma": bars_above_ma,
    })
