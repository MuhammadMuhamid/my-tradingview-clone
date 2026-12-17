/**
 * TA-06 step 4: eight mixed built-in studies on one chart, through the real
 * workspace.
 *
 * The catalogue grew from 89 to 107 studies in this lane. What a bigger
 * catalogue changes for a person is the ordinary session: several overlays and
 * several oscillators on one chart, some of them new, taken off again in a
 * different order from the one they went on in, and the chart reloaded. That
 * session must raise no React or runtime error, must give each oscillator its
 * own pane and keep every overlay on the price pane, and must come back after a
 * reload exactly as it was left.
 *
 * The mix is deliberate:
 *   - Auto fib retracement — draws levels, not a series (CHART-01's subject);
 *   - Linear Regression Curve — the built-in that replaces the candles with a
 *     line, i.e. the price-transform family `fibScaleConflict` drives;
 *   - Bollinger Bands and Median — a band overlay and a new TA-06 overlay;
 *   - RSI and MACD — the two oscillators everyone adds;
 *   - Klinger Oscillator and SMI Ergodic Indicator — new TA-06 pane studies.
 *
 * Added the way a person adds them (the Indicators dialog) and removed the way
 * a person removes them (the legend's Remove control), as `paneStackFits` and
 * `legendStudyActions` do.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import {
  advance, closeBrowser, compactSeries, resetBrowser, server, settle,
} from "./harness/env";
import { mountChart, type MountedChart } from "./harness/chart";
import { candleHistory } from "@/lib/candleHistory";
import { loadStoredNative } from "@/lib/native/storage";

/** Dialog name → the title its legend row and pane announce. */
const OVERLAYS = ["Auto fib retracement", "Linear Regression Curve", "Bollinger Bands", "Median"];
const PANES = ["Relative Strength Index", "MACD", "Klinger Oscillator", "SMI Ergodic Indicator"];
/** Interleaved, so overlays and panes are added in one mixed sequence. */
const ADD_ORDER = [
  "Relative Strength Index", "Auto fib retracement", "MACD", "Linear Regression Curve",
  "Klinger Oscillator", "Bollinger Bands", "SMI Ergodic Indicator", "Median",
];

/** Console output React and the runtime use to report a problem. */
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

async function addStudies(chart: MountedChart, names: readonly string[]): Promise<void> {
  const open = chart.container.querySelector<HTMLElement>('button[aria-label="Indicators"]');
  assert.ok(open, "the toolbar has no Indicators control");
  fireEvent.click(open);
  await settle();
  const dialog = screen.getByRole("dialog");
  for (const name of names) {
    fireEvent.click(within(dialog).getByRole("button", { name }));
    await settle();
  }
  fireEvent.keyDown(document, { key: "Escape" });
  await settle();
  await advance(1_500);
  await settle();
}

async function reload(): Promise<MountedChart> {
  cleanup();
  candleHistory.reset();
  const chart = await mountChart();
  await advance(1_500);
  await settle();
  return chart;
}

/** Study panes, top to bottom, by the name each announces. */
function paneTitles(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>("section[aria-label$=' indicator pane']")]
    .map((pane) => pane.getAttribute("aria-label")!.replace(/ indicator pane$/, ""));
}

/**
 * Past six price-pane legend ROWS (study instances, not plots — CH-04) the
 * legend opens collapsed (names only, no verbs);
 * its chevron is how a person brings the rows' controls back.
 */
async function expandLegends(container: HTMLElement): Promise<void> {
  for (const chevron of container.querySelectorAll<HTMLElement>("button[aria-label^='Show values for ']")) {
    fireEvent.click(chevron);
    await settle();
  }
}

/** Every study the workspace offers a Remove control for, by title. */
function removable(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>("button[aria-label^='Remove ']")]
    .map((b) => b.getAttribute("aria-label")!.replace(/^Remove /, ""))
    .filter((t) => !/ from |Moving averages|drawing|indicator/.test(t));
}

const hasTitle = (titles: string[], name: string): boolean =>
  titles.some((t) => t === name || t.startsWith(`${name} `));

async function remove(container: HTMLElement, name: string): Promise<void> {
  await expandLegends(container);
  const button = [...container.querySelectorAll<HTMLElement>("button[aria-label^='Remove ']")]
    .find((b) => {
      const t = b.getAttribute("aria-label")!.replace(/^Remove /, "");
      return t === name || t.startsWith(`${name} `);
    });
  assert.ok(button, `no Remove control for ${name}; offered: ${removable(container).join(", ")}`);
  fireEvent.click(button);
  await settle();
  await advance(1_500);
  await settle();
}

/** The real problems only: React's tree warnings and uncaught errors. */
function problems(): string[] {
  return complaints.messages.filter((m) =>
    /Warning:|Error|Uncaught|TypeError|ReferenceError|NaN|not wrapped in act/.test(m));
}

function storedDefIds(chart: MountedChart): string[] {
  const scope = chart.pane(0).getAttribute("data-pane-id");
  assert.ok(scope, "the price pane has no id");
  const local = loadStoredNative(scope).map((s) => s.defId).sort();
  const remote = server.getPane(scope).native.map((s) => (s as { defId: string }).defId).sort();
  assert.deepEqual(remote, local, "the server's copy of the pane disagrees with this browser's");
  return local;
}

// ~22 s alone on integration (REVIEW-TA-07): the runner's 20 s default is too tight under load.
test("TA-06 — eight mixed studies: each in its place, removed out of order, a reload keeps the rest", { timeout: 90_000 }, async () => {
  let chart = await mountChart();
  await settle();
  await addStudies(chart, ADD_ORDER);

  // Every oscillator has its own pane, in the order it was added; no overlay has one.
  assert.deepEqual(paneTitles(chart.container).map((t) => PANES.find((p) => hasTitle([t], p)) ?? t),
    ADD_ORDER.filter((n) => PANES.includes(n)),
    "each pane study gets exactly one pane, in the order it was added");
  for (const name of OVERLAYS) {
    assert.ok(!hasTitle(paneTitles(chart.container), name), `${name} was given a pane of its own`);
  }
  await expandLegends(chart.container);
  const all = removable(chart.container);
  for (const name of [...OVERLAYS, ...PANES]) {
    assert.ok(hasTitle(all, name), `${name} has no legend row to remove it by; saw ${all.join(", ")}`);
  }
  assert.deepEqual(storedDefIds(chart),
    ["auto_fib", "bb", "klinger", "linregcurve", "macd", "median", "rsi", "smi_ergodic"],
    "all eight studies are saved for the pane");

  // Off in a different order: a middle pane, an overlay, the top pane, a new overlay.
  const REMOVE_FIRST = ["MACD", "Linear Regression Curve", "Relative Strength Index", "Median"];
  for (const name of REMOVE_FIRST) await remove(chart.container, name);

  const kept = ADD_ORDER.filter((n) => !REMOVE_FIRST.includes(n));
  assert.deepEqual(paneTitles(chart.container).map((t) => PANES.find((p) => hasTitle([t], p)) ?? t),
    kept.filter((n) => PANES.includes(n)),
    "removing studies leaves the other panes, in their order, and no empty pane");
  await expandLegends(chart.container);
  for (const name of REMOVE_FIRST) {
    assert.ok(!hasTitle(removable(chart.container), name), `${name} outlived its removal`);
  }
  assert.deepEqual(storedDefIds(chart), ["auto_fib", "bb", "klinger", "smi_ergodic"]);

  // A reload brings back exactly what was left.
  chart = await reload();
  assert.deepEqual(paneTitles(chart.container).map((t) => PANES.find((p) => hasTitle([t], p)) ?? t),
    kept.filter((n) => PANES.includes(n)), "the reload restored the pane studies, in order");
  await expandLegends(chart.container);
  const restored = removable(chart.container);
  for (const name of kept) assert.ok(hasTitle(restored, name), `${name} did not come back after the reload`);
  for (const name of REMOVE_FIRST) assert.ok(!hasTitle(restored, name), `${name} came back after its removal`);
  assert.deepEqual(storedDefIds(chart), ["auto_fib", "bb", "klinger", "smi_ergodic"]);

  // And the rest come off in yet another order, after the reload.
  for (const name of ["Auto fib retracement", "SMI Ergodic Indicator", "Bollinger Bands", "Klinger Oscillator"]) {
    await remove(chart.container, name);
  }
  assert.deepEqual(paneTitles(chart.container), [], "no pane outlives its study");
  assert.deepEqual(storedDefIds(chart), []);

  chart = await reload();
  assert.deepEqual(paneTitles(chart.container), [], "an emptied chart reloads empty");
  assert.deepEqual(storedDefIds(chart), []);

  assert.deepEqual(problems(), [], "the session raised errors or React warnings");
});
