import test from "node:test";
import assert from "node:assert/strict";
import {
  APPEARANCE_VERSION, CANDLE_DOWN, CANDLE_UP, DEFAULT_CHART_SETTINGS, NEUTRAL_LINE,
  normalizeChartSettings, resetAppearance, restoreAppearanceBackup,
  APPEARANCE_RESET_KEYS, isDefaultAppearance,
} from "../lib/chartSettings";
import {
  areaFill, baselineColors, CHART_BLACK_GRID, CHART_GRID, CHART_GRID_STYLE, chartGridLineStyle, withAlpha,
} from "../lib/chartTheme";
import { LineStyle } from "lightweight-charts";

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
    assert.equal(out.appearanceVersion, APPEARANCE_VERSION);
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

test("R25: Reset chart appearance returns every appearance key — colours, canvas, grid/crosshair patterns, candle parts, Volume colours — and nothing else", () => {
  const custom = normalizeChartSettings({
    upColor: "#00ff7f", downColor: "#ff00aa", gridVertStyle: "solid", gridHorzStyle: "dashed", crosshairStyle: "solid",
    crosshairWidth: 3, canvasTone: "graphite", backgroundColor: "#112233", candleWicks: false,
    volumeUpColor: "#11223380", lastValueLineStyle: "solid",
    // Not appearance: must survive.
    timeZone: "Asia/Tokyo", statusVolume: true, scalePlacement: "left", showTrading: false, renkoAtrPeriod: 21,
  });
  assert.equal(isDefaultAppearance(custom), false);
  const reset = resetAppearance(custom);
  for (const key of APPEARANCE_RESET_KEYS) {
    assert.deepEqual(reset[key], DEFAULT_CHART_SETTINGS[key], `${key} back to its default`);
  }
  assert.equal(isDefaultAppearance(reset), true);
  assert.deepEqual([reset.timeZone, reset.statusVolume, reset.scalePlacement, reset.showTrading, reset.renkoAtrPeriod],
    ["Asia/Tokyo", true, "left", false, 21], "status line, scales, trading and type parameters are not appearance");
  // Idempotent, and a normalized round trip keeps it the default.
  assert.deepEqual(resetAppearance(reset), reset);
  assert.equal(isDefaultAppearance(normalizeChartSettings(JSON.parse(JSON.stringify(reset)))), true);
});

test("R25 series adapters: Baseline and Area derive every colour from the chart's own pair / line", () => {
  const b = baselineColors("#00ff7f", "#ff00aa");
  assert.equal(b.topLineColor, "#00ff7f");
  assert.equal(b.bottomLineColor, "#ff00aa");
  assert.equal(b.topFillColor1, "rgba(0,255,127,0.28)");
  assert.equal(b.bottomFillColor2, "rgba(255,0,170,0.28)");
  const a = areaFill("#2962ff");
  assert.deepEqual(a, { topColor: "rgba(41,98,255,0.28)", bottomColor: "rgba(41,98,255,0.02)" });
  assert.equal(withAlpha("not-a-colour", 0.5), "not-a-colour");
});

test("R25 grid adapter: a dotted GRID is the sparse dot; solid and dashed are the library's own", () => {
  assert.equal(chartGridLineStyle("dotted"), LineStyle.SparseDotted);
  assert.equal(chartGridLineStyle("solid"), LineStyle.Solid);
  assert.equal(chartGridLineStyle("dashed"), LineStyle.Dashed);
  assert.equal(CHART_GRID_STYLE, chartGridLineStyle(DEFAULT_CHART_SETTINGS.gridVertStyle));
  assert.equal(CHART_BLACK_GRID, CHART_GRID, "one grid colour");
});

test("R25 v5: the warm last-value grey of v4 becomes the neutral one, silently; a chosen grey is kept", () => {
  const v4 = normalizeChartSettings({ appearanceVersion: 4, lastValueLineColor: "#8b8883", highLowColor: "#8b8883", upColor: "#089981" });
  assert.equal(v4.lastValueLineColor, NEUTRAL_LINE);
  assert.equal(v4.highLowColor, NEUTRAL_LINE);
  assert.equal(v4.appearanceBackup, undefined, "a previous release's own default is not offered back as a 'restore'");
  assert.equal(normalizeChartSettings({ appearanceVersion: 4, lastValueLineColor: "#777777" }).lastValueLineColor, "#777777");
  assert.equal(NEUTRAL_LINE, "#8c8c8c");
});

test("R25 theme-3 #4: an asset mark is keyed on the instrument, not the ticker text", async () => {
  const { assetMark } = await import("../lib/instrument");
  const crypto = assetMark("BTC", 18, "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot");
  assert.equal(crypto.kind, "sign");
  assert.equal(assetMark("BTC", 18).kind, "sign", "a bare crypto ticker still gets its sign");
  // An ETF that shares letters with a crypto asset never borrows its mark.
  const etf = assetMark("SOL", 18, "instrument:v1:NYSEARCA:etf:SOL:USD:USD:cash");
  assert.equal(etf.kind, "monogram");
  assert.notEqual(etf.background, assetMark("SOL", 18).background);
  // The "USD" ETF and USD in a forex pair are different instruments, so different marks.
  assert.notEqual(assetMark("USD", 18, "instrument:v1:NASDAQ:etf:USD:USD:USD:cash").background,
    assetMark("USD", 18, "instrument:v1:OANDA:fx_pair:USD:JPY:JPY:cash").background);
  assert.equal(assetMark("ETH", 18).initial, "ET");
  assert.equal(assetMark("ETH", 24).initial, "ETH");
});
