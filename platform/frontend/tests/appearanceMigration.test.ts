import test from "node:test";
import assert from "node:assert/strict";
import {
  APPEARANCE_VERSION, CANDLE_DOWN, CANDLE_UP, DEFAULT_CHART_SETTINGS, NEUTRAL_LINE,
  normalizeChartSettings, resetAppearance, restoreAppearanceBackup,
} from "../lib/chartSettings";

test("R24: exact old default colours migrate once, with a backup", () => {
  const out = normalizeChartSettings({
    upColor: "#2EBD85", downColor: "#f6465d", wickUpColor: "#15967e", borderDownColor: "#e8414e",
    lastValueLineColor: "#758696", bidColor: "#26a69a",
  });
  assert.equal(out.appearanceVersion, APPEARANCE_VERSION);
  assert.equal(out.upColor, CANDLE_UP);
  assert.equal(out.downColor, CANDLE_DOWN);
  assert.equal(out.wickUpColor, CANDLE_UP);
  assert.equal(out.borderDownColor, CANDLE_DOWN);
  assert.equal(out.bidColor, CANDLE_UP);
  assert.equal(out.lastValueLineColor, NEUTRAL_LINE);
  assert.deepEqual(out.appearanceBackup, {
    upColor: "#2EBD85", downColor: "#f6465d", wickUpColor: "#15967e", borderDownColor: "#e8414e",
    lastValueLineColor: "#758696", bidColor: "#26a69a",
  });
  // Idempotent: a second read changes nothing and keeps the backup.
  assert.deepEqual(normalizeChartSettings(JSON.parse(JSON.stringify(out))), out);
});

test("R24: a colour the user chose is never migrated", () => {
  const out = normalizeChartSettings({ upColor: "#123456", downColor: "#abcdef", backgroundColor: "#202020" });
  assert.equal(out.upColor, "#123456");
  assert.equal(out.downColor, "#abcdef");
  assert.equal(out.backgroundColor, "#202020");
  assert.equal(out.appearanceBackup, undefined);
});

test("R24: after migration, picking an old default value again is kept", () => {
  const out = normalizeChartSettings({ appearanceVersion: APPEARANCE_VERSION, upColor: "#2ebd85" });
  assert.equal(out.upColor, "#2ebd85");
});

test("R24: reset colours touches colours only; restore puts the backup back", () => {
  const migrated = normalizeChartSettings({ upColor: "#2ebd85", backgroundColor: "#202020", timeZone: "Europe/London" });
  const reset = resetAppearance(migrated);
  assert.equal(reset.backgroundColor, DEFAULT_CHART_SETTINGS.backgroundColor);
  assert.equal(reset.timeZone, migrated.timeZone);
  assert.equal(reset.appearanceBackup, undefined);
  const restored = restoreAppearanceBackup(migrated);
  assert.equal(restored.upColor, "#2ebd85");
  assert.equal(restored.appearanceBackup, undefined);
  assert.equal(normalizeChartSettings(restored).upColor, "#2ebd85");
});

test("R24 round 2: TradingView's pair is the default; the interim pair migrates and the ORIGINAL backup survives", () => {
  assert.equal(CANDLE_UP, "#089981");
  assert.equal(CANDLE_DOWN, "#f23645");
  const v2 = { appearanceVersion: 2, upColor: "#1aa385", downColor: "#eb4452", appearanceBackup: { upColor: "#15967e" } };
  const out = normalizeChartSettings(v2);
  assert.equal(out.upColor, "#089981");
  assert.equal(out.downColor, "#f23645");
  assert.equal(out.appearanceBackup?.upColor, "#15967e", "the user's original value is what Restore brings back");
  assert.equal(out.appearanceBackup?.downColor, "#eb4452");
  // TradingView's own values are never treated as stale defaults.
  assert.equal(normalizeChartSettings({ upColor: "#089981", downColor: "#f23645" }).appearanceBackup, undefined);
});

/*
 * R24c (owner round 3: "the red candle is still different"): a faithful clone
 * of the chart-settings blob EVERY generation of this product wrote — the six
 * candle keys and the bid/ask pair, at the version (or none) that build
 * stamped — lands on TradingView's #089981 / #f23645; a colour any user
 * actually picked (here TradingView palette reds and a custom wick) is kept.
 */
const GENERATIONS: { name: string; version?: number; up: string; down: string }[] = [
  { name: "lightweight-charts built-in", up: "#26a69a", down: "#ef5350" },
  { name: "2026-09 … 2026-12-19 first stored defaults", up: "#2ebd85", down: "#f6465d" },
  { name: "R22-03 b2ec5b57", up: "#22ab94", down: "#f23645" },
  { name: "R23 2059b36d", up: "#15967e", down: "#e8414e" },
  { name: "R24 A 1ac25d9b interim (v2)", version: 2, up: "#1aa385", down: "#eb4452" },
  { name: "R24 round 2 555c2171 (v3)", version: 3, up: "#089981", down: "#f23645" },
];
for (const g of GENERATIONS) {
  test(`R24c: the ${g.name} blob migrates to TradingView's candle pair`, () => {
    const blob: Record<string, unknown> = {
      ...(g.version !== undefined ? { appearanceVersion: g.version } : {}),
      upColor: g.up, downColor: g.down, borderUpColor: g.up, borderDownColor: g.down,
      wickUpColor: g.up, wickDownColor: g.down, bidColor: g.up, askColor: g.down,
    };
    const out = normalizeChartSettings(JSON.parse(JSON.stringify(blob)));
    for (const key of ["upColor", "borderUpColor", "wickUpColor", "bidColor"] as const) assert.equal(out[key], "#089981", `${g.name} ${key}`);
    for (const key of ["downColor", "borderDownColor", "wickDownColor", "askColor"] as const) assert.equal(out[key], "#f23645", `${g.name} ${key}`);
    assert.equal(out.appearanceVersion, 4);
    assert.equal(out.volume, false, "volume was never chosen in this blob");
    // A second read is stable.
    assert.deepEqual(normalizeChartSettings(JSON.parse(JSON.stringify(out))), out);
  });
}

test("R24c: custom colours survive the v4 pass — palette reds, a custom wick, a pre-v4 version stamp", () => {
  const out = normalizeChartSettings({
    appearanceVersion: 3, upColor: "#4caf50", downColor: "#f7525f", wickDownColor: "#ff00aa", borderDownColor: "#d42f3c",
  });
  assert.equal(out.upColor, "#4caf50");
  assert.equal(out.downColor, "#f7525f");
  assert.equal(out.wickDownColor, "#ff00aa");
  assert.equal(out.borderDownColor, "#d42f3c");
  assert.equal(out.appearanceBackup, undefined);
});

test("R24c: the Volume indicator's defaults are TradingView's", () => {
  assert.equal(DEFAULT_CHART_SETTINGS.volumeUpColor, "#26a69a80");
  assert.equal(DEFAULT_CHART_SETTINGS.volumeDownColor, "#ef535080");
  assert.equal(DEFAULT_CHART_SETTINGS.volumeMa, false);
  assert.equal(DEFAULT_CHART_SETTINGS.volumeMaLength, 20);
  // A stored opacity choice round-trips; junk falls back.
  assert.equal(normalizeChartSettings({ volumeUpColor: "#26A69AFF" }).volumeUpColor, "#26a69aff");
  assert.equal(normalizeChartSettings({ volumeUpColor: "teal" }).volumeUpColor, "#26a69a80");
});
