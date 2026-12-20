/**
 * R22-04 (owner screenshot 07_TS_screener): the 24h value column read
 * "+214167312" — an unsigned traded value printed with a plus sign and every
 * digit — and every signed cell was a solid red/green block. Unsigned values
 * are compact and never signed; the precise value stays available; colour is
 * the direction of a signed value only, as text, never a fill.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  categoryClass, directionClass, fmtCompact, fmtRawValue, fmtSigned,
} from "../lib/scanner/format";
import { COLUMNS, rowQuote } from "../lib/scanner/columns";
import type { ScreenerRow } from "../lib/scanner/types";

test("compact unsigned values: K/M/B/T with two decimals, never a plus sign", () => {
  assert.equal(fmtCompact(214_167_312), "214.17M");
  assert.equal(fmtCompact(1_218_125), "1.22M");
  assert.equal(fmtCompact(33_613), "33.61K");
  assert.equal(fmtCompact(4_910_000_000_000), "4.91T");
  assert.equal(fmtCompact(841_100_000_000), "841.10B");
  assert.equal(fmtCompact(304), "304.00");
  assert.equal(fmtCompact(999_999.999), "1.00M", "rounding rolls up to the next unit");
  assert.equal(fmtCompact(999.999), "1.00K");
  assert.equal(fmtCompact(0), "0.00");
  assert.equal(fmtCompact(null), "—");
  assert.equal(fmtCompact(Number.NaN), "—");
  for (const value of [1, 999, 1_000, 214_167_312, 9e12]) assert.doesNotMatch(fmtCompact(value), /\+/);
});

test("the precise value behind a compact one is the whole number with grouping, unsigned", () => {
  assert.equal(fmtRawValue(214_167_312), "214,167,312");
  assert.equal(fmtRawValue(1_218_125.4), "1,218,125.4");
  assert.equal(fmtRawValue(null), "—");
  assert.doesNotMatch(fmtRawValue(5), /\+/);
});

test("signed values keep their sign; direction colour is a text class, by sign only", () => {
  assert.equal(fmtSigned(6.531), "+6.53");
  assert.equal(fmtSigned(-1.43), "-1.43");
  assert.equal(directionClass(2), "text-up");
  assert.equal(directionClass(-0.01), "text-down");
  assert.equal(directionClass(0), "");
  assert.equal(directionClass(null), "");
  assert.equal(categoryClass("bull"), "text-up");
  assert.equal(categoryClass("bear"), "text-down");
  // A state is not a direction: oversold, ranging, trending stay neutral.
  for (const state of ["oversold", "overbought", "ranging", "trending", "mixed", "none", "REVIEW"]) {
    assert.equal(categoryClass(state), "", state);
  }
});

test("24h value is an unsigned compact column in the row's quote currency", () => {
  const turnover = COLUMNS.find((column) => column.id === "turnover_24h")!;
  assert.equal(turnover.kind, "compact");
  assert.equal(turnover.colorMode, undefined, "a traded value has no direction");
  const shared = { symbol: "BTC/USD", market: { exchange: "coinbaseexchange", market_type: "spot", spot: true } } as ScreenerRow;
  const own = { symbol: "x", market: { exchange: "OANDA", market_type: "fx_pair", spot: false, quote: "JPY" } } as unknown as ScreenerRow;
  assert.equal(rowQuote(shared), "USD");
  assert.equal(rowQuote(own), "JPY");
  assert.equal(rowQuote({ symbol: "ODD", market: undefined } as unknown as ScreenerRow), null);
});
