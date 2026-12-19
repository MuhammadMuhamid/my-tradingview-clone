/**
 * R20-02 (review L2): a closed session's stale row reads "closed" only while its
 * data is recent enough to have stopped at that close (≤ 4 days: a weekend
 * plus a holiday). Older data stays "stale"; a failed read stays "failed".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CLOSED_SESSION_MAX_MS, freshnessOf, isCurrent } from "../lib/scanner/freshness";
import type { RowFreshness, ScreenerRow } from "../lib/scanner/types";

const row = (asOf: number | null, open: boolean | undefined, failed: string[] = []): ScreenerRow => ({
  symbol: "k", state: "ok", price: 1, change_24h_pct: 0, indicators: {}, series: {}, errors: {},
  market: { exchange: "NASDAQ", market_type: "stock", contract_type: null, linear: false, spot: false,
    ...(open === undefined ? {} : { session: { open, reason: "weekend" } }) },
  freshness: { state: failed.length ? "failed" : "stale", as_of: asOf, stale_timeframes: ["5m"],
    failed_timeframes: failed, reason: "5m: no data after 20:00 UTC" } as RowFreshness,
} as unknown as ScreenerRow);

test("closed session, recent data: closed and ranked as current", () => {
  const f = freshnessOf(row(Date.now() - 40 * 3_600_000, false))!;
  assert.equal(f.state, "closed");
  assert.match(f.reason ?? "", /^Market closed \(weekend\)/);
  assert.equal(isCurrent(row(Date.now() - 40 * 3_600_000, false)), true);
});

test("closed session, data older than the longest closure: still stale", () => {
  assert.equal(freshnessOf(row(Date.now() - CLOSED_SESSION_MAX_MS - 60_000, false))!.state, "stale");
  assert.equal(freshnessOf(row(null, false))!.state, "stale");
});

test("an open session, an unknown session or a failed read is never called closed", () => {
  assert.equal(freshnessOf(row(Date.now() - 3_600_000, true))!.state, "stale");
  assert.equal(freshnessOf(row(Date.now() - 3_600_000, undefined))!.state, "stale");
  assert.equal(freshnessOf(row(Date.now() - 3_600_000, false, ["5m"]))!.state, "failed");
});
