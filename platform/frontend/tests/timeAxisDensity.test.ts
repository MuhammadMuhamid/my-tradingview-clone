/**
 * R25 §2 — time-axis / vertical-grid density.
 *
 * lightweight-charts 4.2.3 draws a vertical grid line at every time mark and
 * keeps the highest-weight marks that are at least
 * `tickMarkMaxCharacterLength × (fontSize + 4) × 5/8` px apart
 * (`TimeScale._internal_marks` / `TickMarks._buildMarksImpl`). `selectMarks`
 * below is that selection, reproduced, so the cadence the owner sees can be
 * asserted without a canvas.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { axisShowsSeconds, axisTickFormatter, tickMarkCharacterBudget } from "../lib/chartClock";

const H = 3_600;
const WEIGHTS: Array<[number, number]> = [ // [divisor seconds, weight] — the library's table
  [60, 20], [300, 21], [1_800, 22], [H, 30], [3 * H, 31], [6 * H, 32], [12 * H, 33],
];
function weightOf(prev: number, t: number): number {
  const a = new Date(prev * 1000), b = new Date(t * 1000);
  if (a.getUTCFullYear() !== b.getUTCFullYear()) return 70;
  if (a.getUTCMonth() !== b.getUTCMonth()) return 60;
  if (a.getUTCDate() !== b.getUTCDate()) return 50;
  for (let i = WEIGHTS.length - 1; i >= 0; i--) {
    const [d, w] = WEIGHTS[i];
    if (Math.floor(prev / d) !== Math.floor(t / d)) return w;
  }
  return 0;
}
/** Indexes of the bars that get a label (and grid line). */
function selectMarks(times: number[], barSpacing: number, chars: number, fontSize = 12): number[] {
  const maxWidth = ((fontSize + 4) * 5 / 8) * chars;
  const minIdx = Math.ceil(maxWidth / barSpacing);
  const byWeight = new Map<number, number[]>();
  times.forEach((t, i) => {
    if (i === 0) return;
    const w = weightOf(times[i - 1], t);
    byWeight.set(w, [...(byWeight.get(w) ?? []), i]);
  });
  let marks: number[] = [];
  for (const w of [...byWeight.keys()].sort((a, b) => b - a)) {
    const prev = marks; marks = []; let p = 0; let left = -Infinity;
    for (const idx of byWeight.get(w)!) {
      let right = Infinity;
      while (p < prev.length) {
        if (prev[p] < idx) { marks.push(prev[p]); left = prev[p]; p++; right = Infinity; } else { right = prev[p]; break; }
      }
      if (right - idx >= minIdx && idx - left >= minIdx) { marks.push(idx); left = idx; }
    }
    for (; p < prev.length; p++) marks.push(prev[p]);
  }
  return marks;
}
/** Most common spacing between consecutive labels, in hours. */
function cadenceHours(stepSec: number, barSpacing: number, chars: number): number {
  const start = Date.UTC(2026, 11, 14) / 1000;
  const times = Array.from({ length: 600 }, (_, i) => start + i * stepSec);
  const m = selectMarks(times, barSpacing, chars);
  const gaps = new Map<number, number>();
  for (let i = 1; i < m.length; i++) {
    const g = (times[m[i]] - times[m[i - 1]]) / H; gaps.set(g, (gaps.get(g) ?? 0) + 1);
  }
  return [...gaps.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

test("R25 §2 — the budget is the longest label the installed formatter prints", () => {
  const t = Date.UTC(2026, 11, 23, 12, 0) / 1000; // a Wednesday, 12:00
  const TIME = 3, DAY = 2, MONTH = 1, YEAR = 0;
  for (const dow of [true, false]) for (const h24 of [true, false]) for (const zone of ["UTC", "America/New_York"] as const) {
    const fmt = axisTickFormatter(dow, h24, zone);
    const budget = tickMarkCharacterBudget(dow, h24, zone);
    for (const type of [TIME, DAY, MONTH, YEAR]) {
      const label = fmt(t, type);
      if (label !== null) assert.ok(label.length <= budget, `${label} (${dow}/${h24}/${zone}) fits ${budget}`);
    }
  }
  assert.equal(tickMarkCharacterBudget(true, true, "UTC"), 6);      // the default settings: `Wed 23`
  assert.equal(tickMarkCharacterBudget(false, true, "UTC"), 5);     // `12:00`
  assert.equal(tickMarkCharacterBudget(true, false, "Asia/Karachi"), 8); // `12:00 pm`
});

test("R25 §2 — default zoom: 30m divides every 6 h, 5m every hour (the reference's cadence)", () => {
  const chars = tickMarkCharacterBudget(true, true, "UTC");
  // the library's default bar spacing is 6 px
  assert.equal(cadenceHours(1_800, 6, chars), 6);
  assert.equal(cadenceHours(300, 6, chars), 1);
  // the library default (8 chars) is what produced the owner's 12 h / 1.5 h axes
  assert.equal(cadenceHours(1_800, 6, 8), 12);
  assert.equal(cadenceHours(300, 6, 8), 1.5);
});

test("R25 §2 — density stays adaptive: zooming changes the division, never below the label budget", () => {
  const chars = tickMarkCharacterBudget(true, true, "UTC");
  const minPx = chars * 10; // (12 + 4) × 5/8 px per character
  for (const [step, spacing] of [[1_800, 3], [1_800, 12], [1_800, 24], [300, 2], [300, 20], [H, 6], [H, 30]] as const) {
    const h = cadenceHours(step, spacing, chars);
    assert.ok((h * H / step) * spacing >= minPx, `${step}s @${spacing}px → ${h}h is ≥ ${minPx}px apart`);
  }
  assert.ok(cadenceHours(1_800, 24, chars) < cadenceHours(1_800, 6, chars), "zooming in adds divisions");
  assert.ok(cadenceHours(1_800, 3, chars) > cadenceHours(1_800, 6, chars), "zooming out removes them");
});

test("R25 §2 — price pane and every study pane install the same budget (grids line up)", () => {
  const chart = readFileSync(new URL("../components/CandleChart.tsx", import.meta.url), "utf8");
  const pane = readFileSync(new URL("../components/tv/IndicatorPane.tsx", import.meta.url), "utf8");
  assert.match(chart, /tickMarkMaxCharacterLength: tickMarkCharacterBudget\(\s*settings\.dayOfWeekOnLabels, settings\.timeFormat24h, settings\.timeZone,\s*axisShowsSeconds\(crosshairIntervalMs\(heldInterval\)\)\)/);
  assert.match(chart, /secondsVisible: axisShowsSeconds\(crosshairIntervalMs\(heldInterval\)\)/);
  assert.match(pane, /secondsVisible: axisShowsSeconds\(intervalMs\)/);
  assert.match(pane, /tickMarkCharacterBudget\(\s*dayOfWeekOnLabels, timeFormat24h, timeZone, axisShowsSeconds\(intervalMs\)\)/);
  // a theme switch re-applies colours only — it must not turn a sub-minute axis's seconds off
  const theme = readFileSync(new URL("../lib/chartTheme.ts", import.meta.url), "utf8");
  assert.match(theme, /delete options\.timeScale\.secondsVisible/);
  assert.equal((pane.match(/tickMarkMaxCharacterLength: tickMarkCharacterBudget\(/g) ?? []).length, 2);
});

test("R25 §2 follow-up — seconds labels are budgeted when a sub-minute interval shows them", () => {
  assert.equal(axisShowsSeconds(1_000), true);
  assert.equal(axisShowsSeconds(30_000), true);
  assert.equal(axisShowsSeconds(60_000), false);
  assert.equal(axisShowsSeconds(undefined), false);
  assert.equal(axisShowsSeconds(0), false);
  const t = Date.UTC(2026, 11, 23, 12, 0, 0) / 1000;
  const SECONDS_TICK = 4;
  for (const dow of [true, false]) for (const h24 of [true, false]) for (const zone of ["UTC", "America/New_York"] as const) {
    const budget = tickMarkCharacterBudget(dow, h24, zone, true);
    const label = axisTickFormatter(dow, h24, zone)(t, SECONDS_TICK)
      ?? "12:00:00"; // UTC hands the tick to the library: `HH:mm:ss`
    assert.ok(label.length <= budget, `${label} (${dow}/${h24}/${zone}) fits ${budget}`);
    assert.ok(budget >= tickMarkCharacterBudget(dow, h24, zone, false));
  }
  assert.equal(tickMarkCharacterBudget(true, true, "UTC", true), 8);
  assert.equal(tickMarkCharacterBudget(true, false, "Asia/Karachi", true), 11);
});
