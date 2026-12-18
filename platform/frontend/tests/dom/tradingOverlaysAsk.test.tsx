/**
 * OWNER17 console: `/api/trading-overlays` serves Binance Spot execution
 * evidence only and answers any other instrument with a 400. The chart asks
 * only where the route can answer, so a Coinbase pane logs no failed request
 * and shows no evidence, while a Binance Spot pane asks exactly as before.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { renderHook } from "@testing-library/react";
import { closeBrowser, resetBrowser, server, settle } from "./harness/env";
import { useTradingOverlays } from "@/lib/useTradingOverlays";
import type { Candle } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const STEP = 15 * 60_000;
const candles = (symbol: string): Candle[] => Array.from({ length: 20 }, (_, i) => {
  const openTime = Date.UTC(2026, 11, 1) + i * STEP;
  return { symbol, interval: "15m", openTime, open: 1, high: 1, low: 1, close: 1, volume: 1, closeTime: openTime + STEP - 1 };
});

async function asks(symbol: string, enabled = true): Promise<number> {
  const visibleCandles = candles(symbol);
  renderHook(() => useTradingOverlays({ symbol, interval: "15m", visibleCandles, replayCutoff: null, enabled }));
  await settle(2);
  await new Promise((r) => setTimeout(r, 400)); // the range settles after 300 ms
  await settle(4);
  return server.callsTo("/api/trading-overlays").length;
}

test("a non-Binance instrument is never asked for trading overlays", async () => {
  assert.equal(await asks("instrument:v1:COINBASE:spot:BTC:USD:USD:spot"), 0);
});

test("a Binance perpetual is never asked for trading overlays either", async () => {
  assert.equal(await asks("instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual"), 0);
});

test("a canonical Binance Spot instrument is asked as before", async () => {
  assert.ok(await asks("instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot") >= 1);
});

test("a bare Binance ticker is asked as before", async () => {
  assert.ok(await asks("BTCUSDT") >= 1);
});

test("disabled stays disabled whatever the symbol", async () => {
  assert.equal(await asks("BTCUSDT", false), 0);
});

test("review F1: an unaskable symbol says why in a neutral note; Binance Spot and disabled have none", async () => {
  const note = (symbol: string, enabled = true) => renderHook(() => useTradingOverlays({
    symbol, interval: "15m", visibleCandles: candles(symbol), replayCutoff: null, enabled })).result.current.note;
  assert.match(note("instrument:v1:COINBASE:spot:BTC:USD:USD:spot") ?? "", /Binance Spot executions only/);
  assert.equal(note("BTCUSDT"), null);
  assert.equal(note("instrument:v1:COINBASE:spot:BTC:USD:USD:spot", false), null);
});
