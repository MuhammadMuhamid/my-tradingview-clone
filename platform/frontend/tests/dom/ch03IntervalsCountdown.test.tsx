/**
 * OWNER17 CH-03 (and the CH-02 menu rows), through the rendered DOM.
 *
 * (a) The interval menu offered seconds on a U.S. stock (Nasdaq AAPL via
 *     Alpaca IEX, which publishes nothing finer than a minute). It now offers
 *     only what the instrument's provider declares (`/api/market/v1/providers`
 *     → `capabilities.candles.resolutions`, via the instrument's `providerId`).
 * (b) With the market closed the bar countdown kept running. It now says
 *     `Market closed` — the DATA-06 relay state, passed down by `ChartPane`.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent } from "@testing-library/react";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { CATALOGUE, canonicalId } from "./harness/market";
import { mountChart } from "./harness/chart";
import {
  resetResolutionCapabilityCache, TimeframePicker, useResolutionPreferences,
} from "@/components/tv/TimeframePicker";
import { CandleChart } from "@/components/CandleChart";
import type { Candle } from "@/lib/types";
import { DEFAULT_CHART_SETTINGS as R25_DEFAULTS } from "@/lib/chartSettings";
/** R25 C3: the countdown is an opt-in Scales setting (off by default); these tests are about it, so they turn it on. */
const COUNTDOWN_ON = { ...R25_DEFAULTS, countdownToBarClose: true };
import { chartMarketClosed, resetMarketSessionCache, useMarketSession } from "@/lib/useMarketSession";

beforeEach(() => {
  resetBrowser();
  resetResolutionCapabilityCache();
  resetMarketSessionCache();
});
after(closeBrowser);

const idOf = (base: string, venue: string): string =>
  canonicalId(CATALOGUE.find((item) => item.base === base && item.venue === venue)!);
const AAPL = idOf("AAPL", "NASDAQ");
const EURUSD = idOf("EUR", "OANDA");
const SPX = idOf("SPX", "SP");

/** The provider registry and instrument bindings, as the backend publishes them. */
function serveProviders(bindings: Record<string, { providerId: string }>): void {
  server.routes.set("/api/market/v1/providers", () => ({ providers: [
    { id: "alpaca-us-equities", label: "Alpaca", health: {},
      capabilities: { candles: { support: "supported", resolutions: ["1m", "5m", "15m", "1h", "1d"] } } },
    { id: "oanda-v20-fx-practice", label: "OANDA", health: {},
      capabilities: { candles: { support: "supported", resolutions: ["1m", "5m", "15m", "1h", "1d"] } } },
    { id: "reference-index", label: "Index", health: {},
      capabilities: { candles: { support: "supported", resolutions: ["1h", "1d"] } } },
  ] }));
  for (const [id, body] of Object.entries(bindings)) {
    server.routes.set(`/api/market/v1/instrument/${encodeURIComponent(id)}`, () => body);
  }
}

function Picker({ symbol }: { symbol: string }) {
  const preferences = useResolutionPreferences();
  return <TimeframePicker symbol={symbol} interval="1h" onInterval={() => {}} preferences={preferences} />;
}

async function menuOffers(symbol: string): Promise<{ ids: string[]; help: boolean }> {
  const { container, unmount } = render(<Picker symbol={symbol} />);
  await settle();
  fireEvent.click(container.querySelector<HTMLElement>('button[aria-label^="Chart interval"]')!);
  await settle();
  const menu = container.querySelector<HTMLElement>('[role="menu"][aria-label="All timeframes"]');
  assert.ok(menu !== null, "the picker did not open");
  const ids = [...menu.querySelectorAll<HTMLElement>('button[role="menuitemradio"]')]
    .map((row) => row.getAttribute("data-resolution") ?? "");
  const help = menu.querySelector("[data-calendar-help]") !== null;
  unmount();
  return { ids, help };
}

test("CH-03a: a U.S. stock's menu has no seconds; minutes to months remain", async () => {
  serveProviders({ [AAPL]: { providerId: "alpaca-us-equities" } });
  const { ids, help } = await menuOffers(AAPL);
  for (const seconds of ["1s", "5s", "10s", "15s", "30s", "45s"]) {
    assert.equal(ids.includes(seconds), false, `${seconds} is offered on AAPL (Alpaca has no 1s bars)`);
  }
  for (const offered of ["1m", "45m", "1h", "4h", "1d", "1W", "2W", "1M", "3M", "6M", "12M"]) {
    assert.equal(ids.includes(offered), true, `${offered} is missing on AAPL`);
  }
  assert.equal(help, true, "the menu says weeks start Monday");
});

test("CH-03a: a Binance pair keeps its native seconds; FX gets weeks; an index without a calendar does not", async () => {
  const binance = await menuOffers("SOLUSDT");
  assert.equal(binance.ids.includes("1s"), true, "Binance publishes real 1s klines");
  assert.equal(binance.ids.includes("1W"), true);

  serveProviders({ [EURUSD]: { providerId: "oanda-v20-fx-practice" }, [SPX]: { providerId: "reference-index" } });
  const fx = await menuOffers(EURUSD);
  assert.equal(fx.ids.includes("30s"), false);
  assert.equal(fx.ids.includes("1W") && fx.ids.includes("12M"), true, "OANDA's daily bars build weeks");
  const index = await menuOffers(SPX);
  assert.equal(index.ids.includes("1W") || index.ids.includes("1M"), false,
    "no daily-bar calendar is declared for a reference index, so no calendar rows");
  assert.equal(index.ids.includes("1m"), false, "nothing finer than the provider's 1h");
  assert.equal(index.ids.includes("2h"), true);
});

function candles(symbol: string): Candle[] {
  return compactSeries(120, { intervalMs: 3_600_000 }).map(([openTime, open, high, low, close, volume]) => ({
    symbol, interval: "1h", openTime, open, high, low, close, volume, closeTime: openTime + 3_600_000 - 1,
  }));
}

test("CH-03b: a closed market's countdown says Market closed, an open one counts", async () => {
  server.setDefaultCandles(compactSeries(120, { intervalMs: 3_600_000 }));
  const closed = render(<CandleChart symbol={AAPL} interval="1h" candles={candles(AAPL)} live={false} chartSettings={COUNTDOWN_ON} marketClosed />);
  await settle();
  assert.equal(closed.container.querySelector("[data-bar-close-countdown]")?.textContent, "Market closed");
  closed.unmount();

  const open = render(<CandleChart symbol={AAPL} interval="1h" candles={candles(AAPL)} live={false} chartSettings={COUNTDOWN_ON} />);
  await settle();
  assert.match(open.container.querySelector("[data-bar-close-countdown]")?.textContent ?? "",
    /^(\d{2}:)?\d{2}:\d{2}$/, "an open market keeps its mm:ss countdown");
  open.unmount();
});

test("CH-02: the pane states the history it actually holds, apart from the timeframe", async () => {
  const bars = compactSeries(600);
  server.setDefaultCandles(bars);
  const chart = await mountChart();
  const title = chart.pane(0).querySelector<HTMLElement>("[data-pane-legend] button[title*='bars loaded']")
    ?.getAttribute("title") ?? "";
  // Review F7: it says what it is — the loaded window, not the provider's coverage.
  assert.match(title, new RegExp(`bars loaded, loaded window starts ${new Date(bars[0]![0]).toISOString().slice(0, 10)} ` +
    "\\(the oldest bar on this chart, not the provider's full history\\)"));
});

test("CH-02: picking 1W asks the server for calendar weeks and the chart keeps working", async () => {
  server.setDefaultCandles(compactSeries(400, { intervalMs: 86_400_000 }));
  const chart = await mountChart();
  fireEvent.click(chart.container.querySelector<HTMLElement>('button[aria-label^="Chart interval"]')!);
  await settle();
  const row = chart.container.querySelector<HTMLElement>('[role="menu"] button[role="menuitemradio"][data-resolution="1W"]');
  assert.ok(row !== null, "the toolbar menu has no 1W row");
  assert.match(row.getAttribute("aria-label") ?? "", /weeks start Monday/);
  fireEvent.click(row);
  await settle(6);
  assert.ok(server.callsTo("interval=1W").length > 0, "no 1W history request was made");
  assert.equal(chart.container.querySelector('[data-resolution="1W"][aria-pressed="true"]') !== null, true,
    "the armed chip names 1W");
  assert.equal(chart.container.querySelectorAll("[data-pane-id]").length > 0, true, "the pane is still there");
  assert.equal(/stopped working/i.test(chart.container.textContent ?? ""), false);
});

/** ChartPane's own wiring: the relay state where the interval has one, else the session calendar. */
function SessionChart({ symbol, interval, bars }: { symbol: string; interval: "45m" | "1W"; bars: Candle[] }) {
  const session = useMarketSession(symbol);
  return <CandleChart symbol={symbol} interval={interval} candles={bars} live={false} chartSettings={COUNTDOWN_ON}
    marketClosed={chartMarketClosed(null, session)} />;
}

test("review F2: a 45m or 1W chart of a closed market says Market closed (no relay stream on those)", async () => {
  server.routes.set(`/api/market/v1/session/${encodeURIComponent(AAPL)}`, () => ({ open: false, reason: "Market closed", at: 1 }));
  const bars45 = candles(AAPL).map((bar) => ({ ...bar, interval: "45m" as const }));
  const derived = render(<SessionChart symbol={AAPL} interval="45m" bars={bars45} />);
  await settle(4);
  assert.equal(derived.container.querySelector("[data-bar-close-countdown]")?.textContent, "Market closed");
  derived.unmount();
  assert.ok(server.callsTo("/api/market/v1/session/").length > 0, "the session calendar was asked");

  resetMarketSessionCache();
  server.routes.set(`/api/market/v1/session/${encodeURIComponent(AAPL)}`, () => ({ open: true, at: 1 }));
  const open = render(<SessionChart symbol={AAPL} interval="45m" bars={bars45} />);
  await settle(4);
  assert.match(open.container.querySelector("[data-bar-close-countdown]")?.textContent ?? "",
    /^(\d{2}:)?\d{2}:\d{2}$/, "open: the countdown runs");
  open.unmount();
});

test("review F1: a finished weekly bar short of trading days says so in the legend", async () => {
  const week = 7 * 86_400_000;
  const firstMonday = Date.UTC(2026, 5, 1);
  const weeks: Candle[] = Array.from({ length: 20 }, (_, k) => { // the newest closes 2026-10-18
    const openTime = firstMonday + k * week;
    return { symbol: "SOLUSDT", interval: "1W", openTime, open: 10 + k, high: 12 + k, low: 9 + k, close: 11 + k,
      volume: 100, closeTime: openTime + week - 1 };
  });
  // The newest bar is a closed week the provider returned 3 of 7 days for.
  weeks[weeks.length - 1] = { ...weeks[weeks.length - 1]!, sourceBarCount: 3, expectedSourceBarCount: 7 };
  const view = render(<CandleChart symbol="SOLUSDT" interval="1W" candles={weeks} live={false} />);
  await settle();
  const note = view.container.querySelector<HTMLElement>("[data-partial-bar]");
  assert.ok(note !== null, "no partial-bar note in the legend");
  assert.equal(note.textContent, "Built from 3 of 7 trading days");
  assert.match(note.getAttribute("title") ?? "", /no daily bar for the other trading days/);
  view.unmount();
  const whole = render(<CandleChart symbol="SOLUSDT" interval="1W" candles={weeks.slice(0, -1)} live={false} />);
  await settle();
  assert.equal(whole.container.querySelector("[data-partial-bar]"), null, "a whole week carries no note");
  whole.unmount();
});

/*
 * R20-01 (owner, 2026-12-18): W failed to load and the daily bars stayed on
 * screen under the "1W" legend. While W loads, the daily bars are a labelled
 * preview; once the load has FAILED they are not drawn at all.
 */
test("R20-01: a failed 1W load never leaves the daily bars drawn under 1W", async () => {
  server.setDefaultCandles(compactSeries(400, { intervalMs: 86_400_000 }));
  type Candles = (symbol: string, url: URL) => Response;
  const fixture = server as unknown as { candlesResponse: Candles };
  const real = fixture.candlesResponse;
  // Every 1W read fails the way the provider did (HTTP 400 relayed as 502); other intervals are untouched.
  fixture.candlesResponse = function (this: unknown, symbol, url) {
    if (url.searchParams.get("interval") === "1W") {
      return new Response(JSON.stringify({ error: "official provider returned HTTP 400" }),
        { status: 502, headers: { "content-type": "application/json" } });
    }
    return real.call(this, symbol, url);
  };
  try {
    const chart = await mountChart();
    const loaded = () => /([\d,]+) bars loaded/.exec(
      chart.pane(0).querySelector<HTMLElement>("[title*='bars loaded']")?.getAttribute("title") ?? "")?.[1] ?? "0";
    assert.equal(loaded(), "400", "the daily chart holds its 400 bars");
    fireEvent.click(chart.container.querySelector<HTMLElement>('button[aria-label^="Chart interval"]')!);
    await settle();
    fireEvent.click(chart.container.querySelector<HTMLElement>('[role="menu"] button[role="menuitemradio"][data-resolution="1W"]')!);
    await settle(8);
    assert.ok(chart.pane(0).querySelector('[data-chart-failure-action="change-symbol"]'),
      "the failed 1W load is reported in the pane");
    assert.notEqual(loaded(), "400", "the 400 daily bars are not presented as the 1W chart");
  } finally {
    fixture.candlesResponse = real;
  }
});
