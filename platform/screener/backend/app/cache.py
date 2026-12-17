"""Candle cache — the deduplication layer everything else reads through.

Two rules govern this module and both come straight from §2:

1. **Fetch is keyed by `(exchange, symbol, timeframe)`, not by indicator.**
   Callers hand in the set of pairs the config needs; identical pairs collapse.
   Eight indicators on 1h across 37 symbols cost 37 fetches, not 296.
2. **Closed bars only.** The forming bar is dropped here, once, so nothing
   downstream can accidentally compute on it. This is Pine's
   `barmerge.lookahead_off` + `barstate.isconfirmed` equivalent.

OWNER17:SCR-01 added the request budget and the failure record:

3. **Full history once, then only what closed since.** A series is backfilled
   to `fetch_bars` once (six Coinbase pages for 1800 bars, eight 1h pages for a
   derived 4h series); every later read asks for the bars after the newest one
   held, with a one-bar overlap so a revised final bar is re-read. Measured on
   the Coinbase preview this cut the steady state from ~6-8 requests per due
   series (~3,100 an hour for 30 symbols x 4 timeframes, bursts of 540-780 at
   the top of the hour) to one.
4. **A failure is kept per series, with its reason, until a read succeeds.**
   It used to exist only as a count on the refresh that hit it. A failing
   series backs off (30 s doubling, capped at its own timeframe and 15 min)
   instead of being re-requested on every 30-second tick.
5. **A venue that omits empty bars is not re-polled.** Coinbase publishes no
   candle for an interval without trades; once the exchange has been asked
   after the newest bar closed and had nothing newer, the series is current
   until the next bar closes (it was re-fetched on every tick).
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass

import pandas as pd

from .exchange import FAILURE_REASONS, MarketFeed, NoClosedBars, failure_kind
from .store import OhlcvStore
from .timeframes import duration_ms, is_closed

log = logging.getLogger(__name__)

DEFAULT_FETCH_BARS = 1800

#: After a bar closes, an exchange that has been asked at least this long
#: after the close and had no newer bar is taken at its word (no trades):
#: a tenth of the bar, at least 15 s and at most 5 min (5m: 30 s, 15m: 90 s,
#: 1h and 4h: 5 min). A venue that publishes a closed bar late is re-asked on
#: every tick inside that window rather than trusted after one empty answer.
SETTLE_MS = 15_000
SETTLE_CAP_MS = 5 * 60_000


def empty_answer_settle_ms(timeframe: str) -> int:
    return max(SETTLE_MS, min(duration_ms(timeframe) // 10, SETTLE_CAP_MS))

#: Beyond this many missing bars an incremental read is not attempted: the
#: series is backfilled again in full (a long outage, a sleeping host).
INCREMENTAL_MAX_BARS = 1000
#: Backoff for a failing series: first retry after this, doubling per attempt.
RETRY_BASE_MS = 30_000
RETRY_CAP_MS = 15 * 60_000


def now_ms() -> int:
    return int(time.time() * 1000)


@dataclass
class SeriesFailure:
    """The latest failed read of one series, kept until a read succeeds."""

    kind: str                 # exchange.failure_kind
    detail: str               # raw exception text — token-gated API only
    at: int                   # when the latest attempt failed
    attempts: int             # consecutive failed attempts
    retry_at: int             # not re-requested before this

    @property
    def reason(self) -> str:
        return FAILURE_REASONS.get(self.kind, FAILURE_REASONS["error"])

    def to_json(self, with_detail: bool = True) -> dict:
        out = {"kind": self.kind, "reason": self.reason, "at": self.at,
               "attempts": self.attempts, "retry_at": self.retry_at}
        if with_detail:
            out["detail"] = self.detail
        return out


#: How long a successful read with no newer bar may carry a series past its
#: newest bar, on a venue that omits intervals without trades: 12 bars, at
#: most 24 h (5m: 1 h, 15m: 3 h, 1h: 12 h, 4h: 24 h). Beyond it the series is
#: stale, "no trades since …" — a halted or delisted pair answers successfully
#: with no bars forever, and must not stay current. Venues that publish every
#: interval get no extension at all.
QUIET_EXTENSION_BARS = 12
QUIET_EXTENSION_CAP_MS = 24 * 3_600_000


def quiet_extension_ms(timeframe: str) -> int:
    return min(QUIET_EXTENSION_BARS * duration_ms(timeframe), QUIET_EXTENSION_CAP_MS)


def data_through(
    timeframe: str, last_close_ts: int | None, fetched_at: int | None, omits_empty_bars: bool = False,
) -> int | None:
    """Until when the held series is known complete.

    The newest bar's close. On a venue that omits intervals without trades
    (Coinbase), a later successful read with no newer bar extends that to the
    read's time — by at most `quiet_extension_ms`.
    """
    if last_close_ts is None:
        return None
    if not omits_empty_bars or fetched_at is None or fetched_at <= last_close_ts:
        return last_close_ts
    return min(fetched_at, last_close_ts + quiet_extension_ms(timeframe))


def quiet_since(
    timeframe: str, last_close_ts: int | None, fetched_at: int | None, omits_empty_bars: bool,
) -> int | None:
    """The newest bar's close when the exchange has since answered with nothing newer for over a bar."""
    if not omits_empty_bars or last_close_ts is None or fetched_at is None:
        return None
    return last_close_ts if fetched_at - last_close_ts > duration_ms(timeframe) else None


def series_is_stale(timeframe: str, through: int | None, failing: bool, at_ms: int | None = None) -> bool:
    """Stale: the latest read failed, or the data stops more than 2 bars of its timeframe ago."""
    if failing or through is None:
        return True
    at = now_ms() if at_ms is None else at_ms
    return at - through > 2 * duration_ms(timeframe)


@dataclass(frozen=True)
class SeriesStatus:
    """What the UI needs to render provenance and staleness for one series."""

    symbol: str
    timeframe: str
    bars: int
    last_bar_ts: int | None      # open time of the newest closed bar
    last_close_ts: int | None    # close time of that bar — the timestamp §2.2 exposes
    fetched_at: int | None       # the last SUCCESSFUL read from the exchange
    error: str | None = None
    failure: SeriesFailure | None = None
    omits_empty_bars: bool = False   # the venue publishes no bar for an interval without trades

    @property
    def data_through(self) -> int | None:
        return data_through(self.timeframe, self.last_close_ts, self.fetched_at, self.omits_empty_bars)

    @property
    def stale(self) -> bool:
        """True when the latest read failed, or the data is older than 2x its own timeframe."""
        return series_is_stale(self.timeframe, self.data_through, self.failure is not None)

    def to_json(self) -> dict:
        return {
            "symbol": self.symbol,
            "timeframe": self.timeframe,
            "bars": self.bars,
            "last_bar_ts": self.last_bar_ts,
            "last_close_ts": self.last_close_ts,
            "fetched_at": self.fetched_at,
            "data_through": self.data_through,
            "quiet_since": quiet_since(self.timeframe, self.last_close_ts, self.fetched_at,
                                       self.omits_empty_bars),
            "stale": self.stale,
            "error": self.error or (self.failure.reason if self.failure else None),
            "failure": self.failure.to_json() if self.failure else None,
        }


@dataclass
class RefreshReport:
    requested: int = 0        # pairs asked for, after dedup
    fetched: int = 0          # pairs that actually hit the network
    served_from_cache: int = 0
    failed: dict[tuple[str, str], str] = None  # type: ignore[assignment]
    due: int = 0              # pairs that needed a read this round
    backing_off: int = 0      # failing pairs not retried yet this round
    advanced: int = 0         # pairs whose newest closed bar moved forward
    incremental: int = 0      # reads that asked only for bars after the newest held
    requests: int | None = None  # HTTP calls made (None when the feed does not count)
    started_at: int = 0
    duration_ms: int = 0

    def __post_init__(self) -> None:
        if self.failed is None:
            self.failed = {}

    def to_json(self) -> dict:
        return {
            "requested": self.requested, "due": self.due, "fetched": self.fetched,
            "served_from_cache": self.served_from_cache, "backing_off": self.backing_off,
            "advanced": self.advanced, "incremental": self.incremental,
            "failed": len(self.failed), "requests": self.requests,
            "at": self.started_at, "duration_ms": self.duration_ms,
        }


def drop_forming_bar(
    rows: list[list[float]], timeframe: str, at_ms: int | None = None, settle_ms: int = 0,
) -> list[list[float]]:
    """Strip any bar that has not finished forming. §2.2 — non-negotiable.

    `settle_ms` additionally withholds a bar that closed less than that long
    ago (a derived bar whose last native bar may not be published yet).
    """
    at = (now_ms() if at_ms is None else at_ms) - settle_ms
    return [r for r in rows if is_closed(int(r[0]), timeframe, at)]


def retry_delay_ms(timeframe: str, attempts: int) -> int:
    """30 s, 60 s, 120 s … capped at the series' own bar length (and 15 min)."""
    cap = max(RETRY_BASE_MS, min(duration_ms(timeframe), RETRY_CAP_MS))
    return min(RETRY_BASE_MS * (2 ** max(0, attempts - 1)), cap)


class CandleCache:
    def __init__(
        self,
        feed: MarketFeed,
        store: OhlcvStore,
        fetch_bars: int = DEFAULT_FETCH_BARS,
        max_concurrent: int = 8,
        symbol_map: dict[str, str] | None = None,
    ) -> None:
        self.feed = feed
        self.store = store
        self.fetch_bars = fetch_bars
        # config symbol -> exchange-native symbol (see exchange.SymbolResolution).
        # Cache rows stay keyed by the config symbol within the feed's exchange
        # namespace. `binance` and legacy `binanceusdm` rows therefore cannot mix.
        self.symbol_map: dict[str, str] = dict(symbol_map or {})
        self._sem = asyncio.Semaphore(max_concurrent)
        # Guards against two concurrent refreshes racing on the same pair — the
        # second would otherwise fetch before the first has written its meta row.
        self._inflight: dict[tuple[str, str], asyncio.Task] = {}
        #: The latest failed read per series, until a read succeeds (SCR-01).
        self.failures: dict[tuple[str, str], SeriesFailure] = {}
        #: Pairs whose last read used the incremental path, for the report.
        self._incremental: set[tuple[str, str]] = set()
        #: See exchange.SPOT_EXCHANGES["omits_empty_bars"]; feeds that do not say publish every interval.
        self.omits_empty_bars = bool(getattr(feed, "omits_empty_bars", False))

    @property
    def exchange_id(self) -> str:
        return self.feed.id

    def native(self, symbol: str) -> str:
        return self.symbol_map.get(symbol, symbol)

    # --- freshness -----------------------------------------------------

    def _settle_ms(self, timeframe: str) -> int:
        settle = getattr(self.feed, "settle_ms", None)
        try:
            return int(settle(timeframe)) if callable(settle) else 0
        except Exception:
            return 0

    def is_fresh(self, symbol: str, timeframe: str, at_ms: int | None = None) -> bool:
        """§2.4: a series is fresh until the next bar of its own timeframe closes.

        Also fresh: the exchange was read after the newest bar closed (and
        settled) and had no newer bar — an interval without trades, which
        Coinbase simply omits. Re-asking every tick cannot produce that bar.
        """
        meta = self.store.get_meta(self.exchange_id, symbol, timeframe)
        if meta is None:
            return False
        fetched_at, last_bar_ts = meta
        at = now_ms() if at_ms is None else at_ms
        step = duration_ms(timeframe)
        # The newest bar that *could* be closed right now.
        newest_closed_open = ((at // step) * step) - step
        if last_bar_ts >= newest_closed_open:
            return True
        settled = newest_closed_open + step + max(
            empty_answer_settle_ms(timeframe), self._settle_ms(timeframe) + 1_000)
        return fetched_at >= settled

    def failure(self, symbol: str, timeframe: str) -> SeriesFailure | None:
        return self.failures.get((symbol, timeframe))

    def retain_failures(self, required: set[tuple[str, str]]) -> None:
        """Drop failure records of series no longer required (symbol removed, timeframe changed).

        Called by the service against the full required set only: a refresh
        of a subset (adding one symbol) must not erase every other record.
        """
        for pair in [p for p in self.failures if p not in required]:
            self.failures.pop(pair, None)
        self._incremental &= required

    # --- refresh -------------------------------------------------------

    async def refresh(
        self, pairs: list[tuple[str, str]], force: bool = False
    ) -> RefreshReport:
        """Bring every `(symbol, timeframe)` pair up to date, fetching each at most once."""
        unique = sorted(set(pairs))
        started = now_ms()
        report = RefreshReport(requested=len(unique), started_at=started)
        requests_before = getattr(self.feed, "requests", None)

        stale_pairs = [p for p in unique if force or not self.is_fresh(*p)]
        due = [
            p for p in stale_pairs
            if force or p not in self.failures or self.failures[p].retry_at <= started
        ]
        report.due = len(due)
        report.backing_off = len(stale_pairs) - len(due)
        report.served_from_cache = len(unique) - len(stale_pairs)

        results = await asyncio.gather(
            *(self._refresh_one(sym, tf) for sym, tf in due),
            return_exceptions=True,
        )
        finished = now_ms()
        for pair, outcome in zip(due, results):
            if isinstance(outcome, BaseException):
                kind = failure_kind(outcome)
                previous = self.failures.get(pair)
                attempts = (previous.attempts if previous else 0) + 1
                self.failures[pair] = SeriesFailure(
                    kind=kind, detail=f"{type(outcome).__name__}: {outcome}"[:300],
                    at=finished, attempts=attempts,
                    retry_at=finished + retry_delay_ms(pair[1], attempts),
                )
                report.failed[pair] = f"{type(outcome).__name__}: {outcome}"
                log.warning("fetch failed for %s %s (%s, attempt %d): %s",
                            pair[0], pair[1], kind, attempts, outcome)
            else:
                self.failures.pop(pair, None)
                report.fetched += 1
                if outcome:
                    report.advanced += 1
                if pair in self._incremental:
                    report.incremental += 1
        requests_after = getattr(self.feed, "requests", None)
        if isinstance(requests_before, int) and isinstance(requests_after, int):
            report.requests = requests_after - requests_before
        report.duration_ms = finished - started
        if report.due:
            log.info(
                "refresh %s: %d of %d series due, %d read (%d incremental), %d failed, "
                "%d backing off, %s requests, %d ms",
                self.exchange_id, report.due, report.requested, report.fetched,
                report.incremental, len(report.failed), report.backing_off,
                "?" if report.requests is None else report.requests, report.duration_ms,
            )
        return report

    async def _refresh_one(self, symbol: str, timeframe: str) -> int:
        key = (symbol, timeframe)
        task = self._inflight.get(key)
        if task is not None:
            return await asyncio.shield(task)

        task = asyncio.ensure_future(self._do_fetch(symbol, timeframe))
        self._inflight[key] = task
        try:
            return await task
        finally:
            self._inflight.pop(key, None)

    def _incremental_since(self, symbol: str, timeframe: str, at: int) -> tuple[int, int] | None:
        """(since, limit) for a read of only the bars after the newest held, or None for a full read.

        Incremental only when this series was backfilled to at least the
        current depth and the gap is bounded. `since` is one bar before the
        newest held bar, so that bar is re-read (a revised final bar wins, and
        a derived bar is refolded from all of its native bars).
        """
        meta = self.store.get_meta(self.exchange_id, symbol, timeframe)
        if meta is None:
            return None
        if self.store.get_backfill_target(self.exchange_id, symbol, timeframe) < self.fetch_bars:
            return None
        _fetched_at, last_bar_ts = meta
        step = duration_ms(timeframe)
        gap = max(0, (at // step) * step - last_bar_ts) // step
        if gap > INCREMENTAL_MAX_BARS:
            return None
        return last_bar_ts - step, int(gap) + 3

    async def _do_fetch(self, symbol: str, timeframe: str) -> bool:
        """Read one series. True when its newest closed bar moved forward."""
        key = (symbol, timeframe)
        plan = self._incremental_since(symbol, timeframe, now_ms())
        async with self._sem:
            if plan is None:
                rows = await self.feed.fetch_ohlcv(self.native(symbol), timeframe, self.fetch_bars)
            else:
                since, limit = plan
                rows = await self.feed.fetch_ohlcv(self.native(symbol), timeframe, limit, since=since)
        fetched_at = now_ms()

        closed = drop_forming_bar(rows, timeframe, fetched_at, self._settle_ms(timeframe))
        previous = self.store.get_meta(self.exchange_id, symbol, timeframe)
        previous_last = previous[1] if previous else None
        if plan is None:
            self._incremental.discard(key)
            if not closed:
                raise NoClosedBars(f"no closed bars returned for {symbol} {timeframe}")
        else:
            self._incremental.add(key)

        if closed:
            self.store.upsert(self.exchange_id, symbol, timeframe, closed)
            self.store.trim(self.exchange_id, symbol, timeframe, keep=self.fetch_bars * 2)
        newest = int(closed[-1][0]) if closed else None
        last_bar_ts = max(t for t in (newest, previous_last) if t is not None)
        self.store.set_meta(
            self.exchange_id, symbol, timeframe,
            fetched_at=fetched_at, last_bar_ts=last_bar_ts,
            backfill_target=self.fetch_bars if plan is None else None,
        )
        return previous_last is None or last_bar_ts > previous_last

    # --- reads ---------------------------------------------------------

    def get(self, symbol: str, timeframe: str, bars: int | None = None) -> pd.DataFrame:
        """Closed bars for one series, oldest-first. Empty frame if never fetched."""
        return self.store.load(
            self.exchange_id, symbol, timeframe, limit=bars or self.fetch_bars
        )

    def status(self, symbol: str, timeframe: str, error: str | None = None) -> SeriesStatus:
        meta = self.store.get_meta(self.exchange_id, symbol, timeframe)
        df = self.store.load(self.exchange_id, symbol, timeframe, limit=self.fetch_bars)
        last_bar_ts = int(df["ts"].iloc[-1]) if len(df) else None
        return SeriesStatus(
            symbol=symbol,
            timeframe=timeframe,
            bars=len(df),
            last_bar_ts=last_bar_ts,
            last_close_ts=None if last_bar_ts is None else last_bar_ts + duration_ms(timeframe),
            fetched_at=meta[0] if meta else None,
            error=error,
            failure=self.failures.get((symbol, timeframe)),
            omits_empty_bars=self.omits_empty_bars,
        )
