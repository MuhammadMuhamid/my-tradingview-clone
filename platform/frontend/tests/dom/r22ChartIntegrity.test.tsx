/**
 * R22-01: interval switching integrity, through the rendered chart workspace.
 *
 * The owner's D→5m switch on SOL/USDT left the daily bars on screen under a
 * `5m · loading…` legend whose OHLC still read the daily bar — the title named
 * one series and the readout another. A held window may stay visible only
 * under its OWN identity, the pending interval named beside it; the latest
 * request wins however the responses are ordered; a failed load can be
 * retried where it is reported; and a load that returns nothing says so.
 *
 * Responses are ordered deterministically with `server.hold`, never by timing.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart, type MountedChart } from "./harness/chart";

beforeEach(() => {
  resetBrowser();
  // Each stored interval has its own depth, so the drawn count names the series.
  server.setCandles("SOLUSDT", "5m", compactSeries(2_880, { intervalMs: 5 * 60_000, base: 60 }));
  server.setCandles("SOLUSDT", "15m", compactSeries(960, { intervalMs: 15 * 60_000, base: 60 }));
  server.setCandles("SOLUSDT", "1d", compactSeries(400, { intervalMs: 86_400_000, base: 120 }));
});
after(closeBrowser);

type CandlesResponse = (symbol: string, url: URL) => Response | Promise<Response>;
const fixture = server as unknown as { candlesResponse: CandlesResponse };

/**
 * Stall every candles answer for one interval until released. `server.hold`
 * matches the path alone, and the interval is in the query.
 */
function holdInterval(interval: string): () => void {
  const real = fixture.candlesResponse;
  let release = (): void => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  fixture.candlesResponse = function (this: unknown, symbol, url) {
    const answer = real.call(this, symbol, url);
    return url.searchParams.get("interval") === interval ? released.then(() => answer) : answer;
  };
  return () => { release(); fixture.candlesResponse = real; };
}

async function pick(chart: MountedChart, resolution: string): Promise<void> {
  fireEvent.click(chart.container.querySelector<HTMLElement>('button[aria-label^="Chart interval"]')!);
  await settle();
  const row = chart.container.querySelector<HTMLElement>(
    `[role="menu"] button[role="menuitemradio"][data-resolution="${resolution}"]`);
  assert.ok(row, `the interval menu offers ${resolution}`);
  fireEvent.click(row);
  await settle(6);
}

/** What the pane's legend says, as text. */
const legendText = (chart: MountedChart): string =>
  (chart.pane(0).querySelector<HTMLElement>("[data-pane-legend]")?.textContent ?? "").replace(/\s+/g, " ");
/** The bar count the legend's own symbol button reports for the drawn series. */
const barsDrawn = (chart: MountedChart): number => Number((/([\d,]+) bars loaded/.exec(
  chart.pane(0).querySelector<HTMLElement>("[data-pane-legend] [title*='bars loaded']")
    ?.getAttribute("title") ?? "")?.[1] ?? "-1").replace(/,/g, ""));
const pendingChip = (chart: MountedChart): string | null =>
  chart.pane(0).querySelector<HTMLElement>("[data-legend-pending]")?.getAttribute("data-legend-pending") ?? null;

test("R22-01: while 5m loads, the legend names the drawn 1d series and the pending 5m; both commit together", async () => {
  const chart = await mountChart();
  await pick(chart, "1d");
  const daily = barsDrawn(chart);
  assert.equal(daily, 400, "the daily chart holds its 400 bars");
  assert.match(legendText(chart), /·\s*1d/);

  const release = holdInterval("5m");
  try {
    await pick(chart, "5m");
    assert.equal(pendingChip(chart), "5m", "the pending interval is named in the legend");
    assert.match(legendText(chart), /·\s*1d/, "the legend names the series it is still drawing");
    assert.doesNotMatch(legendText(chart), /·\s*5m\s*·/, "the 1d bars are never titled 5m");
    assert.equal(barsDrawn(chart), daily, "the held daily bars are what is drawn and counted");
    assert.match(chart.pane(0).textContent ?? "", /showing \S+ 1d until it arrives/);
  } finally {
    release();
  }
  await settle(8);
  assert.equal(pendingChip(chart), null, "nothing is pending once 5m has landed");
  assert.match(legendText(chart), /·\s*5m/);
  assert.equal(barsDrawn(chart), 2_880, "the 5m bars are drawn");
});

test("R22-01: the latest request wins — a slow 5m answer landing after 15m never replaces it", async () => {
  const chart = await mountChart();
  await pick(chart, "1d");
  const release = holdInterval("5m");
  try {
    await pick(chart, "5m");
    assert.equal(pendingChip(chart), "5m", legendText(chart));
    await pick(chart, "15m");
    assert.equal(pendingChip(chart), null, "15m answered; nothing is pending");
    assert.match(legendText(chart), /·\s*15m/);
  } finally {
    release();
  }
  await settle(8);
  const bars = barsDrawn(chart);
  assert.match(legendText(chart), /·\s*15m/, "the late 5m answer did not retitle the chart");
  assert.equal(bars, 960, "the 15m bars stay drawn, not the late 5m window");
  assert.equal(pendingChip(chart), null);
});

test("R22-01: rapid D/W/M/5m switching ends on the last choice, coherent and not loading", async () => {
  const chart = await mountChart();
  for (const resolution of ["1d", "1W", "1M", "5m", "1W", "1d"]) {
    fireEvent.click(chart.container.querySelector<HTMLElement>('button[aria-label^="Chart interval"]')!);
    await settle(1);
    fireEvent.click(chart.container.querySelector<HTMLElement>(
      `[role="menu"] button[role="menuitemradio"][data-resolution="${resolution}"]`)!);
    await settle(1);
  }
  await settle(10);
  assert.match(legendText(chart), /·\s*1d/);
  assert.equal(pendingChip(chart), null);
  assert.doesNotMatch(chart.pane(0).textContent ?? "", /Loading /, "no spinner outlives the last load");
  assert.equal(barsDrawn(chart), 400);
});

test("R22-01: a failed load offers Try again in the pane, and retrying draws the bars", async () => {
  const real = fixture.candlesResponse;
  let failures = 1;
  fixture.candlesResponse = function (this: unknown, symbol, url) {
    if (url.searchParams.get("interval") === "1W" && failures > 0) {
      failures -= 1;
      return new Response(JSON.stringify({ error: "official provider returned HTTP 503" }),
        { status: 502, headers: { "content-type": "application/json" } });
    }
    return real.call(this, symbol, url);
  };
  try {
    const chart = await mountChart();
    await pick(chart, "1W");
    await settle(6);
    const retry = chart.pane(0).querySelector<HTMLButtonElement>('[data-chart-failure-action="retry"]');
    assert.ok(retry, "the failure is reported with a Try again");
    fireEvent.click(retry);
    await settle(10);
    assert.equal(chart.pane(0).querySelector('[data-chart-failure-action="retry"]'), null,
      "the retried load succeeded and the failure is gone");
    assert.match(legendText(chart), /·\s*1W/);
    assert.ok(barsDrawn(chart) > 0, "the weekly bars are drawn after the retry");
  } finally {
    fixture.candlesResponse = real;
  }
});

test("R22-01: a load that returns no bars says so instead of leaving a blank plot", async () => {
  server.setDefaultCandles([]);
  for (const interval of ["5m", "15m", "1d"]) server.setCandles("SOLUSDT", interval, []);
  const chart = await mountChart();
  await settle(10);
  const note = chart.pane(0).querySelector<HTMLElement>("[data-chart-empty-window]");
  assert.ok(note, "the empty window is explained");
  assert.match(note.textContent ?? "", /No \S+ \S+ bars were returned/);
  assert.ok(note.querySelector('[data-chart-failure-action="retry"]'), "and can be retried");
});

/** 5m bars with three zero-volume flat bars (the venue's own "no trades") at 100–102. */
function fiveMinuteWithFlats() {
  const bars = compactSeries(2_880, { intervalMs: 5 * 60_000, base: 60 });
  for (const i of [100, 101, 102]) { const [t, , , , c] = bars[i]!; bars[i] = [t, c, c, c, c, 0]; }
  return bars;
}

test("R22-01: zero-volume flat bars are drawn bars, never reported as missing", async () => {
  server.setCandles("SOLUSDT", "5m", fiveMinuteWithFlats());
  const chart = await mountChart();
  await pick(chart, "5m");
  assert.equal(barsDrawn(chart), 2_880);
  assert.equal(chart.pane(0).querySelector("[data-legend-missing-bars]"), null);
});

test("R22-01: slots the provider sent no bar for are named in the legend, not silently closed up", async () => {
  const bars = fiveMinuteWithFlats();
  server.setCandles("SOLUSDT", "5m", [...bars.slice(0, 500), ...bars.slice(503)]);
  const chart = await mountChart();
  await pick(chart, "5m");
  const note = chart.pane(0).querySelector<HTMLElement>("[data-legend-missing-bars]");
  assert.ok(note, "the hole is disclosed");
  assert.equal(note.getAttribute("data-legend-missing-bars"), "3");
  assert.match(note.getAttribute("title") ?? "", /no bar from the provider, and none is filled in/);
});

test("R23 A5: no rendered frame titles 5m over the daily bar's values", async () => {
  const chart = await mountChart();
  await pick(chart, "1d");
  // The daily series is based at 120, the 5m one at 60: a close over 100 is a daily value.
  const statusLine = () => (chart.pane(0).querySelector<HTMLElement>("[data-pane-legend]")?.parentElement?.textContent ?? "")
    .replace(/\s+/g, " ");
  const frames: string[] = [];
  const observer = new MutationObserver(() => frames.push(statusLine()));
  observer.observe(chart.pane(0), { subtree: true, childList: true, characterData: true });
  const release = holdInterval("5m");
  try {
    await pick(chart, "5m");
    release();
    await settle(10);
  } finally { observer.disconnect(); }
  assert.match(statusLine(), /·\s*5m/);
  assert.ok(frames.some((text) => /·\s*1d/.test(text) && /C\s*1\d\d\.\d/.test(text)), "the daily frames were observed");
  const mixed = frames.filter((text) => /·\s*5m/.test(text) && /C\s*1\d\d\.\d/.test(text));
  assert.deepEqual(mixed, [], "a frame named 5m printed the daily close");
});
