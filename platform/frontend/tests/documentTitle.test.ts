/*
 * R22-03: the browser tab's title — the active chart's instrument, last-known
 * price and change since the previous UTC day's close; unknown parts omitted;
 * a price that is not current said so; Replay never shown as the market now;
 * other pages named; nothing personal.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { APP_TITLE, chartTabTitle, createLivePriceChannel, pageTitle, previousDayClose, titleLastPrice } from "../lib/documentTitle";
import { pageNameFor } from "../lib/navigation";
import type { Candle } from "../lib/types";

const H = 3_600_000;
const DAY = 24 * H;
const bar = (openTime: number, close: number): Candle =>
  ({ openTime, closeTime: openTime + H - 1, open: close, high: close, low: close, close, volume: 1 }) as Candle;

test("price and change since the previous UTC day's close", () => {
  const day0 = 20_000 * DAY;
  const bars = [bar(day0 + 20 * H, 99), bar(day0 + 23 * H, 100), bar(day0 + DAY, 101), bar(day0 + DAY + H, 102)];
  assert.equal(previousDayClose(bars, "1h"), 100, "the last bar of the previous UTC day");
  assert.equal(chartTabTitle({ ticker: "SOLUSDT", last: 102, previousClose: 100, state: "live", format: String }),
    "SOLUSDT 102 ▲ +2.00% · Trading Scene");
  assert.equal(chartTabTitle({ ticker: "SOLUSDT", last: 97, previousClose: 100, state: "live", format: String }),
    "SOLUSDT 97 ▼ −3.00% · Trading Scene");
  assert.equal(chartTabTitle({ ticker: "SOLUSDT", last: 100, previousClose: 100, state: "live", format: String }),
    "SOLUSDT 100 0.00% · Trading Scene");
});

test("unknown parts are omitted, not guessed", () => {
  const day0 = 20_000 * DAY;
  // One day only: no previous day in the window.
  assert.equal(previousDayClose([bar(day0, 1), bar(day0 + H, 2)], "1h"), null);
  // Weekly / monthly bars: the previous bar is not "the previous day".
  assert.equal(previousDayClose([bar(day0, 1), bar(day0 + 7 * DAY, 2)], "1W"), null);
  assert.equal(previousDayClose([bar(day0, 1), bar(day0 + 31 * DAY, 2)], "1M"), null);
  // Daily bars: yesterday's bar is the previous day.
  assert.equal(previousDayClose([bar(day0, 1), bar(day0 + DAY, 2)], "1d"), 1);
  assert.equal(previousDayClose([bar(day0, 1), bar(day0 + DAY, 2)], "not-an-interval"), null);
  assert.equal(chartTabTitle({ ticker: "SOLUSDT", last: 102, previousClose: null, state: "live", format: String }),
    "SOLUSDT 102 · Trading Scene");
  assert.equal(chartTabTitle({ ticker: "SOLUSDT", last: null, previousClose: null, state: "live" }),
    "SOLUSDT · Trading Scene", "no bars yet: no price");
});

test("a price that is not current says so; Replay never shows a price", () => {
  assert.equal(chartTabTitle({ ticker: "AAPL", last: 337.76, previousClose: 328.73, state: "closed", format: String }),
    "AAPL 337.76 ▲ +2.75% · closed · Trading Scene");
  assert.equal(chartTabTitle({ ticker: "EURUSD", last: 1.1, previousClose: null, state: "delayed", format: String }),
    "EURUSD 1.1 · delayed · Trading Scene");
  assert.equal(chartTabTitle({ ticker: "SOLUSDT", last: 55, previousClose: 50, state: "replay" }),
    "SOLUSDT · Replay · Trading Scene");
});

test("other pages are named by the page; the chart is left to its pane", () => {
  assert.equal(pageTitle(pageNameFor("/screener")), "Screener · Trading Scene");
  assert.equal(pageTitle(pageNameFor("/journal")), "Journal · Trading Scene");
  assert.equal(pageTitle(pageNameFor("/bot")), "Execution Bot · Trading Scene");
  assert.equal(pageTitle(pageNameFor("/research")), "Research · Trading Scene");
  assert.equal(pageTitle(pageNameFor("/operations")), "Operations · Trading Scene");
  assert.equal(pageTitle(pageNameFor("/profile")), "Profile · Trading Scene");
  assert.equal(pageTitle(pageNameFor("/login")), "Sign in · Trading Scene");
  assert.equal(pageNameFor("/chart"), null);
  assert.equal(pageTitle(pageNameFor("/no-such-page")), APP_TITLE);
});

test("R25 C5: the title prints the chart's own newest tick, never a foreign or older one", () => {
  // Owner evidence 04: the tab held 45,147.70 (a price inside the forming 30m bar) while the chart drew 45,044.92.
  const last = { openTime: 1_000, close: 45_147.7 };
  const tick = { symbol: "BTCUSDT", interval: "30m", openTime: 1_000, close: 45_044.92 };
  assert.equal(titleLastPrice(last, tick, { symbol: "BTCUSDT" }), 45_044.92, "the forming bar's tick wins");
  assert.equal(titleLastPrice(last, { ...tick, openTime: 2_800 }, { symbol: "btcusdt" }), 45_044.92,
    "a tick that opened the next bar wins too (case-insensitive symbol)");
  assert.equal(titleLastPrice(last, { ...tick, openTime: 500 }, { symbol: "BTCUSDT" }), 45_147.7,
    "a tick older than the newest loaded bar does not");
  assert.equal(titleLastPrice(last, { ...tick, symbol: "SOLUSDT" }, { symbol: "BTCUSDT" }), 45_147.7,
    "another instrument's tick never reaches this title");
  assert.equal(titleLastPrice(last, null, { symbol: "BTCUSDT" }), 45_147.7);
  assert.equal(titleLastPrice(null, tick, { symbol: "BTCUSDT" }), null, "no loaded bars: no price at all");
  assert.equal(chartTabTitle({ ticker: "BTCUSDT", last: titleLastPrice(last, tick, { symbol: "BTCUSDT" }),
    previousClose: 46_354.72, state: "live", format: (p) => p.toFixed(2) }),
  "BTCUSDT 45044.92 ▼ −2.83% · Trading Scene");
});

test("R25 C5: the live price channel keeps the latest tick and stops notifying on unsubscribe", () => {
  const channel = createLivePriceChannel();
  const seen: number[] = [];
  assert.equal(channel.latest(), null);
  const stop = channel.subscribe((t) => seen.push(t.close));
  channel.publish({ symbol: "BTCUSDT", interval: "30m", openTime: 1, close: 10 });
  channel.publish({ symbol: "BTCUSDT", interval: "30m", openTime: 1, close: Number.NaN });
  stop();
  channel.publish({ symbol: "BTCUSDT", interval: "30m", openTime: 1, close: 12 });
  assert.deepEqual(seen, [10], "NaN is not published; nothing after unsubscribe");
  assert.equal(channel.latest()?.close, 12);
});
