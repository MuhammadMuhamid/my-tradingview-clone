/**
 * R22-02: which authorised feed quotes an instrument, what counts as a quote,
 * when it is stale, and which EXISTING ticket a chart Buy/Sell opens.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  QUOTE_STALE_MS, quoteAgeSeconds, quoteIsStale, quoteRoute, quoteSupported, sideForTicket, sideRequestBlocked, ticketRoute,
  validQuote,
} from "../lib/chartQuote";

const id = (venue: string, type: string, base: string, quote: string, series = type === "spot" ? "spot"
  : type === "perpetual" ? "perpetual" : "cash") => `instrument:v1:${venue}:${type}:${base}:${quote}:${quote}:${series}`;

test("each market's quote comes from its own authorised feed, or honestly from none", () => {
  assert.deepEqual(quoteRoute("SOLUSDT"), { kind: "binance", ticker: "SOLUSDT" });
  assert.deepEqual(quoteRoute(id("BINANCE", "spot", "BTC", "USDT")), { kind: "binance", ticker: "BTCUSDT" });
  assert.deepEqual(quoteRoute(id("COINBASE", "spot", "BTC", "USD")), { kind: "ticker" });
  assert.deepEqual(quoteRoute(id("KRAKEN", "spot", "ETH", "USD")), { kind: "ticker" });
  assert.deepEqual(quoteRoute(id("OANDA", "fx_pair", "EUR", "USD")), { kind: "relay" });
  assert.deepEqual(quoteRoute(id("OANDA", "commodity", "XAU", "USD")), { kind: "relay" });
  const stock = quoteRoute(id("NASDAQ", "stock", "AAPL", "USD"));
  assert.equal(stock.kind, "none");
  assert.match((stock as { reason: string }).reason, /IEX trades only/);
  assert.equal(quoteRoute(id("SP", "index", "SPX", "USD")).kind, "none");
  assert.equal(quoteSupported(id("NASDAQ", "etf", "SPY", "USD")), false);
  assert.equal(quoteSupported(id("COINBASE", "spot", "SOL", "USDT")), true);
});

test("a quote has two positive sides and is never crossed; missing sides are not filled in", () => {
  assert.deepEqual(validQuote(100.1, 100.3), { bid: 100.1, ask: 100.3 });
  assert.deepEqual(validQuote("1.0841", "1.0842"), { bid: 1.0841, ask: 1.0842 });
  assert.deepEqual(validQuote(5, 5), { bid: 5, ask: 5 }, "a locked book is still a quote");
  assert.equal(validQuote(100.3, 100.1), null, "crossed");
  assert.equal(validQuote(undefined, 100), null, "one side only (a last trade is not a bid)");
  assert.equal(validQuote(0, 100), null);
  assert.equal(validQuote(Number.NaN, 100), null);
  assert.equal(validQuote(null, null), null);
});

test("older than the bound a quote is stale; a provider clock ahead of ours is never negative age", () => {
  const quote = { bid: 1, ask: 2, at: 1_000_000, source: "Fixture" };
  assert.equal(quoteIsStale(quote, 1_000_000 + QUOTE_STALE_MS), false);
  assert.equal(quoteIsStale(quote, 1_000_000 + QUOTE_STALE_MS + 1), true);
  assert.equal(quoteAgeSeconds(quote, 1_000_000 - 5_000), 0);
  assert.equal(quoteAgeSeconds(quote, 1_045_000), 45);
});

test("Buy/Sell opens the ticket the side panel already routes to: Bot for Binance Spot, PAPER elsewhere, view only for derivatives", () => {
  assert.deepEqual(ticketRoute("SOLUSDT"), { kind: "bot" });
  assert.deepEqual(ticketRoute(id("BINANCE", "spot", "BTC", "USDT")), { kind: "bot" });
  for (const paper of [id("COINBASE", "spot", "BTC", "USD"), id("NASDAQ", "stock", "AAPL", "USD"),
    id("NASDAQ", "etf", "SPY", "USD"), id("OANDA", "fx_pair", "EUR", "USD"), id("OANDA", "commodity", "XAU", "USD")]) {
    assert.deepEqual(ticketRoute(paper), { kind: "paper" }, paper);
  }
  assert.equal(ticketRoute(id("BINANCE", "perpetual", "BTC", "USD")).kind, "view");
  assert.equal(ticketRoute(id("COINBASE", "perpetual", "BTC", "USDC")).kind, "view");
  assert.match((ticketRoute(id("SP", "index", "SPX", "USD")) as { reason: string }).reason, /not orderable/);
});

test("a chart side reaches only a ticket for that same instrument", () => {
  const request = { side: "SELL" as const, symbol: id("COINBASE", "spot", "BTC", "USD"), seq: 3 };
  assert.equal(sideForTicket(request, id("COINBASE", "spot", "BTC", "USD")), request);
  assert.equal(sideForTicket(request, id("KRAKEN", "spot", "BTC", "USD")), null, "another venue's ticket");
  assert.equal(sideForTicket(request, "SOLUSDT"), null, "a ticket pinned to a staged order elsewhere");
  assert.equal(sideForTicket(null, "SOLUSDT"), null);
});

test("review MEDIUM-1: a side for a market other than a ticket held on a staged order is dropped, not kept", () => {
  const request = { side: "BUY" as const, symbol: "ETHUSDT", seq: 1 };
  assert.equal(sideRequestBlocked(request, { symbol: "BTCUSDT", pinned: true }), true);
  assert.equal(sideRequestBlocked(request, { symbol: "BTCUSDT", pinned: false }), false, "focus has not moved the target yet");
  assert.equal(sideRequestBlocked(request, { symbol: "ETHUSDT", pinned: true }), false, "the staged ticket IS this market");
  assert.equal(sideRequestBlocked(request, null), false);
});

test("R24: a bare display ticker that is not a Binance pair gets no Binance quote route", async () => {
  const { quoteRoute, looksLikeBinancePair } = await import("../lib/chartQuote");
  assert.equal(looksLikeBinancePair("AAPL"), false);
  assert.equal(looksLikeBinancePair("BTCUSDT"), true);
  assert.notEqual(quoteRoute("AAPL").kind, "binance", "a stock ticker never opens aapl@bookTicker");
  assert.equal(quoteRoute("BTCUSDT").kind, "binance");
  assert.equal(quoteRoute("instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot").kind, "binance");
  assert.equal(quoteRoute("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash").kind, "none");
});
