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

beforeEach(() => {
  resetBrowser();
  resetResolutionCapabilityCache();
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
  const closed = render(<CandleChart symbol={AAPL} interval="1h" candles={candles(AAPL)} live={false} marketClosed />);
  await settle();
  assert.equal(closed.container.querySelector("[data-bar-close-countdown]")?.textContent, "Market closed");
  closed.unmount();

  const open = render(<CandleChart symbol={AAPL} interval="1h" candles={candles(AAPL)} live={false} />);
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
  assert.match(title, new RegExp(`bars loaded, history from ${new Date(bars[0]![0]).toISOString().slice(0, 10)}`));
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
