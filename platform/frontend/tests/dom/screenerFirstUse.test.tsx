/**
 * UXFIX-01 — the Screener a first-time user meets.
 *
 * Measured on the preview (EVIDENCE/uxfix01/01-admin--scanner.png): from a
 * location the exchange refuses, all 36 rows repeated the same sentence and a
 * red "Remove symbol" — an invitation to delete a shared list for a fault that
 * is the exchange's. A Standard account was also offered Add, Remove, Refresh,
 * timeframe and preset controls the server refuses it.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import ScannerPage from "@/app/screener/page";
import { loadSession, resetSessionForTests } from "@/lib/session";
import type { ScreenerRow, Snapshot } from "@/lib/scanner/types";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const GEO = "exchange unreachable: binance GET https://api.binance.com/api/v3/exchangeInfo 451 "
  + "Service unavailable from a restricted location";

function unresolved(symbol: string, note: string): ScreenerRow {
  return {
    symbol, state: "unresolved", market: {
      exchange: "binance", market_type: "spot", contract_type: null,
      linear: false, spot: true, config_symbol: symbol, native_symbol: null,
    }, price: null, change_24h_pct: null, indicators: {}, series: {}, errors: {},
    score: null, empirical: null, strategy: null, mtf: {}, note,
  } as unknown as ScreenerRow;
}

function snapshot(rows: ScreenerRow[]): Snapshot {
  return {
    exchange: "binance",
    market: { exchange: "binance", market_type: "spot", contract_type: null, linear: false, spot: true,
      config_symbol: null, native_symbol: null },
    generated_at: Date.now(), last_refresh_at: Date.now(), last_refresh_error: GEO,
    timeframes: ["1h", "15m", "5m"], indicators: {} as Snapshot["indicators"],
    strategy: { enabled: true, name: "mtf", timeframes: { "1h": "1h", "15m": "15m", "5m": "5m" }, rules: {}, note: "" },
    scoring: { label: "", mode: "", disclaimer: "", weights: {}, ranging_multiplier: null },
    unverified_symbols: [], rows, compute_ms: 1,
  } as unknown as Snapshot;
}

function as(role: "admin" | "user", rows: ScreenerRow[]): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: {
      id: "22222222-2222-4222-8222-222222222222", email: "owner@example.test", displayName: "Owner",
      avatarUrl: null, role, onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
    },
    providers: { google: false, signups: true },
  }));
  server.routes.set("GET /api/scanner", () => snapshot(rows));
  server.routes.set("GET /api/scanner/presets", () => ({ presets: {} }));
}

test("an exchange-wide refusal is said once, and no row offers to delete the shared list for it", async () => {
  as("admin", ["BTC/USDT", "ETH/USDT", "SOL/USDT"].map((s) => unresolved(s, GEO)));
  render(<ScannerPage />);
  await settle(8);
  const notice = document.querySelector("[data-screener-exchange-wide]");
  assert.ok(notice, "the one exchange-wide notice is missing");
  assert.match(notice!.textContent ?? "", /No row can be scored right now/);
  assert.match(notice!.textContent ?? "", /refuses requests from this location/);
  assert.ok(notice!.querySelector('a[href="/chart"]'), "the notice does not point at the Chart");
  const body = document.body.textContent ?? "";
  assert.equal((body.match(/refuses requests from this location/g) ?? []).length, 1,
    "the sentence is still repeated per row");
  assert.equal(screen.queryAllByRole("button", { name: "Remove symbol" }).length, 0);
  // The raw provider string is never the page copy.
  assert.equal(body.includes("api.binance.com"), false);
  // The administrator keeps the shared controls.
  assert.ok(screen.getByRole("button", { name: "Refresh" }));
  assert.ok(screen.getByRole("textbox", { name: "Add Spot symbol" }));
});

test("a symbol the exchange does not list still offers Remove symbol to the administrator", async () => {
  as("admin", [unresolved("BTC/USDT", GEO), unresolved("NOPE/USDT", "404 unknown symbol")]);
  render(<ScannerPage />);
  await settle(8);
  assert.equal(document.querySelector("[data-screener-exchange-wide]"), null,
    "one row is the symbol's own fault, so this is not exchange-wide");
  assert.equal(screen.getAllByRole("button", { name: "Remove symbol" }).length, 1);
});

test("different exchange failures keep their individual reasons", async () => {
  as("admin", [unresolved("BTC/USDT", GEO), unresolved("ETH/USDT", "network timeout")]);
  render(<ScannerPage />);
  await settle(8);
  assert.equal(document.querySelector("[data-screener-exchange-wide]"), null);
  assert.match(document.body.textContent ?? "", /refuses requests from this location/);
  assert.match(document.body.textContent ?? "", /could not be reached/);
});

// OWNER17:LANE-D: the screener's symbol list/settings are installation-wide (§3), so they stay the operator
// capability's controls; every other account reads them as view-only.
test("an account without the operator capability sees the shared list as view-only instead of controls the server refuses", async () => {
  as("user", [unresolved("NOPE/USDT", "404 unknown symbol")]);
  render(<ScannerPage />);
  await settle(8);
  for (const name of ["Refresh", "Add", "Save", "Load", "Delete", "Remove symbol"]) {
    assert.equal(screen.queryAllByRole("button", { name }).length, 0, `${name} is offered to a Standard account`);
  }
  assert.equal(screen.queryByRole("textbox", { name: "Add Spot symbol" }), null);
  assert.equal(screen.queryByRole("combobox", { name: "Screener preset" }), null);
  assert.match(document.body.textContent ?? "", /Shared list · view only/);
  assert.match(document.body.textContent ?? "", /Checklist timeframes 1h · 15m · 5m/);
  // Their own view controls stay: the view chooser (R20-02), and the checklist grid's More columns.
  fireEvent.click(within(screen.getByRole("group", { name: "Screener view" })).getByRole("button", { name: "Strategy checklist" }));
  await settle(4);
  assert.ok(screen.getByRole("button", { name: "More columns" }));
  assert.ok(screen.getByRole("button", { name: /^Filters/ }));
});

test("an expanded row offers Trade only to the account the chart opens a ticket for", async () => {
  const { RowDetail } = await import("@/components/scanner/RowDetail");
  const resolved = { ...unresolved("BTC/USDT", ""), state: "ok", price: 100,
    market: { exchange: "binance", market_type: "spot", contract_type: null, linear: false, spot: true,
      config_symbol: "BTC/USDT", native_symbol: "BTC/USDT" }, note: null } as unknown as ScreenerRow;
  for (const role of ["user", "admin"] as const) {
    resetSessionForTests();
    as(role, []);
    await loadSession();
    const view = render(<table><tbody><RowDetail row={resolved} span={3} /></tbody></table>);
    await settle(8);
    assert.ok(screen.getByRole("link", { name: "Create Alert" }));
    // OWNER17 ACCT-C: the chart opens the ticket for every signed-in account (its own exchange accounts).
    assert.equal(screen.queryAllByRole("link", { name: "Trade" }).length, 1, role);
    view.unmount();
  }
});

test("Run calibration (installation-wide) is offered only to the operator capability; Load stored stays for everyone", async () => {
  const { CalibrationPanel } = await import("@/components/scanner/CalibrationPanel");
  for (const role of ["user", "admin"] as const) {
    resetSessionForTests();
    as(role, []);
    await loadSession();
    const view = render(<CalibrationPanel symbol="BTC/USDT" empirical={null} />);
    await settle(4);
    assert.ok(screen.getByRole("button", { name: "Load stored" }));
    assert.equal(screen.queryAllByRole("button", { name: "Run calibration" }).length, role === "admin" ? 1 : 0, role);
    view.unmount();
  }
});
