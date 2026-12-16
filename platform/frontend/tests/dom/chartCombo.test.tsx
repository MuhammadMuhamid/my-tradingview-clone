/**
 * UX-04 (UX-03 item 3): the chart combo, through the real workspace.
 *
 * Owner report: Fibonacci together with a chart type that is not candles
 * (Line, Heikin Ashi), a moving average, an oscillator and drawings "glitch".
 * `fibScaleConflict` covers Auto Fib against every chart type and scale mode,
 * `studyMixStability` eight studies at once, `drawings` the drawing gestures —
 * each alone. This drives them together, the way one session would: Line
 * with the default moving average, Auto Fib and RSI, then a Fib retracement
 * and a trend line drawn by hand, then the chart style switched
 * Line → Heikin Ashi → Candles → Line.
 *
 * Checked after every switch: the page does not fall over, nothing reports a
 * React/runtime error, both drawings keep exactly the prices and times they
 * were drawn at (a display transform must never move a stored anchor), RSI
 * keeps its own pane, Auto Fib and the moving average stay on the price
 * legend, and no layer is hidden as "time-anchored" on these time-based styles.
 * Then, on Line, the trend line is dragged and deleted: only it moves, only it
 * goes, and the Fib retracement and Auto Fib stay.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent } from "@testing-library/react";
import { advance, closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { drag, mountChart, press, selectTool, type MountedChart } from "./harness/chart";
import { createWorkspace, WORKSPACE_STORAGE_KEY } from "@/lib/workspace";
import { drawingStore } from "@/lib/drawingStore";

const SYMBOL = "SOLUSDT";
/** The drawing layer keys a pane's drawings by its canonical id. */
const DRAWING_KEY = "instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot";

function captureComplaints(): { messages: string[]; stop: () => void } {
  const messages: string[] = [];
  const real = { error: console.error, warn: console.warn };
  const record = (original: typeof console.error) => (...args: unknown[]): void => {
    messages.push(args.map(String).join(" "));
    original(...args);
  };
  console.error = record(real.error);
  console.warn = record(real.warn);
  return { messages, stop: () => { console.error = real.error; console.warn = real.warn; } };
}

let complaints: ReturnType<typeof captureComplaints>;

beforeEach(() => {
  resetBrowser();
  server.setDefaultCandles(compactSeries(600));
  complaints = captureComplaints();
});
after(() => {
  complaints?.stop();
  closeBrowser();
});

function seed(): void {
  const ws = createWorkspace({ symbol: SYMBOL, interval: "15m", chartType: "line" });
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(ws));
  window.localStorage.setItem("tv.nativeStudies.v1", JSON.stringify([
    { key: "fib-1", defId: "auto_fib", visible: true, params: {}, styles: {} },
    { key: "rsi-1", defId: "rsi", visible: true, params: { length: 14, source: "close" }, styles: {} },
  ]));
}

async function chooseStyle(chart: MountedChart, label: string): Promise<void> {
  const caret = chart.container.querySelector<HTMLElement>('button[aria-label="Chart style"][aria-haspopup="menu"]');
  assert.ok(caret, "the toolbar has no Chart style menu");
  fireEvent.click(caret);
  await settle();
  const menu = chart.container.querySelector<HTMLElement>('[role="menu"][aria-label="Chart style"]');
  assert.ok(menu, "the Chart style menu did not open");
  const row = [...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    .find((r) => (r.getAttribute("aria-label") ?? r.textContent ?? "").trim().startsWith(label));
  assert.ok(row, `no ${label} row in the Chart style menu`);
  fireEvent.click(row);
  await settle();
  await advance(800);
  await settle();
}

const paneTitles = (container: HTMLElement): string[] =>
  [...container.querySelectorAll<HTMLElement>("section[aria-label$=' indicator pane']")]
    .map((pane) => pane.getAttribute("aria-label")!.replace(/ indicator pane$/, ""));

const problems = (): string[] => complaints.messages.filter((m) =>
  /Warning:|Error|Uncaught|TypeError|ReferenceError|NaN|not wrapped in act/.test(m));

type Anchor = { tool: string; points: { time: number; price: number }[] };
const anchors = (): Anchor[] => drawingStore.get(DRAWING_KEY)
  .map((d) => ({ tool: d.tool, points: d.points.map((p) => ({ time: p.time, price: p.price })) }));

test("Line + MA + Auto Fib + RSI + a Fib retracement and a trend line survive Heikin Ashi, Candles and back; one drawing moves and goes alone",
  { timeout: 90_000 }, async () => {
    seed();
    const chart = await mountChart();
    await advance(1_500);
    await settle();

    await selectTool(chart.container, "Fib retracement");
    await drag(chart.plot, [320, 240], [560, 400]);
    await selectTool(chart.container, "Trendline");
    await drag(chart.plot, [300, 420], [620, 260]);
    const drawn = anchors();
    assert.deepEqual(drawn.map((d) => d.tool).sort(), ["fib", "trend"], JSON.stringify(drawn));
    for (const d of drawn) {
      for (const p of d.points) assert.ok(Number.isFinite(p.price) && p.price > 0 && p.time > 0, JSON.stringify(d));
    }

    const TYPES: Record<string, string> = { Line: "line", "Heikin Ashi": "heikinAshi", Candles: "candles" };
    for (const style of ["Heikin Ashi", "Candles", "Line"]) {
      await chooseStyle(chart, style);
      await advance(1_000);
      await settle();
      const stored = JSON.parse(window.localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? "{}") as
        { panes?: { chartType?: string }[] };
      assert.equal(stored.panes?.[0]?.chartType, TYPES[style], `the chart did not switch to ${style}`);
      const text = chart.container.textContent ?? "";
      assert.doesNotMatch(text, /Something went wrong/, `after ${style}`);
      assert.doesNotMatch(text, /Time-anchored layers hidden/, `${style} is time-based; nothing should be hidden`);
      assert.deepEqual(anchors(), drawn, `after ${style} the drawings moved`);
      assert.deepEqual(paneTitles(chart.container).filter((t) => /^Relative Strength Index/.test(t)).length, 1,
        `after ${style} RSI panes: ${paneTitles(chart.container).join(", ")}`);
      const legend = chart.pane(0).textContent ?? "";
      assert.match(legend, /Auto fib/i, `after ${style} Auto Fib left the price legend`);
      assert.ok(chart.container.querySelector('button[aria-label^="Remove Moving averages"], button[aria-label*="Moving averages"]'),
        `after ${style} the moving averages left the price legend`);
    }

    // Back on Line (the scale the lines were drawn on), with Auto Fib's levels
    // over the same prices: moving the trend line moves only it, and Delete
    // removes only it.
    await selectTool(chart.container, "Cross");
    await drag(chart.plot, [460, 340], [460, 380]);
    const trendBefore = drawn.find((d) => d.tool === "trend")!;
    const trendAfter = anchors().find((d) => d.tool === "trend");
    assert.ok(trendAfter, "the trend line is gone after a move");
    for (const i of [0, 1]) {
      assert.ok(trendAfter.points[i]!.price < trendBefore.points[i]!.price, "the trend line did not move down");
    }
    assert.deepEqual(anchors().find((d) => d.tool === "fib"), drawn.find((d) => d.tool === "fib"),
      "moving the trend line moved the Fib retracement");
    await press("Delete");
    assert.deepEqual(anchors().map((d) => d.tool), ["fib"]);
    assert.match(chart.pane(0).textContent ?? "", /Auto fib/i, "Delete took Auto Fib with the drawing");
    assert.deepEqual(problems(), []);
  });
