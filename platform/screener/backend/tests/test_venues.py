"""DATA-06: the Scanner runs on reachable Spot venues, and says which one.

Binance answers HTTP 451 from some hosts (the US preview among them), so the
Screener was empty there. The market is now an allowlisted Spot exchange
(Coinbase by default; Binance and Kraken by SCREENER_EXCHANGE), every row and
the snapshot name the venue the numbers were computed from, and the pattern
detectors accept caller-supplied bars of any compatible market type (R20-01).
No network: a fake feed with the venue's own exchange id.
"""

from __future__ import annotations

import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from app import config as cfgmod
from app.api import create_app
from app.config import ConfigError, ConfigStore
from app.exchange import (
    DERIVED_NATIVE_BAR_CAP, SPOT_EXCHANGES, CcxtFeed, aggregate_bars, venue_for,
)
from app.service import ScreenerService
from app.store import OhlcvStore
from tests.fakes import FakeFeed

HOUR = 3_600_000
COINBASE_SYMBOLS = ["BTC/USD", "ETH/USD", "SOL/USD"]


def store_for(tmp_path, monkeypatch, exchange: str | None) -> ConfigStore:
    if exchange is None:
        monkeypatch.delenv(cfgmod.EXCHANGE_ENV, raising=False)
    else:
        monkeypatch.setenv(cfgmod.EXCHANGE_ENV, exchange)
    return ConfigStore(user_path=tmp_path / "user.json")


# --- config: which venue, which symbols ---------------------------------------


def test_shipped_default_is_coinbase_spot_with_its_own_usd_pairs(tmp_path, monkeypatch):
    cfg = store_for(tmp_path, monkeypatch, None)
    assert cfg.doc["exchange"] == "coinbaseexchange"
    assert venue_for(cfg.doc["exchange"]) == "COINBASE"
    assert "BTC/USD" in cfg.doc["symbols"]
    assert all(symbol.endswith("/USD") for symbol in cfg.doc["symbols"]), "never a Binance */USDT list"


def test_screener_exchange_selects_an_allowlisted_venue_only(tmp_path, monkeypatch):
    kraken = store_for(tmp_path, monkeypatch, "kraken")
    assert kraken.doc["exchange"] == "kraken"
    assert "BTC/USD" in kraken.doc["symbols"]
    binance = store_for(tmp_path, monkeypatch, "binance")
    assert binance.doc["symbols"][0] == "BTC/USDT"
    for refused in ("binanceusdm", "krakenfutures", "ftx"):
        with pytest.raises(ConfigError, match="not an allowlisted Spot exchange"):
            store_for(tmp_path, monkeypatch, refused)


def test_user_symbol_lists_are_kept_per_venue(tmp_path, monkeypatch):
    coinbase = store_for(tmp_path, monkeypatch, "coinbaseexchange")
    coinbase.update({"symbols": ["BTC/USD", "DOGE/USD"]})
    saved = json.loads((tmp_path / "user.json").read_text())
    assert saved["symbols_by_exchange"] == {"coinbaseexchange": ["BTC/USD", "DOGE/USD"]}
    assert "symbols" not in saved
    # Another venue never resolves Coinbase's list.
    assert store_for(tmp_path, monkeypatch, "kraken").doc["symbols"][0] == "BTC/USD"
    assert "DOGE/USD" not in store_for(tmp_path, monkeypatch, "kraken").doc["symbols"]
    assert store_for(tmp_path, monkeypatch, "coinbaseexchange").doc["symbols"] == ["BTC/USD", "DOGE/USD"]


def test_a_legacy_top_level_symbol_override_applies_to_binance_only(tmp_path, monkeypatch):
    (tmp_path / "user.json").write_text(json.dumps({"symbols": ["BTC/USDT", "ETH/USDT"]}))
    assert store_for(tmp_path, monkeypatch, "binance").doc["symbols"] == ["BTC/USDT", "ETH/USDT"]
    assert "BTC/USDT" not in store_for(tmp_path, monkeypatch, "coinbaseexchange").doc["symbols"]


# --- the service on a Coinbase fixture: populated rows, honest identity -------


@pytest.fixture
def coinbase_client(tmp_path, monkeypatch):
    from app import service as svcmod

    monkeypatch.setattr(svcmod, "PRESETS_PATH", tmp_path / "presets.json")
    cfg = store_for(tmp_path, monkeypatch, "coinbaseexchange")
    cfg.update({"symbols": COINBASE_SYMBOLS, "data": {"fetch_bars": 700}})
    feed = FakeFeed(COINBASE_SYMBOLS)
    feed.id = "coinbaseexchange"
    svc = ScreenerService(config=cfg, feed=feed, store=OhlcvStore(tmp_path / "ohlcv.sqlite"))
    with TestClient(create_app(service=svc, schedule=False)) as client:
        client.feed = feed  # type: ignore[attr-defined]
        yield client


def test_coinbase_screener_rows_are_populated_and_name_coinbase(coinbase_client):
    body = coinbase_client.get("/api/screener").json()
    assert body["exchange"] == "coinbaseexchange"
    assert body["market"]["venue"] == "COINBASE"
    assert body["market"]["label"] == "Coinbase"
    assert body["market"]["spot"] is True and body["market"]["market_type"] == "spot"
    assert [row["symbol"] for row in body["rows"]] == COINBASE_SYMBOLS
    for row in body["rows"]:
        assert row["state"] == "ok", row.get("errors")
        assert row["price"] is not None
        assert set(row["indicators"]) == {
            "ema", "rsi", "macd", "adx", "vfi", "supertrend", "sr", "candles", "classical",
        }
        assert row["market"]["venue"] == "COINBASE"
        assert row["market"]["native_symbol"] == row["symbol"]
        assert "BINANCE" not in json.dumps(row["market"]).upper()
    health = coinbase_client.get("/api/health").json()
    assert health["data"] == "ready" and health["resolved"] == 3
    assert health["market"]["venue"] == "COINBASE"


# --- the ccxt adapter: derived timeframes, history caps, rate limiting ---------


class FakeClient:
    """A ccxt client double: records calls, publishes a timeframe set."""

    def __init__(self, timeframes: dict[str, str], step: int, newest: int):
        self.timeframes = timeframes
        self.options: dict = {}
        self.calls: list[tuple[str, int | None, int]] = []
        self._step = step
        self._newest = newest

    async def fetch_ohlcv(self, symbol, timeframe, since=None, limit=100):
        self.calls.append((timeframe, since, limit))
        end = self._newest if since is None else min(self._newest, since + (limit - 1) * self._step)
        start = end - (limit - 1) * self._step
        return [[t, 100.0, 101.0, 99.0, 100.5, 1.0] for t in range(start, end + 1, self._step)]

    async def close(self):
        return None


def feed_with(exchange: str, client: FakeClient) -> CcxtFeed:
    feed = CcxtFeed.__new__(CcxtFeed)
    feed.id = exchange
    feed._client = client
    feed._markets = None
    return feed


def test_a_timeframe_the_venue_lacks_is_built_exactly_from_its_native_bars():
    rows = [[t * HOUR, 10.0 + t, 20.0 + t, 1.0 + t, 11.0 + t, 1.0] for t in range(0, 12)]
    four_hour = aggregate_bars(rows, "4h")
    # The oldest bucket is dropped (a window may start inside it).
    assert [row[0] for row in four_hour] == [4 * HOUR, 8 * HOUR]
    assert four_hour[0] == [4 * HOUR, 14.0, 27.0, 5.0, 18.0, 4.0]


def test_coinbase_4h_is_derived_from_1h_with_a_bounded_number_of_requests():
    newest = 1_797_408_000_000  # a 4h boundary
    client = FakeClient({"1m": "60", "5m": "300", "15m": "900", "1h": "3600", "6h": "21600", "1d": "86400"},
                        HOUR, newest)
    feed = feed_with("coinbaseexchange", client)
    rows = asyncio.run(feed.fetch_ohlcv("BTC/USD", "4h", 1800))
    assert {call[0] for call in client.calls} == {"1h"}, "built from 1h, the largest native divisor"
    assert all(call[2] <= SPOT_EXCHANGES["coinbaseexchange"]["page_cap"] for call in client.calls)
    assert len(client.calls) == DERIVED_NATIVE_BAR_CAP // 300, "native read is capped"
    assert all(row[0] % (4 * HOUR) == 0 for row in rows)
    # 2400 1h bars ending on a 4h open: 599 whole 4h bars, the forming one (the
    # cache drops it as not closed), and a partial oldest bucket that is dropped.
    assert len(rows) == 600
    assert rows[-1][0] == newest and rows[-2][5] == 4.0


def test_kraken_serves_its_720_bars_and_never_asks_for_history_that_does_not_exist():
    client = FakeClient({"1h": "60"}, HOUR, 1_797_408_000_000)
    feed = feed_with("kraken", client)
    rows = asyncio.run(feed.fetch_ohlcv("BTC/USD", "1h", 1800))
    assert client.calls == [("1h", None, 720)]
    assert len(rows) == 720


def test_every_allowlisted_venue_is_a_rate_limited_spot_client(monkeypatch):
    import ccxt.async_support as ccxt_async

    for exchange in SPOT_EXCHANGES:
        received: dict = {}

        class Client:
            options: dict = {}

            def __init__(self, config):
                received.update(config)

        monkeypatch.setattr(ccxt_async, exchange, Client)
        feed = CcxtFeed(exchange)
        assert feed.id == exchange
        assert received["enableRateLimit"] is True
        assert received["options"]["defaultType"] == "spot"


# --- pattern detectors: explicit venue provenance -----------------------------


def _pattern_body(feed: FakeFeed, **overrides):
    rows = feed.series("BTC/USD", "1h", 90)
    candles = [{"open_time": int(r[0]), "open": r[1], "high": r[2], "low": r[3], "close": r[4],
                "close_time": int(r[0]) + HOUR - 1} for r in rows]
    body = {"venue": "COINBASE", "market_type": "spot", "symbol": "BTCUSD", "timeframe": "1h",
            "as_of": candles[-2]["close_time"], "candles": candles}
    body.update(overrides)
    return body


@pytest.mark.parametrize("path", ["/api/patterns/analyze", "/api/classical-patterns/analyze"])
def test_pattern_analysis_runs_on_coinbase_spot_and_echoes_its_provenance(coinbase_client, path):
    body = _pattern_body(coinbase_client.feed)
    response = coinbase_client.post(path, json=body)
    assert response.status_code == 200, response.text
    source = response.json()["source"]
    assert source["venue"] == "COINBASE"
    assert source["market_type"] == "spot"
    assert source["symbol"] == "BTCUSD"
    assert source["ohlc"] == "caller_supplied_coinbase_spot"
    assert source["closed_bars_analyzed"] == 89


@pytest.mark.parametrize("path", ["/api/patterns/analyze", "/api/classical-patterns/analyze"])
@pytest.mark.parametrize("override", [
    {"market_type": "future"}, {"market_type": "index"}, {"market_type": "continuous_future"},
    {"market_type": "SPOT"}, {"venue": ""}, {"venue": "1BAD"}, {"symbol": "BTC/USD"}, {"symbol": ""},
])
def test_pattern_analysis_refuses_unknown_market_types_and_malformed_identity(coinbase_client, path, override):
    response = coinbase_client.post(path, json=_pattern_body(coinbase_client.feed, **override))
    assert response.status_code == 422


# ── R20-01: compatible markets beyond crypto spot ─────────────────────────────

def _strip(result: dict) -> dict:
    return {k: v for k, v in result.items() if k != "source"}


@pytest.mark.parametrize("path", ["/api/patterns/analyze", "/api/classical-patterns/analyze"])
@pytest.mark.parametrize("identity", [
    {"venue": "NASDAQ", "market_type": "stock", "symbol": "AAPL"},
    {"venue": "ARCA", "market_type": "etf", "symbol": "SPY"},
    {"venue": "OANDA", "market_type": "fx_pair", "symbol": "EURUSD"},
    {"venue": "OANDA", "market_type": "commodity", "symbol": "XAUUSD"},
    {"venue": "GATEIO", "market_type": "perpetual", "symbol": "BTCUSDT"},
    {"venue": "OKX", "market_type": "spot", "symbol": "BTCUSDT"},
    {"venue": "BRK", "market_type": "stock", "symbol": "BRK.B"},
    {"venue": "NYSE", "market_type": "stock", "symbol": "FOO_A"},
])
def test_same_bars_give_the_same_detections_whatever_the_market(coinbase_client, path, identity):
    """Owner R20-01: detectors are venue-neutral over the same valid OHLC bars."""
    reference = coinbase_client.post(path, json=_pattern_body(coinbase_client.feed))
    other = coinbase_client.post(path, json=_pattern_body(coinbase_client.feed, **identity))
    assert reference.status_code == 200 and other.status_code == 200, other.text
    assert _strip(other.json()) == _strip(reference.json())
    source = other.json()["source"]
    assert (source["venue"], source["market_type"], source["symbol"]) == (
        identity["venue"], identity["market_type"], identity["symbol"])
    assert source["bars"] == ("contiguous" if identity["market_type"] in {"spot", "perpetual"} else "session")
    assert source["session_gaps"] == 0


def _gapped(feed: FakeFeed, **overrides):
    """The same bars with three session breaks (bars removed, nothing re-timed)."""
    body = _pattern_body(feed, **overrides)
    body["candles"] = [c for i, c in enumerate(body["candles"]) if i not in {20, 21, 50, 70, 71, 72}]
    return body


@pytest.mark.parametrize("path", ["/api/patterns/analyze", "/api/classical-patterns/analyze"])
def test_session_markets_span_session_breaks_and_say_how_many(coinbase_client, path):
    body = _gapped(coinbase_client.feed, venue="NASDAQ", market_type="stock", symbol="AAPL")
    response = coinbase_client.post(path, json=body)
    assert response.status_code == 200, response.text
    source = response.json()["source"]
    assert source["bars"] == "session"
    assert source["session_gaps"] == 3
    assert source["closed_bars_analyzed"] == len(body["candles"]) - 1
    # Every reported bar is one of the bars sent: nothing was filled in.
    sent = {c["open_time"] for c in body["candles"]}
    for hit in response.json()["patterns"]:
        assert hit.get("open_time", hit.get("detected_open_time")) in sent


@pytest.mark.parametrize("path", ["/api/patterns/analyze", "/api/classical-patterns/analyze"])
@pytest.mark.parametrize("market_type", ["spot", "perpetual"])
def test_a_gap_in_24x7_bars_is_still_a_refused_data_hole(coinbase_client, path, market_type):
    response = coinbase_client.post(path, json=_gapped(coinbase_client.feed, market_type=market_type))
    assert response.status_code == 422
    assert "contiguous" in response.json()["detail"]


@pytest.mark.parametrize("path", ["/api/patterns/analyze", "/api/classical-patterns/analyze"])
def test_session_bars_off_the_utc_hour_are_accepted_but_never_overlapping_or_out_of_order(coinbase_client, path):
    """US equities open at 13:30/14:30 UTC: their hourly bars sit off the UTC hour."""
    body = _pattern_body(coinbase_client.feed, venue="NASDAQ", market_type="stock", symbol="AAPL")
    for c in body["candles"]:
        c["open_time"] += 30 * 60_000
        c["close_time"] += 30 * 60_000
    body["as_of"] += 30 * 60_000
    assert coinbase_client.post(path, json=body).status_code == 200
    overlap = _pattern_body(coinbase_client.feed, venue="NASDAQ", market_type="stock", symbol="AAPL")
    overlap["candles"][10]["open_time"] -= 60_000
    overlap["candles"][10]["close_time"] -= 60_000
    assert coinbase_client.post(path, json=overlap).status_code == 422
    backwards = _pattern_body(coinbase_client.feed, venue="NASDAQ", market_type="stock", symbol="AAPL")
    backwards["candles"][10], backwards["candles"][11] = backwards["candles"][11], backwards["candles"][10]
    assert coinbase_client.post(path, json=backwards).status_code == 422
    duplicate = _pattern_body(coinbase_client.feed, venue="NASDAQ", market_type="stock", symbol="AAPL")
    duplicate["candles"][11] = dict(duplicate["candles"][10])
    assert coinbase_client.post(path, json=duplicate).status_code == 422


@pytest.mark.parametrize("path", ["/api/patterns/analyze", "/api/classical-patterns/analyze"])
def test_a_flat_bar_is_real_data_and_an_inverted_bar_is_refused(coinbase_client, path):
    """R20-01 (owner browser run): SPY's first daily bar and an OANDA Sunday bar are open=high=low=close."""
    body = _pattern_body(coinbase_client.feed, venue="ARCA", market_type="etf", symbol="SPY")
    flat = body["candles"][0]["close"]
    body["candles"][0].update(open=flat, high=flat, low=flat, close=flat)
    body["candles"][40].update(open=body["candles"][40]["close"], high=body["candles"][40]["close"],
                               low=body["candles"][40]["close"])
    response = coinbase_client.post(path, json=body)
    assert response.status_code == 200, response.text
    inverted = _pattern_body(coinbase_client.feed, venue="ARCA", market_type="etf", symbol="SPY")
    c = inverted["candles"][40]
    c["high"], c["low"] = c["low"], c["high"]
    response = coinbase_client.post(path, json=inverted)
    assert response.status_code == 422 and "geometry" in response.json()["detail"]
