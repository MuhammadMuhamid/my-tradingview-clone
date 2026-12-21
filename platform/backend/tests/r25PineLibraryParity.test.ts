/**
 * R25 COMPAT — the Pine-library copies of the standard indicators draw the
 * same numbers as the chart's built-in studies.
 *
 * The library ships TradingView's own v6 sources for RSI, MACD and Bollinger
 * Bands and the owner's v4 Supertrend script (src/pine/library.ts). This runs
 * each through the Pine interpreter on the real Binance BTCUSDT 4h fixture and
 * compares every plotted bar with `src/ta/core` — byte-identical to the
 * browser's `lib/ta/core`, whose built-ins
 * frontend/tests/r25IndicatorCompatibility.test.ts verifies bar by bar
 * against textbook definitions. So a user who applies "RSI" from the Pine
 * library and "Relative Strength Index" from Indicators sees one line.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { INDICATOR_LIBRARY } from "../src/pine/library";
import { PineInterpreter } from "../src/pine/interpreter";
import type { Bars } from "../src/engine/mtf";
import { bollinger, macd, parabolicSar, rsi, supertrend } from "../src/ta/core";

const FIXTURE = path.join(__dirname, "..", "..", "frontend", "tests", "fixtures", "binance-btcusdt-4h.json");
const rows = (JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as { rows: number[][] }).rows;
const H4 = 4 * 3_600_000;
const bars: Bars = {
  symbol: "BINANCE:BTCUSDT", interval: "4h",
  time: rows.map((r) => r[0]!), closeTime: rows.map((r) => r[0]! + H4 - 1),
  open: rows.map((r) => r[1]!), high: rows.map((r) => r[2]!), low: rows.map((r) => r[3]!),
  close: rows.map((r) => r[4]!), volume: rows.map((r) => r[5]!), length: rows.length,
} as Bars;
const close = bars.close as number[];
const high = bars.high as number[];
const low = bars.low as number[];

function plots(name: string): Map<string, (number | null)[]> {
  const src = INDICATOR_LIBRARY.find((e) => e.name === name)!.source;
  const out = new PineInterpreter(src).run({ bars, startIdx: 0, endIdx: rows.length - 1, timezone: "Etc/UTC" } as never);
  return new Map(out.plots.map((p) => [p.title, p.data]));
}

function same(label: string, pine: (number | null)[] | undefined, mine: readonly number[]): void {
  assert.ok(pine, `${label}: no such plot`);
  assert.equal(pine.length, mine.length, `${label}: length`);
  let compared = 0;
  for (let i = 0; i < mine.length; i++) {
    const p = pine[i];
    const m = mine[i]!;
    if (p === null || p === undefined || Number.isNaN(p)) {
      assert.ok(Number.isNaN(m), `${label}[${i}]: Pine na, built-in ${m}`);
      continue;
    }
    assert.ok(Number.isFinite(m), `${label}[${i}]: Pine ${p}, built-in na`);
    assert.ok(Math.abs(p - m) / Math.max(1, Math.abs(m)) <= 1e-9, `${label}[${i}]: Pine ${p} vs built-in ${m}`);
    compared++;
  }
  assert.ok(compared > mine.length / 3, `${label}: only ${compared} bars compared`);
}

test("Pine library 'Relative Strength Index' = built-in RSI(14)", () => {
  same("RSI", plots("Relative Strength Index").get("RSI"), rsi(close, 14));
});

test("Pine library 'Moving Average Convergence Divergence' = built-in MACD(12, 26, 9)", () => {
  const p = plots("Moving Average Convergence Divergence");
  const m = macd(close, 12, 26, 9, "ema", "ema");
  same("MACD", p.get("MACD"), m.macd);
  same("Signal line", p.get("Signal line"), m.signal);
  same("Histogram", p.get("Histogram"), m.histogram);
});

test("Pine library 'Bollinger Bands' = built-in BB(20, 2, SMA)", () => {
  const p = plots("Bollinger Bands");
  const b = bollinger(close, 20, 2);
  same("Basis", p.get("Basis"), b.middle);
  same("Upper", p.get("Upper"), b.upper);
  same("Lower", p.get("Lower"), b.lower);
});

test("Pine library 'Supertrend' (owner's v4 script) = built-in Supertrend(10, 3)", () => {
  const p = plots("Supertrend");
  const st = supertrend(high, low, close, 10, 3, true);
  same("Up Trend", p.get("Up Trend"), st.line.map((v, i) => (st.trend[i] === 1 ? v : NaN)));
  same("Down Trend", p.get("Down Trend"), st.line.map((v, i) => (st.trend[i] === -1 ? v : NaN)));
});

test("Pine ta.sar (the interpreter) = built-in Parabolic SAR (the chart study), every bar", () => {
  const src = '//@version=5\nindicator("sar")\nplot(ta.sar(0.02, 0.02, 0.2), "SAR")\n';
  const out = new PineInterpreter(src).run({ bars, startIdx: 0, endIdx: rows.length - 1, timezone: "Etc/UTC" } as never);
  same("SAR", out.plots.find((p) => p.title === "SAR")?.data, parabolicSar(high, low, 0.02, 0.02, 0.2, close));
});
