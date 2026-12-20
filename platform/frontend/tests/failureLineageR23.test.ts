/**
 * R23 D4 — the old AAPL 1d run whose error names 15m bars in December 2024,
 * outside its Jul 2025 → Dec 2026 window. The engine builds a stock's daily
 * regular-session bars from 15m bars and reads warm-up history before the
 * start, judging both for gaps, so the message is the run's own — it is said
 * why, not hidden or re-attributed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { failureLineage } from "../lib/backtestFigures";

const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const AAPL_ERROR = "Nasdaq AAPL 15m: there is no bar from 2024-12-23T15:30 UTC to 2024-12-24T14:30 UTC, and the market was open then "
  + "(regular U.S. trading hours on the exchange calendar). A gap of up to 1 bar is taken as a stretch with no trade; this one is longer. "
  + "The engine does not fill missing bars. Choose another timeframe or date range.";

test("a 1d stock run refused on a 15m gap before its start says both why", () => {
  const note = failureLineage({ timeframe: "1d", startTime: "2025-07-01T00:00:00.000Z", symbol: AAPL }, AAPL_ERROR);
  assert.equal(note, "This run's 1d bars are built from 15m bars, which are checked for gaps; the gap is in the warm-up history "
    + "read before your start date (2025-07-01) for the strategy's indicators.");
});

test("a gap in the run's own interval inside its window needs no note; other errors none", () => {
  assert.equal(failureLineage({ timeframe: "15m", startTime: "2024-12-01T00:00:00.000Z", symbol: AAPL }, AAPL_ERROR), null);
  assert.equal(failureLineage({ timeframe: "1d", startTime: "2025-07-01T00:00:00.000Z", symbol: AAPL }, "empty_series"), null);
  assert.equal(failureLineage({ timeframe: "1d", startTime: "2025-07-01T00:00:00.000Z", symbol: AAPL }, null), null);
});

test("review LOW: a crypto run never claims its bars are built from another interval", () => {
  const err = "Coinbase BTC-USD 1m: there is no bar from 2026-01-01T00:00 UTC to 2026-01-01T00:10 UTC, and the market was open then.";
  const note = failureLineage({ timeframe: "1h", startTime: "2026-02-01T00:00:00.000Z", symbol: "instrument:v1:COINBASE:spot:BTC:USD:USD:spot" }, err)!;
  assert.doesNotMatch(note, /built from/);
  assert.match(note, /^This run also reads 1m bars, which are checked for gaps; the gap is in the warm-up history/);
});
