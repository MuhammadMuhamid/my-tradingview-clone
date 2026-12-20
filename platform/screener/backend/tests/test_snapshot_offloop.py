"""The snapshot is built off the event loop (SCRFIX-01, review REVIEW-UXSCR).

/api/health answers during a slow build; a config change reaches the next read;
a symbol edit never waits behind a build; a removal during a background rebuild
is not undone by it.
"""

from __future__ import annotations

import asyncio
import time

import httpx

from app.api import create_app
from app.service import ScreenerService
from app.store import OhlcvStore
from tests.fakes import FakeFeed

SYMBOLS = ["BTC/USDT", "ETH/USDT", "SOL/USDT"]


def _service(tmp_path, monkeypatch, isolated_config) -> ScreenerService:
    from app import service as svcmod

    monkeypatch.setattr(svcmod, "PRESETS_PATH", tmp_path / "presets.json")
    cfg = isolated_config
    cfg.update({"data": {"fetch_bars": 700}, "symbols": SYMBOLS})
    return ScreenerService(config=cfg, feed=FakeFeed(SYMBOLS), store=OhlcvStore(tmp_path / "ohlcv.sqlite"))


def _slow(svc: ScreenerService, seconds: float, monkeypatch) -> None:
    real = svc._build_snapshot

    def slow_build() -> dict:
        snap = real()
        time.sleep(seconds)
        return snap

    monkeypatch.setattr(svc, "_build_snapshot", slow_build)


def test_patch_config_is_reflected_by_the_next_read(tmp_path, monkeypatch, isolated_config):
    """PATCH /api/config (no new bars) must not leave the old table served."""
    svc = _service(tmp_path, monkeypatch, isolated_config)
    app = create_app(service=svc, schedule=False)

    async def run() -> set[str]:
        await svc.startup()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            first = (await c.get("/api/screener")).json()
            assert "rsi" in first["rows"][0]["indicators"]
            r = await c.patch("/api/config", json={"indicators": {"rsi": {"enabled": False}}})
            assert r.status_code == 200, r.text
            for _ in range(20):  # allow a background rebuild to land
                rows = (await c.get("/api/screener")).json()["rows"]
                if "rsi" not in rows[0]["indicators"]:
                    break
                await asyncio.sleep(0.25)
            return set(rows[0]["indicators"])

    keys = asyncio.run(run())
    assert "rsi" not in keys, f"disabled indicator still served after PATCH /api/config: {sorted(keys)}"


def test_symbol_edit_does_not_block_the_loop_behind_a_build(tmp_path, monkeypatch, isolated_config):
    """remove_symbol runs on the event loop; it must not wait for a build holding _snapshot_lock."""
    svc = _service(tmp_path, monkeypatch, isolated_config)

    async def run() -> float:
        await svc.startup()
        _slow(svc, 2.0, monkeypatch)
        svc._snapshot = None
        build = asyncio.create_task(asyncio.to_thread(svc.snapshot))  # first / after-edit GET
        await asyncio.sleep(0.3)
        t0 = time.perf_counter()
        svc.remove_symbol("ETH/USDT")  # DELETE /api/symbols/ETH/USDT handler body
        blocked = time.perf_counter() - t0
        await build
        return blocked

    blocked = asyncio.run(run())
    assert blocked < 0.3, f"event loop blocked {blocked:.2f}s in remove_symbol behind the build"


def test_remove_during_a_background_rebuild_is_not_lost(tmp_path, monkeypatch, isolated_config):
    svc = _service(tmp_path, monkeypatch, isolated_config)

    async def run() -> list[str]:
        await svc.startup()
        await asyncio.to_thread(svc.snapshot)
        _slow(svc, 1.5, monkeypatch)
        svc._snapshot_stale = True
        await asyncio.to_thread(svc.snapshot)          # stale read: starts the daemon rebuild
        await asyncio.sleep(0.5)
        svc.remove_symbol("ETH/USDT")
        await asyncio.sleep(2.0)                        # daemon build finishes
        snap = await asyncio.to_thread(svc.snapshot)
        return [r["symbol"] for r in snap["rows"]]

    rows = asyncio.run(run())
    assert "ETH/USDT" not in rows, rows


def test_event_loop_answers_health_during_a_slow_build(tmp_path, monkeypatch, isolated_config):
    svc = _service(tmp_path, monkeypatch, isolated_config)
    app = create_app(service=svc, schedule=False)

    async def run() -> tuple[float, float]:
        await svc.startup()
        _slow(svc, 2.0, monkeypatch)
        svc._snapshot = None  # e.g. right after a symbol change: the next read must build
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://t") as c:
            t0 = time.perf_counter()
            screener = asyncio.create_task(c.get("/api/screener"))
            await asyncio.sleep(0.1)
            health = await c.get("/api/health")
            health_s = time.perf_counter() - t0  # from before the build started
            assert health.status_code == 200
            r = await screener
            assert r.status_code == 200 and len(r.json()["rows"]) == 3
            return health_s, time.perf_counter() - t0

    health_s, screener_s = asyncio.run(run())
    assert screener_s >= 2.0
    assert health_s < 0.7, f"/api/health answered only after {health_s:.2f}s (behind the build)"


# --- SCR-01B: the snapshot follows the store, not the last viewer -------------

H = 3_600_000
#: A fixed clock on the 4h grid plus 10 minutes, so one hour later every
#: timeframe up to 1h has a newer closed bar.
T0 = 1_765_000_800_000 - (1_765_000_800_000 % (4 * H)) + 10 * 60_000


def _clocked_service(tmp_path, monkeypatch, isolated_config) -> tuple[ScreenerService, list[int]]:
    from app import cache as cachemod
    from app import service as svcmod
    from tests import fakes

    now = [T0]
    for mod in (cachemod, svcmod, fakes):
        monkeypatch.setattr(mod, "now_ms", lambda: now[0])
    return _service(tmp_path, monkeypatch, isolated_config), now


def _advance(svc: ScreenerService, now: list[int], ms: int) -> None:
    now[0] += ms
    svc.feed._series_cache.clear()  # FakeFeed memoises per (symbol, tf, limit), not per clock


def _counting(svc: ScreenerService, monkeypatch, *, sleep: float = 0.0, fail: bool = False) -> list[int]:
    real = svc._build_snapshot
    builds: list[int] = []

    def build() -> dict:
        builds.append(1)
        if fail:
            raise RuntimeError("build blew up")
        snap = real()
        time.sleep(sleep)
        return snap

    monkeypatch.setattr(svc, "_build_snapshot", build)
    return builds


async def _settled(svc: ScreenerService, timeout: float = 30.0) -> None:
    deadline = time.monotonic() + timeout
    while svc._rebuilding or svc._snapshot_stale:
        assert time.monotonic() < deadline, "snapshot rebuild never settled"
        await asyncio.sleep(0.05)


def _holds_the_store_newest_bars(svc: ScreenerService, snap: dict) -> None:
    for row in snap["rows"]:
        for tf, info in row["series"].items():
            meta = svc.store.get_meta(svc.cache.exchange_id, row["symbol"], tf)
            assert info["last_bar_ts"] == meta[1], (row["symbol"], tf, info["last_bar_ts"], meta)


def test_an_advancing_scheduled_refresh_rebuilds_with_no_read(tmp_path, monkeypatch, isolated_config):
    """DIAG-O17-SCR01-STALE D1: after an idle spell the first viewer got a snapshot as old as the spell."""
    svc, now = _clocked_service(tmp_path, monkeypatch, isolated_config)

    async def run() -> tuple[dict, dict]:
        await svc.startup()
        before = await asyncio.to_thread(svc.snapshot)
        _advance(svc, now, H)
        result = await svc.scheduled_refresh()  # the scheduler tick; no GET /api/screener after it
        assert result["report"]["advanced"] > 0
        await _settled(svc)
        assert svc._snapshot is not before, "no rebuild started without a read"
        return before, await asyncio.to_thread(svc.serve_snapshot)

    before, served = asyncio.run(run())
    old_5m = before["rows"][0]["series"]["5m"]["last_bar_ts"]
    assert served["rows"][0]["series"]["5m"]["last_bar_ts"] == old_5m + H
    _holds_the_store_newest_bars(svc, served)
    states = {r["symbol"]: r["freshness"]["state"] for r in served["rows"]}
    assert set(states.values()) == {"current"}, states


def test_a_refresh_landing_during_a_slow_build_chains_one_more(tmp_path, monkeypatch, isolated_config):
    svc, now = _clocked_service(tmp_path, monkeypatch, isolated_config)

    async def run() -> dict:
        await svc.startup()
        await asyncio.to_thread(svc.snapshot)
        builds = _counting(svc, monkeypatch, sleep=1.0)
        _advance(svc, now, H)
        await svc.scheduled_refresh()               # starts build 1
        await asyncio.sleep(0.2)
        assert svc._rebuilding
        _advance(svc, now, H)
        await svc.scheduled_refresh()               # lands mid-build: must not be lost
        await _settled(svc)
        await asyncio.sleep(0.3)                    # nothing further may start
        assert len(builds) == 2, f"expected exactly one chained rebuild, got {len(builds)} builds"
        return svc._snapshot

    _holds_the_store_newest_bars(svc, asyncio.run(run()))


def test_a_failing_rebuild_does_not_loop(tmp_path, monkeypatch, isolated_config):
    svc, now = _clocked_service(tmp_path, monkeypatch, isolated_config)

    async def run() -> None:
        await svc.startup()
        before = await asyncio.to_thread(svc.snapshot)
        builds = _counting(svc, monkeypatch, fail=True)
        _advance(svc, now, H)
        await svc.scheduled_refresh()
        await asyncio.sleep(0.5)
        assert len(builds) == 1, f"a failed build re-ran {len(builds) - 1} time(s) on its own"
        assert not svc._rebuilding and svc._snapshot_stale  # the next read still retries
        assert svc._snapshot is before                      # readers keep the last good table
        await svc.scheduled_refresh()                       # a tick with no new bars
        await asyncio.sleep(0.3)
        assert len(builds) == 1, "a tick without new bars re-ran the failing build"

    asyncio.run(run())


def test_startup_warms_the_snapshot_so_the_first_read_does_not_build_it(tmp_path, monkeypatch, isolated_config):
    """R22 final preview: the first GET after a restart built the table inline and timed out (503 ×3)."""
    svc = _service(tmp_path, monkeypatch, isolated_config)
    _slow(svc, 1.0, monkeypatch)

    async def run() -> float:
        await svc.startup()
        assert svc._snapshot is None
        thread = svc.warm_snapshot()           # what the app's lifespan does after startup()
        assert thread is not None
        await asyncio.to_thread(thread.join, 10)
        assert svc._snapshot is not None, "no snapshot after the startup warm-up"
        assert svc.warm_snapshot() is None, "a second warm-up must not rebuild"
        t0 = time.perf_counter()
        await asyncio.to_thread(svc.serve_snapshot)  # the first visitor's GET /api/screener
        return time.perf_counter() - t0

    first_read = asyncio.run(run())
    assert first_read < 0.5, f"first read still built the table ({first_read:.2f}s)"


def test_the_scheduled_app_starts_the_warm_up():
    import inspect
    from app import api
    src = inspect.getsource(api.create_app)
    assert "svc.warm_snapshot()" in src.split("svc.start_scheduler()")[1].split("yield")[0]


def test_a_read_during_the_startup_build_is_answered_at_once_as_warming(tmp_path, monkeypatch, isolated_config):
    """R22 owner check: opening the Screener while the startup snapshot is still building."""
    svc = _service(tmp_path, monkeypatch, isolated_config)
    app = create_app(service=svc, schedule=False)
    _slow(svc, 2.0, monkeypatch)

    async def run() -> tuple[dict, float, dict]:
        await svc.startup()
        thread = svc.warm_snapshot()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            t0 = time.perf_counter()
            during = (await c.get("/api/screener")).json()
            waited = time.perf_counter() - t0
            await asyncio.to_thread(thread.join, 10)
            after = (await c.get("/api/screener")).json()
        return during, waited, after

    during, waited, after = asyncio.run(run())
    assert waited < 0.5, f"the reader queued behind the build for {waited:.2f}s"
    assert set(during) == {"warming"} and during["warming"]["since"] <= during["warming"]["now"]
    assert during["warming"]["retry_after_ms"] > 0
    assert "warming" not in after and len(after["rows"]) == len(SYMBOLS), "the next read gets the table"


def test_once_a_table_exists_a_rebuild_never_answers_warming(tmp_path, monkeypatch, isolated_config):
    svc = _service(tmp_path, monkeypatch, isolated_config)

    async def run() -> dict:
        await svc.startup()
        await asyncio.to_thread(svc.snapshot)
        svc._snapshot_stale = True
        _slow(svc, 1.0, monkeypatch)
        return await asyncio.to_thread(svc.serve_snapshot, False, False)  # rebuild starts in background

    served = asyncio.run(run())
    assert "rows" in served and "warming" not in served
