import test from "node:test";
import assert from "node:assert/strict";
import { formatVolume, opaqueOf, rgbaOf, volumeLegendTitle, volumeSma } from "../lib/volumeIndicator";

test("R24c: the Volume row is titled like the reference's", () => {
  assert.equal(volumeLegendTitle("BTCUSDT"), "Vol · BTC");
  assert.equal(volumeLegendTitle("instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot"), "Vol · SOL");
  assert.equal(volumeLegendTitle("instrument:v1:ALPACA:stock:AAPL:USD:USD:cash"), "Vol");
  assert.equal(volumeLegendTitle("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash"), "Tick vol");
});

test("R24c: compact volume, TradingView's form", () => {
  assert.equal(formatVolume(1640), "1.64K");
  assert.equal(formatVolume(40_060_000), "40.06M");
  assert.equal(formatVolume(146_200_000), "146.20M");
  assert.equal(formatVolume(2_100_000_000), "2.10B");
  assert.equal(formatVolume(512), "512");
  assert.equal(formatVolume(0.37), "0.37");
  assert.equal(formatVolume(null), "∅");
});

test("R24c: colour helpers and the MA", () => {
  assert.equal(rgbaOf("#26a69a80"), "rgba(38, 166, 154, 0.502)");
  assert.equal(rgbaOf("#ef5350"), "rgba(239, 83, 80, 1)");
  assert.equal(opaqueOf("#26a69a80"), "#26a69a");
  assert.deepEqual(volumeSma([1, 2, 3, 4], 2).map((v) => (Number.isNaN(v) ? null : v)), [null, 1.5, 2.5, 3.5]);
});
