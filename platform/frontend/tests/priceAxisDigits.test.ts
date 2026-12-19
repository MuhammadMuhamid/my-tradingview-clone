/** R20: the chart axis's auto decimals when an instrument publishes no tick. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { autoAxisDigits } from "../lib/priceTick";

const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const BTC = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";

test("no published tick: FX at 1.07 gets 4 decimals (it read 1.07 on every axis row with a flat 2)", () => {
  assert.equal(autoAxisDigits(null, 1.0665, EURUSD), 4);
});
test("no published tick: an equity stays in cents, a large crypto price at 2, a small coin at 6", () => {
  assert.equal(autoAxisDigits(null, 48.12, AAPL), 2);
  assert.equal(autoAxisDigits(null, 47155.69, BTC), 2);
  assert.equal(autoAxisDigits(null, 0.0842, "instrument:v1:COINBASE:spot:DOGE:USD:USD:spot"), 6);
});
test("a published tick always decides; nothing loaded yet is 2", () => {
  assert.equal(autoAxisDigits(0.00001, 1.0665, EURUSD), 5);
  assert.equal(autoAxisDigits(0.01, 47155.69, BTC), 2);
  assert.equal(autoAxisDigits(null, null, EURUSD), 2);
});
