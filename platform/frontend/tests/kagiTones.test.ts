/**
 * R25 (P-18): Kagi's yang/yin tones follow the chart's up/down colours as the
 * user set them, instead of the fixed default pair.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mainSeriesDatum } from "../lib/chartType";
import { CHART_DOWN, CHART_UP } from "../lib/chartTheme";

const bar = (tone: "yang" | "yin") => ({
  openTime: 1_700_000_000_000, closeTime: 1_700_000_060_000,
  open: 10, high: 11, low: 9, close: 10.5, volume: 1, kagiTone: tone,
});

test("Kagi points take the configured up/down colours", () => {
  const tones = { kagiYang: "#00ff00", kagiYin: "#ff00ff" };
  assert.equal(mainSeriesDatum("kagi", bar("yang") as never, null, tones).color, "#00ff00");
  assert.equal(mainSeriesDatum("kagi", bar("yin") as never, null, tones).color, "#ff00ff");
});

test("without configured tones Kagi keeps the default up/down tokens", () => {
  assert.equal(mainSeriesDatum("kagi", bar("yang") as never).color, CHART_UP);
  assert.equal(mainSeriesDatum("kagi", bar("yin") as never).color, CHART_DOWN);
});
