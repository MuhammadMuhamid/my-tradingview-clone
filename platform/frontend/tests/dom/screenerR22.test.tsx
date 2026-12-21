/**
 * R22-04 — improve the existing Screener (owner screenshot 07_TS_screener).
 *
 * What the owner saw: "+214167312" in an unsigned 24h-value column, solid
 * red/green cells across the table, a "+" before every ticker, Market and
 * Symbol headers that did not line up with their columns, and — on a cold
 * preview — an own list that sat on "Scoring…" for over two minutes.
 *
 * These assert the real interaction in the page: what a reader sees in the
 * cells, in what order the controls come, that an own list shows without the
 * shared table, and that a scan shows its real elapsed time, is cancelled when
 * the page leaves, is bounded, and says which provider could not be read.
 */
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { advance, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { idFor } from "./harness/market";
import ScannerPage from "@/app/screener/page";
import { MINE_LIMITS } from "@/lib/scanner/api";
import { resetSessionForTests } from "@/lib/session";
import type { ScreenerPreferences, ScreenerRow, Snapshot } from "@/lib/scanner/types";

const DEFAULT_TIMEOUT = MINE_LIMITS.timeoutMs;
beforeEach(() => { resetBrowser(); resetSessionForTests(); });
afterEach(() => { MINE_LIMITS.timeoutMs = DEFAULT_TIMEOUT; });
after(closeBrowser);

const COINBASE = { exchange: "coinbaseexchange", venue: "COINBASE", label: "Coinbase", history_limit_bars: null,
  market_type: "spot", contract_type: null, linear: false, spot: true, config_symbol: null, native_symbol: null };
const EURUSD = idFor("OANDA", "EUR", "USD", "fx_pair");
const AAPL = idFor("NASDAQ", "AAPL", "USD", "stock");
const SETTINGS = {
  indicators: {}, scoring: { label: "Confluence Score", mode: "confluence_score", disclaimer: "", weights: {}, ranging_multiplier: null },
  strategy: { enabled: true, name: "mtf", timeframes: { "1h": "1h", "15m": "15m", "5m": "5m" }, rules: {}, note: "" },
};

function sharedRow(symbol: string, change: number, turnover: number, bias: "bull" | "bear"): ScreenerRow {
  return { symbol, state: "ok", market: { ...COINBASE, config_symbol: symbol, native_symbol: symbol }, price: 46_385.3,
    change_24h_pct: change, turnover_24h: turnover, indicators: {}, series: {}, errors: {}, score: null, empirical: null,
    strategy: { bias, bullish_pct: 40, bearish_pct: 60, setup: null, bull: { timeframes: {} }, bear: { timeframes: {} } },
    mtf: {}, note: null } as unknown as ScreenerRow;
}

function ownRow(key: string, venue: string, label: string, marketType: string, ticker: string, quote: string,
  freshness?: ScreenerRow["freshness"]): ScreenerRow {
  return {
    symbol: key, state: "ok",
    market: { exchange: venue, venue, label, market_type: marketType, contract_type: null, linear: false, spot: false,
      history_limit_bars: null, instrument_id: key, symbol: ticker, native_symbol: ticker, quote },
    price: 1.0842, change_24h_pct: 0.4, turnover_24h: null, indicators: {}, series: {}, errors: {}, score: null,
    empirical: null, strategy: null, mtf: {}, note: null, ...(freshness ? { freshness } : {}),
  } as unknown as ScreenerRow;
}

function user(role: "admin" | "user"): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "44444444-4444-4444-8444-444444444444", email: "r22@example.test", displayName: "R22",
      avatarUrl: null, role, onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, signups: true },
  }));
}

function serve(prefs: ScreenerPreferences, rows: ScreenerRow[] = []): void {
  server.routes.set("GET /api/scanner", () => ({
    exchange: "coinbaseexchange", market: COINBASE, generated_at: Date.now(), last_refresh_at: Date.now(),
    last_refresh_error: null, timeframes: ["1h", "15m", "5m"], ...SETTINGS, unverified_symbols: [], rows, compute_ms: 1,
  }) as unknown as Snapshot);
  server.routes.set("GET /api/scanner/presets", () => ({ presets: {} }));
  server.routes.set("GET /api/scanner/preferences", () => prefs);
  server.routes.set("PUT /api/scanner/preferences", (body) => ({ ...prefs, ...(body as object) }));
  server.routes.set("GET /api/shariah/status", () => ({ mode: "off", policyVersion: "TS_SHARIAH_V1", statuses: [] }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "off", policyVersion: "TS_SHARIAH_V1" }));
}

function ownList(name = "FX"): void {
  server.watchlists.set("wl-1", { id: "wl-1", name, symbols: [EURUSD], position: 0,
    updatedAt: new Date().toISOString(), revision: "1" } as never);
}

const mineAnswer = (rows: ScreenerRow[], settings: unknown = SETTINGS) => ({
  universe: { kind: "watchlist", id: "wl-1", name: "FX", markets: rows.length, listed: rows.length },
  preferences: { watchlistId: "wl-1", columnSet: "overview" }, computedAt: Date.now(), timeframes: ["1h", "15m", "5m"],
  rows, skipped: [], ...(settings ? { settings } : {}),
});

const cellUnder = (row: HTMLElement, header: string): HTMLElement => {
  const headers = [...document.querySelectorAll("thead tr:last-child th")].map((th) => th.textContent?.replace(/[↑↓]/g, "").trim());
  return row.querySelectorAll("td")[headers.indexOf(header)] as HTMLElement;
};

test("24h value is compact and unsigned with the exact value accessible; colour is a signed value's direction only", async () => {
  user("user");
  serve({ watchlistId: null, columnSet: "overview" },
    [sharedRow("BTC/USD", -1.43, 214_167_312, "bear"), sharedRow("ENA/USD", 6.53, 2_393_853, "bull")]);
  render(<ScannerPage />);
  await settle(8);

  const btc = screen.getByRole("row", { name: /^BTC\/USD, ok/ });
  const value = cellUnder(btc, "24h value");
  assert.match(value.textContent ?? "", /^214\.17M/);
  assert.doesNotMatch(value.textContent ?? "", /\+/, "an unsigned traded value never carries a plus sign");
  assert.equal(value.querySelector(".sr-only")?.textContent, "214,167,312 USD", "the exact value reaches a screen reader");
  assert.match(value.getAttribute("title") ?? "", /Exact: 214,167,312 USD/);
  assert.equal(value.className.includes("text-up") || value.className.includes("text-down"), false);

  const change = cellUnder(btc, "24h %");
  assert.equal(change.textContent?.trim(), "-1.43");
  assert.match(change.className, /\btext-down\b/);
  assert.match(cellUnder(screen.getByRole("row", { name: /^ENA\/USD, ok/ }), "24h %").className, /\btext-up\b/);
  assert.match(cellUnder(btc, "Bias").className, /\btext-down\b/);
  // No cell is a coloured block any more.
  for (const td of document.querySelectorAll<HTMLElement>("tbody td")) assert.equal(td.style.backgroundColor, "", td.textContent ?? "");
  // The row's expander is a chevron, not a "+" beside the ticker.
  const symbol = cellUnder(btc, "Symbol");
  assert.equal(symbol.textContent?.trim(), "BTC/USD");
  assert.ok(symbol.querySelector("svg"));
});

test("numbers are right-aligned under right-aligned headers, text left; only the symbol column is sticky", async () => {
  user("user");
  serve({ watchlistId: null, columnSet: "overview" }, [sharedRow("BTC/USD", 1, 10, "bull")]);
  render(<ScannerPage />);
  await settle(8);
  const th = (name: string) => [...document.querySelectorAll<HTMLElement>("thead tr:last-child th")]
    .find((el) => el.textContent?.replace(/[↑↓]/g, "").trim() === name)!;
  for (const name of ["Price", "24h %", "24h value"]) assert.match(th(name).className, /\btext-right\b/, name);
  // R25 (pages review F2): one venue on every row — the Market column is dropped (the venue is the page's chip).
  assert.equal(th("Market"), undefined, "a single-venue list repeats no Market column");
  for (const name of ["Symbol", "Shariah", "Bias"]) assert.match(th(name).className, /\btext-left\b/, name);
  assert.deepEqual([...document.querySelectorAll("thead tr:last-child th.sticky-col")].map((el) => el.textContent?.trim()), ["Symbol"]);
  const btc = screen.getByRole("row", { name: /^BTC\/USD, ok/ });
  assert.match(cellUnder(btc, "Price").className, /\bnum\b/);
  assert.match(cellUnder(btc, "Bias").className, /\btext-left\b/);
  // Sorting is on every header, and the open row is the selected one.
  fireEvent.click(screen.getByRole("button", { name: "Sort by 24h value" }));
  await settle(2);
  assert.notEqual(th("24h value").getAttribute("aria-sort"), "none");
  fireEvent.click(btc);
  await settle(2);
  assert.equal(screen.getByRole("row", { name: /^BTC\/USD, ok/ }).getAttribute("aria-expanded"), "true");
});

test("controls come in the order they are used: list, market and search, then views, then filters and presets", async () => {
  user("admin");
  serve({ watchlistId: null, columnSet: "overview" }, [sharedRow("BTC/USD", 1, 10, "bull")]);
  render(<ScannerPage />);
  await settle(8);
  const universe = document.querySelector<HTMLElement>('[data-screener-toolbar="universe"]')!;
  const view = document.querySelector<HTMLElement>('[data-screener-toolbar="view"]')!;
  assert.ok(universe.compareDocumentPosition(view) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.ok(within(universe).getByRole("combobox", { name: "Screener market category" }));
  assert.ok(within(universe).getByRole("combobox", { name: "Screener list" }));
  assert.ok(universe.querySelector("#scanner-symbol"), "adding a market by symbol or name sits with the list");
  assert.ok(within(universe).getByRole("button", { name: "Find a Spot pair to add by name" }));
  assert.ok(within(view).getByRole("group", { name: "Screener view" }));
  const order = [...view.querySelectorAll("[aria-label='Screener view'], button, select")]
    .map((el) => el.getAttribute("aria-label") ?? el.textContent?.trim());
  assert.ok(order.indexOf("Screener view") < order.findIndex((label) => /^Filters/.test(label ?? "")));
  assert.ok(order.findIndex((label) => /^Filters/.test(label ?? "")) < order.indexOf("Screener preset"));
});

test("an own list shows its rows from its own scan while the shared table is still being built", async () => {
  user("user");
  ownList();
  serve({ watchlistId: "wl-1", columnSet: "overview" });
  server.routes.set("GET /api/scanner", () => new Response(JSON.stringify({ error: "The screening service did not answer in time." }),
    { status: 503, headers: { "content-type": "application/json" } }));
  server.routes.set("GET /api/scanner/mine", () => mineAnswer([ownRow(EURUSD, "OANDA", "OANDA OTC FX", "fx_pair", "EURUSD", "USD")]));
  render(<ScannerPage />);
  await settle(10);
  assert.ok(screen.getByRole("row", { name: /^EURUSD, ok/ }), "the rows did not wait for the shared table");
  assert.doesNotMatch(document.body.textContent ?? "", /The Screener did not answer/,
    "the shared table's failure is not said over a list that does not depend on it");
  assert.match(document.querySelector("[data-screener-scan-status]")?.textContent ?? "", /^1 market · scored/);
});

test("scoring shows its real elapsed time, cannot be doubled, and is cancelled when the page leaves", async () => {
  user("user");
  ownList();
  serve({ watchlistId: "wl-1", columnSet: "overview" });
  let answered = 0;
  server.routes.set("GET /api/scanner/mine", () => { answered++; return mineAnswer([]); });
  const release = server.hold("/api/scanner/mine");
  render(<ScannerPage />);
  await settle(8);
  assert.match(document.querySelector("[data-screener-scan-status]")?.textContent ?? "", /^Scoring 1 market… 0 s$/);
  await advance(1_100);
  assert.match(document.querySelector("[data-screener-scan-status]")?.textContent ?? "", /^Scoring 1 market… [12] s$/,
    "the seconds shown are the real time since the scan was asked for");
  const refresh = screen.getByRole("button", { name: "Scoring…" });
  assert.equal((refresh as HTMLButtonElement).disabled, true, "a second scan cannot be stacked on the first");
  assert.equal(server.callsTo("/api/scanner/mine").length, 1);
  cleanup();
  release();
  await settle(6);
  assert.equal(answered, 0, "leaving the page cancelled the scan request");
});

test("a scan that never answers is stopped at the limit and said so; Try again asks again", async () => {
  user("user");
  ownList();
  serve({ watchlistId: "wl-1", columnSet: "overview" });
  MINE_LIMITS.timeoutMs = 600;
  server.routes.set("GET /api/scanner/mine", () => mineAnswer([ownRow(EURUSD, "OANDA", "OANDA OTC FX", "fx_pair", "EURUSD", "USD")]));
  const release = server.hold("/api/scanner/mine");
  render(<ScannerPage />);
  await settle(8);
  await advance(800);
  const alert = screen.getAllByRole("alert").find((el) => /could not be scored/.test(el.textContent ?? ""))!;
  assert.match(alert.getAttribute("title") ?? "", /Scoring did not finish within 0\.6 s, so it was stopped/);
  assert.match(document.querySelector("[data-screener-scan-status]")?.textContent ?? "", /^Not scored$/);
  release();
  fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  await settle(8);
  assert.deepEqual(server.callsTo("/api/scanner/mine").map((call) => call.path), ["/api/scanner/mine", "/api/scanner/mine?refresh=1"]);
  assert.ok(screen.getByRole("row", { name: /^EURUSD, ok/ }));
});

test("a scan that could not read a provider says which, keeps what was read, and offers Try again", async () => {
  user("user");
  ownList();
  serve({ watchlistId: "wl-1", columnSet: "overview" });
  const failed = { state: "failed", as_of: null, stale_timeframes: [], failed_timeframes: ["1h", "15m", "5m"],
    reason: "OANDA OTC FX did not answer within 25 s. Try again." } as unknown as ScreenerRow["freshness"];
  server.routes.set("GET /api/scanner/mine", () => mineAnswer([
    ownRow(AAPL, "NASDAQ", "Nasdaq", "stock", "AAPL", "USD"),
    ownRow(EURUSD, "OANDA", "OANDA OTC FX", "fx_pair", "EURUSD", "USD", failed),
  ]));
  render(<ScannerPage />);
  await settle(10);
  const unread = document.querySelector<HTMLElement>("[data-screener-unread]")!;
  assert.match(unread.textContent ?? "", /Not all market data could be read in this scan: OANDA OTC FX \(1 market\)/);
  assert.doesNotMatch(unread.textContent ?? "", /Nasdaq/);
  assert.ok(screen.getByRole("row", { name: /^AAPL, ok/ }));
  assert.ok(screen.getByRole("row", { name: /^EURUSD, ok, failed/ }), "the unread row stays, marked");
  fireEvent.click(within(unread).getByRole("button", { name: "Try again" }));
  await settle(6);
  assert.equal(server.callsTo("/api/scanner/mine").at(-1)?.path, "/api/scanner/mine?refresh=1");
});

test("R22: opened while the shared table's first build is running, the page says so truthfully and recovers by itself", async () => {
  user("user");
  serve({ watchlistId: null, columnSet: "overview" }, [sharedRow("BTC/USDT", 1.5, 2_000_000, "bull")]);
  const table = server.routes.get("GET /api/scanner")!;
  let warmingAnswers = 2;
  server.routes.set("GET /api/scanner", (...args: unknown[]) => warmingAnswers-- > 0
    ? { warming: { since: 1_000, now: 13_000, retry_after_ms: 3_000 } }
    : (table as (...a: unknown[]) => unknown)(...args));
  render(<ScannerPage />);
  await settle(10);
  const wait = document.querySelector("[data-screener-wait]")?.textContent ?? "";
  assert.match(wait, /^Preparing the shared table after a restart \(12 s so far\)\. This page updates by itself\.$/);
  assert.equal(screen.queryAllByRole("alert").filter((el) => /unavailable/i.test(el.textContent ?? "")).length, 0,
    "warming is not an outage");
  assert.match(document.body.textContent ?? "", /Preparing after a restart…/, "the header status agrees");
  assert.doesNotMatch(document.body.textContent ?? "", /Loading cached snapshot/);
  await advance(3_100); await settle(10);   // second answer: still warming
  await advance(3_100); await settle(10);   // third: the table — no reload, no click
  assert.ok(screen.getByRole("row", { name: /^BTC/ }), "the table appeared by itself");
  assert.equal(document.querySelector("[data-screener-wait]"), null);
  assert.equal(server.callsTo("/api/scanner").filter((call) => call.path === "/api/scanner").length, 3, "asked again on the service's own hint, not in a storm");
});
