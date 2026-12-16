/**
 * DATA-06 — the Screener on a venue that answers from here (Coinbase Spot).
 *
 * Binance refuses this location, so the Scanner reads the venue named by
 * SCREENER_EXCHANGE. The page must say which venue the rows came from, the
 * rows must be populated and filterable, and a row must open the chart of the
 * exact instrument it was computed from — never a Binance pair.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import ScannerPage from "@/app/screener/page";
import { resetSessionForTests } from "@/lib/session";
import { parseScannerChartTarget } from "@/lib/spotScene";
import type { ScreenerRow, Snapshot } from "@/lib/scanner/types";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

type Venue = { exchange: string; venue: string; label: string };
const BINANCE: Venue = { exchange: "binance", venue: "BINANCE", label: "Binance" };
const COINBASE: Venue = { exchange: "coinbaseexchange", venue: "COINBASE", label: "Coinbase" };
const KRAKEN: Venue = { exchange: "kraken", venue: "KRAKEN", label: "Kraken" };

function market(v: Venue, symbol: string | null) {
  return { exchange: v.exchange, venue: v.venue, label: v.label, history_limit_bars: null,
    market_type: "spot", contract_type: null, linear: false, spot: true,
    config_symbol: symbol, native_symbol: symbol };
}

function row(v: Venue, symbol: string, price: number): ScreenerRow {
  return {
    symbol, state: "ok", market: market(v, symbol), price, change_24h_pct: 1.5,
    indicators: {}, series: {}, errors: {}, score: null, empirical: null, strategy: null, mtf: {}, note: null,
  } as unknown as ScreenerRow;
}

function serve(v: Venue, rows: ScreenerRow[]): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: {
      id: "22222222-2222-4222-8222-222222222222", email: "owner@example.test", displayName: "Owner",
      avatarUrl: null, role: "admin", onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
    },
    providers: { google: false, signups: true },
  }));
  server.routes.set("GET /api/scanner", () => ({
    exchange: v.exchange, market: market(v, null),
    generated_at: Date.now(), last_refresh_at: Date.now(), last_refresh_error: null,
    timeframes: ["1h", "15m", "5m"], indicators: {},
    strategy: { enabled: true, name: "mtf", timeframes: { "1h": "1h", "15m": "15m", "5m": "5m" }, rules: {}, note: "" },
    scoring: { label: "", mode: "", disclaimer: "", weights: {}, ranging_multiplier: null },
    unverified_symbols: [], rows, compute_ms: 1,
  }) as unknown as Snapshot);
  server.routes.set("GET /api/scanner/presets", () => ({ presets: {} }));
}

const symbolRows = () => screen.queryAllByRole("row", { name: /, ok\. (Expand|Collapse) details$/ })
  .map((tr) => tr.getAttribute("aria-label")!.split(",")[0]);

test("Coinbase rows are populated, named as Coinbase, filter, and open the exact Coinbase instrument", async () => {
  serve(COINBASE, [row(COINBASE, "BTC/USD", 100_000), row(COINBASE, "ETH/USD", 3_000), row(COINBASE, "SOL/USD", 150)]);
  render(<ScannerPage />);
  await settle(8);

  assert.match(document.body.textContent ?? "", /Coinbase Spot/);
  assert.doesNotMatch(document.body.textContent ?? "", /Binance Spot/);
  assert.deepEqual(symbolRows(), ["BTC/USD", "ETH/USD", "SOL/USD"]);

  // A numeric filter keeps only the rows that satisfy it.
  fireEvent.click(screen.getByRole("button", { name: /^Filters/ }));
  await settle(2);
  fireEvent.change(screen.getByRole("textbox", { name: "price min" }), { target: { value: "1000" } });
  await settle(2);
  assert.deepEqual(symbolRows(), ["BTC/USD", "ETH/USD"]);

  // Clicking a row opens its detail; the chart link names the exact Coinbase instrument.
  fireEvent.click(screen.getByRole("row", { name: /^BTC\/USD, ok\. Expand details$/ }));
  await settle(2);
  const detail = screen.getByText("BTC/USD · Coinbase Spot").closest("section")!;
  const href = within(detail).getByRole("link", { name: "Open Chart" }).getAttribute("href")!;
  assert.equal(parseScannerChartTarget(href.slice(href.indexOf("?")))?.symbol,
    "instrument:v1:COINBASE:spot:BTC:USD:USD:spot");
  // Alert and Trade are Binance Spot review flows; a Coinbase row does not offer them.
  assert.equal(within(detail).queryAllByRole("link", { name: "Create Alert" }).length, 0);
  assert.equal(within(detail).queryAllByRole("link", { name: "Trade" }).length, 0);
});

test("a Kraken row says Kraken and offers no chart it cannot name exactly", async () => {
  serve(KRAKEN, [row(KRAKEN, "BTC/USD", 100_000)]);
  render(<ScannerPage />);
  await settle(8);
  assert.match(document.body.textContent ?? "", /Kraken Spot/);
  fireEvent.click(screen.getByRole("row", { name: /^BTC\/USD, ok\. Expand details$/ }));
  await settle(2);
  const detail = screen.getByText("BTC/USD · Kraken Spot").closest("section")!;
  assert.equal(within(detail).queryAllByRole("link", { name: "Open Chart" }).length, 0);
  const unavailable = within(detail).getByRole("button", { name: "Spot actions unavailable" });
  assert.match(unavailable.getAttribute("title") ?? "", /Kraken Spot/);
});

function serveShariah(): void {
  server.routes.set("GET /api/shariah/universe", () => ({
    policyVersion: "TS_SHARIAH_V1", prohibitedCategories: ["LENDING"], reviewPolicy: { reviewMaxAgeDays: 365 },
    counts: { total: 1, active: 1, eligible: 1, review: 0, excluded: 0, dueForReReview: 0 },
    assets: [{ baseAsset: "BTC", binanceAvailable: true, effectiveStatus: "ELIGIBLE" }],
  }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "enforce", policyVersion: "TS_SHARIAH_V1" }));
}

test("on Coinbase the Shariah-eligible toggle is disabled and says why, instead of emptying the list", async () => {
  serve(COINBASE, [row(COINBASE, "BTC/USD", 100_000), row(COINBASE, "ETH/USD", 3_000)]);
  serveShariah();
  render(<ScannerPage />);
  await settle(8);
  const toggle = screen.getByRole("button", { name: "Shariah-eligible only" });
  assert.equal(toggle.hasAttribute("disabled"), true);
  const reason = document.querySelector("[data-screener-shariah-venue]");
  assert.equal(reason?.textContent,
    "Shariah decisions exist for Binance Spot listings only; Coinbase Spot rows are unassessed (UNKNOWN).");
  assert.equal(toggle.getAttribute("aria-describedby"), reason?.id);
  fireEvent.click(toggle);
  await settle(2);
  assert.deepEqual(symbolRows(), ["BTC/USD", "ETH/USD"], "the rows stay");
});

test("on Binance the Shariah-eligible toggle still filters by the registry", async () => {
  serve(BINANCE, [row(BINANCE, "BTC/USDT", 100_000), row(BINANCE, "ETH/USDT", 3_000)]);
  serveShariah();
  render(<ScannerPage />);
  await settle(8);
  assert.equal(document.querySelector("[data-screener-shariah-venue]"), null);
  fireEvent.click(screen.getByRole("button", { name: "Shariah-eligible only" }));
  await settle(2);
  assert.deepEqual(symbolRows(), ["BTC/USDT"]);
});
