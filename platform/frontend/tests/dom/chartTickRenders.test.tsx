/**
 * R26 E-14: a live tick re-renders only the pane it is news for.
 *
 * Before: every kline frame set state on the PAGE (`useLivePrice`, and the
 * page-level history hook for canonical ids), and the page's `renderPane`
 * built fresh inline closures and a fresh `ReplayControls` element for every
 * pane on every render, so `ChartPane`'s `memo` never held — a 2×2 layout
 * re-rendered all four panes per tick. Counted with a devtools-hook render
 * counter (`harness/renderCounter`), not inferred.
 */
import { renderCounts, resetRenderCounts, watchRenders } from "./harness/renderCounter";
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act } from "@testing-library/react";
import { closeBrowser, compactSeries, FakeSocket, lastClose, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { WORKSPACE_STORAGE_KEY } from "@/lib/workspace";

const FOUR = {
  version: 2, presetId: "4-grid", activePaneId: "p1", maximizedPaneId: null,
  panes: ["SOLUSDT", "BTCUSDT", "ETHUSDT", "BNBUSDT"].map((symbol, i) => ({
    id: `p${i + 1}`, symbol, interval: "15m", chartType: "candles", bars: 1000, maLines: [],
  })),
};

watchRenders("TvWorkspace", "ChartPaneImpl", "ChartWorkspaceImpl");
beforeEach(() => { resetBrowser(); });
after(closeBrowser);

test("2×2 layout: ten SOL ticks re-render the SOL pane, not the other three", async () => {
  const series = compactSeries(400, { intervalMs: 15 * 60_000 });
  server.setDefaultCandles(series);
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(FOUR));
  const chart = await mountChart();
  await settle(10);
  const panes = chart.container.querySelectorAll("[data-pane-id]").length;
  assert.equal(panes, 4, "the 2×2 layout is on screen");
  const socket = [...FakeSocket.opened].reverse().find((s) => /solusdt@kline_15m/i.test(s.url));
  assert.ok(socket, `no SOL 15m kline socket: ${FakeSocket.opened.map((s) => s.url).join(", ")}`);
  socket.open();
  await settle(4);
  const lastBar = series[series.length - 1]!;
  const base = lastClose(series);
  const frame = (close: number) => ({ e: "kline", E: lastBar[0] + 5, s: "SOLUSDT", k: { t: lastBar[0],
    T: lastBar[0] + 899_999, s: "SOLUSDT", i: "15m", o: String(lastBar[1]), h: String(Math.max(lastBar[2], close)),
    l: String(Math.min(lastBar[3], close)), c: String(close), v: "1234", x: false } });
  // One warm-up frame: the first live frame legitimately changes the page's "Last" source.
  await act(async () => { socket.deliver(frame(base * 1.001)); });
  await settle(4);
  resetRenderCounts();
  const TICKS = 10;
  for (let i = 1; i <= TICKS; i += 1) {
    await act(async () => { socket.deliver(frame(base * (1.001 + i / 10_000))); });
    await settle(1);
  }
  await settle(4);
  const moving = renderCounts();
  resetRenderCounts();
  // The same close again: nothing changed, so nothing should render.
  for (let i = 0; i < 5; i += 1) {
    await act(async () => { socket.deliver(frame(base * (1.001 + TICKS / 10_000))); });
    await settle(1);
  }
  await settle(4);
  const unchanged = renderCounts();
  console.log(`E-14 renders over ${TICKS} moving ticks: ${JSON.stringify(moving)}; over 5 unchanged ticks: ${JSON.stringify(unchanged)}`);
  const paneRenders = moving.ChartPaneImpl ?? 0;
  assert.ok(paneRenders <= TICKS * 2,
    `pane renders per tick should be about one pane's worth, saw ${paneRenders} for ${TICKS} ticks across ${panes} panes`);
  // R26 maint: one page render per moving tick (the Last price). It was two: the replay
  // reconcile effect queued a no-op updater with no session, and React renders before it
  // can tell a functional update changed nothing.
  assert.ok((moving.TvWorkspace ?? 0) <= TICKS, `the page should render once per moving tick, saw ${moving.TvWorkspace} for ${TICKS}`);
  assert.equal(moving.ChartWorkspaceImpl ?? 0, 0, "nothing in the panes' decorations moved, so the workspace grid holds");
  assert.ok((unchanged.TvWorkspace ?? 0) === 0, `an unchanged close must not re-render the page: ${JSON.stringify(unchanged)}`);
});
