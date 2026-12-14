"""X-13 — the shared-secret gate on the Platform -> Scanner channel."""

from __future__ import annotations

import logging

import pytest
from fastapi.testclient import TestClient

from app import auth
from app.api import create_app
from app.service import ScreenerService
from app.store import OhlcvStore
from tests.fakes import FakeFeed

TOKEN = "test-scanner-token-not-a-secret-0123456789"

# Every kind of route the Platform proxies, plus FastAPI's own schema pages.
PROTECTED = [
    ("GET", "/api/screener"),
    ("GET", "/api/config"),
    ("GET", "/api/symbols"),
    ("GET", "/api/presets"),
    ("GET", "/api/patterns/catalog"),
    ("POST", "/api/refresh"),
    ("DELETE", "/api/symbols/BTC/USDT"),
    ("GET", "/openapi.json"),
    ("GET", "/docs"),
]


@pytest.fixture
def make_client(tmp_path, monkeypatch, isolated_config):
    from app import service as svcmod

    monkeypatch.setattr(svcmod, "PRESETS_PATH", tmp_path / "presets.json")
    clients = []

    def build(token: str | None):
        if token is None:
            monkeypatch.delenv(auth.TOKEN_ENV, raising=False)
        else:
            monkeypatch.setenv(auth.TOKEN_ENV, token)
        cfg = isolated_config
        cfg.update({"symbols": ["BTC/USDT", "ETH/USDT"], "data": {"fetch_bars": 700}})
        svc = ScreenerService(config=cfg, feed=FakeFeed(cfg.doc["symbols"]),
                              store=OhlcvStore(tmp_path / "ohlcv.sqlite"))
        client = TestClient(create_app(service=svc, schedule=False))
        client.__enter__()
        clients.append(client)
        return client

    yield build
    for client in clients:
        client.__exit__(None, None, None)


@pytest.mark.parametrize("method,path", PROTECTED)
def test_missing_token_is_refused(make_client, method, path):
    client = make_client(TOKEN)
    response = client.request(method, path)
    assert response.status_code == 401
    assert response.json() == {"detail": "missing or invalid scanner token"}


@pytest.mark.parametrize("supplied", ["wrong", TOKEN[:-1], TOKEN + "x", "", " "])
def test_wrong_token_is_refused(make_client, supplied):
    client = make_client(TOKEN)
    response = client.get("/api/config", headers={"X-Scanner-Token": supplied})
    assert response.status_code == 401
    assert TOKEN not in response.text


def test_refused_request_never_reaches_the_service(make_client):
    client = make_client(TOKEN)
    symbols = list(client.app.state.service.config.doc["symbols"])
    assert client.delete("/api/symbols/BTC/USDT").status_code == 401
    assert client.app.state.service.config.doc["symbols"] == symbols


def test_correct_token_is_accepted(make_client):
    client = make_client(TOKEN)
    headers = {"X-Scanner-Token": TOKEN}
    assert client.get("/api/config", headers=headers).status_code == 200
    assert client.get("/api/screener", headers=headers).status_code == 200
    assert client.get("/api/symbols", headers=headers).status_code == 200


def test_token_with_surrounding_whitespace_in_env_is_trimmed(make_client):
    client = make_client(f"  {TOKEN}\n")
    assert client.get("/api/config", headers={"X-Scanner-Token": TOKEN}).status_code == 200


def test_health_stays_open_with_a_token_configured(make_client):
    client = make_client(TOKEN)
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json()["ok"] is True


@pytest.mark.parametrize("value", [None, "", "   "])
def test_unset_token_leaves_every_route_open(make_client, value):
    client = make_client(value)
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/config").status_code == 200
    assert client.get("/api/screener").status_code == 200
    # A header the service does not require is simply ignored.
    assert client.get("/api/config", headers={"X-Scanner-Token": "anything"}).status_code == 200


def test_token_is_never_logged(make_client, caplog):
    caplog.set_level(logging.DEBUG)
    client = make_client(TOKEN)
    client.get("/api/config")
    client.get("/api/config", headers={"X-Scanner-Token": "wrong"})
    client.get("/api/config", headers={"X-Scanner-Token": TOKEN})
    assert TOKEN not in caplog.text
    assert "x-scanner-token" in caplog.text  # the startup line names the header only


@pytest.mark.parametrize("host,warns", [
    ("0.0.0.0", True), ("::", True), ("10.0.0.5", True), ("scanner.internal", True),
    ("127.0.0.1", False), ("::1", False), ("[::1]", False), ("localhost", False),
])
def test_unset_token_warns_once_only_on_a_non_loopback_bind(caplog, host, warns):
    from fastapi import FastAPI

    caplog.set_level(logging.WARNING, logger="app.auth")
    auth.install(FastAPI(), token="", host=host)
    lines = [r for r in caplog.records if r.name == "app.auth"]
    assert len(lines) == (1 if warns else 0)
    if warns:
        assert auth.TOKEN_ENV in lines[0].getMessage() and host in lines[0].getMessage()


def test_configured_token_never_warns_even_on_a_public_bind(caplog):
    from fastapi import FastAPI

    caplog.set_level(logging.WARNING, logger="app.auth")
    auth.install(FastAPI(), token=TOKEN, host="0.0.0.0")
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


@pytest.mark.parametrize("argv,env,expected", [
    (["uvicorn", "app.main:app", "--host", "0.0.0.0"], None, "0.0.0.0"),
    (["uvicorn", "app.main:app", "--host=10.1.2.3"], None, "10.1.2.3"),
    (["uvicorn", "app.main:app"], "0.0.0.0", "0.0.0.0"),
    (["uvicorn", "app.main:app"], None, "127.0.0.1"),
])
def test_bind_host_reads_uvicorn_arguments(monkeypatch, argv, env, expected):
    if env is None:
        monkeypatch.delenv("UVICORN_HOST", raising=False)
    else:
        monkeypatch.setenv("UVICORN_HOST", env)
    assert auth.bind_host(argv) == expected
