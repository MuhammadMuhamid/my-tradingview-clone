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

    def __init__(self, clock: list[int], omits_empty_bars: bool = False) -> None:
        self.clock = clock
        self.omits_empty_bars = omits_empty_bars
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


def test_failures_are_dropped_only_against_the_full_required_set(store, clock):
    feed = ClockFeed(clock)
    cache = CandleCache(feed, store, fetch_bars=50)
    feed.fail[("AAA/USD", "1h")] = RateLimitExceeded("429")
    _run(cache.refresh([("AAA/USD", "1h")]))
    assert cache.failures
    # A refresh of a subset (adding one symbol) keeps every other record.
    _run(cache.refresh([("BBB/USD", "1h")]))
    assert ("AAA/USD", "1h") in cache.failures
    cache.retain_failures({("BBB/USD", "1h")})
    assert ("AAA/USD", "1h") not in cache.failures


# --- venues that omit empty intervals ----------------------------------------


def test_an_empty_interval_is_not_repolled_once_the_exchange_answered_after_settling(store, clock):
    feed = ClockFeed(clock, omits_empty_bars=True)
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

    # DIAG-O17-SCR01-STALE D2: a current 4h series reads hours back by design;
    # the stale row's "last valid data as of" is its stale 5m series' time.
    four_h = T0 - 3 * H
    behind = row_freshness({"4h": _series(four_h), "1h": _series(T0),
                            "5m": _series(T0 - 30 * 60_000)}, now)
    assert behind["state"] == "stale" and behind["stale_timeframes"] == ["5m"]
    assert behind["as_of"] == T0 - 30 * 60_000
    # A current row keeps the oldest of all; a stale series holding no data
    # yet leaves the as-of to the data the row does hold.
    assert row_freshness({"4h": _series(four_h), "5m": _series(T0 + 5 * 60_000)}, now)["as_of"] == four_h
    empty_5m = row_freshness({"4h": _series(four_h), "5m": _series(None, bars=0)}, now)
    assert empty_5m["state"] == "stale" and empty_5m["as_of"] == four_h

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


# --- review fixes (REVIEW-O17-SCR01) -------------------------------------------

STEP5 = duration_ms("5m")


class WindowClient:
    """Coinbase-like ccxt client: a since/limit window of bar slots; intervals without trades omitted."""

    options: dict = {}
    timeframes = {"1m": 60, "5m": 300, "15m": 900, "1h": 3600, "6h": 1, "1d": 1}

    def __init__(self, bar_ts, windowed: bool = True) -> None:
        self.bar_ts = sorted(bar_ts)
        self.windowed = windowed
        self.calls: list[tuple[int | None, int]] = []

    async def fetch_ohlcv(self, symbol, timeframe, since=None, limit=300):
        self.calls.append((since, limit))
        if self.windowed:      # Coinbase: start..start+limit slots
            end = since + (limit - 1) * STEP5
            picked = [t for t in self.bar_ts if since <= t <= end]
        else:                  # Binance/Kraken: the next `limit` bars that exist
            picked = [t for t in self.bar_ts if t >= since][:limit]
        return [[t, 1.0, 1.0, 1.0, 1.0, 1.0] for t in picked]

    async def close(self) -> None:
        return None


def _ccxt_feed(client, exchange_id="coinbaseexchange"):
    from app.exchange import CcxtFeed

    feed = object.__new__(CcxtFeed)
    feed.id = exchange_id
    feed._client = client
    feed._markets = None
    feed.requests = 0
    return feed


def test_ccxtfeed_reads_past_a_quiet_window_longer_than_one_page():
    """A pair quiet for 500 bars (> one 300-bar Coinbase page) then trading again."""
    import time

    forming = (int(time.time() * 1000) // STEP5) * STEP5
    last = forming - 500 * STEP5
    newer = [forming - k * STEP5 for k in range(1, 50)]
    client = WindowClient([last - STEP5, last] + newer)
    feed = _ccxt_feed(client)
    gap = (forming - last) // STEP5
    rows = _run(feed.fetch_ohlcv("X/USD", "5m", gap + 3, since=last - STEP5))
    assert int(rows[-1][0]) == forming - STEP5, "the bars after trading resumed are reached"
    assert {int(r[0]) for r in rows} == {last - STEP5, last, *newer}
    assert feed.requests <= 3, f"bounded: {client.calls}"


def test_ccxtfeed_steady_state_is_still_one_request():
    import time

    forming = (int(time.time() * 1000) // STEP5) * STEP5
    last = forming - STEP5
    client = WindowClient([last - STEP5, last])
    feed = _ccxt_feed(client)
    _run(feed.fetch_ohlcv("X/USD", "5m", 4, since=last - STEP5))
    assert feed.requests == 1


def test_ccxtfeed_halted_pair_costs_a_bounded_number_of_requests():
    import time

    forming = (int(time.time() * 1000) // STEP5) * STEP5
    last = forming - 900 * STEP5
    for windowed, venue in ((True, "coinbaseexchange"), (False, "binance")):
        client = WindowClient([last - STEP5, last], windowed=windowed)
        feed = _ccxt_feed(client, venue)
        rows = _run(feed.fetch_ohlcv("X/USD", "5m", 903, since=last - STEP5))
        assert [int(r[0]) for r in rows] == [last - STEP5, last]
        assert feed.requests <= 5, (venue, client.calls)


def test_only_coinbase_is_flagged_as_omitting_empty_bars():
    from app.exchange import SPOT_EXCHANGES

    assert {k for k, v in SPOT_EXCHANGES.items() if v["omits_empty_bars"]} == {"coinbaseexchange"}


def test_a_quiet_pair_stays_current_within_the_cap_then_goes_stale_no_trades_since(store, clock):
    from app.cache import quiet_extension_ms
    from app.service import series_reason

    feed = ClockFeed(clock, omits_empty_bars=True)
    cache = CandleCache(feed, store, fetch_bars=50)
    pair = ("AAA/USD", "5m")
    _run(cache.refresh([pair]))
    last_close = cache.status(*pair).last_close_ts
    # Trading stops: the venue answers every read with no newer bar.
    feed.missing.update(last_close + k * STEP5 for k in range(0, 400))
    assert quiet_extension_ms("5m") == 12 * STEP5

    clock[0] = last_close + 40 * 60_000 + 10_000
    _run(cache.refresh([pair], force=True))
    inside = cache.status(*pair)
    assert inside.stale is False, "inside the cap the venue's silence is believed"
    assert inside.data_through == clock[0]

    clock[0] = last_close + 12 * STEP5 + 2 * STEP5 + 60_000
    _run(cache.refresh([pair], force=True))
    beyond = cache.status(*pair)
    assert beyond.failure is None and beyond.stale is True
    assert beyond.data_through == last_close + 12 * STEP5
    info = beyond.to_json()
    assert info["quiet_since"] == last_close
    reason = series_reason("5m", info, clock[0])
    assert reason.startswith("no trades since ") and "with no newer bar" in reason


def test_a_venue_that_publishes_every_interval_is_never_extended(store, clock):
    from app.service import series_reason

    feed = ClockFeed(clock, omits_empty_bars=False)
    cache = CandleCache(feed, store, fetch_bars=50)
    pair = ("AAA/USD", "5m")
    _run(cache.refresh([pair]))
    last_close = cache.status(*pair).last_close_ts
    feed.missing.update(last_close + k * STEP5 for k in range(0, 400))   # halted / delisted
    clock[0] = last_close + 2 * STEP5 + 60_000
    _run(cache.refresh([pair], force=True))
    status = cache.status(*pair)
    assert status.data_through == last_close, "a successful empty answer does not extend freshness"
    assert status.stale is True and status.to_json()["quiet_since"] is None
    assert series_reason("5m", status.to_json(), clock[0]).startswith(
        "no new bar after ") and "the exchange answered at" in series_reason("5m", status.to_json(), clock[0])


def test_adding_a_symbol_keeps_every_other_failure_record(tmp_path, monkeypatch, isolated_config):
    monkeypatch.setattr(svcmod, "PRESETS_PATH", tmp_path / "presets.json")
    cfg = isolated_config
    cfg.update({"data": {"fetch_bars": 700}, "symbols": SYMBOLS})
    svc = ScreenerService(config=cfg, feed=FakeFeed(SYMBOLS + ["ADA/USDT"]),
                          store=OhlcvStore(tmp_path / "ohlcv.sqlite"))
    _run(svc.startup())
    _run(svc.refresh())
    _fail(svc, "ETH/USDT", "1h")
    _fail(svc, "SOL/USDT", "5m")
    _run(svc.add_symbol("ADA/USDT"))
    assert {p for p in svc.cache.failures} == {("ETH/USDT", "1h"), ("SOL/USDT", "5m")}
    assert svc.series_summary()["failing"] == 2
    assert svc.cache.failure("ETH/USDT", "1h").attempts == 2, "backoff not reset"
    # A removed symbol's records go at the next full refresh.
    svc.remove_symbol("SOL/USDT")
    _run(svc.refresh())
    assert ("SOL/USDT", "5m") not in svc.cache.failures


def test_serve_time_freshness_reads_the_live_read_record(service):
    snap_row = next(r for r in service.snapshot()["rows"] if r["symbol"] == "BTC/USDT")
    info = snap_row["series"]["5m"]
    service.cache.omits_empty_bars = True
    later = info["last_close_ts"] + 3 * STEP5
    # A later successful read, no newer bar (rebuild not triggered: nothing advanced).
    service.store.set_meta(service.cache.exchange_id, "BTC/USDT", "5m",
                           fetched_at=later, last_bar_ts=info["last_bar_ts"])
    served = next(r for r in service.serve_snapshot()["rows"] if r["symbol"] == "BTC/USDT")
    assert served["series"]["5m"]["fetched_at"] == later
    assert served["series"]["5m"]["data_through"] == later

    # The store holds a newer bar than the snapshot's values: no extension.
    service.store.set_meta(service.cache.exchange_id, "BTC/USDT", "5m",
                           fetched_at=later, last_bar_ts=info["last_bar_ts"] + STEP5)
    served = next(r for r in service.serve_snapshot()["rows"] if r["symbol"] == "BTC/USDT")
    assert served["series"]["5m"]["data_through"] == info["last_close_ts"]


def test_no_data_conditions_on_a_current_but_short_series_say_why(service):
    exchange = service.cache.exchange_id
    keep_from = int(service.store.load(exchange, "SOL/USDT", "1h")["ts"].iloc[-100])
    service.store._conn.execute(
        "DELETE FROM ohlcv WHERE exchange=? AND symbol=? AND timeframe=? AND ts<?",
        (exchange, "SOL/USDT", "1h", keep_from))
    service.store._conn.commit()
    service.snapshot(force=True)
    row = next(r for r in service.serve_snapshot()["rows"] if r["symbol"] == "SOL/USDT")
    slot = row["strategy"]["series"]["1h"]
    assert slot["stale"] is False and slot["failure"] is None
    assert "too few closed bars (needs " in slot["reason"] and "has 100)" in slot["reason"]
    assert row["strategy"]["series"]["5m"]["reason"] is None
