/**
 * OWNER17:SCR-01 — a stale or failed Screener row is marked with its reason,
 * keeps its last valid values, and is never ranked with current rows; the
 * header's failing-series count is the service's own series_summary (the
 * record Operations reads from /api/health).
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import ScannerPage from "@/app/screener/page";
import { resetSessionForTests } from "@/lib/session";
import type { RowFreshness, ScreenerRow, Snapshot } from "@/lib/scanner/types";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const MARKET = { exchange: "coinbaseexchange", venue: "COINBASE", label: "Coinbase", history_limit_bars: null,
  market_type: "spot", contract_type: null, linear: false, spot: true };
const NOW = Date.now();
const FAILURE = { kind: "rate_limited", reason: "rate-limited by the exchange", at: NOW, attempts: 3, retry_at: NOW + 60_000 };
const SLOT_REASON = "latest read failed — rate-limited by the exchange (attempt 3, 10:11 UTC)";

function slotSeries(tf: string, failed: boolean) {
  return { timeframe: tf, last_bar_ts: NOW - 7_200_000, last_close_ts: NOW - 3_600_000, bars: 300,
    stale: failed, failure: failed ? FAILURE : null, error: failed ? FAILURE.reason : null,
    reason: failed ? SLOT_REASON : null, data_through: NOW - 3_600_000 };
}

function side(name: "bull" | "bear", unknown: boolean) {
  const rules = [{ id: "ema_stack", label: "EMAs stacked", required: true, passed: unknown ? null : true, detail: null, note: null }];
  const tf = { rules, passed: unknown ? 0 : 1, total: 1, pct: unknown ? 0 : 100, all: !unknown, unknown: unknown ? 1 : 0 };
  return { side: name, timeframes: { "1h": tf, "15m": tf, "5m": tf }, passed: 0, total: 3, pct: 0, aligned: false };
}

function row(symbol: string, bull: number, freshness: RowFreshness, failed = false): ScreenerRow {
  return {
    symbol, state: "ok", market: { ...MARKET, config_symbol: symbol, native_symbol: symbol }, price: 100, change_24h_pct: 1,
    indicators: {}, series: { "1h": slotSeries("1h", failed) }, errors: {}, score: null, empirical: null,
    strategy: {
      bull: side("bull", failed), bear: side("bear", failed), bullish_pct: bull, bearish_pct: 0, bias: "none", setup: null,
      note: "", timeframes_used: { "1h": "1h", "15m": "15m", "5m": "5m" },
      series: { "1h": slotSeries("1h", failed), "15m": slotSeries("15m", failed), "5m": slotSeries("5m", failed) },
    },
    mtf: {}, note: null, freshness,
  } as unknown as ScreenerRow;
}

const CURRENT: RowFreshness = { state: "current", as_of: NOW - 60_000, stale_timeframes: [], failed_timeframes: [], reason: null };
const FAILED: RowFreshness = { state: "failed", as_of: NOW - 3_600_000, stale_timeframes: [], failed_timeframes: ["1h", "15m", "5m"],
  reason: `1h: ${SLOT_REASON}` };
const STALE: RowFreshness = { state: "stale", as_of: NOW - 3_600_000, stale_timeframes: ["5m"], failed_timeframes: [],
  reason: "5m: no data after 09:34 UTC" };

function serve(rows: ScreenerRow[]): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "22222222-2222-4222-8222-222222222222", email: "owner@example.test", displayName: "Owner",
      avatarUrl: null, role: "admin", onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, signups: true },
  }));
  server.routes.set("GET /api/scanner", () => ({
    exchange: "coinbaseexchange", market: MARKET,
    generated_at: NOW - 36 * 60_000, served_at: NOW, last_refresh_at: NOW - 20_000,
    last_refresh_error: "17 of 120 series failing on their latest read (rate-limited by the exchange ×17); their rows show last valid data, marked stale",
    series_summary: { total: 120, failing: 17, failing_by_reason: { "rate-limited by the exchange": 17 } },
    timeframes: ["1h", "15m", "5m"], indicators: {},
    strategy: { enabled: true, name: "mtf", timeframes: { "1h": "1h", "15m": "15m", "5m": "5m" }, rules: {}, note: "" },
    scoring: { label: "", mode: "", disclaimer: "", weights: {}, ranging_multiplier: null },
    unverified_symbols: [], rows, compute_ms: 1,
  }) as unknown as Snapshot);
  server.routes.set("GET /api/scanner/presets", () => ({ presets: {} }));
  // R20-02: these rows are ranked by the Strategy checklist's Bull % (an account's saved checklist view).
  server.routes.set("GET /api/scanner/preferences", () => ({ watchlistId: null, columnSet: "checklist" }));
}

const order = () => [...document.querySelectorAll("tr[data-row-freshness]")]
  .map((tr) => `${tr.getAttribute("aria-label")!.split(",")[0]}:${tr.getAttribute("data-row-freshness")}`);

test("stale and failed rows are marked with their reason and listed after every current row", async () => {
  // The failed row has the highest Bull % — the default sort would rank it first.
  serve([row("AAA/USD", 40, CURRENT), row("BAD/USD", 95, FAILED, true), row("OLD/USD", 80, STALE), row("CCC/USD", 60, CURRENT)]);
  render(<ScannerPage />);
  await settle(8);

  assert.deepEqual(order(), ["CCC/USD:current", "AAA/USD:current", "BAD/USD:failed", "OLD/USD:stale"]);
  const divider = document.querySelector("[data-screener-not-current]");
  assert.match(divider?.textContent ?? "", /Not current — 2 rows below show the last valid values and are not\s+ranked with current rows/);

  const marker = document.querySelector('[data-row-freshness-marker="failed"]')!;
  assert.equal(marker.textContent, "failed");
  // The reason reaches keyboard and screen readers, not only a mouse's title.
  assert.match(marker.getAttribute("data-help") ?? "", /^Latest read failed — last valid data as of .*1h: latest read failed — rate-limited by the exchange/);
  assert.equal(marker.getAttribute("aria-label"), marker.getAttribute("data-help"));
  assert.equal(marker.getAttribute("tabindex"), "0");
  assert.match(document.querySelector('[data-row-freshness-marker="stale"]')!.getAttribute("data-help") ?? "", /5m: no data after 09:34 UTC/);
  assert.equal(document.querySelectorAll('[data-row-freshness-marker]').length, 2, "current rows carry no marker");
  assert.match(screen.getByRole("row", { name: /^BAD\/USD, ok, failed: / }).getAttribute("aria-label") ?? "", /rate-limited by the exchange/);

  // Re-sorting ascending still never puts a not-current row among current ones.
  fireEvent.click(screen.getByRole("button", { name: /^Sort by Bull %/ }));
  await settle(2);
  const after = order();
  assert.deepEqual(after.slice(2).map((s) => s.split(":")[1]).sort(), ["failed", "stale"]);
  assert.deepEqual(after.slice(0, 2).map((s) => s.split(":")[1]), ["current", "current"]);
});

test("the header counts not-current rows and quotes the service's failing-series record", async () => {
  serve([row("AAA/USD", 40, CURRENT), row("BAD/USD", 95, FAILED, true)]);
  render(<ScannerPage />);
  await settle(8);
  assert.equal(document.querySelector("[data-screener-stale-rows]")?.textContent, "Stale rows 1");
  const failing = document.querySelector("[data-screener-failing-series]")!;
  assert.equal(failing.textContent, "Failing series 17 of 120");
  assert.equal(failing.getAttribute("data-help"), "rate-limited by the exchange ×17");
  assert.equal(failing.getAttribute("aria-label"), "Failing series 17 of 120: rate-limited by the exchange ×17");
  assert.equal(failing.getAttribute("tabindex"), "0");
  // "refreshed" is the live refresh time the service served, not the 36-minute-old build time.
  assert.match(document.body.textContent ?? "", /2 symbols · refreshed \d+s ago/);
});

test("a failed row's No-data conditions say which read failed and why", async () => {
  serve([row("BAD/USD", 95, FAILED, true)]);
  render(<ScannerPage />);
  await settle(8);
  fireEvent.click(screen.getByRole("row", { name: /^BAD\/USD, ok, failed: / }));
  await settle(2);
  const reasons = [...document.querySelectorAll("[data-strategy-slot-reason]")].map((el) => el.textContent);
  assert.deepEqual(reasons, [SLOT_REASON, SLOT_REASON, SLOT_REASON]);
  const noData = screen.getAllByText("No data")[0];
  assert.equal(noData.getAttribute("title"), `No data — ${SLOT_REASON}`);
});
