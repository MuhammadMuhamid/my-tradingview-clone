"""Screener service — ties config, cache and indicators into rows for the API.

The refresh discipline of §2.4 lives here: refreshing is a scheduled pull, and
serving a request only ever reads the cache. A UI render never triggers a fetch,
so a user hammering the sort control cannot rate-limit the exchange.
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pandas as pd

from . import calibration as calib
from .cache import CandleCache, SeriesFailure, SeriesStatus, data_through, now_ms, quiet_since, series_is_stale
from .config import CONFIG_DIR, ConfigStore
from .exchange import (
    SPOT_EXCHANGES, CcxtFeed, MarketFeed, SymbolResolution, history_cap_for, resolve_symbols, venue_for,
)
from . import strategy as strat
from .indicators import REGISTRY, STRATEGY_EXTRAS
from .indicators import pivots as pivots_mod
from .indicators.base import InsufficientData, MissingInput
from .scoring import compute as compute_score
from .store import COLUMNS, OhlcvStore
from .timeframes import duration_ms

log = logging.getLogger(__name__)

PRESETS_PATH = CONFIG_DIR / "presets.json"
DAY_MS = 86_400_000


@dataclass
class RowSeries:
    """Provenance for one `(symbol, timeframe)` the row depended on."""

    timeframe: str
    last_bar_ts: int | None
    last_close_ts: int | None
    stale: bool
    bars: int
    #: The last SUCCESSFUL read of this series (None: never read).
    fetched_at: int | None = None
    #: Until when the values are known complete (see cache.data_through).
    data_through: int | None = None
    #: The latest failed read, when the latest read failed: kind, reason, at, attempts.
    failure: dict | None = None
    #: Venue omits empty intervals and has answered with nothing newer: the newest bar's close.
    quiet_since: int | None = None

    def to_json(self) -> dict:
        return {
            "timeframe": self.timeframe,
            "last_bar_ts": self.last_bar_ts,
            "last_close_ts": self.last_close_ts,
            "stale": self.stale,
            "bars": self.bars,
            "fetched_at": self.fetched_at,
            "data_through": self.data_through,
            "error": self.failure["reason"] if self.failure else None,
            "failure": self.failure,
            "quiet_since": self.quiet_since,
        }


def _clock(ms: int | None) -> str:
    return "never" if ms is None else time.strftime("%H:%M UTC", time.gmtime(ms / 1000))


def series_reason(tf: str, info: dict, at_ms: int) -> str | None:
    """Why one series is not current (None when it is): its failure, or where its data stops."""
    failure = info.get("failure")
    if failure:
        return (f"latest read failed — {failure.get('reason')}"
                f" (attempt {failure.get('attempts')}, {_clock(failure.get('at'))})")
    point = info.get("data_through")
    if point is None or not info.get("bars", 1):
        return "no closed bars held yet"
    if series_is_stale(tf, point, False, at_ms):
        fetched = info.get("fetched_at")
        if info.get("quiet_since") is not None:
            return (f"no trades since {_clock(info['quiet_since'])}"
                    f" (the exchange answered at {_clock(fetched)} with no newer bar)")
        if fetched is not None and fetched - point > duration_ms(tf):
            return f"no new bar after {_clock(point)}; the exchange answered at {_clock(fetched)}"
        return f"no data after {_clock(point)}"
    return None


def unavailable_reason(unavailable: dict[str, str] | None) -> str | None:
    """Why some checklist conditions on a current series read "No data": the indicators that could not compute."""
    if not unavailable:
        return None
    by_reason: dict[str, list[str]] = {}
    for name, reason in sorted(unavailable.items()):
        by_reason.setdefault(reason, []).append(name)
    return "; ".join(f"{', '.join(names)}: {reason}" for reason, names in by_reason.items())


def row_freshness(series: dict[str, dict], at_ms: int) -> dict:
    """Whether a row's values describe now, and if not, why — from its own series.

    `state`: current (every series current), stale (some series' data stops
    more than two of its bars ago), failed (the latest read of some series
    failed). `as_of` is the oldest `data_through` among the stale and failed
    series: the row's values are last-valid data as of that time. A current 4h
    series reads hours back by design, so it must not drag a stale row's time
    back with it. With no stale or failed series holding data, it is the oldest
    `data_through` of all. A stale or failed row is never ranked as current
    (the page sorts it after the current rows).
    """
    stale_tfs: list[str] = []
    failed_tfs: list[str] = []
    reasons: list[str] = []
    through: list[int] = []
    behind: list[int] = []  # data_through of the stale / failed series
    for tf, info in series.items():
        point = info.get("data_through")
        if point is not None:
            through.append(int(point))
        reason = series_reason(tf, info, at_ms)
        if reason is None:
            continue
        if point is not None:
            behind.append(int(point))
        (failed_tfs if info.get("failure") else stale_tfs).append(tf)
        reasons.append(f"{tf}: {reason}")
    state = "failed" if failed_tfs else "stale" if stale_tfs else "current"
    if not series:
        state = "stale"
        reasons.append("no series held for this row")
    return {
        "state": state,
        "as_of": min(behind or through) if through else None,
        "stale_timeframes": stale_tfs,
        "failed_timeframes": failed_tfs,
        "reason": "; ".join(reasons) or None,
    }


@dataclass
class ScreenerRow:
    symbol: str
    state: str                       # ok | unresolved | no_data | partial
    market: dict[str, Any] = field(default_factory=dict)
    price: float | None = None
    change_24h_pct: float | None = None
    #: R20-02 Performance: change over 7 and 30 days, from the longest cached
    #: series (time-based: the last close at or before that many days ago);
    #: None when the series does not reach back that far.
    change_7d_pct: float | None = None
    change_30d_pct: float | None = None
    #: Value traded over the last 24 h of closed bars (close x volume, quote
    #: currency); None where the market carries no traded volume.
    turnover_24h: float | None = None
    indicators: dict[str, Any] = field(default_factory=dict)
    series: dict[str, RowSeries] = field(default_factory=dict)
    errors: dict[str, str] = field(default_factory=dict)
    score: dict[str, Any] | None = None
    empirical: dict[str, Any] | None = None
    strategy: dict[str, Any] | None = None
    #: Fibonacci pivot sets by anchor period (4H / Daily / Weekly), keyed
    #: pivots[anchor]. Anchored to calendar periods rather than to a chart
    #: timeframe, so the three columns are genuinely different levels.
    pivots: dict[str, Any] = field(default_factory=dict)
    #: Every indicator at each of the strategy's timeframes, keyed
    #: mtf[timeframe][indicator]. The table's columns are per-timeframe now, so
    #: this is what they read; it reuses the contexts the strategy already built
    #: rather than computing anything twice.
    mtf: dict[str, dict[str, Any]] = field(default_factory=dict)
    note: str | None = None

    def to_json(self) -> dict:
        return {
            "symbol": self.symbol,
            "market": self.market,
            "state": self.state,
            "price": self.price,
            "change_24h_pct": self.change_24h_pct,
            "change_7d_pct": self.change_7d_pct,
            "change_30d_pct": self.change_30d_pct,
            "turnover_24h": self.turnover_24h,
            "indicators": self.indicators,
            "score": self.score,
            "empirical": self.empirical,
            "strategy": self.strategy,
            "mtf": self.mtf,
            "pivots": self.pivots,
            "series": {tf: s.to_json() for tf, s in self.series.items()},
            "errors": self.errors,
            "note": self.note,
        }


class FrameCache:
    """R20-02: CandleCache's read side over bars the Platform supplied.

    One instrument's closed bars per timeframe, already read through the
    Platform's own market path (any reachable venue, stocks, ETFs, FX). The
    row, strategy and pivot code reads it exactly as it reads the ccxt cache,
    so every number comes from the same calculation; nothing here fetches.
    """

    def __init__(self, venue: str, frames: dict[str, pd.DataFrame], fetched_at: dict[str, int | None],
                 failures: dict[str, str], fetch_bars: int, omits_empty_bars: bool) -> None:
        self.exchange_id = venue
        self.frames = frames
        self.fetched_at = fetched_at
        self.series_failures = failures
        self.fetch_bars = fetch_bars
        self.omits_empty_bars = omits_empty_bars
        self.failures: dict[tuple[str, str], SeriesFailure] = {}

    def get(self, symbol: str, timeframe: str, bars: int | None = None) -> pd.DataFrame:
        df = self.frames.get(timeframe)
        if df is None:
            return pd.DataFrame({c: pd.Series(dtype="int64" if c == "ts" else "float64") for c in COLUMNS})
        return df.tail(bars or self.fetch_bars).reset_index(drop=True)

    def failure(self, symbol: str, timeframe: str) -> SeriesFailure | None:
        reason = self.series_failures.get(timeframe)
        if reason is None:
            return None
        at = self.fetched_at.get(timeframe) or now_ms()
        return SeriesFailure(kind="error", detail=reason, at=at, attempts=1, retry_at=at)

    def status(self, symbol: str, timeframe: str, error: str | None = None) -> SeriesStatus:
        df = self.get(symbol, timeframe)
        last_bar_ts = int(df["ts"].iloc[-1]) if len(df) else None
        return SeriesStatus(
            symbol=symbol, timeframe=timeframe, bars=len(df), last_bar_ts=last_bar_ts,
            last_close_ts=None if last_bar_ts is None else last_bar_ts + duration_ms(timeframe),
            fetched_at=self.fetched_at.get(timeframe), error=error,
            failure=self.failure(symbol, timeframe), omits_empty_bars=self.omits_empty_bars,
        )


class SnapshotWarming(Exception):
    """R22: no shared snapshot exists yet and its first build is running; carries when it started."""

    def __init__(self, since_ms: int) -> None:
        super().__init__("the shared table is being prepared")
        self.since_ms = since_ms


class ScreenerService:
    def __init__(
        self,
        config: ConfigStore | None = None,
        feed: MarketFeed | None = None,
        store: OhlcvStore | None = None,
    ) -> None:
        self.config = config or ConfigStore()
        doc = self.config.doc
        self.feed = feed or CcxtFeed(doc["exchange"])
        self.store = store or OhlcvStore()
        self.cache = CandleCache(
            self.feed,
            self.store,
            fetch_bars=int(doc["data"]["fetch_bars"]),
            max_concurrent=int(doc["data"]["max_concurrent_fetches"]),
        )
        self.resolution = SymbolResolution()
        self.last_refresh_ms: int | None = None
        self.last_refresh_error: str | None = None
        #: The latest refresh's report (RefreshReport.to_json) — what it cost and found.
        self.last_report: dict | None = None
        self._refresh_lock = asyncio.Lock()
        self._task: asyncio.Task | None = None
        self._calibrating: set[str] = set()
        self._snapshot: dict | None = None
        self._snapshot_lock = threading.RLock()
        self._first_build_since_ms: int | None = None  # R22: set while the FIRST snapshot is being built
        self._snapshot_stale = False
        self._rebuilding = False
        self._snapshot_gen = 0

    # --- lifecycle -----------------------------------------------------

    async def startup(self) -> None:
        """§2.5 — validate every configured symbol before serving anything."""
        await self.revalidate()
        for u in self.config.unverified_symbols:
            log.warning("unverified symbol %s — %s", u.raw, u.note)
        await self.refresh()

    async def revalidate(self) -> SymbolResolution:
        self.resolution = await resolve_symbols(self.feed, self.config.doc["symbols"])
        self.cache.symbol_map = dict(self.resolution.native)
        return self.resolution

    def start_scheduler(self, interval_seconds: int = 30) -> None:
        """Pull-based refresh. The TTL in the cache decides what actually fetches."""
        if self._task is not None:
            return

        async def loop() -> None:
            while True:
                try:
                    await asyncio.sleep(interval_seconds)
                    await self.scheduled_refresh()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # a scheduler must not die on one bad tick
                    log.exception("scheduled refresh failed: %s", exc)

        self._task = asyncio.ensure_future(loop())

    async def shutdown(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
        await self.feed.close()
        self.store.close()

    # --- refresh -------------------------------------------------------

    async def scheduled_refresh(self) -> dict:
        """One scheduler tick: refresh, and if bars advanced start the snapshot rebuild now.

        Waiting for the next read to start it served every viewer who opened the
        page after an idle spell a snapshot as old as that spell, every row
        "Stale", for one whole build. The rebuild runs in a worker thread
        (_rebuild_in_background); it is called via to_thread because it takes
        _snapshot_lock, which a forced build may hold for seconds. Only the
        scheduler does this: POST /api/refresh builds the table itself, and a
        config or symbol edit has already dropped the snapshot.
        """
        result = await self.refresh()
        if result["report"].get("advanced") and self._snapshot is not None:
            await asyncio.to_thread(self._rebuild_in_background)
        return result

    async def refresh(self, force: bool = False) -> dict:
        """Bring every required series up to date. Serialised — one at a time."""
        async with self._refresh_lock:
            pairs = self.required_pairs()
            # Only here, against every required pair: a subset refresh
            # (add_symbol) must not erase the other series' failure records.
            self.cache.retain_failures(set(pairs))
            report = await self.cache.refresh(pairs, force=force)
            if report.advanced or force:
                # New bars: the snapshot is out of date. It is NOT discarded —
                # readers keep getting it while a worker thread rebuilds it
                # (started by scheduled_refresh, or by the next read; see
                # snapshot()). Discarding it made the next poll rebuild it
                # inline on the event loop: seconds of arithmetic that froze every
                # request, /api/health included, and the Platform answered 503.
                self._snapshot_stale = True
            self.last_refresh_ms = now_ms()
            self.last_report = report.to_json()
            self.last_refresh_error = self._failing_text()
            return {
                "requested": report.requested,
                "fetched": report.fetched,
                "served_from_cache": report.served_from_cache,
                "failed": {f"{s}@{tf}": msg for (s, tf), msg in report.failed.items()},
                "at": self.last_refresh_ms,
                "report": self.last_report,
                "series": self.series_summary(),
            }

    # --- freshness / failures (SCR-01) ----------------------------------

    def failing_series(self, with_detail: bool = False) -> list[dict]:
        """Every required series whose latest read failed, with its reason."""
        required = set(self.required_pairs())
        out = []
        for (symbol, tf), failure in sorted(self.cache.failures.items()):
            if (symbol, tf) in required:
                out.append({"symbol": symbol, "timeframe": tf, **failure.to_json(with_detail)})
        return out

    def series_summary(self) -> dict:
        """One count of failing series, shared by /api/health (Operations) and the snapshot (page)."""
        failing = self.failing_series()
        kinds: dict[str, int] = {}
        for item in failing:
            kinds[item["reason"]] = kinds.get(item["reason"], 0) + 1
        return {
            "total": len(self.required_pairs()),
            "failing": len(failing),
            "failing_by_reason": kinds,
        }

    def _failing_text(self) -> str | None:
        summary = self.series_summary()
        if not summary["failing"]:
            return None
        reasons = ", ".join(
            f"{reason} ×{count}" for reason, count in
            sorted(summary["failing_by_reason"].items(), key=lambda kv: -kv[1])
        )
        return (f"{summary['failing']} of {summary['total']} series failing on their latest read"
                f" ({reasons}); their rows show last valid data, marked stale")

    def serve_snapshot(self, force: bool = False, wait: bool = True) -> dict:
        """The cached snapshot with freshness evaluated NOW, plus the live refresh state.

        The snapshot is rebuilt only when bars advance and readers are served
        the previous one while it rebuilds, so the freshness it was built with
        can be minutes old: a table computed at 10:00 still said "1 stale row"
        at 10:36. Each serve re-evaluates every row's series against the clock
        and the current failure record — cheap, no candles are read — and
        carries the same refresh state /api/health reports, so the page and
        Operations never quote different refreshes.
        """
        snap = self.snapshot(force, wait=wait)
        at = now_ms()
        rows = []
        current = stale = 0
        for row in snap["rows"]:
            if row.get("state") == "unresolved":
                rows.append(row)
                continue
            series = {}
            for tf, info in (row.get("series") or {}).items():
                failure = self.cache.failure(row["symbol"], tf)
                # The live read record, not the snapshot's copy: reads keep
                # succeeding between rebuilds. Its read time counts only while
                # the store holds no newer bar than the values shown were
                # computed from (a rebuild pending means the values are older).
                meta = self.store.get_meta(self.cache.exchange_id, row["symbol"], tf)
                fetched = info.get("fetched_at")
                if meta is not None and meta[1] == info.get("last_bar_ts"):
                    fetched = meta[0]
                elif meta is not None:
                    fetched = None
                omits = self.cache.omits_empty_bars
                entry = {
                    **info,
                    "fetched_at": fetched,
                    "data_through": data_through(tf, info.get("last_close_ts"), fetched, omits),
                    "quiet_since": quiet_since(tf, info.get("last_close_ts"), fetched, omits),
                    "failure": failure.to_json() if failure else None,
                    "error": failure.reason if failure else None,
                }
                entry["stale"] = series_reason(tf, entry, at) is not None
                series[tf] = entry
            freshness = row_freshness(series, at)
            if freshness["state"] == "current":
                current += 1
            else:
                stale += 1
            strategy = row.get("strategy")
            if isinstance(strategy, dict) and isinstance(strategy.get("series"), dict):
                slots = {}
                for slot, info in strategy["series"].items():
                    live = series.get(info.get("timeframe"))
                    merged = {**info, **({k: live[k] for k in
                                          ("stale", "failure", "error", "data_through",
                                           "fetched_at", "quiet_since")}
                                         if live else {})}
                    # Why this slot's conditions may read "No data"/stale: the
                    # same words as the row's freshness, from the same series;
                    # on a current series, the indicators that could not compute.
                    merged["reason"] = (series_reason(info.get("timeframe") or slot, merged, at)
                                        or unavailable_reason(info.get("unavailable")))
                    slots[slot] = merged
                strategy = {**strategy, "series": slots}
            rows.append({**row, "series": series, "strategy": strategy, "freshness": freshness})
        return {
            **snap,
            "rows": rows,
            "served_at": at,
            "last_refresh_at": self.last_refresh_ms,
            "last_refresh_error": self.last_refresh_error,
            "refresh": self.last_report,
            "series_summary": self.series_summary(),
            "freshness": {
                "current_rows": current, "stale_rows": stale,
                "snapshot_computed_at": snap.get("generated_at"),
                "rule": ("A series is stale when its latest read failed or its data stops more "
                         "than two of its bars ago. A row with any stale series shows its last "
                         "valid values and is not ranked with current rows."),
            },
        }

    def required_pairs(self) -> list[tuple[str, str]]:
        """Only resolved symbols, crossed with the timeframes actually in use."""
        tfs = self.config.active_timeframes()
        return [(s, tf) for s in self.resolution.native for tf in tfs]

    # --- market identity ----------------------------------------------

    def market_contract(self) -> dict[str, Any]:
        """Stable Spot identity for downstream Platform consumers.

        `venue` is the Platform's canonical venue id for the exchange the rows
        were computed from (COINBASE, KRAKEN, BINANCE), so a consumer never has
        to guess — and never labels one venue's data as another's.
        `history_limit_bars` is set when the venue serves no deeper history.
        """
        exchange = self.cache.exchange_id
        spec = SPOT_EXCHANGES.get(exchange)
        return {
            "exchange": exchange,
            "venue": venue_for(exchange),
            "label": spec["label"] if spec else exchange,
            "market_type": "spot",
            "contract_type": None,
            "linear": False,
            "spot": True,
            "history_limit_bars": history_cap_for(exchange),
        }

    def data_readiness(self) -> tuple[str, str | None]:
        """Whether the service can actually serve market data, for `/api/health`.

        `ready`: every configured symbol resolved and the last refresh had no
        failures. `partial`: some symbols or series are missing. `unavailable`:
        no symbol resolved (typically the exchange is unreachable from this
        host). The reason is fixed text, never raw exception output.
        """
        total = len(self.config.doc["symbols"])
        resolved = len(self.resolution.native)
        spec = SPOT_EXCHANGES.get(self.cache.exchange_id)
        market = f"{spec['label'] if spec else self.cache.exchange_id} spot"
        if total == 0:
            return "unavailable", "no symbols are configured"
        if resolved == 0:
            if any(r.startswith("exchange unreachable") for r in self.resolution.unresolved.values()):
                return "unavailable", (
                    f"{market} market is unreachable from this host; 0 of {total} symbols resolved"
                )
            return "unavailable", f"0 of {total} symbols resolved on {market}"
        problems = []
        if resolved < total:
            problems.append(f"{total - resolved} of {total} symbols unresolved on {market}")
        if self.last_refresh_error:
            problems.append(f"last refresh: {self.last_refresh_error}")
        if problems:
            return "partial", "; ".join(problems)
        return "ready", None

    def market_identity(self, symbol: str) -> dict[str, Any]:
        return {
            **self.market_contract(),
            "config_symbol": symbol,
            "native_symbol": self.resolution.native.get(symbol),
        }

    # --- rows ----------------------------------------------------------

    def _price_and_change(self, symbol: str, tfs: list[str]) -> tuple[float | None, float | None]:
        """Last close and 24h change, taken from the shortest cached series."""
        for tf in tfs:
            df = self.cache.get(symbol, tf, bars=max(2, DAY_MS // duration_ms(tf) + 1))
            if len(df) < 2:
                continue
            price = float(df["close"].iloc[-1])
            back = DAY_MS // duration_ms(tf)
            if back < 1 or len(df) <= back:
                return price, None
            earlier = float(df["close"].iloc[-1 - back])
            return price, ((price / earlier) - 1.0) * 100.0 if earlier else None
        return None, None

    def _performance(self, symbol: str, tfs: list[str]) -> tuple[float | None, float | None, float | None]:
        """R20-02: 7d / 30d change from the longest series, and 24h value traded.

        Read from bars already cached for the row; nothing is fetched. A change
        is None when the series does not reach back that far; turnover is None
        when the series carries no traded volume.
        """
        if not tfs:
            return None, None, None
        df = self.cache.get(symbol, tfs[-1])
        if len(df) < 2:
            return None, None, None
        last_close_ts = int(df["ts"].iloc[-1]) + duration_ms(tfs[-1])
        price = float(df["close"].iloc[-1])

        def change(days: int) -> float | None:
            cutoff = last_close_ts - days * DAY_MS
            closes = df["ts"] + duration_ms(tfs[-1])
            earlier = df.loc[closes <= cutoff, "close"]
            if earlier.empty or int(df["ts"].iloc[0]) + duration_ms(tfs[-1]) > cutoff:
                return None
            base = float(earlier.iloc[-1])
            return ((price / base) - 1.0) * 100.0 if base else None

        turnover = None
        short = self.cache.get(symbol, tfs[0])
        if len(short) and not short["volume"].isna().all():
            recent = short[short["ts"] + duration_ms(tfs[0]) > int(short["ts"].iloc[-1]) + duration_ms(tfs[0]) - DAY_MS]
            turnover = float((recent["close"] * recent["volume"]).sum())
        return change(7), change(30), turnover

    def build_row(self, symbol: str) -> ScreenerRow:
        if symbol in self.resolution.unresolved:
            return ScreenerRow(
                symbol=symbol, state="unresolved", market=self.market_identity(symbol),
                note=self.resolution.unresolved[symbol],
            )

        enabled = {k: v for k, v in self.config.doc["indicators"].items() if v["enabled"]}
        tfs = self.config.active_timeframes()

        row = ScreenerRow(symbol=symbol, state="ok", market=self.market_identity(symbol))
        row.price, row.change_24h_pct = self._price_and_change(symbol, tfs)
        row.change_7d_pct, row.change_30d_pct, row.turnover_24h = self._performance(symbol, tfs)

        frames: dict[str, pd.DataFrame] = {}
        for tf in tfs:
            df = frames[tf] = self.cache.get(symbol, tf)
            status: SeriesStatus = self.cache.status(symbol, tf)
            row.series[tf] = RowSeries(
                timeframe=tf,
                last_bar_ts=status.last_bar_ts,
                last_close_ts=status.last_close_ts,
                stale=status.stale,
                bars=len(df),
                fetched_at=status.fetched_at,
                data_through=status.data_through,
                failure=status.failure.to_json() if status.failure else None,
                quiet_since=status.to_json()["quiet_since"],
            )

        if all(len(df) == 0 for df in frames.values()):
            row.state = "no_data"
            row.note = "no candles cached yet"
            return row

        for name, spec in enabled.items():
            tf = spec["timeframe"]
            df = frames.get(tf)
            if df is None or df.empty:
                row.errors[name] = f"no data for {tf}"
                continue
            try:
                params = spec["params"]
                if name in {"candles", "classical"}:
                    # Exact confirmation time is part of the canonical pattern
                    # contract. The detector cannot infer a timeframe from a
                    # DataFrame, so the owning service supplies it explicitly.
                    params = {**params, "bar_duration_ms": duration_ms(tf)}
                row.indicators[name] = REGISTRY[name].compute(df, params)
            except (InsufficientData, MissingInput) as exc:
                row.errors[name] = str(exc)
            except Exception as exc:  # one bad indicator must not blank the row
                log.exception("%s failed on %s %s", name, symbol, tf)
                row.errors[name] = f"{type(exc).__name__}: {exc}"

        # Scored from whatever computed. Buckets with no inputs are dropped and
        # the weights renormalised, so a disabled indicator narrows the basis
        # rather than silently dragging every score toward neutral.
        row.score = compute_score(row.indicators, self.config.doc.get("scoring"))

        # §6.2 is off by default and never overwrites the score. When it is on
        # and a calibration exists for this symbol, the empirical rate is
        # attached alongside — with its own sample size and display string.
        empirical = (self.config.doc.get("scoring", {}).get("empirical") or {})
        if empirical.get("enabled"):
            stored = self.store.load_calibration(self.cache.exchange_id, symbol, tfs[0])
            expected = self._calibration_fingerprint(symbol, tfs[0])
            row.empirical = (
                calib.lookup(stored, row.score.get("score"), expected) if stored
                else {"available": False, "display": "not calibrated", "hit_rate": None, "n": 0}
            )

        try:
            row.strategy, row.mtf = self.build_strategy(symbol)
        except Exception as exc:
            log.exception("strategy failed on %s", symbol)
            row.errors["strategy"] = f"{type(exc).__name__}: {exc}"

        try:
            row.pivots = self.build_pivots(symbol)
        except Exception as exc:
            log.exception("pivots failed on %s", symbol)
            row.errors["pivots"] = f"{type(exc).__name__}: {exc}"

        if row.errors:
            row.state = "partial" if row.indicators else "no_data"
        return row

    def frame_row(self, key: str, market: dict[str, Any], cache: FrameCache) -> ScreenerRow:
        """R20-02: one row from Platform-supplied bars, through the same build_row.

        A shallow view of this service with the cache and identity swapped:
        the shared indicator, strategy and scoring settings apply unchanged, and
        nothing touches this service's own cache, store or symbol list.
        """
        view = copy.copy(self)
        view.cache = cache
        view.resolution = SymbolResolution(native={key: market.get("symbol", key)})
        view.market_identity = lambda symbol: {**market, "config_symbol": key}  # type: ignore[method-assign]
        return view.build_row(key)

    def rows(self) -> list[ScreenerRow]:
        return [self.build_row(s) for s in self.config.doc["symbols"]]

    def snapshot(self, force: bool = False, wait: bool = True) -> dict:
        """The cached snapshot, rebuilt on refresh rather than per request.

        Building it means the canonical indicators plus a three-timeframe strategy pass
        for every symbol — seconds of arithmetic. The UI polls; recomputing that
        on every poll wasted the work and made the page feel slow for no reason.
        """
        current = self._snapshot
        if not force and current is not None:
            if self._snapshot_stale:
                self._rebuild_in_background()
            return current  # never wait behind a rebuild
        # R22: a reader that must not queue behind the FIRST build (GET /api/screener) is told so at once.
        since = self._first_build_since_ms
        if not wait and not force and current is None and since is not None:
            raise SnapshotWarming(since)
        with self._snapshot_lock:
            if not force and self._snapshot is not None:
                return self._snapshot
            self._snapshot_stale = False
            gen = self._snapshot_gen
            first = self._snapshot is None
            if first:
                self._first_build_since_ms = now_ms()
            try:
                built = self._build_snapshot()
            finally:
                if first:
                    self._first_build_since_ms = None
            if gen == self._snapshot_gen:  # not invalidated while building
                self._snapshot = built
            return built

    def warm_snapshot(self) -> threading.Thread | None:
        """R22: build the first snapshot in a worker thread right after startup.

        Without it the first GET /api/screener after a restart built the table
        inline (seconds of arithmetic for every symbol and timeframe) and every
        concurrent reader queued behind _snapshot_lock; on a loaded machine that
        outlasted the Platform's 15 s request limit and the page saw 503s
        (observed on the R22 final preview, 3 in a row). Readers that arrive
        while it builds still wait for it, as before; nobody has to start it.
        """
        if self._snapshot is not None:
            return None

        def work() -> None:
            started = time.perf_counter()
            try:
                self.snapshot()
                log.info("startup snapshot built in %d ms", (time.perf_counter() - started) * 1000)
            except Exception:  # the first read builds it instead, as before
                log.exception("startup snapshot build failed")

        # Marked before the thread runs, so no reader slips into waiting behind it.
        self._first_build_since_ms = now_ms()
        thread = threading.Thread(target=work, name="screener-snapshot-warm", daemon=True)
        thread.start()
        return thread

    def _invalidate_snapshot(self) -> None:
        """The symbol set, config or calibration changed: the snapshot is wrong, not just old.

        Runs on the event loop, so it must not take _snapshot_lock (a build in a
        worker thread holds it for seconds). Plain attribute writes are atomic;
        builds compare the generation before storing.
        """
        self._snapshot_gen += 1
        self._snapshot = None

    def _rebuild_in_background(self) -> None:
        """One rebuild at a time, in a daemon thread; readers keep the current snapshot."""
        with self._snapshot_lock:
            if self._rebuilding or not self._snapshot_stale:
                return
            self._rebuilding = True
            self._snapshot_stale = False
            gen = self._snapshot_gen

        def work() -> None:
            built_ok = False
            try:
                built = self._build_snapshot()
                with self._snapshot_lock:
                    # A symbol edit meanwhile made this build wrong: drop it.
                    if self._snapshot_gen == gen and self._snapshot is not None:
                        self._snapshot = built
                built_ok = True
            except Exception:  # the next stale read or advancing refresh retries
                log.exception("background snapshot rebuild failed")
                self._snapshot_stale = True
            finally:
                self._rebuilding = False
            # Bars advanced while this built (the refresh found _rebuilding set):
            # build once more. Never after a failure — that would spin.
            if built_ok and self._snapshot_stale and self._snapshot is not None:
                self._rebuild_in_background()

        threading.Thread(target=work, name="screener-snapshot", daemon=True).start()

    def settings_view(self) -> dict:
        """The indicator, checklist and scoring settings rows are scored with.

        Part of every snapshot and (R22-04) of every own-list rows answer, so a
        page showing an account's own list never waits on the shared table's
        build just to learn them.
        """
        return {
            "indicators": {
                k: {"enabled": v["enabled"], "timeframe": v["timeframe"], "params": v["params"]}
                for k, v in self.config.doc["indicators"].items()
            },
            "strategy": {
                "enabled": bool((self.config.doc.get("strategy") or {}).get("enabled")),
                "name": (self.config.doc.get("strategy") or {}).get("name"),
                "timeframes": self.config.strategy_timeframes(),
                "rules": {
                    slot: [
                        {"id": r.id, "label": r.label, "required": r.required, "note": r.note}
                        for r in rules
                    ]
                    for slot, rules in strat.RULES.items()
                },
                "note": strat.evaluate({}, self.config.doc.get("strategy"))["note"],
            },
            "scoring": {
                "label": "Confluence Score",
                "mode": self.config.doc.get("scoring", {}).get("mode", "confluence_score"),
                "disclaimer": (
                    "A weighted confluence score, not a probability. "
                    "It has not been validated against forward returns."
                ),
                "weights": self.config.doc.get("scoring", {}).get("weights", {}),
                "ranging_multiplier": self.config.doc.get("scoring", {}).get(
                    "ranging_multiplier"
                ),
            },
        }

    def _build_snapshot(self) -> dict:
        started = time.perf_counter()
        rows = self.rows()
        return {
            "exchange": self.cache.exchange_id,
            "market": self.market_contract(),
            "generated_at": now_ms(),
            "last_refresh_at": self.last_refresh_ms,
            "last_refresh_error": self.last_refresh_error,
            "timeframes": self.config.active_timeframes(),
            **self.settings_view(),
            "unverified_symbols": [
                {"raw": u.raw, "note": u.note} for u in self.config.unverified_symbols
            ],
            "rows": [r.to_json() for r in rows],
            "compute_ms": round((time.perf_counter() - started) * 1000, 1),
        }

    # --- strategy ------------------------------------------------------

    def strategy_context(self, symbol: str, timeframe: str, unavailable: dict[str, str] | None = None) -> dict[str, Any]:
        """Every indicator the rule engine needs, on one timeframe.

        The strategy uses its own parameters, not the table's: it wants RSI(50)
        where the columns show RSI(14). Same cached candles either way, so the
        extra cost is arithmetic, not network.
        """
        spec = self.config.doc.get("strategy") or {}
        params = spec.get("indicators", {})
        df = self.cache.get(symbol, timeframe)
        if df.empty:
            return {}

        ctx: dict[str, Any] = {}
        for name, module in {**REGISTRY, **STRATEGY_EXTRAS}.items():
            if name in {"candles", "classical"}:
                continue          # the strategy has no automatic-pattern rule
            try:
                if name in ("pivots", "msb"):
                    ctx[name] = module.compute(df, params.get(name), timeframe=timeframe)
                else:
                    ctx[name] = module.compute(df, params.get(name))
            except InsufficientData as exc:
                ctx[name] = None
                if unavailable is not None:
                    unavailable[name] = f"too few closed bars (needs {exc.needed}, has {exc.got})"
            except MissingInput as exc:
                ctx[name] = None
                if unavailable is not None:
                    unavailable[name] = str(exc)
            except Exception:
                log.exception("strategy indicator %s failed on %s %s", name, symbol, timeframe)
                ctx[name] = None
                if unavailable is not None:
                    unavailable[name] = "calculation failed"
        return ctx

    #: Fields dropped from the per-timeframe payload. They are lists, they are
    #: large, and no column reads them — carrying them for 36 symbols x 3
    #: timeframes would multiply the response size for nothing.
    _MTF_DROP = {"sr": ("levels",), "pivots": ()}

    def _slim(self, contexts: dict[str, dict]) -> dict[str, dict]:
        slim: dict[str, dict] = {}
        for slot, ctx in contexts.items():
            out: dict[str, Any] = {}
            for name, block in ctx.items():
                if not isinstance(block, dict):
                    out[name] = block
                    continue
                drop = self._MTF_DROP.get(name, ())
                out[name] = {k: v for k, v in block.items() if k not in drop}
            slim[slot] = out
        return slim

    def build_pivots(self, symbol: str) -> dict[str, Any]:
        """Pivot sets by anchor period, off the coarsest cached series.

        The coarsest timeframe covers the most calendar time for a given bar
        count, which is what a weekly anchor needs: 1800 bars of 1h is 75 days,
        while 1800 bars of 5m is barely six. Every anchor is a whole number of
        those bars, so resampling is exact.
        """
        spec = self.config.doc.get("strategy") or {}
        anchors = tuple(spec.get("pivot_display_anchors") or pivots_mod.DISPLAY_ANCHORS)
        params = (spec.get("indicators") or {}).get("pivots")

        tfs = self.config.active_timeframes()
        if not tfs:
            return {}
        source_tf = tfs[-1]
        df = self.cache.get(symbol, source_tf)
        if df.empty:
            return {}

        out = pivots_mod.compute_for_anchors(df, params, anchors)
        for block in out.values():
            block["source_timeframe"] = source_tf
        return out

    def build_strategy(self, symbol: str) -> tuple[dict[str, Any] | None, dict[str, dict]]:
        slots = self.config.strategy_timeframes()
        if not slots:
            return None, {}

        unavailable: dict[str, dict[str, str]] = {slot: {} for slot in slots}
        contexts = {slot: self.strategy_context(symbol, tf, unavailable[slot]) for slot, tf in slots.items()}
        result = strat.evaluate(contexts, self.config.doc.get("strategy"))
        result["timeframes_used"] = slots
        result["series"] = {
            slot: {**self.cache.status(symbol, tf).to_json(), "unavailable": unavailable[slot]}
            for slot, tf in slots.items()
        }
        return result, self._slim(contexts)

    # --- calibration (§6.2) --------------------------------------------

    def _calibration_fingerprint(self, symbol: str, timeframe: str) -> str:
        fingerprint, _ = calib.calibration_fingerprint(
            self.config.doc,
            symbol,
            timeframe,
            exchange=self.cache.exchange_id,
            native_symbol=self.resolution.native.get(symbol),
            with_sr=True,
        )
        return fingerprint

    def _assess_calibration(self, payload: dict) -> dict:
        symbol = payload.get("symbol")
        timeframe = payload.get("timeframe")
        if not isinstance(symbol, str) or not isinstance(timeframe, str):
            return {
                **payload,
                "available": False,
                "current": False,
                "stale": True,
                "stale_reason": "legacy calibration lacks symbol/timeframe provenance",
            }
        return calib.assess_provenance(
            payload, self._calibration_fingerprint(symbol, timeframe)
        )

    async def calibrate(self, symbol: str, with_sr: bool = True) -> dict:
        """Run the walk-forward calibration for one symbol, off the event loop."""
        if symbol not in self.resolution.native:
            raise ValueError(f"{symbol} is not resolved on this exchange")
        if symbol in self._calibrating:
            raise ValueError(f"{symbol} is already being calibrated")

        doc = self.config.doc
        tf = self.config.active_timeframes()[0]
        needed = {tf} | {
            spec["timeframe"] for spec in doc["indicators"].values() if spec["enabled"]
        }
        frames = {source_tf: self.cache.get(symbol, source_tf) for source_tf in needed}
        if frames[tf].empty:
            raise ValueError(f"no cached candles for {symbol} at {tf}")
        missing = sorted(source_tf for source_tf, frame in frames.items() if frame.empty)
        if missing:
            raise ValueError(
                f"no cached candles for {symbol} at configured timeframe(s): "
                + ", ".join(missing)
            )

        self._calibrating.add(symbol)
        try:
            loop = asyncio.get_running_loop()
            payload = await loop.run_in_executor(
                None,
                lambda: calib.calibrate(
                    frames,
                    doc,
                    symbol,
                    tf,
                    with_sr=with_sr,
                    exchange=self.cache.exchange_id,
                    native_symbol=self.resolution.native.get(symbol),
                ),
            )
        finally:
            self._calibrating.discard(symbol)

        payload["generated_at"] = now_ms()
        self.store.save_calibration(self.cache.exchange_id, symbol, tf, payload)
        self._invalidate_snapshot()
        return self._assess_calibration(payload)

    def calibration(self, symbol: str) -> dict | None:
        tf = self.config.active_timeframes()[0]
        payload = self.store.load_calibration(self.cache.exchange_id, symbol, tf)
        return self._assess_calibration(payload) if payload else None

    def calibrations(self) -> list[dict]:
        return [
            self._assess_calibration(payload)
            for payload in self.store.list_calibrations(self.cache.exchange_id)
        ]

    # --- symbols -------------------------------------------------------

    async def add_symbol(self, symbol: str) -> dict:
        """§3 — validate against `load_markets()` before persisting, then backfill."""
        symbol = symbol.strip().upper()
        if "/" not in symbol:
            raise ValueError("symbol must be in BASE/QUOTE form, e.g. BTC/USDT")
        if symbol in self.config.doc["symbols"]:
            raise ValueError(f"{symbol} is already in the watchlist")

        probe = await resolve_symbols(self.feed, [symbol])
        if symbol not in probe.native:
            raise ValueError(probe.unresolved.get(symbol, "could not be resolved"))

        self.config.update({"symbols": self.config.doc["symbols"] + [symbol]})
        self.resolution.native[symbol] = probe.native[symbol]
        self.cache.symbol_map = dict(self.resolution.native)
        self._invalidate_snapshot()

        # Backfill every timeframe currently in use, so the row is not empty.
        await self.cache.refresh([(symbol, tf) for tf in self.config.active_timeframes()])
        return {"symbol": symbol, "native": probe.native[symbol]}

    def remove_symbol(self, symbol: str) -> dict:
        symbols = self.config.doc["symbols"]
        if symbol not in symbols:
            raise ValueError(f"{symbol} is not in the watchlist")
        self.config.update({"symbols": [s for s in symbols if s != symbol]})
        self.resolution.native.pop(symbol, None)
        self.resolution.unresolved.pop(symbol, None)
        self.cache.symbol_map = dict(self.resolution.native)
        self._invalidate_snapshot()
        return {"symbol": symbol, "removed": True}

    # --- presets -------------------------------------------------------

    def presets(self) -> dict[str, dict]:
        if not PRESETS_PATH.exists():
            return {}
        return json.loads(PRESETS_PATH.read_text())

    def save_preset(self, name: str) -> dict:
        """A preset is the indicator block only — timeframes, params, enabled flags."""
        name = name.strip()
        if not name:
            raise ValueError("preset name cannot be empty")
        all_presets = self.presets()
        all_presets[name] = {"indicators": self.config.doc["indicators"], "saved_at": now_ms()}
        tmp = PRESETS_PATH.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(all_presets, indent=2))
        tmp.replace(PRESETS_PATH)
        return {"name": name, "saved": True}

    async def load_preset(self, name: str) -> dict:
        all_presets = self.presets()
        if name not in all_presets:
            raise ValueError(f"no preset named {name!r}")
        self.config.update({"indicators": all_presets[name]["indicators"]})
        self._invalidate_snapshot()
        # Timeframes may have changed; fetch only the newly-required pairs.
        await self.refresh()
        return {"name": name, "loaded": True, "timeframes": self.config.active_timeframes()}

    def delete_preset(self, name: str) -> dict:
        all_presets = self.presets()
        if name not in all_presets:
            raise ValueError(f"no preset named {name!r}")
        del all_presets[name]
        PRESETS_PATH.write_text(json.dumps(all_presets, indent=2))
        return {"name": name, "deleted": True}
