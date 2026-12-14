/**
 * Live prices on any network.
 *
 * On the owner's network `stream.binance.com` answers the websocket handshake
 * with HTTP 451 and the socket closes before it opens; the market-data-only
 * endpoint `data-stream.binance.vision` is reachable. These pin the browser's
 * side of the repair: one origin list, tried in order with a fast rotation on
 * a refused handshake; a bounded reconnect on any close; `live` only once a
 * frame has arrived; a Content-Security-Policy that permits every origin the
 * registry may open; and cause text a trader can act on.
 *
 * Everything runs against a fake transport and a fake clock. Nothing here
 * contacts Binance.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bookTickerStreamName, combinedStreamPath, describeStreamState, klineStreamName,
  MARKET_STREAM_ORIGINS, MarketStreamRegistry, miniTickerStreamName, reconnectDelayMs,
  singleStreamPath, STREAM_CONNECT_TIMEOUT_MS, STREAM_SILENCE_TIMEOUT_MS, streamUrl,
  type StreamScheduler, type StreamSocket, type StreamState, type StreamTransport,
} from "../lib/marketStream";
import { MarketFeedRegistry } from "../lib/marketFeed";
import { BINANCE_SPOT_STREAM_ORIGIN, serverBinanceStreamOrigins } from "../lib/marketStream";
import { bookQuoteStreamKey } from "../lib/useBookQuote";
import fs from "node:fs";
import path from "node:path";
import { retainTickers, tickerFrom, watchlistStreamKey } from "../lib/useWatchlistTickers";

interface FakeSocket extends StreamSocket {
  url: string;
  open: boolean;
  handlers: {
    onOpen: () => void; onMessage: (data: string) => void; onClose: () => void; onError: () => void;
  };
  sent: string[];
}

function fakeTransport(): StreamTransport & { sockets: FakeSocket[]; live: () => FakeSocket[] } {
  const sockets: FakeSocket[] = [];
  return {
    sockets,
    live: () => sockets.filter((s) => s.open),
    open(url, handlers) {
      const socket: FakeSocket = { url, open: true, handlers, sent: [],
        send: (data) => socket.sent.push(data), close: () => { socket.open = false; } };
      sockets.push(socket);
      return socket;
    },
  };
}

function fakeScheduler(): StreamScheduler & { advance: (ms: number) => void; pending: () => number } {
  let now = 1_000_000;
  let nextId = 1;
  const timeouts = new Map<number, { at: number; fn: () => void }>();
  const intervals = new Map<number, { every: number; next: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = nextId++; timeouts.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (handle) => { timeouts.delete(handle as number); },
    setInterval: (fn, ms) => { const id = nextId++; intervals.set(id, { every: ms, next: now + ms, fn }); return id; },
    clearInterval: (handle) => { intervals.delete(handle as number); },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let soonest = Infinity;
        for (const t of timeouts.values()) soonest = Math.min(soonest, t.at);
        for (const i of intervals.values()) soonest = Math.min(soonest, i.next);
        if (soonest > target) break;
        now = soonest;
        for (const [id, t] of [...timeouts]) if (t.at <= now) { timeouts.delete(id); t.fn(); }
        for (const i of [...intervals.values()]) if (i.next <= now) { i.next = now + i.every; i.fn(); }
      }
      now = target;
    },
    pending: () => timeouts.size + intervals.size,
  };
}

function registry() {
  const transport = fakeTransport();
  const scheduler = fakeScheduler();
  // The generic multi-origin ladder, exercised with two candidates. The app's
  // own Binance registry is single-origin (see the F1 tests below).
  const streams = new MarketStreamRegistry({ transport, scheduler, origins: [MIRROR, NORMAL] });
  return { transport, scheduler, streams };
}

const MIRROR = "wss://data-stream.binance.vision";
const NORMAL = "wss://stream.binance.com:9443";

test("configured provider streams use only their trusted origins and subscribe after open", () => {
  const { transport, streams } = registry();
  const release = streams.subscribe("coinbase|BTC-USD", "", {}, {
    origins: ["wss://ws-feed.exchange.coinbase.com"], subscribeMessage: "fixture-subscribe",
  });
  const socket = transport.sockets[0]!;
  assert.equal(socket.url, "wss://ws-feed.exchange.coinbase.com");
  assert.deepEqual(socket.sent, []);
  socket.handlers.onOpen();
  assert.deepEqual(socket.sent, ["fixture-subscribe"]);
  release();
});

/** A handshake refused by the edge: the socket errors and closes, never opens. */
function refuse(socket: FakeSocket): void {
  socket.handlers.onError();
  socket.handlers.onClose();
}

test("the permitted Binance origin set (for the CSP) and the stream path helpers", () => {
  assert.deepEqual([...MARKET_STREAM_ORIGINS], [MIRROR, NORMAL]);
  assert.equal(streamUrl(MIRROR, singleStreamPath(klineStreamName("BTCUSDT", "1m"))),
    `${MIRROR}/ws/btcusdt@kline_1m`);
  assert.equal(combinedStreamPath([miniTickerStreamName("BTCUSDT"), miniTickerStreamName("ethusdt")]),
    "/stream?streams=btcusdt@miniTicker/ethusdt@miniTicker");
  assert.equal(bookTickerStreamName("SOLUSDT"), "solusdt@bookTicker");
});

test("THE CONTENT-SECURITY-POLICY PERMITS EVERY ORIGIN THE REGISTRY MAY OPEN", async () => {
  const config = await import("../next.config.mjs") as {
    MARKET_STREAM_ORIGINS: string[];
    PROVIDER_STREAM_ORIGINS: string[];
    default: { headers: () => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>> };
  };
  assert.deepEqual(config.MARKET_STREAM_ORIGINS, [...MARKET_STREAM_ORIGINS],
    "next.config.mjs and lib/marketStream.ts disagree about the stream origins");
  const rules = await config.default.headers();
  const csp = rules.find((r) => r.source === "/:path*")?.headers
    .find((h) => h.key === "Content-Security-Policy")?.value;
  assert.ok(csp, "no CSP header on every path");
  const connect = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("connect-src"));
  assert.ok(connect, "no connect-src directive");
  for (const origin of [...MARKET_STREAM_ORIGINS, ...config.PROVIDER_STREAM_ORIGINS]) {
    assert.ok(connect.split(/\s+/).includes(origin), `${origin} is not permitted by connect-src`);
  }
  // …and nothing else: all REST stays same-origin; only official market-data
  // websocket origins belong here.
  assert.deepEqual(connect.split(/\s+/).slice(1), ["'self'", ...MARKET_STREAM_ORIGINS, ...config.PROVIDER_STREAM_ORIGINS],
    "connect-src must permit exactly 'self' and the stream origins");
});

test("A REFUSED HANDSHAKE ROTATES TO THE NEXT ORIGIN ALMOST AT ONCE, AND FRAMES FLOW", () => {
  const { transport, scheduler, streams } = registry();
  const states: StreamState[] = [];
  const frames: string[] = [];
  streams.subscribe("k", singleStreamPath(klineStreamName("BTCUSDT", "1m")), {
    onState: (s) => states.push(s), onMessage: (d) => frames.push(d),
  });
  assert.equal(transport.sockets.length, 1);
  assert.equal(transport.sockets[0]!.url, `${MIRROR}/ws/btcusdt@kline_1m`, "the first attempt is the market-data endpoint");

  // The mirror is refused (this is the reverse of the owner's network, and
  // the harder case: the fallback must reach the normal host).
  refuse(transport.sockets[0]!);
  assert.equal(streams.stateOf("k").status, "reconnecting");
  assert.deepEqual(streams.stateOf("k").refused, [MIRROR]);
  scheduler.advance(300);
  assert.equal(transport.sockets.length, 2, "the next origin was not tried within a round trip");
  assert.equal(transport.sockets[1]!.url, `${NORMAL}/ws/btcusdt@kline_1m`);

  transport.sockets[1]!.handlers.onOpen();
  assert.equal(streams.stateOf("k").status, "open", "a handshake alone must not read as live");
  transport.sockets[1]!.handlers.onMessage("{\"k\":{}}");
  assert.equal(streams.stateOf("k").status, "live");
  assert.equal(streams.stateOf("k").origin, NORMAL);
  assert.equal(streams.stateOf("k").attempt, 0);
  assert.deepEqual(streams.stateOf("k").refused, [], "a live stream has nothing refused");
  assert.deepEqual(frames, ["{\"k\":{}}"]);

  // Every subscription after this starts at the origin that worked.
  assert.equal(streams.preferredOrigin, NORMAL);
  streams.subscribe("book", singleStreamPath(bookTickerStreamName("BTCUSDT")), {});
  assert.equal(transport.sockets[2]!.url, `${NORMAL}/ws/btcusdt@bookTicker`);
  streams.closeAll();
  assert.equal(scheduler.pending(), 0);
});

test("the owner's case: the normal host is fenced, the market-data endpoint is not", () => {
  const { transport, streams } = registry();
  // Simulate a registry whose preference had drifted to the normal host.
  const shifted = new MarketStreamRegistry({ transport, scheduler: fakeScheduler(), origins: [NORMAL, MIRROR] });
  shifted.subscribe("k", "/ws/btcusdt@kline_1m", {});
  refuse(transport.sockets[0]!);
  void streams;
  // (rotation is timer-driven; the previous test covers the timing)
  assert.deepEqual(shifted.stateOf("k").refused, [NORMAL]);
  assert.equal(describeStreamState(shifted.stateOf("k")).label, "stream refused — trying another host…");
  shifted.closeAll();
});

test("WHEN EVERY ORIGIN REFUSES, THE STATE SAYS SO AND RETRIES ON THE LADDER", () => {
  const { transport, scheduler, streams } = registry();
  streams.subscribe("k", "/ws/btcusdt@kline_1m", {});
  refuse(transport.sockets[0]!);
  scheduler.advance(300);
  refuse(transport.sockets[1]!);
  const state = streams.stateOf("k");
  assert.equal(state.status, "reconnecting");
  assert.deepEqual(state.refused, [MIRROR, NORMAL]);
  assert.equal(state.everLive, false);
  const words = describeStreamState(state);
  assert.equal(words.label, "Not available from this location");
  assert.match(words.detail, /data-stream\.binance\.vision, stream\.binance\.com:9443/);
  assert.match(words.detail, /history keeps loading/i);
  assert.match(words.detail, /not streaming/);

  // Retrying never stops, and never faster than the ladder once both are known.
  const before = transport.sockets.length;
  scheduler.advance(reconnectDelayMs(2) - 1);
  assert.equal(transport.sockets.length, before, "retried before the ladder step");
  scheduler.advance(2);
  assert.equal(transport.sockets.length, before + 1);
  assert.equal(transport.sockets.at(-1)!.url, `${MIRROR}/ws/btcusdt@kline_1m`, "the rotation wraps back to the first origin");
  streams.closeAll();
});

test("a socket that drops after being live reconnects on the bounded ladder", () => {
  const { transport, scheduler, streams } = registry();
  const statuses: string[] = [];
  streams.subscribe("w", combinedStreamPath(["btcusdt@miniTicker"]), { onState: (s) => statuses.push(s.status) });
  transport.sockets[0]!.handlers.onOpen();
  transport.sockets[0]!.handlers.onMessage("{}");
  assert.equal(streams.stateOf("w").status, "live");

  transport.sockets[0]!.handlers.onClose();
  assert.equal(streams.stateOf("w").status, "reconnecting");
  assert.equal(describeStreamState(streams.stateOf("w")).label, "reconnecting…");
  scheduler.advance(reconnectDelayMs(1));
  assert.equal(transport.sockets.length, 2, "the watchlist stream did not reconnect");
  assert.equal(transport.sockets[1]!.url, transport.sockets[0]!.url, "an open-then-dropped socket retries the same origin");

  // Silence is death, once per stream.
  transport.sockets[1]!.handlers.onOpen();
  transport.sockets[1]!.handlers.onMessage("{}");
  scheduler.advance(STREAM_SILENCE_TIMEOUT_MS + 6_000);
  assert.ok(statuses.includes("stale"));
  scheduler.advance(60_000);
  assert.equal(transport.live().length, 1);
  streams.closeAll();
  assert.equal(scheduler.pending(), 0);
});

test("A ONCE-LIVE STREAM THAT BECOMES UNREACHABLE KEEPS ONE RECONNECT CHAIN AND ONE SOCKET", () => {
  const { transport, scheduler, streams } = registry();
  streams.subscribe("k", "/ws/btcusdt@kline_1m", {});
  transport.sockets[0]!.handlers.onOpen();
  transport.sockets[0]!.handlers.onMessage("{}");
  assert.equal(streams.stateOf("k").status, "live");

  // The network goes away: the live socket drops, and every handshake from
  // now on is refused after a realistic round trip (100 ms). Ten simulated
  // minutes is long enough for the silence watchdog to fire a dozen times
  // beside the ladder — the case that used to start a chain per firing.
  transport.sockets[0]!.handlers.onClose();
  const answered = new Set<FakeSocket>([transport.sockets[0]!]);
  let peakPendingTimers = 0;
  let peakLiveSockets = 0;
  for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += 100) {
    scheduler.advance(100);
    for (const socket of transport.live()) {
      if (answered.has(socket)) continue;
      answered.add(socket);
      refuse(socket);
    }
    // One interval (the watchdog) plus at most one reconnect timer.
    peakPendingTimers = Math.max(peakPendingTimers, scheduler.pending() - 1);
    peakLiveSockets = Math.max(peakLiveSockets, transport.live().length);
  }
  assert.equal(peakPendingTimers, 1, "more than one reconnect was pending at once");
  assert.ok(peakLiveSockets <= 1, `${peakLiveSockets} sockets were held at once`);
  // Two fast rotations, then the 2s→30s ladder: well under one attempt per 30 s
  // plus a handful, and nowhere near the 71 per minute the leak produced.
  assert.ok(transport.sockets.length < 40, `${transport.sockets.length} connection attempts in ten minutes`);
  assert.equal(streams.stateOf("k").status, "reconnecting");

  // The network comes back: the next attempt opens and delivers a frame.
  scheduler.advance(30_000);
  const recovered = transport.live();
  assert.equal(recovered.length, 1, "recovery must open exactly one socket");
  recovered[0]!.handlers.onOpen();
  assert.equal(streams.stateOf("k").status, "open", "a handshake alone must not read as live");
  recovered[0]!.handlers.onMessage("{}");
  assert.equal(streams.stateOf("k").status, "live");
  /*
   * Two minutes of a stream that is actually LIVE, which is what the two
   * assertions below are about.
   *
   * This used to be a bare `advance(120_000)` with no frames, and 120 seconds
   * of silence is not a live stream — it is 45 seconds inside the silence
   * watchdog's budget and then well past it. It passed anyway, because the
   * reconnect the watchdog started opened a socket that was never answered and
   * an unanswered socket stayed open forever. IO-A9 is precisely that
   * behaviour, so the moment it was fixed this assertion began to catch its own
   * setup: at the instant it ran, the stream was mid-rotation with no socket
   * held and a timer pending, which is correct and is not an orphan.
   *
   * A frame every ten seconds is a live stream, and the watchdog stays out of
   * the way, which is what "while live" was always supposed to mean.
   */
  for (let elapsed = 0; elapsed < 120_000; elapsed += 10_000) {
    scheduler.advance(10_000);
    transport.live()[0]?.handlers.onMessage("{}");
  }
  assert.equal(transport.live().length, 1, "orphan sockets were opened after recovery");
  assert.equal(streams.socketsOpened - streams.socketsClosed, 1, "the registry lost track of a socket");
  assert.equal(scheduler.pending(), 1, "only the watchdog may remain scheduled while live");

  streams.closeAll();
  assert.equal(transport.live().length, 0, "closeAll left a socket open");
  assert.equal(scheduler.pending(), 0);
});

test("the watchdog firing while a reconnect is already waiting neither adds a chain nor blames the host", () => {
  const { transport, scheduler, streams } = registry();
  streams.subscribe("k", "/ws/btcusdt@kline_1m", {});
  transport.sockets[0]!.handlers.onOpen();
  transport.sockets[0]!.handlers.onMessage("{}");

  // Quiet for 44 s, then the socket closes: the ladder schedules a retry at
  // 2 s, and the watchdog's 45 s silence threshold passes while that retry is
  // still pending. There is no socket to give up on, so it must stand aside.
  scheduler.advance(44_000);
  transport.sockets[0]!.handlers.onClose();
  assert.equal(streams.stateOf("k").status, "reconnecting");
  scheduler.advance(1_500);
  assert.equal(scheduler.pending(), 2, "one watchdog and one reconnect timer, nothing more");
  assert.deepEqual(streams.stateOf("k").refused, [], "a host that was never asked cannot have refused");
  scheduler.advance(1_000);
  assert.equal(transport.sockets.length, 2, "exactly one reconnect attempt");
  assert.equal(transport.live().length, 1);
  // The watchdog ticks again while that handshake is still in flight. The
  // silence it measures is this socket's, not the previous socket's.
  scheduler.advance(5_000);
  assert.equal(transport.sockets.length, 2, "a handshake in flight was given up on for an older socket's silence");
  assert.equal(transport.live().length, 1);
  assert.deepEqual(streams.stateOf("k").refused, [], "a host that was never asked cannot have refused");
  transport.sockets[1]!.handlers.onOpen();
  transport.sockets[1]!.handlers.onMessage("{}");
  // Well inside the silence threshold: nothing but the watchdog may run.
  scheduler.advance(30_000);
  assert.equal(transport.live().length, 1);
  assert.equal(transport.sockets.length, 2, "a second chain opened another socket");
  assert.equal(scheduler.pending(), 1);
  streams.closeAll();
  assert.equal(scheduler.pending(), 0);
});

test("the kline feed, the watchlist and the book quote share one registry and one lifecycle", () => {
  const { transport, streams } = registry();
  const feed = new MarketFeedRegistry({ streams });
  feed.subscribe("BTCUSDT", "1m", {});
  streams.subscribe(watchlistStreamKey(["ETHUSDT", "btcusdt"]), combinedStreamPath(["btcusdt@miniTicker", "ethusdt@miniTicker"]), {});
  streams.subscribe(bookQuoteStreamKey("btcusdt"), singleStreamPath(bookTickerStreamName("BTCUSDT")), {});
  assert.equal(streams.activeStreams, 3);
  assert.deepEqual(transport.sockets.map((s) => s.url), [
    `${MIRROR}/ws/btcusdt@kline_1m`,
    `${MIRROR}/stream?streams=btcusdt@miniTicker/ethusdt@miniTicker`,
    `${MIRROR}/ws/btcusdt@bookTicker`,
  ]);
  assert.equal(watchlistStreamKey(["ETHUSDT", "btcusdt"]), watchlistStreamKey(["BTCUSDT", "ETHUSDT"]),
    "the same symbol set in another order is the same stream");
  feed.closeAll();
  assert.equal(streams.activeStreams, 0);
});

test("a consumer that throws does not starve the others of the same frame", () => {
  const { transport, streams } = registry();
  const seen: string[] = [];
  const originalError = console.error;
  console.error = () => {};
  try {
    streams.subscribe("k", "/ws/x", { onMessage: () => { throw new Error("Cannot update oldest data"); } });
    streams.subscribe("k", "/ws/x", { onMessage: (d) => seen.push(d) });
    transport.sockets[0]!.handlers.onMessage("frame");
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(seen, ["frame"]);
  streams.closeAll();
});

test("a watchlist row is a real quote whether it was seeded or streamed, and says which", () => {
  const seeded = tickerFrom(101, 100, "seed");
  assert.equal(seeded.source, "seed");
  assert.equal(seeded.chg, 1);
  assert.ok(Math.abs(seeded.chgPct - 1) < 1e-9);
  assert.equal(tickerFrom(5, 0, "stream").chgPct, 0, "no 24h open means no percentage, not a division by zero");
});

test("a symbol removed from the watchlist does not come back wearing its old quote", () => {
  const streamed = { BTCUSDT: tickerFrom(101, 100, "stream"), ETHUSDT: tickerFrom(51, 50, "stream") };
  // Removal drops the row's value with the row…
  const without = retainTickers(streamed, ["ETHUSDT"]);
  assert.deepEqual(Object.keys(without), ["ETHUSDT"]);
  // …so on re-adding there is nothing stale for the seed to defer to: the row
  // is unknown ("—") until the seed or a frame gives it a current value.
  const readded = retainTickers(without, ["ETHUSDT", "btcusdt"]);
  assert.equal(readded.BTCUSDT, undefined);
  assert.equal(readded.ETHUSDT, without.ETHUSDT, "rows that stayed keep their value");
  assert.deepEqual(retainTickers(streamed, []), {});
  // The hook prunes on every membership change, before the seed request.
  const hook = fs.readFileSync(path.join(__dirname, "..", "lib", "useWatchlistTickers.ts"), "utf8");
  assert.match(hook, /setTickers\(\(current\) => retainTickers\(current, list\)\);[\s\S]{0,100}if \(list\.length === 0\) return;/);
});

test("the watchlist header claims live only for a live stream, never for a handshake", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "components", "tv", "Watchlist.tsx"), "utf8");
  const labels = [...source.matchAll(/label: ("[^"]*")/g)].map((m) => m[1]!);
  assert.ok(labels.length >= 3, "the header's price-state labels could not be located");
  // "live" appears exactly once, and only under status === "live".
  assert.equal(labels.filter((l) => l === '"live"').length, 1, labels.join(" "));
  assert.match(source, /stream\.status === "live" \? \{ label: "live"/);
  assert.doesNotMatch(source, /anyStreamed/, "the once-streamed shortcut to \"live\" must not return");
  assert.match(source, /stream\.status === "open" \? "connected — waiting for data" : "connecting…"/);
});

// ── IO-A9: a handshake that is never answered ──────────────────────────────

/**
 * A socket that opens nothing, closes nothing and errors nothing.
 *
 * This is what a captive portal, a transparent proxy or a silently-dropped
 * connection looks like from the browser: `open()` returns, and then the
 * handlers are never called at all. It is NOT the refused handshake above,
 * which arrives as an error followed by a close, and it is not a silent socket
 * either, because nothing was ever open to go quiet.
 *
 * The registry had no answer for it. `lastMessageAt` starts at 0, `connect()`
 * leaves it at 0 on a first attempt — deliberately, so a handshake in flight is
 * not judged by the previous socket's silence — and the watchdog disables
 * itself for exactly that value:
 *
 *     if (entry.closed || entry.lastMessageAt === 0) return;
 *
 * So the status stays "connecting…" for as long as the tab is open.
 * `scheduleReconnect` is never reached, `originIndex` never advances, and the
 * mirror-to-normal-host ladder — the entire reason `MARKET_STREAM_ORIGINS` has
 * two entries — never runs. There is no way out except a reload.
 *
 * That matters here more than it would elsewhere: this is a US network where
 * `api.binance.com` answers 451, and the ladder is what is supposed to find the
 * host that works.
 */
test("IO-A9 — an unanswered handshake gives up and tries the next origin", () => {
  const { transport, scheduler, streams } = registry();
  const release = streams.subscribe("k", singleStreamPath(klineStreamName("BTCUSDT", "1m")), {});

  assert.equal(transport.sockets.length, 1, "no socket was opened at all");
  assert.equal(transport.sockets[0]!.url.startsWith(MIRROR), true,
    "the ladder does not start at the mirror");

  // The host accepts the TCP connection and then says nothing, forever.
  // Just past the timeout plus the fast rotation an unanswered host earns —
  // NOT five minutes, which was the first draft and which a ladder that only
  // rotates on its ordinary backoff also satisfies. What is being asserted is
  // that the working host is reached PROMPTLY, because the alternative for the
  // user is a chart that says "connecting…" until they reload it.
  // The timeout, plus one 5s watchdog tick to notice it, plus the 250ms fast
  // rotation, plus slack. NOT five minutes, which was the first draft and which
  // a ladder that only rotates on its ordinary backoff also satisfies. What is
  // asserted is that the working host is reached PROMPTLY, because the
  // alternative for the user is a chart that says "connecting…" until they
  // reload it.
  scheduler.advance(STREAM_CONNECT_TIMEOUT_MS + 8_000);

  assert.ok(transport.sockets.length > 1,
    "the first host never answered and the stream is still waiting on it — "
    + "the second origin is never tried and the only way out is a reload");
  const tried = new Set(transport.sockets.map((s) => s.url.split("/")[2]));
  assert.ok(tried.size > 1,
    `every attempt went to the same host after ${STREAM_CONNECT_TIMEOUT_MS + 8_000}ms: `
    + `${[...tried].join(", ")}`);
  assert.ok(transport.sockets[1]!.url.startsWith(NORMAL),
    "the second attempt did not go to the other origin in the list");
  release();
});

test("IO-A9 — waiting does not name the host as one that refused", () => {
  /*
   * `scheduleReconnect`'s own docstring draws this line: "Only a socket that
   * actually closed can have been refused; a host that is merely being waited
   * on must not be named as one that refused." A timeout is the second kind —
   * the host did not answer, which is not the same as answering no — so it
   * rotates the ladder without recording a refusal.
   */
  const { transport, scheduler, streams } = registry();
  const seen: StreamState[] = [];
  const release = streams.subscribe("k2", singleStreamPath(klineStreamName("ETHUSDT", "1m")), {
    onState: (state) => seen.push(state),
  });

  scheduler.advance(5 * 60_000);

  const refusedAnywhere = seen.some((s) => (s.refused ?? []).length > 0);
  assert.equal(refusedAnywhere, false,
    "a host that never answered is being reported as having refused");
  release();
  void transport;
});

test("IO-A9 — a handshake that IS answered is left alone", () => {
  /*
   * The guard must not shorten a slow-but-working connection. A socket that
   * opens inside the window keeps its own silence budget, which is a much
   * longer one and belongs to the watchdog.
   */
  const { transport, scheduler, streams } = registry();
  const release = streams.subscribe("k3", singleStreamPath(klineStreamName("SOLUSDT", "1m")), {});

  const first = transport.sockets[0]!;
  scheduler.advance(2_000);
  first.handlers.onOpen();

  scheduler.advance(STREAM_SILENCE_TIMEOUT_MS - 5_000);
  assert.equal(transport.sockets.length, 1,
    "an open socket inside its silence budget was given up on");
  release();
});

// ── F1 (RUN-01): the browser's Binance origin is the server's choice, alone ──

test("F1: by default the browser opens only the official host, and a refusal never falls back to the mirror", () => {
  const transport = fakeTransport();
  const scheduler = fakeScheduler();
  const streams = new MarketStreamRegistry({ transport, scheduler });
  assert.equal(BINANCE_SPOT_STREAM_ORIGIN, NORMAL);
  streams.subscribe("k", "/ws/btcusdt@kline_1m", {});
  assert.equal(transport.sockets[0]!.url, `${NORMAL}/ws/btcusdt@kline_1m`);
  refuse(transport.sockets[0]!);
  const words = describeStreamState(streams.stateOf("k"));
  assert.equal(words.label, "Not available from this location");
  assert.match(words.detail, /stream\.binance\.com:9443/);
  assert.match(words.detail, /No other host is tried/);
  for (let i = 0; i < 4; i += 1) {
    scheduler.advance(31_000);
    refuse(transport.sockets.at(-1)!);
  }
  assert.ok(transport.sockets.length > 1, "it keeps retrying");
  assert.ok(transport.sockets.every((socket) => socket.url.startsWith(NORMAL)), "the mirror is never tried");
  streams.closeAll();
});

test("F1: the server's descriptor decides; streams wait for it, and the mirror is used only when it says so", async () => {
  const transport = fakeTransport();
  let answer: (origins: readonly string[] | null) => void = () => {};
  const streams = new MarketStreamRegistry({ transport, scheduler: fakeScheduler(),
    resolveOrigins: () => new Promise((resolve) => { answer = resolve; }) });
  const states: StreamState[] = [];
  streams.subscribe("k", "/ws/btcusdt@kline_1m", { onState: (s) => states.push(s) });
  assert.equal(transport.sockets.length, 0, "no socket before the server's choice is known");
  assert.equal(states[0]!.status, "connecting");
  answer([MIRROR]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.sockets[0]!.url, `${MIRROR}/ws/btcusdt@kline_1m`, "the operator selected the mirror");
  streams.subscribe("b", "/ws/btcusdt@bookTicker", {});
  assert.equal(transport.sockets[1]!.url, `${MIRROR}/ws/btcusdt@bookTicker`, "later streams use it directly");
  // A provider stream with its own descriptor origins never waits.
  streams.subscribe("c", "", {}, { origins: ["wss://ws-feed.exchange.coinbase.com"] });
  assert.equal(transport.sockets[2]!.url, "wss://ws-feed.exchange.coinbase.com");
  streams.closeAll();

  const failing = new MarketStreamRegistry({ transport, scheduler: fakeScheduler(),
    resolveOrigins: () => Promise.reject(new Error("offline")) });
  failing.subscribe("k", "/ws/ethusdt@kline_1m", {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.sockets.at(-1)!.url, `${NORMAL}/ws/ethusdt@kline_1m`, "an unreadable choice keeps the official host");
  failing.closeAll();
});

test("F1: the server's origin is read from the existing stream descriptor and must be a permitted origin", async () => {
  const urls: string[] = [];
  const answering = (body: unknown, ok = true) => (async (url: string | URL | Request) => {
    urls.push(String(url));
    return { ok, json: async () => body } as Response;
  }) as typeof fetch;
  assert.deepEqual(await serverBinanceStreamOrigins(answering({ request: { origins: [MIRROR] } })), [MIRROR]);
  assert.match(urls[0]!, /^\/api\/market\/v1\/stream\/instrument%3Av1%3ABINANCE%3Aspot%3ABTC%3AUSDT%3AUSDT%3Aspot\?kind=ticker$/);
  assert.deepEqual(await serverBinanceStreamOrigins(answering({ request: { origins: [NORMAL] } })), [NORMAL]);
  assert.equal(await serverBinanceStreamOrigins(answering({ request: { origins: ["wss://evil.example"] } })), null);
  assert.equal(await serverBinanceStreamOrigins(answering({}, false)), null);
});
