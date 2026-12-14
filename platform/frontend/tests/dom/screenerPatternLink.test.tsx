/**
 * PATTERNS-01 / I-07: Screener → chart.
 *
 * "Open Chart" carried the symbol only, so the chart opened on whatever
 * timeframe it held last with the patterns off. It now carries the timeframe
 * the row's patterns were computed on, and each pattern row links with its
 * overlay, its pattern id and its bar.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser } from "./harness/env";
import { RowDetail } from "@/components/scanner/RowDetail";
import type { ScreenerRow } from "@/lib/scanner/types";
import { parsePatternChartLink } from "@/lib/patternLibrary";

beforeEach(resetBrowser);
after(closeBrowser);

const BAR = Date.UTC(2026, 11, 1, 10);
const THROUGH = BAR + 4 * 3_600_000;
const FIRST = "1234567890abcdef0123";
const SECOND = "abcdef01231234567890";

function row(): ScreenerRow {
  return {
    symbol: "BTC/USDT",
    market: {
      exchange: "binance", market_type: "spot", contract_type: null,
      linear: false, spot: true, config_symbol: "BTC/USDT", native_symbol: "BTC/USDT",
    },
    state: "ok", price: 100, change_24h_pct: 1, series: {}, errors: {},
    score: null, empirical: null, strategy: null, mtf: {}, note: null,
    indicators: {
      candles: { patterns: [{ id: "engulfing_bullish", name: "Engulfing - Bullish", direction: "bull",
        strength: 0.5, basis: "b", bars_ago: 1, open_time: BAR }] },
      classical: { input_end_open_time: THROUGH, patterns: [FIRST, SECOND].map((occurrence_id) => ({
        occurrence_id, id: "double_top", name: "Double Top", status: "reached",
        quality: { score: 0.8 }, breakout: { open_time: BAR }, detected_open_time: BAR - 3_600_000,
      })) },
    },
  } as unknown as ScreenerRow;
}

function mount(timeframes: Record<string, string>) {
  return render(<table><tbody>
    <RowDetail row={row()} span={4} timeframes={timeframes} />
  </tbody></table>);
}

test("Open Chart carries the symbol and the patterns' timeframe", () => {
  mount({ candles: "1h", classical: "4h" });
  const href = screen.getByRole("link", { name: "Open Chart" }).getAttribute("href")!;
  assert.equal(href, "/chart?source=scanner&symbol=BTCUSDT&interval=1h");
});

test("a pattern row links with its overlay, pattern and bar", () => {
  mount({ candles: "1h", classical: "4h" });
  const candle = screen.getByRole("link", { name: "Show Engulfing - Bullish on the chart" })
    .getAttribute("href")!;
  assert.equal(candle,
    `/chart?source=scanner&symbol=BTCUSDT&interval=1h&patterns=candles&pattern=engulfing_bullish&at=${BAR}`);
  assert.deepEqual(parsePatternChartLink(candle.slice(candle.indexOf("?"))), {
    interval: "1h", kind: "candles", patternId: "engulfing_bullish", at: BAR, occurrenceId: null, through: null,
  });
  const links = screen.getAllByRole("link", { name: "Show Double Top on the chart" });
  assert.deepEqual(links.map((link) => parsePatternChartLink(link.getAttribute("href")!.split("?")[1]!)),
    [FIRST, SECOND].map((occurrenceId) => ({
      interval: "4h", kind: "classical", patternId: "double_top", at: BAR, occurrenceId, through: THROUGH,
    })), "two same-name, same-time hits remain distinct; each uses its detector’s own timeframe");
});

test("a Screener timeframe the chart cannot show identically carries none, and offers no pattern link", () => {
  mount({ candles: "1w", classical: "3d" });
  assert.equal(screen.getByRole("link", { name: "Open Chart" }).getAttribute("href"),
    "/chart?source=scanner&symbol=BTCUSDT");
  assert.equal(screen.queryAllByRole("link", { name: /on the chart$/ }).length, 0);
});
