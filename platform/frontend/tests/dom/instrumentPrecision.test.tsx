/*
 * R23 A4: one instrument, one precision. SOL/USDT is priced to its 0.01 tick
 * — 59.76, not 59.7600 — in the status line's O/H/L/C and change, the tab
 * title and the moving-average value, as on its axis. Before, the axis read
 * the tick and every other surface read the number's magnitude.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "@testing-library/react";
import { advance, closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { TITLE_THROTTLE_MS } from "@/lib/documentTitle";

beforeEach(() => { resetBrowser(); document.title = "Trading Scene"; });
after(() => closeBrowser());

test("the status line and the tab title print SOLUSDT to its tick, not to four places", async () => {
  server.setDefaultCandles(compactSeries(120, { intervalMs: 3_600_000, base: 59.76 }));
  const chart = await mountChart();
  await settle(6);
  await act(async () => { await advance(TITLE_THROTTLE_MS + 50); });
  const text = chart.pane().textContent ?? "";
  const close = /C\s*([\d.,]+)/.exec(text)?.[1];
  assert.ok(close, `no close in "${text.slice(0, 200)}"`);
  assert.match(close!, /^\d+\.\d\d$/, `close printed to the 0.01 tick, got ${close}`);
  assert.doesNotMatch(text, /[OHLC]\d+\.\d{4}\b/, "no O/H/L/C padded to four places");
  assert.match(document.title, /^SOLUSDT \d+\.\d\d (▲|▼|0\.00%)/, `got "${document.title}"`);
});
