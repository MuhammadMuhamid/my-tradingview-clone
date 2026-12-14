"""`/api/health` says truthfully whether there is market data, not just that the process is up."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.api import create_app
from app.service import ScreenerService
from app.store import OhlcvStore
from tests.fakes import FakeFeed

SYMBOLS = ["BTC/USDT", "ETH/USDT"]


class UnreachableFeed(FakeFeed):
    async def load_markets(self):
        self.load_markets_calls += 1
        raise OSError("451 restricted location https://api.binance.com secret-looking-detail")


@pytest.fixture
def health(tmp_path, monkeypatch, isolated_config):
    from app import service as svcmod

    monkeypatch.setattr(svcmod, "PRESETS_PATH", tmp_path / "presets.json")

    def run(feed: FakeFeed, symbols=SYMBOLS) -> dict:
        cfg = isolated_config
        cfg.update({"symbols": symbols, "data": {"fetch_bars": 700}})
        svc = ScreenerService(config=cfg, feed=feed, store=OhlcvStore(tmp_path / "ohlcv.sqlite"))
        with TestClient(create_app(service=svc, schedule=False)) as client:
            response = client.get("/api/health")
        assert response.status_code == 200
        return response.json()

    return run


def test_ready_when_every_symbol_resolves(health):
    body = health(FakeFeed(SYMBOLS))
    assert body["ok"] is True
    assert body["data"] == "ready"
    assert body["reason"] is None
    assert body["resolved"] == 2 and body["unresolved"] == 0


def test_unreachable_exchange_is_unavailable_with_a_fixed_reason(health):
    body = health(UnreachableFeed(SYMBOLS))
    assert body["ok"] is True, "the process is up; ok does not claim data"
    assert body["data"] == "unavailable"
    assert body["reason"] == (
        f"{body['exchange']} spot market is unreachable from this host; 0 of 2 symbols resolved"
    )
    assert "secret-looking-detail" not in str(body) and "api.binance.com" not in str(body)
    # The existing fields are unchanged.
    assert body["resolved"] == 0 and body["unresolved"] == 2
    assert body["last_refresh_error"] is None


def test_some_symbols_missing_is_partial(health):
    body = health(FakeFeed(["BTC/USDT"]))
    assert body["ok"] is True
    assert body["data"] == "partial"
    assert body["reason"].startswith("1 of 2 symbols unresolved on ")


def test_existing_health_fields_are_kept(health):
    body = health(FakeFeed(SYMBOLS))
    assert {
        "ok", "exchange", "market", "symbols", "resolved", "unresolved", "timeframes",
        "last_refresh_at", "last_refresh_error",
    } <= set(body)
