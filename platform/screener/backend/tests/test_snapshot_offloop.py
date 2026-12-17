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
