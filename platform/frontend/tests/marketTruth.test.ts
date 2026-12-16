/**
 * MARKET-01 / X-08: the search dialog and identity badges say what is true.
 *
 * Rows whose provider is not connected say so in text and sort after rows
 * that can chart; a venue refusing this location is named with its plain
 * reason; TradFi perpetuals read as perpetuals; no fixed freshness strings.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { SymbolSearchResult } from "../lib/api";
import {
  degradedFooter, degradedSources, rankSearchResults, reasonForSource, rowAvailability, rowDescription,
  feedText, queryLead, rowTitle, rowTypeWords,
} from "../lib/symbolSearch";

const read = (file: string) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const row = (over: Partial<SymbolSearchResult> & Record<string, unknown>): SymbolSearchResult => ({
  symbol: "X", baseAsset: "BTC", quoteAsset: "USDT", tracked: true, instrumentType: "spot", venueId: "COINBASE", ...over,
}) as SymbolSearchResult;
const connectionFeed = { status: "needs_connection", label: "an OANDA practice account is not connected", delaySeconds: null };

test("a row whose provider is not connected says so in text, and sorts after rows that can chart", () => {
  const eur = row({ canonicalId: "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash", symbol: "EUR_USD", baseAsset: "EUR",
    quoteAsset: "USD", instrumentType: "fx_pair", venueId: "OANDA",
    fx: { feed: connectionFeed } as unknown as SymbolSearchResult["fx"] });
  const spot = row({ canonicalId: "instrument:v1:COINBASE:spot:EUR:USD:USD:spot", symbol: "EUR-USD", baseAsset: "EUR", quoteAsset: "USD" });
  assert.deepEqual(rowAvailability(spot), { state: "available" });
  assert.deepEqual(rowAvailability(eur), { state: "needs_connection", reason: connectionFeed.label,
    text: "Needs your connection — an OANDA practice account is not connected" });
  assert.deepEqual(rankSearchResults([eur, spot], "EUR").map((item) => item.symbol), ["EUR-USD", "EUR_USD"],
    "an exact-ticker match that cannot chart still follows one that can");
  assert.deepEqual(rankSearchResults([eur, spot], "").map((item) => item.symbol), ["EUR-USD", "EUR_USD"]);
  assert.match(rowTitle(eur, "other"), /Needs your connection — an OANDA practice account is not connected/);
  const dead = row({ referenceIndex: { methodologyOwner: "x", directlyTradable: false,
    feed: { status: "not_available", label: "no source", delaySeconds: null } } });
  assert.equal(rowAvailability(dead).state, "not_available");
  const deadAvailability = rowAvailability(dead);
  assert.equal(deadAvailability.state !== "available" ? deadAvailability.text : null, "Not available — no source");
});

test("F1: a configured OANDA pair (provider_indicative) is chartable, sorts with available rows, and says what the prices are", () => {
  const label = "Indicative mid prices from an OANDA practice account — FX, not exchange-traded";
  const eur = row({ canonicalId: "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash", symbol: "EUR_USD", baseAsset: "EUR",
    quoteAsset: "USD", instrumentType: "fx_pair", venueId: "OANDA",
    fx: { feed: { status: "provider_indicative", label, delaySeconds: 0 } } as unknown as SymbolSearchResult["fx"] });
  assert.deepEqual(rowAvailability(eur), { state: "available" });
  assert.equal(feedText({ status: "provider_indicative", label, delaySeconds: 0 }), label);
  assert.doesNotMatch(rowTitle(eur, "other"), /Needs your connection/);
});

test("a venue refusing this location is named in the footer with its own plain reason", () => {
  const venues = [{ id: "BINANCE", label: "Binance" }, { id: "BINANCE_US", label: "Binance.US (not available in all US states)" }];
  assert.equal(reasonForSource("Binance is not available from this location"), "Binance is not available from this location.");
  assert.equal(reasonForSource("Binance.US is not available from this location"), "Binance.US is not available from this location.");
  assert.equal(reasonForSource("Needs your connection — an Alpaca paper account is not set up"),
    "Needs your connection — an Alpaca paper account is not set up.");
  const sources = degradedSources([{ providerId: "binance-derivatives", error: "Binance is not available from this location" },
    { providerId: "binanceus-spot", error: "Binance.US is not available from this location" }], venues, reasonForSource);
  assert.deepEqual(degradedFooter(sources), {
    text: "Binance derivatives: Binance is not available from this location · 1 more unavailable",
    title: "Binance derivatives: Binance is not available from this location.\nBinance.US (not available in all US states): Binance.US is not available from this location.",
  });
  assert.equal(degradedFooter([]), null);
  const dialog = read("components/tv/SymbolSearch.tsx");
  assert.match(dialog, /data-search-limitation/, "the footer renders the limitation as text");
  assert.match(dialog, /data-row-availability/, "rows render their availability as text");
  assert.match(dialog, /data-search-class-limitation/, "an empty class says why it is empty");
});

test("a TradFi perpetual reads as a perpetual that tracks the stock, never as the stock", () => {
  const tsla = row({ symbol: "TSLAUSDT", baseAsset: "TSLA", instrumentType: "perpetual", venueId: "BINANCE",
    underlyingReference: { kind: "tracks_underlying", underlyingSymbol: "TSLA", underlyingClass: "equity", directlyOwned: false,
      label: "Perpetual contract tracking TSLA — not the stock itself" } });
  assert.equal(rowTypeWords(tsla), "perpetual");
  assert.equal(rowDescription(tsla), "Perpetual contract tracking TSLA — not the stock itself");
  assert.equal(rowTypeWords(row({ instrumentType: "stock" })), "stock");
});

test("no fixed freshness strings remain on the watchlist or the equity badge", () => {
  const watchlist = read("components/tv/Watchlist.tsx");
  assert.doesNotMatch(watchlist, /"Quotes 15 s old"/);
  assert.doesNotMatch(watchlist, /crypto \? "Market open" : "Streaming"/);
  assert.doesNotMatch(watchlist, /stream\.status === "live" \? "Real-time" : "Delayed"/);
  assert.match(watchlist, /quote\?\.source === "stream"/, "live is claimed per row, from a frame for that row");
  const equity = read("components/tv/EquityIdentity.tsx");
  assert.doesNotMatch(equity, /s delay`/);
  assert.equal(feedText({ status: "needs_connection", label: "an IBKR session with exchange data is not connected", delaySeconds: null }),
    "Needs your connection — an IBKR session with exchange data is not connected");
  assert.equal(feedText({ status: "delayed", label: "provider", delaySeconds: 900 }), "Delayed 15 min · provider");
});

// ── JOURNEYS-C ────────────────────────────────────────────────────────────

const LIVE_SOURCES = degradedSources([
  { providerId: "binance-spot", error: "Binance is not available from this location" },
  { providerId: "alpaca-us-equities", error: "Needs your connection — an Alpaca paper account (key, secret and stock/ETF classification file) is not set up." },
  { providerId: "bybit-spot", error: "fetch failed" },
], [{ id: "BINANCE", label: "Binance" }], reasonForSource);

test("JOURNEYS-C: AAPL under All says U.S. stocks need a connection first, not behind 'N more unavailable'", () => {
  const tokens = [
    row({ symbol: "AAPLUSDC", baseAsset: "AAPL", quoteAsset: "USDC", venueId: "HYPERLIQUID" }),
    row({ symbol: "AAPLUSDT.P", baseAsset: "AAPL", instrumentType: "perpetual", venueId: "OKX" }),
  ];
  const footer = degradedFooter(LIVE_SOURCES, queryLead("AAPL", tokens))!;
  assert.match(footer.text, /^U\.S\. stocks: Needs your connection — an Alpaca paper account/);
  assert.match(footer.text, / · 2 more unavailable$/);
  assert.match(footer.title, /^Alpaca[^\n]*Needs your connection/, "the title still names every source, led by the same one");
  // EURUSD leads with Forex only when OANDA is the source not answering.
  const fx = degradedSources([{ providerId: "oanda-v20-fx-practice", error: "Needs your connection — an OANDA practice account is not connected" },
    { providerId: "binance-spot", error: "Binance is not available from this location" }], [], reasonForSource);
  assert.match(degradedFooter(fx, queryLead("EUR/USD", []))!.text, /^Forex: Needs your connection/);
  assert.deepEqual(queryLead("eurusd", []), { providers: ["oanda-v20-fx-practice"], label: "Forex" });
});

test("JOURNEYS-C: a coin is not a stock ticker; the Binance refusal still leads for BTC", () => {
  const btc = [row({ baseAsset: "BTC", venueId: "COINBASE" })];
  assert.equal(queryLead("BTC", btc), null);
  assert.equal(queryLead("SPX", [row({ baseAsset: "SPX", venueId: "KRAKEN" })]), null, "SPX is a coin on Kraken");
  assert.equal(queryLead("bitcoin", []), null, "a name is not a ticker");
  assert.match(degradedFooter(LIVE_SOURCES, queryLead("BTC", btc))!.text, /^Binance: Binance is not available from this location/);
  assert.equal(queryLead("BRK.B", [])?.label, "U.S. stocks");
});

test("JOURNEYS-C: a commodity name is said only where the code means that commodity", () => {
  // OKX's gold perpetual is a perpetual on gold, and says so.
  const xauPerp = row({ baseAsset: "XAU", instrumentType: "perpetual", venueId: "OKX" });
  assert.equal(rowDescription(xauPerp), "Gold / Tether perpetual");
  assert.equal(rowTypeWords(xauPerp), "perpetual crypto");
  // A crypto spot token that shares a code is never named as the commodity.
  assert.equal(rowDescription(row({ baseAsset: "XAU", venueId: "GATEIO" })), "XAU / Tether");
  assert.equal(rowDescription(row({ baseAsset: "SI", venueId: "GATEIO" })), "SI / Tether");
  assert.equal(rowDescription(row({ baseAsset: "ES", quoteAsset: "USD", venueId: "KRAKEN" })), "ES / U.S. dollar");
});

// ── DATA-06 ───────────────────────────────────────────────────────────────

test("DATA-06: 'gold', 'XAU' and 'XAUUSD' lead with OANDA XAU/USD; GOLD (Barrick) and the perpetual stay distinct", () => {
  const xau = row({ canonicalId: "instrument:v1:OANDA:commodity:XAU:USD:USD:cash", symbol: "XAU_USD", baseAsset: "XAU",
    quoteAsset: "USD", instrumentType: "commodity", venueId: "OANDA" });
  const barrick = row({ canonicalId: "instrument:v1:NYSE:stock:GOLD:USD:USD:cash", symbol: "GOLD", baseAsset: "GOLD",
    quoteAsset: "USD", instrumentType: "stock", venueId: "NYSE" });
  const perp = row({ canonicalId: "instrument:v1:KRAKEN:perpetual:XAU:USD:USD:perpetual", symbol: "PF_XAUUSD", baseAsset: "XAU",
    quoteAsset: "USD", instrumentType: "perpetual", venueId: "KRAKEN" });
  for (const q of ["gold", "GOLD", "XAU", "XAUUSD", "XAU/USD"]) {
    assert.equal(rankSearchResults([barrick, perp, xau], q)[0], xau, q);
  }
  assert.deepEqual(rankSearchResults([perp, xau, barrick], "gold").slice(1).map((item) => item.symbol).sort(), ["GOLD", "PF_XAUUSD"]);
  assert.equal(rowTypeWords(xau), "commodity", "a cash metal is not 'futures crypto'");
  assert.equal(rowTypeWords(barrick), "stock");
  assert.match(rowTypeWords(perp), /^perpetual/);
  assert.equal(rowDescription(xau), "Gold / U.S. dollar");
});
