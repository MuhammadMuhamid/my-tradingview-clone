/**
 * ── CHART-01 / E1: Auto Fib + a "line" view squashes the candles ──────────
 *
 * Reported by the owner as "Auto Fibonacci plus a study or chart type that
 * turns the candles into a line glitches". Which "line" thing was never named,
 * so all three candidate families are driven here through the real workspace
 * and the real chart library:
 *
 *   1. chart types — Line, Step line, Area, Baseline, HLC area, Kagi (and
 *      Candles / Heikin Ashi as the controls);
 *   2. the seeded Pine script "Humble LinReg Candles" (real interpreter output
 *      for this fixture, `fixtures/chart01-linreg-candles.json`);
 *   3. the built-in Linear Regression Curve.
 *
 * ── The fixture (SYNTHETIC, labelled — not market data) ───────────────────
 *
 * 1,000 15m bars: 0–199 flat at 100; 200–399 rise to 200; 400–479 fall to 175;
 * 480–999 hold at 175 with highs 175.5 and lows 174.5. Equal highs and lows
 * form no new pivot, so the latest confirmed zig-zag swing stays the 200 → 175
 * leg and Auto Fib's 0 and 1 levels sit at about 174.5 and 200.5. Zoomed to
 * the last 150 bars, the bars on screen span 174.5–175.5: a scale that reaches
 * 200 is fitting the fib levels, not the candles.
 *
 * Set `CHART01_EVIDENCE=<file>` to append every measurement as JSON lines.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { advance, closeBrowser, resetBrowser, server, settle } from "./harness/env";
import { mountChart, type MountedChart } from "./harness/chart";
import { createWorkspace, WORKSPACE_STORAGE_KEY } from "@/lib/workspace";
import { indicatorStorageKey } from "@/lib/indicators";
import type { ChartType } from "@/lib/chartType";
import type { PriceScaleMode } from "@/lib/priceScale";
import type { CompactBar } from "./harness/server";
import linreg from "./fixtures/chart01-linreg-candles.json";

const STEP = 15 * 60_000;
const COUNT = 1_000;
const WINDOW = 150;

/** The labelled synthetic fixture described above. */
export function fibFixture(endMs = Math.floor(Date.now() / STEP) * STEP): CompactBar[] {
  const bars: CompactBar[] = [];
  for (let i = 0; i < COUNT; i += 1) {
    let close: number;
    let spread = 0.5;
    if (i < 200) { close = 100; }
    else if (i < 400) { close = 100 + (100 * (i - 199)) / 200; }
    else if (i < 480) { close = 200 - (25 * (i - 399)) / 80; }
    else { close = 175; }
    if (i >= 480) spread = 0.5;
    const open = i >= 480 || i < 200 ? close : close - (i < 400 ? 0.25 : -0.25);
    bars.push([
      endMs - (COUNT - 1 - i) * STEP,
      open, Math.max(open, close) + spread, Math.min(open, close) - spread, close, 1_000,
    ]);
  }
  return bars;
}

// ── oracles over the component tree (the canvas draws nothing here) ─────────

interface Fiber {
  child: Fiber | null; sibling: Fiber | null; type: unknown;
  memoizedProps: Record<string, unknown> | null;
  memoizedState: { memoizedState: unknown; next: unknown } | null;
}

function rootFiber(container: Element): Fiber | null {
  for (const node of [container, ...container.querySelectorAll("*")]) {
    const key = Object.keys(node).find((k) =>
      k.startsWith("__reactContainer$") || k.startsWith("__reactFiber$"));
    if (!key) continue;
    let fiber = (node as unknown as Record<string, Fiber & { return?: Fiber | null }>)[key]!;
    while ((fiber as { return?: Fiber | null }).return) {
      fiber = (fiber as { return: Fiber }).return as Fiber & { return?: Fiber | null };
    }
    return fiber;
  }
  return null;
}

interface SeriesLike {
  priceToCoordinate(price: number): number | null;
  coordinateToPrice(y: number): number | null;
  seriesType(): string;
  options(): { priceScaleId?: string; visible?: boolean };
  data(): readonly unknown[];
}
interface ChartLike {
  timeScale(): {
    setVisibleLogicalRange(r: { from: number; to: number }): void;
    getVisibleLogicalRange(): { from: number; to: number } | null;
  };
  paneSize(): { height: number; width: number };
  chartElement(): HTMLElement;
}
interface OverlayEntry { kind: string; api: SeriesLike }
interface PriceLineLike { options(): { price: number } }

/** The price chart, its main series and its overlay series, read from CandleChart's refs. */
function priceChart(container: Element): {
  chart: ChartLike; main: SeriesLike; overlays: Map<string, OverlayEntry>;
  lines: Map<string, PriceLineLike>;
} {
  const root = rootFiber(container);
  const stack: Fiber[] = root ? [root] : [];
  while (stack.length > 0) {
    const fiber = stack.pop()!;
    const name = typeof fiber.type === "function" ? (fiber.type as { name?: string }).name : null;
    if (name === "CandleChart") {
      let chart: ChartLike | null = null;
      let main: SeriesLike | null = null;
      let overlays: Map<string, OverlayEntry> | null = null;
      const lines = new Map<string, PriceLineLike>();
      let hook = fiber.memoizedState;
      while (hook) {
        const current = (hook.memoizedState as { current?: unknown } | null)?.current as
          Record<string, unknown> | undefined;
        if (current && !chart && typeof current.timeScale === "function"
          && typeof current.chartElement === "function") chart = current as unknown as ChartLike;
        else if (current && !main && typeof current.coordinateToPrice === "function"
          && typeof current.seriesType === "function") main = current as unknown as SeriesLike;
        else if (current instanceof Map && !overlays) overlays = current as Map<string, OverlayEntry>;
        else if (current instanceof Map) {
          // The levels drawn as the candles' own price lines (Percent / Indexed).
          for (const [id, value] of current as Map<string, unknown>) {
            const v = value as Record<string, unknown> | null;
            if (v && typeof v.options === "function" && typeof v.applyOptions === "function"
              && typeof v.seriesType !== "function") lines.set(id, v as unknown as PriceLineLike);
          }
        }
        hook = hook.next as typeof hook;
      }
      if (chart && main && overlays) return { chart, main, overlays, lines };
    }
    if (fiber.sibling) stack.push(fiber.sibling);
    if (fiber.child) stack.push(fiber.child);
  }
  throw new Error("no price chart is mounted");
}

/** Prices the plot spans, top to bottom, through the main series. */
function plotRange(container: Element): { low: number; high: number } {
  const { chart, main } = priceChart(container);
  const top = main.coordinateToPrice(0);
  const bottom = main.coordinateToPrice(chart.paneSize().height);
  if (top === null || bottom === null) throw new Error("the price scale has no range");
  return { low: round(Math.min(top, bottom)), high: round(Math.max(top, bottom)) };
}

const round = (v: number): number => Math.round(v * 1000) / 1000;

async function zoomToRecent(chart: MountedChart): Promise<void> {
  const { chart: api } = priceChart(chart.container);
  api.timeScale().setVisibleLogicalRange({ from: COUNT - WINDOW, to: COUNT - 1 });
  await advance(60);
  await settle();
}

// ── seeding ────────────────────────────────────────────────────────────────

interface Case {
  chartType: ChartType;
  mode?: PriceScaleMode;
  invert?: boolean;
  placement?: "left" | "right";
  fib?: boolean;
  fibExtras?: boolean;
  linregCurve?: boolean;
  linregCandles?: boolean;
  /** A Pine overlay with an hline at 250 — far above every bar. */
  pineHline?: boolean;
  /** A Pine overlay plotting close as a histogram (base 0 by default). */
  pineHistogram?: boolean;
  /** Auto Fib with its 0.5 level styled as a histogram. */
  fibHistogram?: boolean;
}

const FIB_KEY = "fib-1";

function seed(c: Case): void {
  const ws = createWorkspace({ symbol: "SOLUSDT", interval: "15m", chartType: c.chartType });
  const pane = ws.panes[0]!;
  if (c.mode && c.mode !== "normal" || c.invert) {
    pane.priceScale = { mode: c.mode ?? "normal", autoScale: true, invert: c.invert ?? false };
  }
  if (c.placement === "left") pane.chartSettings = { scalePlacement: "left" } as never;
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(ws));
  const native: unknown[] = [];
  if (c.fib) {
    native.push({
      key: FIB_KEY, defId: "auto_fib", visible: true,
      params: c.fibExtras ? { extendLeft: true } : {},
      styles: c.fibExtras ? { fib_4_618: { visible: true }, fib_neg_0_65: { visible: true } }
        : c.fibHistogram ? { fib_0_5: { style: "histogram" } } : {},
    });
  }
  if (c.linregCurve) {
    native.push({ key: "lrc-1", defId: "linregcurve", visible: true, params: {}, styles: {} });
  }
  window.localStorage.setItem("tv.nativeStudies.v1", JSON.stringify(native));
  const pine = c.linregCandles ? "Humble LinReg Candles" : c.pineHline ? "Level at 250"
    : c.pineHistogram ? "Close histogram" : null;
  if (pine) {
    window.localStorage.setItem(indicatorStorageKey("p1"), JSON.stringify([{
      key: "lr1", scriptId: null, name: pine,
      source: `// ${pine} — output is the fixture`, params: {}, visible: true,
    }]));
  }
}

const PINE_META = { kind: "indicator", title: "Fixture", shortTitle: "", overlay: true,
  format: "price", precision: 2, inputs: [], warnings: [], securityTimeframes: [] };

/** A Pine overlay with one hline (250) or one histogram plot of close. */
function pineRoute(bars: CompactBar[], kind: "hline" | "histogram"): void {
  const times = bars.map((b) => Math.floor(b[0] / 1000));
  server.routes.set("POST /api/pine/run", () => ({
    ok: true, errors: [], meta: PINE_META, times,
    plots: kind === "histogram"
      ? [{ id: "plot_0", title: "Close", color: "#2962ff", width: 1, style: "histogram",
        offset: 0, renderable: true, data: bars.map((b) => b[4]) }]
      : [],
    hlines: kind === "hline"
      ? [{ id: "hline_0", price: 250, color: "#787b86", title: "Level", width: 1,
        style: "dashed", renderable: true }]
      : [],
  }));
}

/** Real interpreter output for this fixture, re-stamped onto this run's bar times. */
function linregRoute(bars: CompactBar[]): void {
  const times = bars.map((b) => Math.floor(b[0] / 1000));
  server.routes.set("POST /api/pine/run", () => ({ ok: true, errors: [], ...linreg, times }));
}

interface Measure {
  case: string;
  range: { low: number; high: number };
  overlays: {
    id: string; type: string; scale: string | undefined; visible: boolean | undefined;
    levelY?: number | null; mainY?: number | null;
  }[];
  /** Levels drawn as the candles' own price lines, by overlay id. */
  lines: { id: string; price: number; y: number | null }[];
  mainScale: string | undefined;
  note: boolean;
}

const FIB_0 = 174.5;
const FIB_1 = 200.5;

async function measure(c: Case, label: string): Promise<Measure> {
  resetBrowser();
  const bars = fibFixture();
  server.setDefaultCandles(bars);
  if (c.linregCandles) linregRoute(bars);
  if (c.pineHline) pineRoute(bars, "hline");
  if (c.pineHistogram) pineRoute(bars, "histogram");
  seed(c);
  const chart = await mountChart();
  await advance(400);
  await zoomToRecent(chart);
  await advance(400);
  await zoomToRecent(chart);
  const { main, overlays, lines } = priceChart(chart.container);
  const range = plotRange(chart.container);
  const rows: Measure["overlays"] = [];
  for (const [id, entry] of overlays) {
    const row: Measure["overlays"][number] = {
      id, type: entry.api.seriesType(), scale: entry.api.options().priceScaleId,
      visible: entry.api.options().visible,
    };
    if (id === `${FIB_KEY}:fib_1`) {
      row.levelY = entry.api.priceToCoordinate(FIB_1);
      row.mainY = main.priceToCoordinate(FIB_1);
    }
    if (id === `${FIB_KEY}:fib_0_5`) {
      const mid = (FIB_0 + FIB_1) / 2;
      row.levelY = entry.api.priceToCoordinate(mid);
      row.mainY = main.priceToCoordinate(mid);
    }
    rows.push(row);
  }
  const result: Measure = {
    case: label, range, overlays: rows,
    lines: [...lines].map(([id, line]) => ({
      id, price: line.options().price, y: main.priceToCoordinate(line.options().price),
    })),
    mainScale: main.options().priceScaleId,
    note: /Time-anchored layers hidden/.test(chart.container.textContent ?? ""),
  };
  if (process.env.CHART01_EVIDENCE) {
    appendFileSync(process.env.CHART01_EVIDENCE, `${JSON.stringify(result)}\n`);
  }
  return result;
}

const describe = (c: Case): string => [
  c.chartType, c.mode ?? "normal", c.invert ? "inverted" : null, c.placement ?? "right",
  c.fib ? (c.fibExtras ? "fib+4.618/-0.65/extendLeft" : "fib") : "no-fib",
  c.linregCurve ? "linreg-curve" : null, c.linregCandles ? "linreg-candles" : null,
  c.pineHline ? "pine-hline-250" : null, c.pineHistogram ? "pine-histogram" : null,
  c.fibHistogram ? "fib-0.5-as-histogram" : null,
].filter(Boolean).join(" / ");

const fibSeries = (m: Measure): Measure["overlays"] =>
  m.overlays.filter((o) => o.id.startsWith(`${FIB_KEY}:`));

beforeEach(() => resetBrowser());
after(closeBrowser);

// ── 1. every time-axis chart type, linear right scale (mechanism 1) ────────

/** Auto Fib's defaults: 0, 0.236, 0.382, 0.5, 0.618, 0.786 and 1 (0.65 is off). */
const DEFAULT_LEVELS = 7;

const TIME_TYPES: ChartType[] = [
  "candles", "line", "stepLine", "area", "baseline", "hlcArea", "heikinAshi", "columns",
];

/** The bars on screen span 174.5–175.5; a fitted scale stays well inside this. */
const fits = (r: { low: number; high: number }): boolean => r.low > 170 && r.high < 180;

for (const chartType of TIME_TYPES) {
  test(`E1 — ${chartType}: adding Auto Fib leaves the scale where the bars alone put it`, async () => {
    const before = await measure({ chartType }, describe({ chartType }));
    const withFib = await measure({ chartType, fib: true }, describe({ chartType, fib: true }));
    const fib = fibSeries(withFib);
    assert.equal(fib.length, DEFAULT_LEVELS, `Auto Fib drew ${fib.length} level series`);
    for (const o of fib) {
      assert.equal(o.scale ?? "right", withFib.mainScale ?? "right",
        `${o.id} is on scale ${o.scale}, the candles on ${withFib.mainScale}`);
    }
    // Columns bases its columns under the lowest LOADED close (TVP8), so its
    // own control is wider than the window; the fib must not widen it further.
    const span = (r: { low: number; high: number }): number => r.high - r.low;
    assert.ok(Math.abs(span(withFib.range) - span(before.range)) < 0.01,
      `with Auto Fib the scale spans ${withFib.range.low}–${withFib.range.high}; `
      + `without it ${before.range.low}–${before.range.high}. The fib levels stretched it.`);
    if (chartType !== "columns") assert.ok(fits(before.range), `control: ${JSON.stringify(before.range)}`);
  });
}

// ── 2. scale modes and sides (mechanisms 2 and 3) ─────────────────────────

const SCALES: { mode?: PriceScaleMode; invert?: boolean; placement?: "left" | "right" }[] = [
  { mode: "logarithmic" }, { mode: "percentage" }, { mode: "indexedTo100" },
  { invert: true }, { placement: "left" },
];

for (const chartType of ["candles", "line"] as ChartType[]) {
  for (const s of SCALES) {
    const c: Case = { chartType, fib: true, ...s };
    test(`E1 — ${describe(c)}: every level is drawn in the candles' coordinates and the fit is unchanged`, async () => {
      const control = await measure({ ...c, fib: false }, describe({ ...c, fib: false }));
      const m = await measure(c, describe(c));
      const fib = fibSeries(m);
      assert.equal(fib.length, DEFAULT_LEVELS);
      for (const o of m.overlays) {
        assert.equal(o.scale ?? "right", m.mainScale ?? "right",
          `${o.id} is bound to scale "${o.scale ?? "right"}", the candles to "${m.mainScale ?? "right"}"`);
      }
      const relative = s.mode === "percentage" || s.mode === "indexedTo100";
      if (relative) {
        // Each level series rebases on itself here ("0 %"), so the levels are
        // the candles' own price lines instead, and the series are hidden.
        for (const o of fib) assert.equal(o.visible, false, `${o.id} is still drawn as a rebased series`);
        const prices = m.lines.filter((l) => l.id.startsWith(`${FIB_KEY}:`)).map((l) => l.price).sort((a, b) => a - b);
        assert.equal(prices.length, DEFAULT_LEVELS, `${prices.length} level price lines`);
        assert.ok(Math.abs(prices[0]! - FIB_0) < 1e-6 && Math.abs(prices[prices.length - 1]! - FIB_1) < 1e-6,
          `the level lines are at ${prices.join(", ")}`);
      } else {
        assert.equal(m.lines.length, 0, "a level was drawn twice");
        for (const o of fib) {
          if (o.levelY === undefined) continue;
          assert.ok(o.levelY !== null && o.mainY !== null
            && Math.abs((o.levelY ?? 0) - (o.mainY ?? 0)) <= 1,
          `${o.id}: the level is drawn at y=${o.levelY}, the candles' own y for that price is ${o.mainY}`);
        }
      }
      assert.ok(Math.abs(m.range.low - control.range.low) < 0.01
        && Math.abs(m.range.high - control.range.high) < 0.01,
      `with Auto Fib ${m.range.low}–${m.range.high}, without ${control.range.low}–${control.range.high}`);
    });
  }
}

// ── 3. extension levels + Extend Left; a level styled as a histogram ──────

test("E1 — candles / fib with 4.618, −0.65 and Extend Left: the scale still fits the bars", async () => {
  const c: Case = { chartType: "candles", fib: true, fibExtras: true };
  const m = await measure(c, describe(c));
  assert.equal(fibSeries(m).length, DEFAULT_LEVELS + 2);
  assert.ok(fits(m.range), `the scale spans ${m.range.low}–${m.range.high}`);
});

test("E1 — candles / fib with 0.5 styled as a histogram: its base does not pull the scale to zero", async () => {
  const c: Case = { chartType: "candles", fib: true, fibHistogram: true };
  const m = await measure(c, describe(c));
  assert.ok(m.overlays.some((o) => o.id === `${FIB_KEY}:fib_0_5` && o.type === "Histogram"));
  assert.ok(fits(m.range), `the scale spans ${m.range.low}–${m.range.high}`);
});

// ── 4. synthetic time: not drawn, and said so (mechanism 11) ──────────────

test("E1 — kagi / fib: no overlay is drawn and the chart says why", async () => {
  const c: Case = { chartType: "kagi", fib: true };
  const m = await measure(c, describe(c));
  assert.equal(fibSeries(m).length, 0, "an overlay was drawn on a synthetic-time chart");
  assert.ok(m.note, "the fib is applied and not drawn, and nothing on the chart says so");
});

// ── 5. the other two "line" families, with and without Auto Fib ───────────

for (const extra of [{ linregCurve: true }, { linregCandles: true }] as Partial<Case>[]) {
  for (const chartType of ["candles", "line"] as ChartType[]) {
    test(`E1 — ${describe({ chartType, fib: true, ...extra })}: the scale fits the bars`, async () => {
      const without = await measure({ chartType, ...extra }, describe({ chartType, ...extra }));
      const m = await measure({ chartType, fib: true, ...extra },
        describe({ chartType, fib: true, ...extra }));
      if (extra.linregCandles) {
        assert.ok(m.overlays.some((o) => o.type === "Candlestick"),
          `LinReg Candles drew no candlestick overlay: ${JSON.stringify(m.overlays.map((o) => o.id))}`);
      }
      assert.ok(fits(without.range), `control: ${without.range.low}–${without.range.high}`);
      assert.ok(fits(m.range), `the scale spans ${m.range.low}–${m.range.high}`);
    });
  }
}

// ── 6. Pine levels and histograms on the price pane ───────────────────────

test("E1 — candles / a Pine hline at 250: a horizontal level does not stretch the scale", async () => {
  const c: Case = { chartType: "candles", pineHline: true };
  const m = await measure(c, describe(c));
  assert.ok(m.overlays.some((o) => o.id === "lr1:hline_0"), "the hline was not drawn");
  assert.ok(fits(m.range), `the scale spans ${m.range.low}–${m.range.high}`);
});

test("E1 — candles / a Pine overlay histogram of close: the scale is not pulled to zero", async () => {
  const c: Case = { chartType: "candles", pineHistogram: true };
  const m = await measure(c, describe(c));
  assert.ok(m.overlays.some((o) => o.type === "Histogram"), "the histogram was not drawn");
  assert.ok(m.range.low > 100, `the scale reaches down to ${m.range.low}`);
});
