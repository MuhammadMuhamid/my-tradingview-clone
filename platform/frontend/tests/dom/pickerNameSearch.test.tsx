/**
 * OWNER17 POLISH-01 — the chart's name search (UX-01) in the Screener, Alerts
 * and Shariah market pickers.
 *
 * Each picker used to take only a typed ticker, so "Apple" or "Solana" found
 * nothing there while the chart found AAPL and SOL. Each now opens the chart's
 * own dialog (`FindMarketButton`), and what it does with the choice is the
 * picker's own contract:
 *
 *   - Alerts takes the exact market (its canonical id; the field shows the ticker);
 *   - the Screener fills its add field with a pair on its own venue and says
 *     why anything else cannot be added — it never swaps in another venue's pair;
 *   - Shariah shows the exact listing in the chosen market's list, or says the
 *     listing is on another market.
 *
 * None of them registers a pair by choosing it (`registers={false}`).
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { ReactElement } from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { advance, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import { SymbolSearch } from "@/components/tv/SymbolSearch";
import { idFor } from "./harness/market";
import AlertsPage from "@/app/alerts/page";
import ScannerPage from "@/app/screener/page";
import ShariahPage from "@/app/shariah/page";
import { resetSessionForTests } from "@/lib/session";
import type { ShariahCatalogAsset } from "@/lib/shariah";
import type { Snapshot } from "@/lib/scanner/types";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

function admin(): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "00000000-0000-4000-8000-000000000001", email: "owner@example.test", displayName: "Owner",
      avatarUrl: null, role: "admin", onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, signups: true },
  }));
}

/** Opens the picker's name search, types `query`, and chooses the row matching `pick`. */
async function findByName(trigger: string, query: string, pick: RegExp): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: trigger }));
  await settle(2);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Symbol search"]');
  assert.ok(dialog, "the chart's search dialog did not open");
  fireEvent.change(dialog.querySelector<HTMLInputElement>("input")!, { target: { value: query } });
  await advance(220);
  await settle(4);
  const rows = [...dialog.querySelectorAll<HTMLElement>("[data-idx]")];
  const row = rows.find((r) => pick.test(r.textContent ?? ""));
  assert.ok(row, `no row for ${query} matched ${pick}: ${rows.map((r) => r.textContent).join(" | ")}`);
  fireEvent.click(row);
  await settle(4);
  assert.equal(document.querySelector('[role="dialog"][aria-label="Symbol search"]'), null, "the dialog stayed open");
}

const registered = () => server.calls.filter((c) => c.method === "POST" && c.path === "/api/symbols");

function alertsRoutes(): void {
  server.routes.set("GET /api/ma-alerts", () => []);
  server.routes.set("/api/ma-alerts/events", () => []);
  server.routes.set("/api/ma-alerts/options", () => ({
    maTypes: ["sma", "ema"], maLengths: [20, 50], modes: ["cross"], conditionKinds: ["price"],
    priceDirections: ["either"], noteMaxLength: 280, defaultFrequency: "once_per_bar_close",
    intrabarWarning: "", frequencies: [], evaluation: { enabled: true, reason: null },
  }));
}

test("POLISH-01 Alerts: \"Apple\" finds AAPL; the field shows the ticker and the alert is armed on the exact market", async () => {
  alertsRoutes();
  render(<AlertsPage />);
  await settle(8);

  await findByName("Find a market for a new alert by name", "Apple", /AAPL/);
  const field = screen.getByRole("textbox", { name: "Symbol for a new alert" }) as HTMLInputElement;
  assert.equal(field.value, "AAPL", "a ticker, never the canonical id");
  assert.match(document.querySelector("[data-alert-picked-venue]")?.textContent ?? "", /Nasdaq/i);

  fireEvent.click(screen.getByRole("button", { name: "Price alert" }));
  await settle(4);
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Alert price level"), { target: { value: "250" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  await settle(6);
  const writes = server.callsTo("/api/ma-alerts").filter((call) => call.method === "POST");
  assert.equal(writes.length, 1);
  assert.equal((writes[0]!.body as { symbol: string }).symbol, idFor("NASDAQ", "AAPL", "USD", "stock"));
  assert.equal(registered().length, 0, "choosing a market registered a pair");
});

function screenerRoutes(): void {
  admin();
  const market = { exchange: "binance", venue: "BINANCE", label: "Binance", history_limit_bars: null,
    market_type: "spot", contract_type: null, linear: false, spot: true, config_symbol: null, native_symbol: null };
  server.routes.set("GET /api/scanner", () => ({
    exchange: "binance", market, generated_at: Date.now(), last_refresh_at: Date.now(), last_refresh_error: null,
    timeframes: ["1h", "15m", "5m"], indicators: {},
    strategy: { enabled: true, name: "mtf", timeframes: { "1h": "1h", "15m": "15m", "5m": "5m" }, rules: {}, note: "" },
    scoring: { label: "", mode: "", disclaimer: "", weights: {}, ranging_multiplier: null },
    unverified_symbols: [], rows: [], compute_ms: 1,
  }) as unknown as Snapshot);
  server.routes.set("GET /api/scanner/presets", () => ({ presets: {} }));
}

test("POLISH-01 Screener: \"Solana\" fills SOL/USDT; a market off the Screener's venue is said, never swapped", async () => {
  screenerRoutes();
  render(<ScannerPage />);
  await settle(8);

  await findByName("Find a Spot pair to add by name", "Solana", /SOLUSDT/);
  assert.equal((document.getElementById("scanner-symbol") as HTMLInputElement).value, "SOL/USDT");
  assert.equal(server.calls.filter((c) => c.method === "POST" && c.path === "/api/scanner/symbols").length, 0,
    "finding a pair added it before Add was pressed");

  await findByName("Find a Spot pair to add by name", "Apple", /AAPL/);
  assert.equal(document.querySelector("[data-screener-pick-note]")?.textContent,
    "AAPL on Nasdaq is not a Binance Spot pair; the Screener scores Binance Spot pairs only.");
  assert.equal((document.getElementById("scanner-symbol") as HTMLInputElement).value, "SOL/USDT", "the field was replaced");
  assert.equal(registered().length, 0, "choosing a market registered a pair");
});

function shariahRoutes(): void {
  admin();
  const asset = (base: string): ShariahCatalogAsset => ({
    baseAsset: base, symbol: `${base}USDT`, listed: true, assetId: null, lifecycle: null, effectiveStatus: null,
    binanceAvailable: null, lastResearchedAt: null, decisionAgeDays: null, dueForReReview: false, tracked: false,
    openBatch: null,
  });
  const venues = [{ id: "binance-spot-usdt", label: "Binance — Spot, USDT pairs", supported: true, reason: null,
    instrumentClass: "crypto_spot", classLabel: "Crypto assets (spot)" }];
  server.routes.set("GET /api/shariah/universe", () => ({
    policyVersion: "TS_SHARIAH_V1", prohibitedCategories: [], reviewPolicy: { reviewMaxAgeDays: 365 },
    counts: { total: 0, active: 0, eligible: 0, review: 0, excluded: 0, dueForReReview: 0 }, assets: [],
  }));
  server.routes.set("GET /api/shariah/snapshots", () => ({ snapshots: [] }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "enforce", policyVersion: "TS_SHARIAH_V1" }));
  server.routes.set("GET /api/shariah/mode/history", () => ({ changes: [] }));
  server.routes.set("GET /api/shariah/catalog", () => ({
    policyVersion: "TS_SHARIAH_V1", venue: venues[0], venues, researchFields: { required: [], optional: [] },
    lastRefreshedAt: "2026-12-14T08:00:00.000Z", assets: ["ADA", "BTC", "SOL", "XRP"].map(asset),
  }));
  server.routes.set("GET /api/shariah/research-batches", () => ({ batches: [] }));
  server.routes.set("GET /api/shariah/research-decisions", () => ({ decisions: [] }));
}

test("POLISH-01 Shariah: \"Solana\" shows the exact SOL listing; a listing on another market is said, not substituted", async () => {
  shariahRoutes();
  render(<AppRoute path="/shariah"><ShariahPage /></AppRoute>);
  await settle(8);

  await findByName("Find an asset in this list by name", "Solana", /SOLUSDT/);
  assert.equal((screen.getByRole("textbox", { name: "Search ticker" }) as HTMLInputElement).value, "SOL");
  assert.equal(document.querySelector("[data-shariah-find-note]")?.textContent, "Showing SOL on Binance — Spot, USDT pairs.");
  const list = screen.getByRole("region", { name: "Available assets" });
  assert.ok(within(list).getByText("SOL"));
  assert.equal(within(list).queryByText("ADA"), null, "the list was not narrowed to the listing");

  // Coinbase BTC/USD is a different listing: said, and Binance's BTC is not chosen in its place.
  await findByName("Find an asset in this list by name", "Bitcoin", /Coinbase/);
  assert.match(document.querySelector("[data-shariah-find-note]")?.textContent ?? "",
    /^BTCUSD on Coinbase is not in the Binance — Spot, USDT pairs list\.$/);
  assert.equal(registered().length, 0, "choosing a market registered a pair");
});

/*
 * POLISH-01: "Solana" ranks SOL first, in the chart's dialog and in every
 * picker that opens it. The answer below lists HSDT ("Solana Company Class A
 * Common Stock") first, as the route used to: the dialog's own ranking must
 * put SOL — named Solana by Coinbase and Kraken alike — ahead of it.
 */
function solanaAnswer(): void {
  const result = (symbol: string, baseAsset: string, quoteAsset: string, venueId: string, instrumentType: string,
    name: string, series: "spot" | "cash") => ({ symbol, baseAsset, quoteAsset, venueId, instrumentType, name,
    canonicalId: `instrument:v1:${venueId}:${instrumentType}:${baseAsset}:${quoteAsset}:${quoteAsset}:${series}`,
    providerSymbol: symbol, settlementAsset: quoteAsset, series: { kind: series }, status: "active", tracked: true });
  server.routes.set("/api/market/v1/search", () => ({ total: 3, offset: 0, nextOffset: null, venues: [], quotes: ["USD"],
    errors: [], results: [
      result("HSDT", "HSDT", "USD", "NASDAQ", "stock", "Solana Company Class A Common Stock", "cash"),
      result("SOL-USD", "SOL", "USD", "COINBASE", "spot", "Solana", "spot"),
      result("SOL/USD", "SOL", "USD", "KRAKEN", "spot", "Solana", "spot"),
    ] }));
}

async function firstRow(query: string): Promise<string> {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Symbol search"]');
  assert.ok(dialog, "the chart's search dialog did not open");
  fireEvent.change(dialog.querySelector<HTMLInputElement>("input")!, { target: { value: query } });
  await advance(220);
  await settle(4);
  return dialog.querySelector<HTMLElement>("[data-idx]")?.querySelector("span.text-accent")?.textContent ?? "";
}

test("POLISH-01 \"Solana\" lists SOL first in the chart search and in the Alerts, Screener and Shariah pickers", async () => {
  solanaAnswer();
  const chart = render(<SymbolSearch open current="" onClose={() => {}} onSelect={() => {}} />);
  await settle(2);
  assert.match(await firstRow("Solana"), /^SOL/, "the chart's own search");
  chart.unmount();

  const pickers: Array<[string, () => void, () => ReactElement]> = [
    ["Find a market for a new alert by name", alertsRoutes, () => <AlertsPage />],
    ["Find a Spot pair to add by name", screenerRoutes, () => <ScannerPage />],
    ["Find an asset in this list by name", shariahRoutes, () => <AppRoute path="/shariah"><ShariahPage /></AppRoute>],
  ];
  for (const [trigger, routes, page] of pickers) {
    resetBrowser();
    resetSessionForTests();
    routes();
    solanaAnswer();
    const view = render(page());
    await settle(8);
    fireEvent.click(screen.getByRole("button", { name: trigger }));
    await settle(2);
    assert.match(await firstRow("Solana"), /^SOL/, trigger);
    view.unmount();
  }
});
