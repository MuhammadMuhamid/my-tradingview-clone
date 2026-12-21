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
