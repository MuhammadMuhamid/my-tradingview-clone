/**
 * OWNER17 AL-01 — alerts on markets other than Binance Spot, from the Alerts page.
 *
 *   - On a server Binance refuses, the new-alert field starts on the reachable
 *     market the Backtest form starts on, shown as a ticker and labelled as
 *     this server's default; a market the reader typed is never replaced.
 *   - The dialog sends that market's exact canonical id, and the server's
 *     refusal comes back in its own words in the dialog.
 *   - Each non-Binance row says what the runner last found on its market
 *     (evaluating / waiting for a new bar / unavailable), in our words; the
 *     provider's text is only the tooltip. Binance rows carry no badge.
 *   - Rows name the market as a ticker and venue, never the stored canonical id.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import AlertsPage from "@/app/alerts/page";
import { alertFeedBadge, alertMarketName } from "@/lib/alerts";
import type { MaAlert } from "@/lib/api";

beforeEach(resetBrowser);
after(closeBrowser);

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const KRAKEN = "instrument:v1:KRAKEN:spot:BTC:USD:USD:spot";

const markets = (state: "reachable" | "refused_here") => ({
  binance: { provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state,
    sentence: state === "reachable" ? null : "Binance refuses market-data requests from this server's location.",
    detail: null, checkedAt: "" },
  suggestions: [{ symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE", venueLabel: "Coinbase", providerId: "coinbase-spot" }],
  defaultMarket: state === "reachable" ? null : { symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE",
    venueLabel: "Coinbase", providerId: "coinbase-spot",
    reason: "Binance refuses market-data requests from this server's location, so Coinbase BTC/USD is chosen instead." },
  fees: {},
});

function alertsServer(rows: unknown[] = []): void {
  server.routes.set("GET /api/ma-alerts", () => rows);
  server.routes.set("/api/ma-alerts/events", () => []);
  server.routes.set("/api/ma-alerts/options", () => ({
    maTypes: ["sma", "ema"], maLengths: [20, 50], modes: ["cross"], conditionKinds: ["price"],
    priceDirections: ["either"], noteMaxLength: 280, defaultFrequency: "once_per_bar_close",
    intrabarWarning: "", frequencies: [], evaluation: { enabled: true, reason: null },
  }));
}

function row(id: string, over: Partial<MaAlert>): MaAlert {
  return {
    id, symbol: COINBASE.toUpperCase(), canonicalInstrumentId: COINBASE, providerId: "coinbase-spot", priceBasis: "last",
    timeframe: "1h", conditionKind: "price", targetPrice: 70_000, priceDirection: "cross_up",
    maType: null, maLength: null, mode: null, enabled: true, frequency: "once_per_bar_close", cooldownMin: 0,
    note: null, lastSide: "below", lastFiredAt: null, lastFiredBarTime: null, lastBarTime: null, completedAt: null,
    createdAt: "2026-12-17T10:00:00.000Z", updatedAt: "2026-12-17T10:00:00.000Z", feedStatus: null,
    ...over,
  } as MaAlert;
}

test("on a Binance-refused server the field starts on the reachable default, as a ticker, labelled", async () => {
  alertsServer();
  server.routes.set("GET /api/optimizer/runs/markets", () => markets("refused_here"));
  render(<AlertsPage />);
  await settle(8);
  const field = screen.getByRole("textbox", { name: "Symbol for a new alert" }) as HTMLInputElement;
  assert.equal(field.value, "BTCUSD", "a ticker, never the canonical id");
  const label = document.querySelector("[data-alert-default-market]");
  assert.match(label?.textContent ?? "", /Coinbase BTC\/USD · this server's default/);

  fireEvent.click(screen.getByRole("button", { name: "Price alert" }));
  await settle(4);
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Alert price level"), { target: { value: "70000" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  await settle(6);
  const writes = server.callsTo("/api/ma-alerts").filter((call) => call.method === "POST");
  assert.equal(writes.length, 1);
  assert.equal((writes[0]!.body as { symbol: string }).symbol, COINBASE, "the exact id the server named");
});

test("a Binance-reachable server keeps the built-in default", async () => {
  alertsServer();
  server.routes.set("GET /api/optimizer/runs/markets", () => markets("reachable"));
  render(<AlertsPage />);
  await settle(8);
  assert.equal((screen.getByRole("textbox", { name: "Symbol for a new alert" }) as HTMLInputElement).value, "SOLUSDT");
  assert.equal(document.querySelector("[data-alert-default-market]"), null);
});

test("a market the reader typed is never replaced by a late default", async () => {
  alertsServer();
  let answer: (value: unknown) => void = () => {};
  server.routes.set("GET /api/optimizer/runs/markets", () => new Promise((resolve) => { answer = resolve; }));
  render(<AlertsPage />);
  await settle(4);
  const field = screen.getByRole("textbox", { name: "Symbol for a new alert" }) as HTMLInputElement;
  fireEvent.change(field, { target: { value: "ethusdt" } });
  answer(markets("refused_here"));
  await settle(6);
  assert.equal(field.value, "ETHUSDT");
});

test("the server's refusal is the dialog's sentence", async () => {
  alertsServer();
  server.routes.set("GET /api/optimizer/runs/markets", () => markets("refused_here"));
  const refusal = "Alerts on Kraken BTC/USD run on bars this server can read; Kraken Spot keeps only its most recent 720 1h bars.";
  server.routes.set("POST /api/ma-alerts", () => new Response(JSON.stringify({ error: refusal }),
    { status: 422, headers: { "content-type": "application/json" } }));
  render(<AlertsPage />);
  await settle(8);
  fireEvent.change(screen.getByRole("textbox", { name: "Symbol for a new alert" }), { target: { value: KRAKEN } });
  fireEvent.click(screen.getByRole("button", { name: "Price alert" }));
  await settle(4);
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Alert price level"), { target: { value: "70000" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  await settle(6);
  assert.match(dialog.textContent ?? "", /Could not arm the alert\. Alerts on Kraken BTC\/USD run on bars/);
  assert.doesNotMatch(document.body.textContent ?? "", /Binance Spot last-price bars only/);
});

test("non-Binance rows show what the runner last found; Binance rows do not", async () => {
  alertsServer([
    row("e", { feedStatus: { state: "evaluating", message: "Evaluated the 1h bar that closed at 11:00 UTC.",
      detail: null, checkedAt: "2026-12-17T11:00:10.000Z", lastBarTime: "2026-12-17T10:00:00.000Z" } }),
    row("u", { symbol: KRAKEN.toUpperCase(), canonicalInstrumentId: KRAKEN, providerId: "kraken-spot",
      feedStatus: { state: "unavailable", message: "Kraken BTC/USD 1h cannot be read from this server just now, so alerts on it are not being evaluated.",
        detail: "HTTP 503 Service Unavailable", checkedAt: "2026-12-17T11:00:10.000Z", lastBarTime: null } }),
    row("b", { symbol: "BTCUSDT", canonicalInstrumentId: "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot",
      providerId: "binance-spot", feedStatus: null }),
  ]);
  server.routes.set("GET /api/optimizer/runs/markets", () => markets("reachable"));
  render(<AlertsPage />);
  await settle(8);
  const states = [...document.querySelectorAll("[data-alert-feed-state]")].map((el) => el.getAttribute("data-alert-feed-state"));
  assert.deepEqual(states.sort(), ["evaluating", "unavailable"]);
  const text = document.body.textContent ?? "";
  assert.match(text, /Evaluating at bar close/);
  assert.match(text, /Market unavailable/);
  assert.match(text, /cannot be read from this server just now/);
  assert.doesNotMatch(text, /HTTP 503/, "provider text is the tooltip, never page copy");
  assert.doesNotMatch(text, /instrument:v1:/i, "no canonical id as page copy");
  assert.ok(screen.getByRole("button", { name: /^Delete BTCUSD · Kraken / }));
  assert.ok(screen.getByRole("button", { name: /^Delete BTCUSDT / }));
});

test("badge and name rules", () => {
  assert.equal(alertMarketName({ symbol: "BTCUSDT", canonicalInstrumentId: null }), "BTCUSDT");
  assert.equal(alertMarketName({ symbol: COINBASE.toUpperCase(), canonicalInstrumentId: COINBASE }), "BTCUSD · Coinbase");
  const pending = alertFeedBadge({ symbol: COINBASE.toUpperCase(), enabled: true, completedAt: null, feedStatus: null }, false);
  assert.equal(pending?.label, "Waiting for first check");
  assert.equal(alertFeedBadge({ symbol: COINBASE.toUpperCase(), enabled: false, completedAt: null, feedStatus: null }, false), null);
  assert.equal(alertFeedBadge({ symbol: COINBASE.toUpperCase(), enabled: true, completedAt: null, feedStatus: null }, true), null,
    "an install that evaluates nothing says so once, on the page");
  const paused = alertFeedBadge({ symbol: COINBASE.toUpperCase(), enabled: true, completedAt: null, feedStatus: {
    state: "paused", message: "No new 1h bar since Fri 20:00 UTC.", detail: null, checkedAt: "", lastBarTime: null } }, false);
  assert.equal(paused?.tone, "warn");
  assert.equal(alertFeedBadge({ symbol: "BTCUSDT", enabled: true, completedAt: null, feedStatus: null }, false), null);
});

test("review F6: a Binance Spot row on a host Binance refuses says it will not fire", async () => {
  const message = "Binance refuses market data from this server's location, so this Binance Spot alert is not evaluated and will not fire here.";
  alertsServer([row("b", { symbol: "BTCUSDT", canonicalInstrumentId: "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot",
    providerId: "binance-spot", feedStatus: { state: "unavailable", message,
      detail: "api.binance.com answered HTTP 451 (restricted location).", checkedAt: "", lastBarTime: null } })]);
  server.routes.set("GET /api/optimizer/runs/markets", () => markets("refused_here"));
  render(<AlertsPage />);
  await settle(8);
  assert.equal(document.querySelector("[data-alert-feed-state]")?.getAttribute("data-alert-feed-state"), "unavailable");
  const text = document.body.textContent ?? "";
  assert.match(text, /Market unavailable/);
  assert.match(text, /will not fire here/);
  assert.doesNotMatch(text, /HTTP 451/, "the provider's answer is the tooltip only");
});
