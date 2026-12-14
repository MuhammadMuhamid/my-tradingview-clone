/**
 * ── CHART-01 / E-04 mechanism 7: a Pine result for another dataset ────────
 *
 * Switch 15m → 1h while the 1h bars are still loading: the pane HOLDS the
 * 15m bars until the 1h ones land (so the chart does not blank), but the Pine
 * run is started for 1h at once. When that run answers first, its 1h values
 * were drawn across the held 15m bars — one point every fourth bar, a script
 * line describing bars that are not the ones on screen.
 *
 * The rule pinned here: the price chart draws a Pine result only on the
 * dataset (symbol + interval) it was computed for.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent } from "@testing-library/react";
import { advance, closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart, type MountedChart } from "./harness/chart";
import { createWorkspace, WORKSPACE_STORAGE_KEY } from "@/lib/workspace";
import { indicatorStorageKey } from "@/lib/indicators";
import type { CompactBar } from "./harness/server";

const MIN = 60_000;
const SERIES: Record<string, CompactBar[]> = {};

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

/** What the price chart is DRAWING: its bars' interval and each Pine series' point step. */
function drawn(container: Element): { barStep: number; pine: { id: string; points: number; step: number | null }[] } {
  const root = rootFiber(container);
  const stack: Fiber[] = root ? [root] : [];
  while (stack.length > 0) {
    const fiber = stack.pop()!;
    const name = typeof fiber.type === "function" ? (fiber.type as { name?: string }).name : null;
    if (name === "CandleChart") {
      const candles = (fiber.memoizedProps?.candles ?? []) as { openTime: number }[];
      const barStep = candles.length > 1
        ? (candles[candles.length - 1]!.openTime - candles[candles.length - 2]!.openTime) / 1000 : 0;
      let hook = fiber.memoizedState;
      while (hook) {
        const current = (hook.memoizedState as { current?: unknown } | null)?.current;
        if (current instanceof Map) {
          const pine = [...(current as Map<string, { data?: { time: number; value: number | null }[] }>)]
            .filter(([id, entry]) => id.startsWith("i1:") && Array.isArray(entry.data))
            .map(([id, entry]) => {
              const points = entry.data!.filter((p) => p.value !== null);
              const step = points.length > 1
                ? points[points.length - 1]!.time - points[points.length - 2]!.time : null;
              return { id, points: points.length, step };
            });
          return { barStep, pine };
        }
        hook = hook.next as typeof hook;
      }
    }
    if (fiber.sibling) stack.push(fiber.sibling);
    if (fiber.child) stack.push(fiber.child);
  }
  throw new Error("no price chart");
}

/** Stalls the chart's own 1h bar request until released; everything else passes. */
let releaseHourly: (() => void) | null = null;

beforeEach(() => {
  resetBrowser();
  SERIES["15m"] = compactSeries(400);
  SERIES["1h"] = compactSeries(300, { intervalMs: 60 * MIN });
  server.setCandles("SOLUSDT", "15m", SERIES["15m"]!);
  server.setCandles("SOLUSDT", "1h", SERIES["1h"]!);
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(
    createWorkspace({ symbol: "SOLUSDT", interval: "15m" })));
  window.localStorage.setItem(indicatorStorageKey("p1"), JSON.stringify([
    { key: "i1", scriptId: null, name: "Close line", source: "plot(close)", params: {}, visible: true },
  ]));
  // The run answers for whatever timeframe it was asked, at once.
  server.routes.set("POST /api/pine/run", (body) => {
    const bars = SERIES[(body as { timeframe: string }).timeframe] ?? [];
    return {
      ok: true, errors: [],
      meta: { kind: "indicator", title: "Close line", shortTitle: "", overlay: true,
        format: "price", precision: 2, inputs: [], warnings: [], securityTimeframes: [] },
      times: bars.map((b) => Math.floor(b[0] / 1000)),
      plots: [{ id: "p0", title: "Close", color: "#4f8cff", width: 1, style: "line",
        data: bars.map((b) => b[4]), renderable: true }],
    };
  });
  const through = globalThis.fetch;
  let gate: Promise<void> | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (gate && url.includes("/candles") && url.includes("interval=1h")) await gate;
    return through(input, init);
  }) as typeof fetch;
  releaseHourly = null;
  gate = new Promise<void>((resolve) => { releaseHourly = () => { gate = null; resolve(); }; });
});
after(closeBrowser);

async function clickInterval(chart: MountedChart, label: string): Promise<void> {
  const button = [...chart.container.querySelectorAll<HTMLElement>("button")]
    .find((b) => (b.textContent ?? "").trim() === label);
  assert.ok(button, `the toolbar has no ${label} control`);
  fireEvent.click(button);
  await settle();
}

test("E-04/7 — a 1h Pine result is not drawn across the held 15m bars", async () => {
  // The first load is not held: only a request made AFTER the switch is.
  const release = releaseHourly!;
  releaseHourly = null;
  const chart = await mountChart();
  await advance(800);
  const first = drawn(chart.container);
  assert.equal(first.barStep, 900);
  assert.ok(first.pine.length > 0 && first.pine.every((p) => p.step === 900),
    `on 15m the script is drawn on 15m: ${JSON.stringify(first.pine)}`);

  await clickInterval(chart, "1h");
  await advance(800);
  const held = drawn(chart.container);
  assert.equal(held.barStep, 900, "the 1h bars landed: the hold did not hold");
  for (const p of held.pine) {
    assert.ok(p.points === 0 || p.step === held.barStep,
      `the chart holds 15m bars and draws ${p.id} with ${p.points} points ${p.step}s apart — `
      + "a 1h result laid over 15m bars");
  }

  release();
  await advance(800);
  const landed = drawn(chart.container);
  assert.equal(landed.barStep, 3600, "the 1h bars never landed");
  assert.ok(landed.pine.length > 0 && landed.pine.every((p) => p.points > 0 && p.step === 3600),
    `once the 1h bars land the 1h result is drawn: ${JSON.stringify(landed.pine)}`);
});
