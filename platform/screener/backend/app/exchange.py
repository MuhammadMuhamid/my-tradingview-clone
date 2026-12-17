"""Exchange abstraction for the Scanner's Spot market feed.

Everything above this module talks to `MarketFeed`, never to ccxt. That keeps
network behavior testable with a fake while the production adapter remains
pinned to an explicit allowlist of Spot venues (`SPOT_EXCHANGES`). Binance
answers HTTP 451 from some hosts (the US preview among them), so the shipped
default is Coinbase Exchange Spot; Binance and Kraken stay selectable with
`SCREENER_EXCHANGE` (see config.py). A row always names the venue it was
computed from — data from one venue is never labelled as another's.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable

from .timeframes import duration_ms as timeframe_ms

log = logging.getLogger(__name__)

BINANCE_SPOT = "binance"
COINBASE_SPOT = "coinbaseexchange"
KRAKEN_SPOT = "kraken"
DEFAULT_SPOT_EXCHANGE = COINBASE_SPOT

#: The only ccxt exchange ids the Scanner may use, each a SPOT market. `venue`
#: is the Platform's canonical venue id (instrument:v1:<venue>:spot:…), so a
#: Screener row names the same venue a chart of that pair does.
#: `page_cap`: bars returned per `fetch_ohlcv` call, measured — ccxt does not
#: expose these uniformly, and asking for more is silently truncated, which is
#: how a "750-bar" series quietly becomes a 500-bar one.
#: `history_cap`: the deepest history the venue serves at all. Kraken's public
#: OHLC endpoint returns only the most recent 720 bars of any interval; older
#: pages do not exist, so the series is 720 bars and says so (never padded).
#: `omits_empty_bars`: the venue publishes no candle for an interval without
#: trades (Coinbase), so "the exchange answered and had no newer bar" can mean
#: "no trades", not "no data". Only for such a venue may a successful read
#: extend a series' freshness past its newest bar, and only for a bounded time
#: (cache.QUIET_EXTENSION). Binance and Kraken publish every interval.
SPOT_EXCHANGES: dict[str, dict] = {
    BINANCE_SPOT: {"venue": "BINANCE", "label": "Binance", "page_cap": 1000, "history_cap": None,
                   "omits_empty_bars": False},
    COINBASE_SPOT: {"venue": "COINBASE", "label": "Coinbase", "page_cap": 300, "history_cap": None,
                    "omits_empty_bars": True},
    KRAKEN_SPOT: {"venue": "KRAKEN", "label": "Kraken", "page_cap": 720, "history_cap": 720,
                  "omits_empty_bars": False},
}
_PAGE_CAPS = {key: spec["page_cap"] for key, spec in SPOT_EXCHANGES.items()}

#: A timeframe the venue does not publish (Coinbase has no 4h) is built from
#: the largest native timeframe that divides it, on the same UTC grid. This
#: bounds the native bars read for one derived series (2400 1h bars -> ~600 4h
#: bars), so a derived column costs a fixed number of requests.
DERIVED_NATIVE_BAR_CAP = 2400

#: A derived bar (Coinbase 4h from 1h) is taken as closed only this long after
#: its close. Fetched seconds after the boundary, the venue may not yet publish
#: the native bar that closes at the same instant, and a 4h bar folded from
#: three of its four hours would be stored as final. Native bars are re-read
#: with a one-bar overlap on the next incremental fetch, so they need no wait.
DERIVED_SETTLE_MS = 60_000

#: Transient request failures are retried on the same page this many times
#: (with a short backoff) before the series is reported as failed. Without a
#: retry, one dropped page out of the six a full Coinbase history needs failed
#: the whole series.
PAGE_RETRIES = 2


def venue_for(exchange_id: str) -> str:
    """The Platform's canonical venue id for an allowlisted ccxt exchange id."""
    spec = SPOT_EXCHANGES.get(exchange_id)
    return spec["venue"] if spec else exchange_id.upper()


def history_cap_for(exchange_id: str) -> int | None:
    spec = SPOT_EXCHANGES.get(exchange_id)
    return spec["history_cap"] if spec else None


@runtime_checkable
class MarketFeed(Protocol):
    id: str

    async def load_markets(self) -> dict[str, dict]: ...

    async def fetch_ohlcv(
        self, symbol: str, timeframe: str, limit: int, since: int | None = None,
    ) -> list[list[float]]: ...

    async def close(self) -> None: ...


@dataclass
class SymbolResolution:
    """Outcome of validating the configured symbol list against `load_markets()`.

    Config carries ccxt's unified Spot `BASE/QUOTE` symbols (§3). `native` is
    retained as an explicit mapping so callers can prove that the represented
    instrument is the exact configured Spot pair, never a substituted contract.
    """

    native: dict[str, str] = field(default_factory=dict)   # config symbol -> exchange symbol
    unresolved: dict[str, str] = field(default_factory=dict)  # config symbol -> reason

    @property
    def valid(self) -> list[str]:
        return list(self.native)

    def __bool__(self) -> bool:
        return bool(self.native)


_DENOM_PREFIXES = ("1000", "10000", "1000000", "1M")


def _near_match_hint(markets: dict[str, dict], base: str, quote: str) -> str:
    """Suggest a denominated Spot market without adopting it."""
    for prefix in _DENOM_PREFIXES:
        alt = f"{prefix}{base}"
        for m in markets.values():
            if (m.get("base") == alt and m.get("quote") == quote
                    and m.get("spot") is True and m.get("active") is not False):
                return f" — did you mean {alt}/{quote}? (denominated market, different price scale)"
    return ""


def _match_market(markets: dict[str, dict], symbol: str) -> tuple[str | None, str | None]:
    """Resolve only the exact active Spot `BASE/QUOTE` instrument."""
    market = markets.get(symbol)
    if market is not None:
        if market.get("active") is False:
            return None, "market is inactive (delisted or halted)"
        if market.get("spot") is not True:
            return None, "exact symbol is not a Spot market"
        native = market.get("symbol")
        if native != symbol:
            return None, "exchange market identity does not match the configured Spot symbol"
        return native, None

    base, _, quote = symbol.partition("/")
    return None, "not listed as an exact Spot market on this exchange" + _near_match_hint(
        markets, base, quote
    )


class CcxtFeed:
    """`ccxt.async_support` adapter. Rate limiting is delegated to ccxt itself.

    `requests` counts every HTTP call made for candles (retries included), so a
    refresh can report what it actually cost against the venue's budget.
    """

    requests: int = 0

    def __init__(self, exchange_id: str = DEFAULT_SPOT_EXCHANGE, options: dict | None = None) -> None:
        import ccxt.async_support as ccxt_async

        if exchange_id not in SPOT_EXCHANGES:
            raise ValueError(
                "Scanner market feed must be an allowlisted Spot exchange "
                f"({', '.join(SPOT_EXCHANGES)}); got {exchange_id!r}"
            )
        if not hasattr(ccxt_async, exchange_id):
            raise ValueError(f"unknown exchange id: {exchange_id!r}")
        self.id = exchange_id
        client_options = dict((options or {}).get("options") or {})
        client_options["defaultType"] = "spot"
        config = {"enableRateLimit": True, **(options or {}), "options": client_options}
        self._client = getattr(ccxt_async, exchange_id)(config)
        self._markets: dict[str, dict] | None = None

    @property
    def omits_empty_bars(self) -> bool:
        return bool(SPOT_EXCHANGES.get(self.id, {}).get("omits_empty_bars"))

    async def load_markets(self) -> dict[str, dict]:
        if self._markets is None:
            self._markets = await self._client.load_markets()
        return self._markets

    async def fetch_ohlcv(
        self, symbol: str, timeframe: str, limit: int, since: int | None = None,
    ) -> list[list[float]]:
        """`limit` bars of `timeframe`, derived from a native timeframe when the venue has none.

        With `since` (a bar open time) only the bars from `since` onward are
        read — the incremental path, one page in the steady state.
        """
        native = self._native_source(timeframe)
        if native is None:
            if since is not None:
                return await self._fetch_forward(symbol, timeframe, since, limit)
            return await self._fetch_native(symbol, timeframe, limit)
        source_tf, factor = native
        want = min(limit * factor + factor, DERIVED_NATIVE_BAR_CAP)
        if since is not None:
            rows = await self._fetch_forward(symbol, source_tf, since, want)
        else:
            rows = await self._fetch_native(symbol, source_tf, want)
        return aggregate_bars(rows, timeframe)

    def settle_ms(self, timeframe: str) -> int:
        """How long after its close a bar of `timeframe` is accepted as final (see DERIVED_SETTLE_MS)."""
        try:
            return DERIVED_SETTLE_MS if self._native_source(timeframe) is not None else 0
        except ValueError:
            return 0

    async def _page(self, symbol: str, timeframe: str, limit: int, since: int | None = None) -> list[list[float]]:
        """One candles request, retried on transient (network / rate-limit) failures only."""
        attempt = 0
        while True:
            self.requests = getattr(self, "requests", 0) + 1
            try:
                if since is None:
                    return await self._client.fetch_ohlcv(symbol, timeframe=timeframe, limit=limit)
                return await self._client.fetch_ohlcv(symbol, timeframe=timeframe, since=since, limit=limit)
            except Exception as exc:
                kind = failure_kind(exc)
                if kind not in TRANSIENT_KINDS or attempt >= PAGE_RETRIES:
                    raise
                attempt += 1
                # A rate-limit answer needs a real pause; a dropped connection does not.
                await asyncio.sleep((2.0 if kind == "rate_limited" else 0.5) * attempt)

    async def _fetch_forward(self, symbol: str, timeframe: str, since: int, limit: int) -> list[list[float]]:
        """Bars from `since` onward, paging forward; at most `limit` bars.

        A page answers a window of `want` bar slots from its cursor. An empty
        page, or a page whose bars stop early, is a window without trades on a
        venue that omits empty intervals: the cursor moves past the whole
        window and reading goes on (it used to stop there, so a pair quiet for
        more than one page — 25 h on Coinbase 5m — never reached the bars
        after trading resumed). Bounded: one page per `page_cap` slots between
        `since` and now, plus one.
        """
        page_cap = self._page_cap()
        step = timeframe_ms(timeframe)
        bars: dict[int, list[float]] = {}
        cursor = int(since)
        now = int(time.time() * 1000)
        windowed = self.omits_empty_bars
        slots = max(limit, (now - cursor) // step + 1)
        for _ in range(max(1, -(-slots // page_cap)) + 1):
            want = min(page_cap, max(1, limit - len(bars)))
            page = await self._page(symbol, timeframe, want, since=cursor)
            fresh = [r for r in page if int(r[0]) >= cursor]
            for row in fresh:
                bars[int(row[0])] = row
            if len(bars) >= limit:
                break
            window_end = cursor + want * step
            if not fresh:
                cursor = window_end
            elif windowed:
                cursor = max(int(fresh[-1][0]) + step, window_end)
            else:
                cursor = int(fresh[-1][0]) + step
            if cursor > now:
                break
        return [bars[ts] for ts in sorted(bars)][:limit]

    def _native_source(self, timeframe: str) -> tuple[str, int] | None:
        """None when `timeframe` is native (or the client does not say); else (source, factor)."""
        native = getattr(self._client, "timeframes", None)
        if not isinstance(native, dict) or not native or timeframe in native:
            return None
        step = timeframe_ms(timeframe)
        best: tuple[str, int] | None = None
        for candidate in native:
            try:
                candidate_ms = timeframe_ms(candidate)
            except ValueError:
                continue
            if candidate_ms < step and step % candidate_ms == 0:
                if best is None or candidate_ms > timeframe_ms(best[0]):
                    best = (candidate, step // candidate_ms)
        if best is None:
            raise ValueError(f"{self.id} publishes no timeframe that {timeframe} can be built from")
        return best

    async def _fetch_native(self, symbol: str, timeframe: str, limit: int) -> list[list[float]]:
        """Fetch `limit` bars, paginating backwards when the exchange caps a page.

        Binance returns at most 1000 Spot bars per call regardless of what you
        ask for, and the screener needs more than that: Pine seeds `ta.ema` with
        an SMA, and a 200-period EMA carries ~0.4% of that seed after 550 bars.
        Two pages put it under 1e-7, which is what the §8.1 tolerance needs.
        """
        page_cap = self._page_cap()
        history_cap = history_cap_for(self.id)
        if history_cap is not None:
            # Older pages do not exist on this venue; asking for them only
            # spends requests. The series is shorter, and its bar count says so.
            limit = min(limit, history_cap)
        if limit <= page_cap:
            return await self._page(symbol, timeframe, limit)

        step = timeframe_ms(timeframe)
        newest = await self._page(symbol, timeframe, page_cap)
        if not newest:
            return []

        bars: dict[int, list[float]] = {int(r[0]): r for r in newest}
        oldest_ts = int(newest[0][0])

        while len(bars) < limit:
            want = min(page_cap, limit - len(bars))
            since = oldest_ts - want * step
            page = await self._page(symbol, timeframe, want, since=since)
            page = [r for r in page if int(r[0]) < oldest_ts]
            if not page:
                break  # exchange has no more history
            for row in page:
                bars[int(row[0])] = row
            oldest_ts = int(page[0][0])

        ordered = [bars[ts] for ts in sorted(bars)]
        return ordered[-limit:]

    def _page_cap(self) -> int:
        """Largest page the exchange will actually return, whatever we ask for."""
        limits = (self._client.options or {}).get("fetchOHLCVLimit")
        return int(limits) if limits else _PAGE_CAPS.get(self.id, 1000)

    async def close(self) -> None:
        await self._client.close()


#: Failure kinds a page is retried on, and the series retried on later.
TRANSIENT_KINDS = frozenset({"rate_limited", "timeout", "network", "exchange_unavailable"})

#: Fixed reader-facing text per failure kind. Raw exception text is kept as
#: `detail` for the token-gated API only; it is never the primary copy and is
#: never put on the open /api/health route.
FAILURE_REASONS: dict[str, str] = {
    "rate_limited": "rate-limited by the exchange",
    "timeout": "the exchange did not answer in time",
    "network": "network error reaching the exchange",
    "exchange_unavailable": "the exchange reported itself unavailable",
    "rejected": "the exchange rejected the request",
    "exchange_error": "the exchange returned an error",
    "no_bars": "the exchange returned no closed bars",
    "error": "the fetch failed",
}


def failure_kind(exc: BaseException) -> str:
    """Classify a fetch failure by its ccxt class (matched by name, so no import is needed)."""
    names = {klass.__name__ for klass in type(exc).__mro__}
    if names & {"RateLimitExceeded", "DDoSProtection"}:
        return "rate_limited"
    if "RequestTimeout" in names or isinstance(exc, asyncio.TimeoutError):
        return "timeout"
    if names & {"ExchangeNotAvailable", "OnMaintenance"}:
        return "exchange_unavailable"
    if "NetworkError" in names or isinstance(exc, (ConnectionError, OSError)):
        return "network"
    if names & {"BadSymbol", "BadRequest", "PermissionDenied", "AuthenticationError"}:
        return "rejected"
    if "ExchangeError" in names:
        return "exchange_error"
    if isinstance(exc, NoClosedBars):
        return "no_bars"
    return "error"


class NoClosedBars(RuntimeError):
    """A full fetch returned nothing that had finished forming."""


def aggregate_bars(rows: list[list[float]], timeframe: str) -> list[list[float]]:
    """Fold native OHLCV rows into `timeframe` buckets on the UTC grid.

    open = first open, high = max, low = min, close = last close, volume = sum.
    The oldest bucket is dropped: the native window may begin inside it, and a
    bucket built from part of its bars would be a different bar. A bucket with
    a missing interior bar (no trades in that hour) is still exact. The newest
    bucket may be forming; the cache drops forming bars by open time + step.
    """
    step = timeframe_ms(timeframe)
    buckets: dict[int, list[float]] = {}
    for row in sorted(rows, key=lambda r: int(r[0])):
        ts = int(row[0])
        bucket = (ts // step) * step
        o, h, l, c, v = (float(x) for x in row[1:6])
        held = buckets.get(bucket)
        if held is None:
            buckets[bucket] = [bucket, o, h, l, c, v]
        else:
            held[2] = max(held[2], h)
            held[3] = min(held[3], l)
            held[4] = c
            held[5] += v
    ordered = [buckets[key] for key in sorted(buckets)]
    return ordered[1:]


async def resolve_symbols(feed: MarketFeed, symbols: list[str]) -> SymbolResolution:
    """Validate every configured symbol. Invalid ones are reported, never dropped."""
    result = SymbolResolution()
    try:
        markets = await feed.load_markets()
    except Exception as exc:  # network, geo-block, auth — all fatal for resolution
        log.error("load_markets failed on %s: %s", getattr(feed, "id", "?"), exc)
        result.unresolved = {s: f"exchange unreachable: {exc}" for s in symbols}
        return result

    for symbol in symbols:
        native, reason = _match_market(markets, symbol)
        if native is None:
            result.unresolved[symbol] = reason or "unresolved"
        else:
            result.native[symbol] = native

    if result.unresolved:
        log.warning(
            "%d symbol(s) unresolved on %s: %s",
            len(result.unresolved),
            getattr(feed, "id", "?"),
            ", ".join(sorted(result.unresolved)),
        )
    return result
