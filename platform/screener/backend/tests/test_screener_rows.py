"""R20-02: rows for an account's own universe, scored from Platform-supplied bars.

The same indicator, strategy, pivot and score code as the shared table: given
the very bars the table used, the numbers are identical. Nothing is fetched or
stored for these rows.
"""

from __future__ import annotations

import math

import pytest

from .test_venues import coinbase_client  # noqa: F401  (fixture)

KEY = "instrument:v1:KRAKEN:spot:BTC:USD:USD:spot"
MARKET = {"venue": "KRAKEN", "market_type": "spot", "symbol": "BTCUSD", "label": "Kraken"}


def _series(svc, symbol: str, fetched_at: int) -> dict:
    out = {}
    for tf in svc.config.active_timeframes():
        df = svc.cache.get(symbol, tf)
        out[tf] = {"fetched_at": fetched_at, "bars": [
            [int(r.ts), r.open, r.high, r.low, r.close, r.volume] for r in df.itertuples()]}
    return out


def _same(a, b) -> bool:
    if isinstance(a, float) and isinstance(b, float):
        return (math.isnan(a) and math.isnan(b)) or math.isclose(a, b, rel_tol=1e-12, abs_tol=1e-12)
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return a == b


def test_supplied_bars_score_exactly_like_the_shared_table(coinbase_client):
    svc = coinbase_client.app.state.service
    table = next(r for r in coinbase_client.get("/api/screener").json()["rows"] if r["symbol"] == "BTC/USD")
    fetched = max(s["fetched_at"] for s in table["series"].values())
    response = coinbase_client.post("/api/screener/rows", json={
        "items": [{"key": KEY, "market": MARKET, "volume": True, "series": _series(svc, "BTC/USD", fetched)}]})
    assert response.status_code == 200, response.text
    row = response.json()["rows"][0]
    assert row["symbol"] == KEY and row["state"] == table["state"] == "ok"
    for field in ("price", "change_24h_pct", "indicators", "score", "strategy", "mtf", "pivots"):
        if field == "strategy":
            # Series provenance differs only in identity; the evaluation is the same.
            a = {k: v for k, v in row[field].items() if k != "series"}
            b = {k: v for k, v in table[field].items() if k != "series"}
            assert _same(a, b), field
        else:
            assert _same(row[field], table[field]), field
    assert row["market"]["venue"] == "KRAKEN" and row["market"]["instrument_id"] == KEY
    assert row["market"]["symbol"] == "BTCUSD"
    # R22-04: the settings the rows were scored with travel with them — the
    # same block the shared table carries — so an own list never waits on it.
    snapshot = coinbase_client.get("/api/screener").json()
    settings = response.json()["settings"]
    assert set(settings) == {"indicators", "strategy", "scoring"}
    for key in settings:
        assert settings[key] == snapshot[key], key


def test_a_market_without_traded_volume_refuses_volume_indicators_by_name(coinbase_client):
    svc = coinbase_client.app.state.service
    series = _series(svc, "BTC/USD", 1)
    fx = {"venue": "OANDA", "market_type": "fx_pair", "symbol": "EURUSD", "label": "OANDA"}
    response = coinbase_client.post("/api/screener/rows", json={"items": [
        {"key": "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash", "market": fx, "volume": False, "series": series}]})
    assert response.status_code == 200, response.text
    row = response.json()["rows"][0]
    assert "vfi" not in row["indicators"]
    assert row["errors"]["vfi"] == "needs traded volume; this market's prices carry none"
    # OHLC-only indicators still run on the same bars.
    assert {"ema", "rsi", "macd", "adx", "supertrend"} <= set(row["indicators"])
    assert row["state"] == "partial"
    # The strategy names the volume rules it could not evaluate instead of failing them silently.
    unavailable = {name for slot in row["strategy"]["series"].values() for name in slot["unavailable"]}
    assert {"vfi", "vwap"} <= unavailable
    assert row["score"] is not None


def test_session_breaks_are_kept_and_forming_bars_dropped(coinbase_client):
    svc = coinbase_client.app.state.service
    series = _series(svc, "BTC/USD", 1)
    tf = svc.config.active_timeframes()[0]
    bars = series[tf]["bars"]
    series[tf]["bars"] = bars[:100] + bars[110:]          # a session break: nothing re-timed or filled
    as_of = bars[-1][0] + 1                               # the newest bar is still forming
    stock = {"venue": "NASDAQ", "market_type": "stock", "symbol": "AAPL", "label": "Nasdaq", "omits_empty_bars": True}
    response = coinbase_client.post("/api/screener/rows", json={"as_of": as_of, "items": [
        {"key": "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash", "market": stock, "volume": True, "series": series}]})
    assert response.status_code == 200, response.text
    row = response.json()["rows"][0]
    assert row["series"][tf]["bars"] == len(bars) - 10 - 1
    assert row["series"][tf]["last_bar_ts"] == bars[-2][0]


@pytest.mark.parametrize("mutate, message", [
    (lambda b: b.update(items=[]), "items must hold"),
    (lambda b: b.update(items=[{**b["items"][0], "key": "BTCUSD"}]), "canonical instrument id"),
    (lambda b: b["items"][0]["market"].update(market_type="index"), "not supported"),
    (lambda b: b["items"][0]["market"].update(venue="kraken"), "venue is invalid"),
    (lambda b: b["items"][0]["series"].update({"1w": {"bars": []}}), "timeframes"),
])
def test_malformed_supplied_rows_are_refused(coinbase_client, mutate, message):
    svc = coinbase_client.app.state.service
    body = {"items": [{"key": KEY, "market": dict(MARKET), "volume": True, "series": _series(svc, "BTC/USD", 1)}]}
    mutate(body)
    response = coinbase_client.post("/api/screener/rows", json=body)
    assert response.status_code == 400 and message in response.text, response.text


@pytest.mark.parametrize("mutate, message", [
    (lambda bars: bars.reverse(), "ascend"),
    (lambda bars: bars[5].__setitem__(2, 1e-9), "OHLC"),
])
def test_malformed_bars_are_refused_for_that_series_only(coinbase_client, mutate, message):
    """Review M2: one market's bad bars never fail the other markets of the scan."""
    svc = coinbase_client.app.state.service
    bad = _series(svc, "BTC/USD", 1)
    tf = next(iter(bad))
    mutate(bad[tf]["bars"])
    other = "instrument:v1:KRAKEN:spot:ETH:USD:USD:spot"
    response = coinbase_client.post("/api/screener/rows", json={"items": [
        {"key": KEY, "market": dict(MARKET), "volume": True, "series": bad},
        {"key": other, "market": {**MARKET, "symbol": "ETHUSD"}, "volume": True, "series": _series(svc, "BTC/USD", 1)},
    ]})
    assert response.status_code == 200, response.text
    rows = {r["symbol"]: r for r in response.json()["rows"]}
    refused = rows[KEY]["series"][tf]
    assert refused["stale"] and message in refused["failure"]["detail"], refused
    assert all(not s.get("failure") for s in rows[other]["series"].values())
    assert rows[other]["score"] is not None


def test_failed_series_is_reported_not_scored(coinbase_client):
    svc = coinbase_client.app.state.service
    series = {tf: {"failure": "Needs your connection", "fetched_at": None} for tf in svc.config.active_timeframes()}
    response = coinbase_client.post("/api/screener/rows", json={
        "items": [{"key": KEY, "market": MARKET, "volume": True, "series": series}]})
    row = response.json()["rows"][0]
    assert row["state"] == "no_data" and row["score"] is None
    assert all(s["stale"] and s["failure"] for s in row["series"].values())


def test_performance_is_read_from_the_longest_series_and_volume(coinbase_client):
    svc = coinbase_client.app.state.service
    tfs = svc.config.active_timeframes()
    row = next(r for r in coinbase_client.get("/api/screener").json()["rows"] if r["symbol"] == "BTC/USD")
    df = svc.cache.get("BTC/USD", tfs[-1])
    step = df["ts"].iloc[1] - df["ts"].iloc[0]
    last_close = int(df["ts"].iloc[-1]) + step
    earlier = df[df["ts"] + step <= last_close - 7 * 86_400_000]["close"].iloc[-1]
    assert math.isclose(row["change_7d_pct"], (df["close"].iloc[-1] / earlier - 1) * 100, rel_tol=1e-12)
    span_days = (last_close - int(df["ts"].iloc[0]) - step) / 86_400_000
    assert (row["change_30d_pct"] is None) == (span_days < 30)
    short = svc.cache.get("BTC/USD", tfs[0])
    s_step = short["ts"].iloc[1] - short["ts"].iloc[0]
    recent = short[short["ts"] + s_step > int(short["ts"].iloc[-1]) + s_step - 86_400_000]
    assert math.isclose(row["turnover_24h"], float((recent["close"] * recent["volume"]).sum()), rel_tol=1e-12)


def test_no_traded_volume_means_no_turnover(coinbase_client):
    svc = coinbase_client.app.state.service
    fx = {"venue": "OANDA", "market_type": "fx_pair", "symbol": "EURUSD", "label": "OANDA"}
    row = coinbase_client.post("/api/screener/rows", json={"items": [
        {"key": "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash", "market": fx, "volume": False,
         "series": _series(svc, "BTC/USD", 1)}]}).json()["rows"][0]
    assert row["turnover_24h"] is None and row["change_7d_pct"] is not None


def test_rows_carry_the_shared_freshness_rule(coinbase_client):
    svc = coinbase_client.app.state.service
    series = _series(svc, "BTC/USD", 1)
    newest = max(block["bars"][-1][0] for block in series.values())
    current = coinbase_client.post("/api/screener/rows", json={"as_of": newest + 60_000, "items": [
        {"key": KEY, "market": MARKET, "volume": True, "series": series}]}).json()["rows"][0]
    assert current["freshness"]["state"] == "current", current["freshness"]
    fetched = newest + 60_000
    series = _series(svc, "BTC/USD", fetched)
    later = coinbase_client.post("/api/screener/rows", json={"as_of": fetched + 10 * 86_400_000, "items": [
        {"key": KEY, "market": MARKET, "volume": True, "series": series}]}).json()["rows"][0]
    assert later["freshness"]["state"] == "stale" and later["freshness"]["reason"]
