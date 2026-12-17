"""OWNER17:SCR-01 — request budget, per-series failure record, served freshness.

The owner saw a Screener header say "refreshed 36m ago … 1 stale row" while
Operations said "17 failed series on latest refresh", and checklist rows read
"No data" on 1h/15m/5m with no reason. These tests pin the corrected contract:

* steady state is one request per due series, with a one-bar overlap;
* a failure is kept per series, with its reason, until a read succeeds, and a
  failing series backs off instead of being re-requested every tick;
* a venue that omits empty intervals is not re-polled inside the bar;
* each served row carries current / stale / failed with a reason, computed at
  serve time from the same record /api/health reports.
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient

from app import cache as cachemod
from app import service as svcmod
from app.api import create_app
from app.cache import CandleCache, retry_delay_ms
from app.service import ScreenerService, row_freshness
from app.store import OhlcvStore
from app.timeframes import duration_ms
from tests.fakes import FakeFeed

H = duration_ms("1h")
#: A fixed clock on the hour grid, so every boundary below is exact.
T0 = 1_765_000_800_000 - (1_765_000_800_000 % H)


class RateLimitExceeded(Exception):
    """Named like ccxt's class: failure_kind matches by class name."""


class ClockFeed:
    """A venue on a controlled clock: bars up to the forming one, optional gaps and failures."""

    id = "clockex"

    def __init__(self, clock: list[int]) -> None:
        self.clock = clock
        self.requests = 0
        self.calls: list[tuple[str, str, int, int | None]] = []
        self.missing: set[int] = set()       # open times the venue publishes no bar for
        self.revised: dict[int, float] = {}  # open time -> revised close
        self.fail: dict[tuple[str, str], BaseException] = {}

    async def load_markets(self) -> dict:
        return {}

    async def fetch_ohlcv(self, symbol, timeframe, limit, since=None):
        self.requests += 1
        self.calls.append((symbol, timeframe, limit, since))
        if (symbol, timeframe) in self.fail:
            raise self.fail[(symbol, timeframe)]
        step = duration_ms(timeframe)
        forming = (self.clock[0] // step) * step
        start = since if since is not None else forming - (limit - 1) * step
        rows = []
        ts = start
        while ts <= forming and len(rows) < limit:
            if ts not in self.missing:
                close = self.revised.get(ts, 100.0 + (ts // step) % 7)
                rows.append([ts, 100.0, 110.0, 90.0, close, 1.0])
            ts += step
        return rows

    async def close(self) -> None:
        return None


@pytest.fixture
def clock(monkeypatch):
    now = [T0 + 20 * 60_000]  # 00:20 past the hour
    monkeypatch.setattr(cachemod, "now_ms", lambda: now[0])
    monkeypatch.setattr(svcmod, "now_ms", lambda: now[0])
    return now


def _run(coro):
    return asyncio.run(coro)


# --- request budget ----------------------------------------------------------


def test_steady_state_is_one_request_per_due_series_and_rereads_the_last_bar(store, clock):
    feed = ClockFeed(clock)
    cache = CandleCache(feed, store, fetch_bars=50)
    pairs = [("AAA/USD", "1h"), ("BBB/USD", "1h"), ("CCC/USD", "1h")]

    first = _run(cache.refresh(pairs))
    assert first.fetched == 3 and first.incremental == 0
    assert all(since is None and limit == 50 for _s, _tf, limit, since in feed.calls)
    held_last = store.get_meta("clockex", "AAA/USD", "1h")[1]

    # The venue revises the final bar it served; the next bar closes.
    feed.revised[held_last] = 123.0
    clock[0] += H + 6 * 60_000
    feed.calls.clear()
    before = feed.requests
    second = _run(cache.refresh(pairs))

    assert second.due == 3 and second.fetched == 3
    assert second.incremental == 3 and second.advanced == 3
    assert second.requests == feed.requests - before == 3, "one request per due series"
    assert all(since == held_last - H and limit <= 5 for _s, _tf, limit, since in feed.calls)
    df = store.load("clockex", "AAA/USD", "1h")
    assert float(df.loc[df["ts"] == held_last, "close"].iloc[0]) == 123.0, "revised bar re-read"
    assert int(df["ts"].iloc[-1]) == held_last + H

    # Inside the same bar: nothing is due, nothing is requested.
    clock[0] += 60_000
    third = _run(cache.refresh(pairs))
    assert third.due == 0 and third.requests == 0 and third.served_from_cache == 3


def test_a_store_without_a_known_backfill_depth_is_read_in_full_once(store, clock):
    feed = ClockFeed(clock)
    cache = CandleCache(feed, store, fetch_bars=50)
    pair = ("AAA/USD", "1h")
    _run(cache.refresh([pair]))
    # An existing store (before SCR-01) has backfill_target 0.
    store._conn.execute("UPDATE series_meta SET backfill_target=0")
    store._conn.commit()
    clock[0] += H
    feed.calls.clear()
    _run(cache.refresh([pair]))
    assert feed.calls[-1][3] is None, "unknown depth: full read"
    clock[0] += H
    _run(cache.refresh([pair]))
    assert feed.calls[-1][3] is not None, "then incremental"


def test_existing_fakefeed_full_history_is_unchanged_by_incremental_reads(store, isolated_config):
    """FakeFeed (real clock): a later read is incremental and the held history keeps its depth."""
    feed = FakeFeed(["BTC/USDT"])
    cache = CandleCache(feed, store, fetch_bars=300)
    _run(cache.refresh([("BTC/USDT", "5m")]))
    assert store.count("fakeex", "BTC/USDT", "5m") >= 299
    _run(cache.refresh([("BTC/USDT", "5m")], force=True))
    assert feed.since_calls, "the forced re-read was incremental"
    assert store.count("fakeex", "BTC/USDT", "5m") >= 299


# --- failure record and backoff ----------------------------------------------


def test_retry_schedule_doubles_and_is_capped_by_the_series_timeframe():
    assert [retry_delay_ms("1h", n) // 1000 for n in range(1, 8)] == [30, 60, 120, 240, 480, 900, 900]
    assert [retry_delay_ms("5m", n) // 1000 for n in range(1, 5)] == [30, 60, 120, 240]
    assert retry_delay_ms("5m", 9) == 5 * 60_000
    assert retry_delay_ms("1m", 5) == 60_000, "never longer than one bar"


def test_a_failure_is_kept_per_series_with_its_reason_until_a_read_succeeds(store, clock):
    feed = ClockFeed(clock)
    cache = CandleCache(feed, store, fetch_bars=50)
    bad, good = ("AAA/USD", "1h"), ("BBB/USD", "1h")
    feed.fail[bad] = RateLimitExceeded("429 Too Many Requests")

    first = _run(cache.refresh([bad, good]))
    failure = cache.failure(*bad)
    assert set(first.failed) == {bad} and cache.failure(*good) is None
    assert failure.kind == "rate_limited" and failure.reason == "rate-limited by the exchange"
    assert failure.attempts == 1 and failure.retry_at == clock[0] + 30_000
    status = cache.status(*bad).to_json()
    assert status["stale"] is True and status["error"] == "rate-limited by the exchange"
    assert status["failure"]["kind"] == "rate_limited"

    # Not re-requested before its retry time; the failure is still on record.
    calls = len(feed.calls)
    clock[0] += 10_000
    held = _run(cache.refresh([bad, good]))
    assert len(feed.calls) == calls and held.backing_off == 1 and held.due == 0
    assert cache.failure(*bad).attempts == 1

    clock[0] += 21_000
    _run(cache.refresh([bad, good]))
    assert cache.failure(*bad).attempts == 2
    assert cache.failure(*bad).retry_at == clock[0] + 60_000

    del feed.fail[bad]
    clock[0] += 61_000
    _run(cache.refresh([bad, good]))
    assert cache.failure(*bad) is None, "cleared by the first successful read"
    assert cache.status(*bad).to_json()["failure"] is None


def test_failures_for_series_no_longer_required_are_dropped(store, clock):
    feed = ClockFeed(clock)
    cache = CandleCache(feed, store, fetch_bars=50)
    feed.fail[("AAA/USD", "1h")] = RateLimitExceeded("429")
    _run(cache.refresh([("AAA/USD", "1h")]))
    assert cache.failures
    _run(cache.refresh([("BBB/USD", "1h")]))
    assert ("AAA/USD", "1h") not in cache.failures


# --- venues that omit empty intervals ----------------------------------------


def test_an_empty_interval_is_not_repolled_once_the_exchange_answered_after_settling(store, clock):
    feed = ClockFeed(clock)
    cache = CandleCache(feed, store, fetch_bars=50)
    pair = ("AAA/USD", "1h")
    _run(cache.refresh([pair]))
    held_last = store.get_meta("clockex", *pair)[1]

    # The next hour had no trades: the venue publishes no bar for it.
    feed.missing.add(held_last + H)
    clock[0] = held_last + 2 * H + 10_000          # 10 s after that bar closed
    _run(cache.refresh([pair]))
    asked = len(feed.calls)
    clock[0] += 30_000                              # inside the 1h settle window (5 min)
    _run(cache.refresh([pair]))
    assert len(feed.calls) == asked + 1, "a late-published bar is still asked for"

    clock[0] = held_last + 2 * H + 6 * 60_000      # past the settle window
    _run(cache.refresh([pair]))
    asked = len(feed.calls)
    for _ in range(5):                              # later ticks in the same bar
        clock[0] += 30_000
        report = _run(cache.refresh([pair]))
        assert report.due == 0
    assert len(feed.calls) == asked, "the omitted bar is not re-polled every tick"
    status = cache.status(*pair)
    assert status.last_bar_ts == held_last and status.stale is False
    assert status.data_through == held_last + 2 * H + 6 * 60_000


# --- row freshness ------------------------------------------------------------


def _series(through, failure=None, bars=100):
    return {"data_through": through, "failure": failure, "bars": bars}


def test_row_freshness_states_and_reasons():
    now = T0 + 10 * 60_000
    current = row_freshness({"1h": _series(T0), "5m": _series(T0 + 5 * 60_000)}, now)
    assert current == {"state": "current", "as_of": T0, "stale_timeframes": [],
                       "failed_timeframes": [], "reason": None}

    stale = row_freshness({"1h": _series(T0), "5m": _series(T0 - 30 * 60_000)}, now)
    assert stale["state"] == "stale" and stale["stale_timeframes"] == ["5m"]
    assert stale["as_of"] == T0 - 30 * 60_000
    assert stale["reason"].startswith("5m: no data after ")

    failed = row_freshness({
        "1h": _series(T0, {"reason": "rate-limited by the exchange", "attempts": 3, "at": now}),
        "5m": _series(T0 - 30 * 60_000),
    }, now)
    assert failed["state"] == "failed" and failed["failed_timeframes"] == ["1h"]
    assert "1h: latest read failed — rate-limited by the exchange (attempt 3" in failed["reason"]
    assert "5m: no data after" in failed["reason"]

    empty = row_freshness({"1h": _series(None, bars=0)}, now)
    assert empty["state"] == "stale" and empty["reason"] == "1h: no closed bars held yet"
    assert row_freshness({}, now)["state"] == "stale"


# --- served snapshot (page) and health (Operations) agree ---------------------

SYMBOLS = ["BTC/USDT", "ETH/USDT", "SOL/USDT"]


@pytest.fixture
def service(tmp_path, monkeypatch, isolated_config):
    monkeypatch.setattr(svcmod, "PRESETS_PATH", tmp_path / "presets.json")
    cfg = isolated_config
    cfg.update({"data": {"fetch_bars": 700}, "symbols": SYMBOLS})
    svc = ScreenerService(config=cfg, feed=FakeFeed(SYMBOLS), store=OhlcvStore(tmp_path / "ohlcv.sqlite"))
    _run(svc.startup())
    _run(svc.refresh())
    return svc


def _fail(svc: ScreenerService, symbol: str, timeframe: str) -> None:
    at = cachemod.now_ms()
    svc.cache.failures[(symbol, timeframe)] = cachemod.SeriesFailure(
        kind="rate_limited", detail="RateLimitExceeded: 429", at=at, attempts=2, retry_at=at + 60_000)
    svc.last_refresh_error = svc._failing_text()


def test_served_rows_carry_freshness_and_a_failed_row_is_not_current(service):
    _fail(service, "ETH/USDT", "1h")
    snap = service.serve_snapshot()
    rows = {r["symbol"]: r for r in snap["rows"]}

    assert rows["BTC/USDT"]["freshness"]["state"] == "current"
    eth = rows["ETH/USDT"]
    assert eth["freshness"]["state"] == "failed"
    assert eth["freshness"]["failed_timeframes"] == ["1h"]
    assert "rate-limited by the exchange" in eth["freshness"]["reason"]
    # Last valid values are kept, explicitly marked stale.
    assert eth["series"]["1h"]["stale"] is True and eth["series"]["1h"]["bars"] > 0
    assert eth["price"] is not None and eth["score"] is not None
    assert snap["freshness"]["current_rows"] == 2 and snap["freshness"]["stale_rows"] == 1


def test_unknown_checklist_slots_carry_the_reason_of_their_series(service):
    _fail(service, "SOL/USDT", "1h")
    row = next(r for r in service.serve_snapshot()["rows"] if r["symbol"] == "SOL/USDT")
    slot = row["strategy"]["series"]["1h"]
    assert slot["stale"] is True and slot["failure"]["kind"] == "rate_limited"
    assert slot["reason"].startswith("latest read failed — rate-limited by the exchange")
    assert row["strategy"]["series"]["5m"]["reason"] is None


def test_freshness_is_recomputed_at_serve_time_not_at_build_time(service, monkeypatch):
    built = service.snapshot()
    assert all(r["freshness"]["state"] == "current" for r in service.serve_snapshot()["rows"])
    later = cachemod.now_ms() + 5 * H
    monkeypatch.setattr(svcmod, "now_ms", lambda: later)
    snap = service.serve_snapshot()
    assert snap["generated_at"] == built["generated_at"], "same cached snapshot"
    assert snap["served_at"] == later
    assert all(r["freshness"]["state"] == "stale" for r in snap["rows"])
    assert snap["freshness"]["current_rows"] == 0
    assert "5m: no data after" in snap["rows"][0]["freshness"]["reason"]


def test_page_header_and_operations_read_the_same_failing_series_record(service):
    _fail(service, "ETH/USDT", "1h")
    _fail(service, "SOL/USDT", "5m")
    with TestClient(create_app(service=service, schedule=False)) as client:
        health = client.get("/api/health").json()
        page = client.get("/api/screener").json()
        strategy = client.get("/api/strategy").json()

    assert health["series_summary"] == page["series_summary"]
    assert health["series_summary"]["failing"] == 2
    assert health["series_summary"]["total"] == len(service.required_pairs())
    assert health["series_summary"]["failing_by_reason"] == {"rate-limited by the exchange": 2}
    assert health["last_refresh_at"] == page["last_refresh_at"] == service.last_refresh_ms
    assert health["last_refresh_error"] == page["last_refresh_error"]
    assert page["last_refresh_error"].startswith("2 of ")
    assert health["data"] == "partial"
    # The open health route never carries raw exception text.
    assert "429" not in str(health) and "RateLimitExceeded" not in str(health)
    assert {r["symbol"]: r["freshness"]["state"] for r in strategy["rows"]}["ETH/USDT"] == "failed"
