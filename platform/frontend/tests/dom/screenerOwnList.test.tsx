/**
 * R20-02 (owner V5 mission) — the Screener over an account's OWN list, and its views.
 *
 * Owner evidence (archive 16:35:07): one wide, fully coloured expert grid over
 * one shared list of 30 Coinbase pairs; an ordinary account could not choose
 * its markets. The mission: a compact Overview by default, Performance and
 * Technicals over the same rows, the Strategy checklist one action away, and
 * an account's own list (any reachable venue, stocks, ETFs, FX, metals) chosen
 * and kept per account — never a second scanner and never the shared list's
 * operator controls.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { advance, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { idFor } from "./harness/market";
import ScannerPage from "@/app/screener/page";
import { resetSessionForTests } from "@/lib/session";
import { parseScannerChartTarget } from "@/lib/spotScene";
import type { ScreenerPreferences, ScreenerRow, Snapshot } from "@/lib/scanner/types";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const COINBASE = { exchange: "coinbaseexchange", venue: "COINBASE", label: "Coinbase", history_limit_bars: null,
  market_type: "spot", contract_type: null, linear: false, spot: true, config_symbol: null, native_symbol: null };

const AAPL = idFor("NASDAQ", "AAPL", "USD", "stock");
const EURUSD = idFor("OANDA", "EUR", "USD", "fx_pair");
const SOL = idFor("BINANCE", "SOL", "USDT");
const SPX = idFor("SP", "SPX", "USD", "index");


function sharedRow(symbol: string, price: number): ScreenerRow {
  return { symbol, state: "ok", market: { ...COINBASE, config_symbol: symbol, native_symbol: symbol }, price,
    change_24h_pct: 1.5, indicators: {}, series: {}, errors: {}, score: null, empirical: null, strategy: null,
    mtf: {}, note: null } as unknown as ScreenerRow;
}

/** An own-list row as the screener service's /api/screener/rows returns it, with the Platform's session added. */
function ownRow(key: string, venue: string, label: string, marketType: string, ticker: string, price: number,
  extra: { session?: { open: boolean; reason?: string }; freshness?: ScreenerRow["freshness"]; volume?: boolean } = {}): ScreenerRow {
  return {
    symbol: key, state: "ok",
    market: { exchange: venue, venue, label, market_type: marketType, contract_type: null, linear: false,
      spot: marketType === "spot", history_limit_bars: null, instrument_id: key, symbol: ticker, native_symbol: ticker,
      volume: extra.volume ?? true, ...(extra.session ? { session: extra.session } : {}) },
    price, change_24h_pct: 0.4, change_7d_pct: 2.5, change_30d_pct: -3.1, turnover_24h: extra.volume === false ? null : 1e9,
    indicators: {}, series: {}, errors: {}, score: null, empirical: null, strategy: null, mtf: {}, note: null,
    ...(extra.freshness ? { freshness: extra.freshness } : {}),
  } as unknown as ScreenerRow;
}

function user(role: "admin" | "user"): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: "33333333-3333-4333-8333-333333333333", email: "friend@example.test", displayName: "Friend",
      avatarUrl: null, role, onboarded: true, hasPassword: true, passwordManagedByServer: false,
      googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z" },
    providers: { google: false, signups: true },
  }));
}

/** The shared starter table, the account's stored preferences (PUT merges, as the server does) and no Shariah answers. */
function serve(initial: ScreenerPreferences, rows: ScreenerRow[] = [sharedRow("BTC/USD", 100_000)]): { prefs: ScreenerPreferences; puts: unknown[] } {
  const state = { prefs: { ...initial }, puts: [] as unknown[] };
  server.routes.set("GET /api/scanner", () => ({
    exchange: "coinbaseexchange", market: COINBASE, generated_at: Date.now(), last_refresh_at: Date.now(),
    last_refresh_error: null, timeframes: ["1h", "15m", "5m"], indicators: {},
    strategy: { enabled: true, name: "mtf", timeframes: { "1h": "1h", "15m": "15m", "5m": "5m" }, rules: {}, note: "" },
    scoring: { label: "", mode: "", disclaimer: "", weights: {}, ranging_multiplier: null },
    unverified_symbols: [], rows, compute_ms: 1,
  }) as unknown as Snapshot);
  server.routes.set("GET /api/scanner/presets", () => ({ presets: {} }));
  server.routes.set("GET /api/scanner/preferences", () => state.prefs);
  server.routes.set("PUT /api/scanner/preferences", (body) => {
    state.puts.push(body);
    state.prefs = { ...state.prefs, ...(body as Partial<ScreenerPreferences>) };
    return state.prefs;
  });
  server.routes.set("GET /api/shariah/status", () => ({ mode: "off", policyVersion: "TS_SHARIAH_V1", statuses: [] }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "off", policyVersion: "TS_SHARIAH_V1" }));
  return state;
}

const headers = () => screen.getAllByRole("button", { name: /^Sort by / })
  .map((b) => b.getAttribute("aria-label")!.replace(/^Sort by /, "").replace(/, currently.*$/, ""));
const rowNames = () => screen.queryAllByRole("row", { name: /\. (Expand|Collapse) details$/ })
  .map((tr) => tr.getAttribute("aria-label")!.split(",")[0]);
const view = (name: string) => within(screen.getByRole("group", { name: "Screener view" })).getByRole("button", { name });

test("no saved choice: Overview over the starter list; a chosen view is saved and the checklist grid is one click away", async () => {
  user("user");
  const stored = serve({ watchlistId: null, columnSet: "overview" });
  render(<ScannerPage />);
  await settle(8);

  assert.equal(view("Overview").getAttribute("aria-pressed"), "true");
  // R25 (pages review F2): a single-venue list has no Market column — the venue is stated once, in the page header's chip.
  assert.deepEqual(headers(), ["Symbol", "Price", "24h %", "24h value", "Shariah", "Bias"]);
  assert.equal(screen.queryByRole("button", { name: "More columns" }) === null, true, "More columns belongs to the checklist grid");
  assert.deepEqual(rowNames(), ["BTC/USD"]);
  assert.match(document.body.textContent ?? "", /Shared list · view only/);

  fireEvent.click(view("Performance"));
  await settle(4);
  assert.deepEqual(stored.puts, [{ columnSet: "performance" }]);
  assert.deepEqual(headers(), ["Symbol", "Price", "24h %", "7d %", "30d %", "24h value", "Shariah"]);

  fireEvent.click(view("Strategy checklist"));
  await settle(4);
  assert.equal(view("Strategy checklist").getAttribute("aria-pressed"), "true");
  assert.equal(view("Overview").getAttribute("aria-pressed"), "false");
  assert.ok(screen.getByRole("button", { name: "More columns" }));
  assert.ok(headers().length > 10, "the full expert grid");
  assert.deepEqual(stored.puts.at(-1), { columnSet: "checklist" });
});

test("a saved Strategy checklist opens as the checklist, never Overview first", async () => {
  user("user");
  serve({ watchlistId: null, columnSet: "checklist" });
  render(<ScannerPage />);
  await settle(8);
  assert.equal(view("Strategy checklist").getAttribute("aria-pressed"), "true");
  assert.ok(screen.getByRole("button", { name: "More columns" }));
});

test("own list: exact markets by ticker on any venue, closed session said as closed, unscorable entries named, no shared controls", async () => {
  user("admin");
  server.watchlists.set("wl-1", { id: "wl-1", name: "US and FX", symbols: [AAPL, EURUSD, SPX], position: 0,
    updatedAt: new Date().toISOString(), revision: "4" } as never);
  serve({ watchlistId: "wl-1", columnSet: "overview" });
  const asOf = Date.now() - 40 * 3_600_000;
  const staleFreshness = { state: "stale", as_of: asOf, stale_timeframes: ["5m", "15m", "1h"], failed_timeframes: [],
    reason: "5m: no data after 20:00 UTC" } as ScreenerRow["freshness"];
  let mineCalls: string[] = [];
  server.routes.set("GET /api/scanner/mine", (_body, url) => {
    mineCalls.push(url.search);
    return {
      universe: { kind: "watchlist", id: "wl-1", name: "US and FX", markets: 2, listed: 3 },
      preferences: { watchlistId: "wl-1", columnSet: "overview" }, computedAt: Date.now(), timeframes: ["1h", "15m", "5m"],
      rows: [
        ownRow(AAPL, "NASDAQ", "Nasdaq", "stock", "AAPL", 228.4,
          { session: { open: false, reason: "weekend" }, freshness: staleFreshness }),
        ownRow(EURUSD, "OANDA", "OANDA", "fx_pair", "EURUSD", 1.0842, { volume: false, session: { open: true } }),
      ],
      skipped: [{ symbol: SPX, reason: "Index charts are not scored by the Screener." }],
    };
  });
  render(<ScannerPage />);
  await settle(10);

  assert.equal((screen.getByRole("combobox", { name: "Screener list" }) as HTMLSelectElement).value, "wl-1");
  assert.deepEqual(rowNames(), ["AAPL", "EURUSD"]);
  const text = document.body.textContent ?? "";
  assert.doesNotMatch(text, /instrument:v1:/, "a canonical id is never shown");
  assert.match(text, /Nasdaq · STOCK/);
  // The owner's shared-list controls are the starter list's, not an own list's.
  assert.equal(document.getElementById("scanner-symbol") === null, true);
  assert.equal(screen.queryByRole("combobox", { name: "Screener preset" }) === null, true);
  assert.doesNotMatch(text, /Shared list · view only/);
  // A closed session is "closed" with its reason — not stale, not counted as stale.
  const marker = document.querySelector("[data-row-freshness-marker]")!;
  assert.equal(marker.getAttribute("data-row-freshness-marker"), "closed");
  assert.match(marker.getAttribute("aria-label") ?? "", /^Market closed \(weekend\)/);
  assert.equal(document.querySelector("[data-screener-stale-rows]") === null, true);
  assert.equal(document.querySelector("[data-screener-not-current]") === null, true, "a closed session is ranked with current rows");
  // FX has no traded volume: the 24h value is blank, not zero.
  const eur = screen.getByRole("row", { name: /^EURUSD, ok\./ });
  assert.equal(eur.querySelector("td[title^='Value traded']")?.textContent?.trim() ?? "", "");
  // The index on the list is named with its reason.
  const skipped = document.querySelector("[data-screener-skipped]")!;
  assert.match(skipped.textContent ?? "", /1 on this list is not scored/);
  assert.match(skipped.textContent ?? "", /SPX: Index charts are not scored by the Screener\./);
  // The row opens the exact instrument's chart.
  fireEvent.click(screen.getByRole("row", { name: /^AAPL, ok[,.]/ }));
  await settle(2);
  const detail = screen.getByText("AAPL · Nasdaq · STOCK").closest("section")!;
  const href = within(detail).getByRole("link", { name: "Open Chart" }).getAttribute("href")!;
  assert.equal(parseScannerChartTarget(href.slice(href.indexOf("?")))?.symbol, AAPL);

  // Refresh asks for a new scan of this list only.
  mineCalls = [];
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await settle(4);
  assert.deepEqual(mineCalls, ["?refresh=1"]);
});

test("own list: add by name appends the exact id at the list's revision; remove takes only that market", async () => {
  user("user");
  server.watchlists.set("wl-1", { id: "wl-1", name: "Mine", symbols: [AAPL], position: 0,
    updatedAt: new Date().toISOString(), revision: "7" } as never);
  serve({ watchlistId: "wl-1", columnSet: "overview" });
  server.routes.set("GET /api/scanner/mine", () => {
    const list = server.watchlists.get("wl-1")!;
    return {
      universe: { kind: "watchlist", id: "wl-1", name: "Mine", markets: list.symbols.length, listed: list.symbols.length },
      preferences: { watchlistId: "wl-1", columnSet: "overview" }, computedAt: Date.now(), timeframes: ["1h"],
      rows: list.symbols.map((id) => id === AAPL ? ownRow(AAPL, "NASDAQ", "Nasdaq", "stock", "AAPL", 228.4)
        : ownRow(id, "BINANCE", "Binance", "spot", "SOLUSDT", 145)),
      skipped: [],
    };
  });
  render(<ScannerPage />);
  await settle(10);

  const pick = async (query: string, match: RegExp) => {
    fireEvent.click(screen.getByRole("button", { name: "Add a market to Mine by name" }));
    await settle(2);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Symbol search"]')!;
    fireEvent.change(dialog.querySelector<HTMLInputElement>("input")!, { target: { value: query } });
    await advance(220);
    await settle(4);
    const row = [...dialog.querySelectorAll<HTMLElement>("[data-idx]")].find((r) => match.test(r.textContent ?? ""));
    assert.ok(row, `no ${query} row`);
    fireEvent.click(row);
    // read the list → PATCH at its revision → reread the lists → rescan
    await settle(12);
  };
  const patches = () => server.calls.filter((c) => c.method === "PATCH" && c.path === "/api/watchlists/wl-1");

  await pick("Apple", /AAPL/);
  assert.equal(document.querySelector("[data-screener-list-note]")?.textContent, "AAPL is already on Mine.");
  assert.equal(patches().length, 0);

  await pick("Solana", /SOLUSDT/);
  assert.equal(patches().length, 1);
  const body = patches()[0]!.body as { symbols: string[]; baseRevision: string };
  assert.equal(body.baseRevision, "7");
  assert.equal(body.symbols.length, 2);
  assert.equal(body.symbols[0], AAPL);
  assert.ok(body.symbols[1] === SOL || body.symbols[1] === "SOLUSDT", `added ${body.symbols[1]}`);
  assert.deepEqual(rowNames(), ["AAPL", "SOLUSDT"]);

  fireEvent.click(screen.getByRole("row", { name: /^AAPL, ok\./ }));
  await settle(2);
  fireEvent.click(screen.getByRole("button", { name: "Remove from list" }));
  await settle(2);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));
  await settle(6);
  assert.deepEqual((patches().at(-1)!.body as { symbols: string[] }).symbols, [body.symbols[1]]);
  assert.deepEqual(rowNames(), ["SOLUSDT"]);
});

test("list chooser: back to the starter list is saved; a new list never reuses an existing name", async () => {
  user("user");
  server.watchlists.set("wl-1", { id: "wl-1", name: "Mine", symbols: [], position: 0,
    updatedAt: new Date().toISOString(), revision: "1" } as never);
  const stored = serve({ watchlistId: "wl-1", columnSet: "overview" });
  server.routes.set("GET /api/scanner/mine", () => ({
    universe: { kind: "watchlist", id: "wl-1", name: "Mine", markets: 0, listed: 0 },
    preferences: { watchlistId: "wl-1", columnSet: "overview" }, computedAt: Date.now(), timeframes: [], rows: [], skipped: [],
  }));
  render(<ScannerPage />);
  await settle(10);
  assert.ok(document.querySelector("[data-screener-empty-list]"), "an empty own list says how to fill it");

  const chooser = screen.getByRole("combobox", { name: "Screener list" });
  fireEvent.change(chooser, { target: { value: "__new" } });
  await settle(2);
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "mine" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  await settle(6);
  assert.equal(server.calls.filter((c) => c.method === "POST" && c.path === "/api/watchlists").length, 0,
    "saving by an existing name would have emptied that list");
  assert.match(document.querySelector("[data-screener-list-note]")?.textContent ?? "", /already have a list called mine/);

  fireEvent.change(screen.getByRole("combobox", { name: "Screener list" }), { target: { value: "" } });
  await settle(6);
  assert.deepEqual(stored.puts.at(-1), { watchlistId: null });
  assert.deepEqual(rowNames(), ["BTC/USD"]);
});

test("review M1: a chosen list is scanned only after it is stored; a list that cannot be stored is not switched to", async () => {
  user("user");
  server.watchlists.set("wl-1", { id: "wl-1", name: "Mine", symbols: [AAPL], position: 0,
    updatedAt: new Date().toISOString(), revision: "1" } as never);
  const stored = serve({ watchlistId: null, columnSet: "overview" });
  server.routes.set("GET /api/scanner/mine", () => ({
    universe: stored.prefs.watchlistId ? { kind: "watchlist", id: "wl-1", name: "Mine", markets: 1, listed: 1 } : { kind: "starter" },
    preferences: stored.prefs, computedAt: Date.now(), timeframes: ["1h"],
    rows: stored.prefs.watchlistId ? [ownRow(AAPL, "NASDAQ", "Nasdaq", "stock", "AAPL", 228.4)] : [], skipped: [],
  }));
  render(<ScannerPage />);
  await settle(8);
  assert.deepEqual(rowNames(), ["BTC/USD"]);

  fireEvent.change(screen.getByRole("combobox", { name: "Screener list" }), { target: { value: "wl-1" } });
  await settle(8);
  const order = server.calls.filter((c) => /\/api\/scanner\/(preferences|mine)/.test(c.path) && c.method !== "GET"
    || c.path.startsWith("/api/scanner/mine")).map((c) => `${c.method} ${c.path.replace(/\?.*$/, "")}`);
  assert.deepEqual(order, ["PUT /api/scanner/preferences", "GET /api/scanner/mine"], "the scan was asked for before the choice was stored");
  assert.deepEqual(rowNames(), ["AAPL"]);

  // The store refuses: the page stays on its list and says so.
  server.routes.set("PUT /api/scanner/preferences", () => new Response(JSON.stringify({ error: "the database did not answer" }),
    { status: 503, headers: { "content-type": "application/json" } }));
  fireEvent.change(screen.getByRole("combobox", { name: "Screener list" }), { target: { value: "" } });
  await settle(8);
  assert.equal((screen.getByRole("combobox", { name: "Screener list" }) as HTMLSelectElement).value, "wl-1");
  assert.deepEqual(rowNames(), ["AAPL"]);
  assert.match(document.querySelector("[data-screener-list-note]")?.textContent ?? "", /could not be saved, so the Screener stays on its current list/);
});

test("an own list still shows its rows when the shared table was not ready at first (retried, not stuck)", async () => {
  user("user");
  server.watchlists.set("wl-1", { id: "wl-1", name: "Mine", symbols: [AAPL], position: 0,
    updatedAt: new Date().toISOString(), revision: "1" } as never);
  serve({ watchlistId: "wl-1", columnSet: "overview" });
  const shared = server.routes.get("GET /api/scanner")!;
  let sharedCalls = 0;
  server.routes.set("GET /api/scanner", (body, url) => (++sharedCalls === 1
    ? new Response(JSON.stringify({ error: "The screening service is still building its table." }),
      { status: 503, headers: { "content-type": "application/json" } })
    : shared(body, url)));
  server.routes.set("GET /api/scanner/mine", () => ({
    universe: { kind: "watchlist", id: "wl-1", name: "Mine", markets: 1, listed: 1 },
    preferences: { watchlistId: "wl-1", columnSet: "overview" }, computedAt: Date.now(), timeframes: ["1h"],
    rows: [ownRow(AAPL, "NASDAQ", "Nasdaq", "stock", "AAPL", 228.4)], skipped: [],
  }));
  render(<ScannerPage />);
  await settle(12);
  assert.ok(sharedCalls >= 2, "the shared table was never asked for again");
  assert.deepEqual(rowNames(), ["AAPL"]);
});
