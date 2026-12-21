/**
 * R26: `/chart?symbol=X&view=Y` opens X (and Y) over the restored layout.
 *
 * The page read `symbol` only with `source=scanner`, so a plain instrument
 * link showed the saved layout's instrument under a URL that named another —
 * and the view's URL sync then rewrote the URL to the layout's symbol. The
 * stored workspace here is on SOL; the link names BTC.
 */
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { CANONICAL } from "./harness/market";
import { WORKSPACE_STORAGE_KEY } from "@/lib/workspace";

const STORED = {
  version: 2, presetId: "1", activePaneId: "p1", maximizedPaneId: null,
  panes: [{ id: "p1", symbol: CANONICAL.SOLUSDT!, interval: "15m", chartType: "candles", bars: 1000, maLines: [] }],
};
const btcReads = () => server.calls.filter((c) => /BTCUSDT|BTC:USDT/.test(decodeURIComponent(c.path))
  && /candles/.test(c.path)).length;

beforeEach(() => {
  resetBrowser();
  server.setDefaultCandles(compactSeries(300));
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(STORED));
});
afterEach(() => window.history.replaceState(null, "", "/chart"));
after(closeBrowser);

test("a plain symbol + view link opens that instrument and view, not the restored one", async () => {
  window.history.replaceState(null, "", `/chart?symbol=${encodeURIComponent(CANONICAL.BTCUSDT!)}&view=seasonality`);
  const chart = await mountChart();
  await settle(10);
  assert.ok(chart.container.querySelector("[data-instrument-view-host='seasonality']"), "the linked view is open");
  assert.ok(btcReads() > 0, "the linked instrument's bars were read");
  assert.equal(new URLSearchParams(window.location.search).get("symbol"), CANONICAL.BTCUSDT,
    "the URL still names the linked instrument (it was not rewritten to the layout's)");
  const stored = JSON.parse(window.localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? "{}") as typeof STORED;
  const shown = stored.panes?.find((p) => p.id === stored.activePaneId)?.symbol;
  assert.equal(shown, CANONICAL.BTCUSDT, "the focused pane is on the linked instrument");
});

test("without a symbol param the restored layout stands", async () => {
  window.history.replaceState(null, "", "/chart?view=seasonality");
  await mountChart();
  await settle(10);
  assert.equal(btcReads(), 0, "nothing moved the pane off the restored instrument");
  const stored = JSON.parse(window.localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? "{}") as typeof STORED;
  assert.equal(stored.panes?.[0]?.symbol, CANONICAL.SOLUSDT);
});
