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

/**
 * OWNER17 SH-01C: the server gate's answer per EXACT identity, as
 * `/api/shariah/status?symbols=` returns it (labelled fixture decisions).
 * Binance SOL is ELIGIBLE; the Coinbase SOL-USDT listing is its own identity,
 * ELIGIBLE only where the fixture says so. Anything not listed has no
 * registry identity. Every request's identities are recorded.
 */
type Answer = { assetId: string | null; effectiveStatus: "ELIGIBLE" | "REVIEW" | "EXCLUDED";
  instrumentRule?: string; reason?: string };
const asked: string[][] = [];
function serveShariah(answers: Record<string, Answer>, mode: "enforce" | "off" = "enforce"): void {
  asked.length = 0;
  server.routes.set("GET /api/shariah/status", (_body, url) => {
    const symbols = (url.searchParams.get("symbols") ?? "").split(",");
    asked.push(symbols);
    return {
      mode, policyVersion: "TS_SHARIAH_V1",
      statuses: symbols.map((symbol) => {
        const a = answers[symbol] ?? { assetId: null, effectiveStatus: "REVIEW" };
        return {
          symbol, mode,
          shariah: { mode, policyVersion: mode === "enforce" ? "TS_SHARIAH_V1" : null, assetId: a.assetId, baseAsset: null,
            effectiveStatus: a.effectiveStatus, publicationId: null },
          buyAllowed: mode === "off" || a.effectiveStatus === "ELIGIBLE", buyBlockedReason: a.reason ?? null, sellAllowed: true,
          instrumentRule: a.instrumentRule ?? null,
        };
      }),
    };
  });
  server.routes.set("GET /api/shariah/mode", () => ({ mode, policyVersion: "TS_SHARIAH_V1" }));
}

const shariahCells = () => Object.fromEntries(
  screen.queryAllByRole("row", { name: /, ok\. (Expand|Collapse) details$/ }).map((tr) => [
    tr.getAttribute("aria-label")!.split(",")[0],
    // The Shariah column's cell carries the column's own title.
    tr.querySelector("td[title^='Shariah —']")?.textContent?.trim(),
  ]));

const CB = (base: string, quote: string) => `instrument:v1:COINBASE:spot:${base}:${quote}:${quote}:spot`;

test("Coinbase rows show their own exact listing's status — never Binance's — and the eligible filter applies", async () => {
  serve(COINBASE, [row(COINBASE, "SOL/USDT", 150), row(COINBASE, "ETH/USDT", 3_000),
    row(COINBASE, "BTC/USD", 100_000), row(COINBASE, "ADA/USDT", 1)]);
  serveShariah({
    SOLUSDT: { assetId: "1", effectiveStatus: "ELIGIBLE" },          // Binance SOL: must not leak to Coinbase
    ETHUSDT: { assetId: "2", effectiveStatus: "ELIGIBLE" },          // Binance ETH: must not leak to Coinbase
    [CB("SOL", "USDT")]: { assetId: "10", effectiveStatus: "ELIGIBLE" },
    [CB("ETH", "USDT")]: { assetId: "11", effectiveStatus: "REVIEW" },
    // A USD-quoted listing the account approved. It used to be answered REVIEW with `uncoveredQuote: "USD"` and
    // read NOT COVERED; that is superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
    [CB("BTC", "USD")]: { assetId: "12", effectiveStatus: "ELIGIBLE" },
  });
  render(<ScannerPage />);
  await settle(8);

  // One bulk read, by exact canonical identities only.
  assert.deepEqual(asked.flat().sort(), [CB("ADA", "USDT"), CB("BTC", "USD"), CB("ETH", "USDT"), CB("SOL", "USDT")]);
  assert.equal(document.querySelector("[data-screener-shariah-venue]"), null);
  // R20-09: under Shariah Mode the Screener opens on the eligible universe.
  assert.deepEqual([...symbolRows()].sort(), ["BTC/USD", "SOL/USDT"]);
  assert.match(document.body.textContent ?? "", /Screener rows are research, never a trade authorization\./);
  // "Show all statuses" is the explicit research view, and is labelled as such.
  fireEvent.click(screen.getByRole("button", { name: "Show all statuses" }));
  await settle(2);
  assert.deepEqual(shariahCells(), {
    "SOL/USDT": "ELIGIBLE", "ETH/USDT": "REVIEW", "BTC/USD": "ELIGIBLE", "ADA/USDT": "UNKNOWN",
  });
  assert.ok(document.querySelector("[data-screener-shariah-research]"), "the all-status view is labelled research");
  const toggle = screen.getByRole("button", { name: "Shariah-eligible only" });
  assert.equal(toggle.hasAttribute("disabled"), false);
  fireEvent.click(toggle);
  await settle(2);
  assert.deepEqual([...symbolRows()].sort(), ["BTC/USD", "SOL/USDT"]);
});

test("R20-09: Shariah Mode OFF keeps every status in view (no eligible default)", async () => {
  serve(COINBASE, [row(COINBASE, "SOL/USDT", 150), row(COINBASE, "ETH/USDT", 3_000)]);
  serveShariah({ [CB("SOL", "USDT")]: { assetId: "10", effectiveStatus: "ELIGIBLE" } }, "off");
  render(<ScannerPage />);
  await settle(8);
  assert.deepEqual(shariahCells(), { "SOL/USDT": "ELIGIBLE", "ETH/USDT": "UNKNOWN" });
  assert.ok(screen.getByRole("button", { name: "Shariah-eligible only" }));
  assert.equal(document.querySelector("[data-screener-shariah-research]"), null);
  // R23 D2: two sentences, not "Shariah Mode is OFF Screener rows are research…".
  assert.match(document.body.textContent ?? "", /Shariah Mode is OFF\. Screener rows are research, never a trade authorization\./);
});

// Was "an EXCLUDED decision on an uncovered quote still reads EXCLUDED"; the "uncovered quote" is
// superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON. A USD-quoted listing reads its own decision, EXCLUDED included.
test("a USD-quoted listing reads its own decision: EXCLUDED is EXCLUDED", async () => {
  serve(COINBASE, [row(COINBASE, "SOL/USD", 150)]);
  serveShariah({ [CB("SOL", "USD")]: { assetId: "12", effectiveStatus: "EXCLUDED" } });
  render(<ScannerPage />);
  await settle(8);
  // R20-09: the eligible default hides it; the research view shows its own decision.
  // (The empty table offers the same button — review LOW-1 — so take the header's.)
  fireEvent.click(screen.getAllByRole("button", { name: "Show all statuses" })[0]!);
  await settle(2);
  assert.deepEqual(shariahCells(), { "SOL/USD": "EXCLUDED" });
});

test("on Kraken no row can be named exactly: UNKNOWN, no status request, and the toggle says why", async () => {
  serve(KRAKEN, [row(KRAKEN, "BTC/USD", 100_000), row(KRAKEN, "SOL/USDT", 150)]);
  serveShariah({ SOLUSDT: { assetId: "1", effectiveStatus: "ELIGIBLE" } });
  render(<ScannerPage />);
  await settle(8);
  assert.deepEqual(asked, [], "nothing to ask: no exact identity");
  assert.deepEqual(shariahCells(), { "BTC/USD": "UNKNOWN", "SOL/USDT": "UNKNOWN" });
  const toggle = screen.getByRole("button", { name: "Shariah-eligible only" });
  assert.equal(toggle.hasAttribute("disabled"), true);
  const reason = document.querySelector("[data-screener-shariah-venue]");
  assert.equal(reason?.textContent,
    "Shariah decisions cover exact listings; Kraken Spot rows cannot be matched to one yet, so they are unassessed (UNKNOWN).");
  assert.equal(toggle.getAttribute("aria-describedby"), reason?.id);
  fireEvent.click(toggle);
  await settle(2);
  assert.deepEqual(symbolRows(), ["BTC/USD", "SOL/USDT"], "the rows stay");
});

test("on Binance the Shariah-eligible toggle still filters by the account's decisions, by compact pair", async () => {
  serve(BINANCE, [row(BINANCE, "BTC/USDT", 100_000), row(BINANCE, "ETH/USDT", 3_000), row(BINANCE, "BTC/USDC", 100_000)]);
  serveShariah({ BTCUSDT: { assetId: "1", effectiveStatus: "ELIGIBLE" } });
  render(<ScannerPage />);
  await settle(8);
  assert.deepEqual(asked.flat().sort(), ["BTCUSDT", "ETHUSDT"], "Binance rows are read by their Spot USDT pair, as before");
  assert.equal(document.querySelector("[data-screener-shariah-venue]"), null);
  // R20-09: opens on the eligible universe under Shariah Mode.
  assert.deepEqual(symbolRows(), ["BTC/USDT"]);
  fireEvent.click(screen.getByRole("button", { name: "Show all statuses" }));
  await settle(2);
  assert.deepEqual(shariahCells(), { "BTC/USDT": "ELIGIBLE", "ETH/USDT": "UNKNOWN", "BTC/USDC": "UNKNOWN" });
  fireEvent.click(screen.getByRole("button", { name: "Shariah-eligible only" }));
  await settle(2);
  assert.deepEqual(symbolRows(), ["BTC/USDT"]);
});

test("review LOW-1: an eligible-only view that is empty names the Shariah filter and offers Show all statuses there", async () => {
  serve(COINBASE, [row(COINBASE, "ETH/USDT", 3_000), row(COINBASE, "ADA/USDT", 1)]);
  serveShariah({ [CB("ETH", "USDT")]: { assetId: "11", effectiveStatus: "REVIEW" } });
  render(<ScannerPage />);
  await settle(8);
  assert.deepEqual(symbolRows(), []);
  const empty = document.querySelector("[data-screener-empty-shariah]");
  assert.ok(empty, "the empty state must say the Shariah filter is why");
  assert.match(empty!.textContent ?? "", /Shariah-eligible/);
  fireEvent.click(within(empty as HTMLElement).getByRole("button", { name: "Show all statuses" }));
  await settle(2);
  assert.deepEqual([...symbolRows()].sort(), ["ADA/USDT", "ETH/USDT"]);
});

test("review LOW-2: a row the gate answers by instrument type reads that status, with the gate's reason on hover", async () => {
  // Labelled fixture: the gate's typed answer (as for a stock/FX/metal/derivative listing) keyed to a row identity.
  serve(COINBASE, [row(COINBASE, "SOL/USDT", 150), row(COINBASE, "ADA/USDT", 1)]);
  serveShariah({
    [CB("SOL", "USDT")]: { assetId: null, effectiveStatus: "EXCLUDED", instrumentRule: "conventional_derivative",
      reason: "Shariah Mode is on and this is a perpetual contract (fixture)." },
  });
  render(<ScannerPage />);
  await settle(8);
  fireEvent.click(screen.getAllByRole("button", { name: "Show all statuses" })[0]!);
  await settle(2);
  assert.deepEqual(shariahCells(), { "SOL/USDT": "EXCLUDED", "ADA/USDT": "UNKNOWN" });
  const cell = screen.getByRole("row", { name: /^SOL\/USDT,/ }).querySelector("td[title^='Shariah —']");
  assert.match(cell?.getAttribute("title") ?? "", /perpetual contract \(fixture\)/);
});
