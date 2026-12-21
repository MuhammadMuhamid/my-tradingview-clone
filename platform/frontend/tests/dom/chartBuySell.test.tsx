/**
 * R22-02 — Buy/Sell on the chart's status line, and actual quotes beyond Binance.
 *
 * Owner evidence (EVIDENCE/owner/01_TS_brush.png): the chart had no Buy/Sell,
 * and bid/ask existed only for Binance, which this network cannot reach.
 *
 *  - Each side opens the EXISTING ticket for the pane's exact instrument with
 *    that side selected — the PAPER ticket outside Binance Spot, the Execution
 *    Bot's manual ticket on Binance Spot — on first open, on an already open
 *    ticket, and on every switch. Nothing is submitted until the ticket's own
 *    button is pressed; no Bot or execution route is ever reached from paper.
 *  - Quotes come from the instrument's own authorised feed (venue ticker,
 *    OANDA relay, Binance book ticker) or are honestly absent. Never from a
 *    last trade, never crossed, never stale-as-live.
 *
 * Every server answer below is a labelled fixture; the venue stream is the
 * harness's `FakeSocket`, fed frames by hand.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { advance, closeBrowser, FakeSocket, render, resetBrowser, server, settle } from "./harness/env";
import { idFor } from "./harness/market";
import { mountChart } from "./harness/chart";
import { BidAskReadout, ChartTradeButtons } from "@/components/tv/ChartQuoteTrade";
import { WorkstationOrderTicket } from "@/components/tv/WorkstationOrderTicket";
import { ManualTradingPanel } from "@/components/tv/ManualTradingPanel";
import { useChartQuote } from "@/lib/useChartQuote";
import type { TicketSideRequest, TradeSide } from "@/lib/chartQuote";
import type { RelayQuote, RelayStatus } from "@/lib/marketStream";
import type { ManualPosition, ManualTradingState } from "@/lib/api";
import { loadSession, resetSessionForTests } from "@/lib/session";
import { ChartSettingsModal } from "@/components/tv/ChartSettingsModal";
import { DEFAULT_CHART_SETTINGS, normalizeChartSettings, type ChartSettings } from "@/lib/chartSettings";
import { DEFAULT_PRICE_SCALE } from "@/lib/priceScale";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const fmt = (n: number) => n.toFixed(2);
const BTC_CB = idFor("COINBASE", "BTC", "USD");
const BTC_PERP = idFor("BINANCE", "BTC", "USD", "perpetual");
const EURUSD = idFor("OANDA", "EUR", "USD", "fx_pair");
const AAPL = idFor("NASDAQ", "AAPL", "USD", "stock");

/** No request may reach the Bot or any execution route from the paper path. */
function assertNoExecutionCalls(): void {
  const execution = server.calls.filter((c) => /\/api\/(manual-trading|spot-execution|derivative-execution|equity-execution|traditional-execution|bot)\b/.test(c.path));
  assert.deepEqual(execution, [], "the paper ticket never contacts the Bot or an execution route");
}

// ── the buttons ─────────────────────────────────────────────────────────────

test("Sell and Buy name the side and the instrument, say the ticket's mode, and only ever ask to open the ticket", async () => {
  const sides: [string, TradeSide][] = [];
  render(<ChartTradeButtons symbol={BTC_CB} onSide={(s, side) => sides.push([s, side])} quote={null}
    showQuote={false} format={fmt} />);
  const sell = screen.getByRole("button", { name: "Sell BTCUSD" });
  const buy = screen.getByRole("button", { name: "Buy BTCUSD" });
  assert.match(sell.title, /Nothing is sent until you place the order there/);
  // R24 C: the mode is said on the ticket and in each side's description, not as a badge per quote.
  assert.match(sell.title, /PAPER order ticket/);
  assert.equal(document.querySelector("[data-trade-mode]")?.getAttribute("data-trade-mode"), "Paper");
  assert.equal(document.body.textContent?.includes("Paper"), false, "no PAPER badge beside the quote");
  fireEvent.click(sell); fireEvent.click(buy); fireEvent.click(buy);
  assert.deepEqual(sides, [[BTC_CB, "SELL"], [BTC_CB, "BUY"], [BTC_CB, "BUY"]]);
  assert.equal(server.calls.filter((c) => c.method !== "GET").length, 0, "a side click sends nothing");
});

test("a view-only market shows both sides disabled with the reason; Binance Spot says the Bot's mode", () => {
  const sides: TradeSide[] = [];
  const view = render(<ChartTradeButtons symbol={BTC_PERP} onSide={(_s, side) => sides.push(side)} quote={null}
    showQuote={false} format={fmt} />);
  const sell = screen.getByRole("button", { name: /^Sell .* \(view only\)$/ }) as HTMLButtonElement;
  assert.equal(sell.disabled, true);
  assert.match(sell.title, /Derivatives are view only/);
  fireEvent.click(sell);
  assert.deepEqual(sides, []);
  assert.equal(document.querySelector("[data-trade-mode]")?.getAttribute("data-trade-mode"), "View only");
  view.unmount();
  render(<ChartTradeButtons symbol="SOLUSDT" onSide={() => {}} botMode="Dry run" quote={null} showQuote={false} format={fmt} />);
  assert.equal(document.querySelector("[data-trade-mode]")?.getAttribute("data-trade-mode"), "Dry run");
  assert.match(screen.getByRole("button", { name: "Buy SOLUSDT" }).title, /Dry run order ticket/);
});

test("with Bid and ask on, a current quote rides on the sides; a stale or missing one never does", () => {
  const now = 1_000_000;
  const quote = { bid: 100.1, ask: 100.3, at: now - 2_000, source: "Coinbase Exchange" };
  const view = render(<ChartTradeButtons symbol={BTC_CB} onSide={() => {}} quote={quote} showQuote format={fmt} now={now} />);
  const priceOf = (side: string) => document.querySelector(`[data-trade-side=${side}] [data-trade-price]`)?.textContent;
  assert.equal(priceOf("SELL"), "100.10", "sell hits the bid");
  assert.equal(priceOf("BUY"), "100.30", "buy lifts the ask");
  assert.equal(document.querySelector("[data-trade-spread]")?.textContent, "0.20");
  assert.match(document.querySelector<HTMLElement>("[data-trade-spread]")!.title, /Coinbase Exchange/);
  view.rerender(<ChartTradeButtons symbol={BTC_CB} onSide={() => {}} quote={quote} showQuote format={fmt} now={now + 60_000} />);
  assert.equal(priceOf("SELL"), undefined);
  assert.equal(document.querySelector("[data-trade-spread]"), null);
  // R24 C: a stale quote is a compact status with its age; its last prices and time are on hover/focus only.
  const stale = document.querySelector<HTMLElement>("[data-bid-ask]")!;
  assert.equal(stale.getAttribute("data-bid-ask"), "stale");
  assert.equal(stale.textContent, "Stale 62s");
  assert.equal(stale.tabIndex, 0, "its reason is reachable by keyboard");
  assert.match(stale.getAttribute("data-help") ?? "", /Last bid 100\.10 \/ ask 100\.30 from Coinbase Exchange/);
  view.rerender(<ChartTradeButtons symbol={BTC_CB} onSide={() => {}} quote={null} reason="Waiting (fixture)."
    showQuote format={fmt} now={now} />);
  const none = document.querySelector<HTMLElement>("[data-bid-ask]")!;
  assert.equal(none.textContent, "No quote");
  assert.equal(none.getAttribute("data-help"), "Waiting (fixture).");
  // The sides keep their size: a dash where the price would be, never a price from elsewhere.
  assert.equal(document.querySelector("[data-trade-side=BUY]")?.textContent, "—Buy");
  view.rerender(<ChartTradeButtons symbol={BTC_CB} onSide={() => {}} quote={quote} showQuote={false} format={fmt} now={now} />);
  assert.equal(priceOf("BUY"), undefined, "Bid and ask off: plain sides, no quote anywhere");
  assert.equal(document.querySelector("[data-bid-ask]"), null);
});

// ── actual quotes, per feed ─────────────────────────────────────────────────

function Probe({ symbol, relay }: { symbol: string; relay?: { quote: RelayQuote | null; status: RelayStatus | null } }) {
  const state = useChartQuote(symbol, { enabled: true, ...(relay ? { relay } : {}) });
  return <BidAskReadout quote={state.quote} reason={state.reason} format={fmt} />;
}
const readout = (): HTMLElement => document.querySelector<HTMLElement>("[data-bid-ask]")!;
const venueSockets = () => FakeSocket.opened.filter((socket) => socket.url.includes("fixture.invalid"));

/** R23 A3: the venue's REST ticker snapshot (through this app's server), set per test. */
function snapshotTicker(values: Record<string, number>, quoteObservedAt?: number, observedAt = Date.now()) {
  server.routes.set("GET /api/market/v1/tickers", (_body, url) => ({
    contractVersion: "market.v1", errors: [], missing: [],
    providers: [{ providerId: "coinbase-spot", observations: (url.searchParams.get("instruments") ?? "").split(",").map((id) => ({
      canonicalInstrumentId: id, providerSymbol: "X", observedAt, values,
      ...(quoteObservedAt !== undefined ? { quoteObservedAt } : {}),
      freshness: { state: "fresh", ageMs: 0 } })) }],
  }));
}

test("Coinbase: the venue's own ticker bid/ask, one shared socket for two readers, and no quote from a last trade", async () => {
  snapshotTicker({ last: 77010.5 });   // the snapshot has no book either: only the stream can quote here
  render(<><Probe symbol={BTC_CB} /><Probe symbol={BTC_CB} /></>);
  await settle(6);
  assert.equal(readout().getAttribute("data-bid-ask"), "none");
  assert.equal(venueSockets().length, 1, "one subscription, shared");
  const socket = venueSockets()[0]!;
  act(() => socket.open());
  act(() => socket.deliver({ type: "ticker", product_id: "BTC-USD", price: "77010.50", time: new Date().toISOString() }));
  await settle(2);
  assert.equal(readout().getAttribute("data-bid-ask"), "none", "a last trade is not a quote");
  assert.match(readout().title, /carries no bid and ask/);
  act(() => socket.deliver({ type: "ticker", product_id: "BTC-USD", price: "77010.50", best_bid: "77010.00", best_ask: "77011.00",
    time: new Date().toISOString() }));
  await settle(2);
  const all = [...document.querySelectorAll<HTMLElement>("[data-bid-ask]")];
  assert.deepEqual(all.map((el) => el.getAttribute("data-bid-ask")), ["live", "live"]);
  assert.equal(all[0]!.textContent, "Bid 77010.00 · 1.00 · Ask 77011.00");
  assert.match(all[0]!.title, /Coinbase Exchange/);
  act(() => socket.deliver({ type: "ticker", product_id: "BTC-USD", price: "1", best_bid: "77012.00", best_ask: "77011.00",
    time: new Date().toISOString() }));
  await settle(2);
  assert.equal(readout().getAttribute("data-bid-ask"), "none", "a crossed book is not shown as a spread");
});

test("R23 A3: a silent trade stream is backed by the venue's book snapshot, with the BOOK's time — never a last trade, never one-sided", async () => {
  const now = Date.now();
  // Coinbase's /ticker: bid/ask are the book as of the response; `time` is a trade 3 minutes old.
  snapshotTicker({ last: 59.99, bid: 59.98, ask: 59.99, mid: 59.985 }, now - 500, now - 180_000);
  render(<Probe symbol={BTC_CB} />);
  await settle(6);
  assert.equal(readout().getAttribute("data-bid-ask"), "live", "the book is current although no trade printed");
  assert.equal(readout().textContent, "Bid 59.98 · 0.01 · Ask 59.99");
  assert.match(readout().title, /Coinbase Exchange \(book snapshot\)/);
  const asked = server.calls.filter((c) => c.path.startsWith("/api/market/v1/tickers")).length;
  assert.equal(asked, 1, "one snapshot read on subscribe, not one per render");
  // Review MEDIUM-2: while the stream stays silent the book is re-read every 10 s, not every 20.
  await act(async () => { await advance(10_050); });
  await settle(2);
  assert.equal(server.calls.filter((c) => c.path.startsWith("/api/market/v1/tickers")).length, 2,
    "a silent stream is backed every 10 s");
  cleanup();

  // A backend without the book's own time: the trade time stands, so an old one is shown stale, never live.
  snapshotTicker({ last: 59.99, bid: 59.98, ask: 59.99 }, undefined, now - 180_000);
  render(<Probe symbol={BTC_CB} />);
  await settle(6);
  assert.equal(readout().getAttribute("data-bid-ask"), "stale");
  cleanup();

  // One side only, or crossed: no quote is made up.
  snapshotTicker({ last: 59.99, bid: 59.98 }, now);
  render(<Probe symbol={BTC_CB} />);
  await settle(6);
  assert.equal(readout().getAttribute("data-bid-ask"), "none");
  cleanup();
  snapshotTicker({ last: 59.99, bid: 60.5, ask: 59.99 }, now);
  render(<Probe symbol={BTC_CB} />);
  await settle(6);
  assert.equal(readout().getAttribute("data-bid-ask"), "none");
});

test("R24: a trade frame replayed on (re)subscribe is shown at its own old time and never holds off the book snapshot", async () => {
  // Its own Coinbase product (fixture), so this file's earlier BTC-USD socket cannot be reused.
  const SOL_CB = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
  server.routes.set(`GET /api/market/v1/stream/${encodeURIComponent(SOL_CB)}`, () => ({
    contractVersion: "market.v1", canonicalId: SOL_CB, providerId: "coinbase-spot", providerSymbol: "SOL-USDT", interval: "1m",
    request: { origins: ["wss://fixture.invalid"], path: "", requiresBootstrapToken: false,
      subscribeMessage: JSON.stringify({ type: "subscribe", product_ids: ["SOL-USDT"], channels: ["ticker", "heartbeat"] }) } }));
  // The snapshot first has no book, so only the stream can quote.
  snapshotTicker({ last: 59.99 });
  render(<Probe symbol={SOL_CB} />);
  await settle(6);
  const socket = venueSockets()[0]!;
  act(() => socket.open());
  // Coinbase replays the LAST TRADE's ticker on subscribe: a thin pair's can be a minute old.
  act(() => socket.deliver({ type: "ticker", product_id: "SOL-USDT", price: "59.99", best_bid: "59.97",
    best_ask: "59.99", time: new Date(Date.now() - 60_000).toISOString() }));
  // A heartbeat proves the socket open and says nothing about the market.
  act(() => socket.deliver({ type: "heartbeat", product_id: "SOL-USDT", sequence: 1, last_trade_id: 1,
    time: new Date().toISOString() }));
  await settle(2);
  assert.equal(readout().getAttribute("data-bid-ask"), "stale", "a minute-old bid/ask is never shown as live");
  // The book is current: the next 5 s check reads it although a frame arrived just now.
  snapshotTicker({ last: 59.99, bid: 59.98, ask: 59.99 }, Date.now());
  const before = server.calls.filter((c) => c.path.startsWith("/api/market/v1/tickers")).length;
  await advance(5_050);
  await settle(2);
  assert.equal(server.calls.filter((c) => c.path.startsWith("/api/market/v1/tickers")).length, before + 1);
  assert.equal(readout().getAttribute("data-bid-ask"), "live");
  assert.equal(readout().textContent, "Bid 59.98 · 0.01 · Ask 59.99");
  assert.match(readout().title, /Coinbase Exchange \(book snapshot\)/);
});

test("R23 A3: Sell/Buy are quote controls — the current bid and ask ride on them in their own action colours", () => {
  const now = Date.now();
  const quote = { bid: 59.7, ask: 59.71, at: now, source: "Coinbase Exchange" };
  render(<ChartTradeButtons symbol={BTC_CB} onSide={() => {}} quote={quote} showQuote format={fmt} now={now} />);
  const sell = document.querySelector<HTMLElement>("[data-trade-side=SELL]")!;
  const buy = document.querySelector<HTMLElement>("[data-trade-side=BUY]")!;
  assert.equal(sell.querySelector("[data-trade-price]")!.textContent, "59.70");
  assert.equal(buy.querySelector("[data-trade-price]")!.textContent, "59.71");
  assert.equal(document.querySelector("[data-trade-spread]")!.textContent, "0.01");
  assert.match(sell.className, /border-sell/, "SELL is the sell red");
  assert.match(sell.innerHTML, /text-sell/);
  assert.match(buy.className, /border-buy/, "BUY is the action blue, not the candle colour");
  assert.match(buy.innerHTML, /text-buy/);
  assert.doesNotMatch(buy.className, /text-up|border-up/);
  assert.equal(buy.getAttribute("aria-label"), "Buy BTCUSD at 59.71");
  // R24 C: the order is Sell · spread · Buy, as one row.
  const row = document.querySelector<HTMLElement>("[data-chart-trade]")!;
  assert.equal(row.textContent, "59.70Sell0.0159.71Buy");
});

test("review LOW-2: a frame without both sides never wipes a valid quote; LOW-1: a new market never shows the last one's", async () => {
  const seen: { symbol: string; bid: number | null }[] = [];
  function Recorder({ symbol }: { symbol: string }) {
    const state = useChartQuote(symbol, { enabled: true });
    seen.push({ symbol, bid: state.quote?.bid ?? null });
    return <BidAskReadout quote={state.quote} reason={state.reason} format={fmt} />;
  }
  // Its own Coinbase product (fixture), so this file's earlier BTC-USD socket cannot be reused.
  const ETH_CB = "instrument:v1:COINBASE:spot:ETH:USD:USD:spot";
  server.routes.set(`GET /api/market/v1/stream/${encodeURIComponent(ETH_CB)}`, () => ({
    contractVersion: "market.v1", canonicalId: ETH_CB, providerId: "coinbase-spot", providerSymbol: "ETH-USD", interval: "1m",
    request: { origins: ["wss://fixture.invalid"], path: "", requiresBootstrapToken: false,
      subscribeMessage: JSON.stringify({ type: "subscribe", product_ids: ["ETH-USD"], channels: ["ticker"] }) } }));
  const view = render(<Recorder symbol={ETH_CB} />);
  await settle(6);
  const socket = venueSockets()[0]!;
  act(() => socket.open());
  act(() => socket.deliver({ type: "ticker", product_id: "ETH-USD", price: "77010.50", best_bid: "77010.00", best_ask: "77011.00",
    time: new Date().toISOString() }));
  await settle(2);
  assert.equal(readout().getAttribute("data-bid-ask"), "live");
  act(() => socket.deliver({ type: "ticker", product_id: "ETH-USD", price: "77012.00", time: new Date().toISOString() }));
  await settle(2);
  assert.equal(readout().getAttribute("data-bid-ask"), "live", "a last-only frame keeps the last full quote");
  assert.equal(readout().textContent, "Bid 77010.00 · 1.00 · Ask 77011.00");
  const OTHER = "instrument:v1:KRAKEN:spot:ETH:USD:USD:spot";
  view.rerender(<Recorder symbol={OTHER} />);
  await settle(4);
  assert.deepEqual(seen.filter((row) => row.symbol === OTHER && row.bid !== null), [],
    "no render ever paired the new market with the previous market's bid");
  assert.equal(readout().getAttribute("data-bid-ask"), "none");
});

test("a venue whose stream has no bid/ask says so; a U.S. stock has no quote feed and asks for none", async () => {
  snapshotTicker({ last: 77050 });
  const view = render(<Probe symbol={BTC_PERP} />);
  await settle(6);
  const socket = venueSockets()[0]!;
  act(() => socket.open());
  act(() => socket.deliver({ e: "24hrMiniTicker", E: Date.now(), s: "BTCUSD", c: "77050.00", o: "76000" }));
  await settle(2);
  assert.equal(readout().getAttribute("data-bid-ask"), "none");
  assert.match(readout().title, /Binance's stream for this market carries no bid and ask/);
  view.unmount();
  render(<Probe symbol={AAPL} />);
  await settle(4);
  assert.equal(readout().getAttribute("data-bid-ask"), "none");
  assert.match(readout().title, /IEX trades only/);
  assert.equal(server.calls.filter((c) => c.path.includes(encodeURIComponent(AAPL)) && c.path.includes("/stream/")).length, 0);
});

test("OANDA: the relay's own bid/ask while live; market closed and a mid-only frame are said, never quoted", async () => {
  const status = (state: RelayStatus["state"], reason = "fixture"): RelayStatus =>
    ({ state, reasonCode: state, reason, lastUpdateAt: Date.now() - 60_000, feed: "OANDA practice (fixture)", delaySeconds: 0 });
  const quote = { observedAt: Date.now(), bid: 1.0841, ask: 1.0843, mid: 1.0842 };
  const view = render(<Probe symbol={EURUSD} relay={{ quote, status: status("market_closed", "Market closed") }} />);
  await settle(2);
  assert.equal(readout().getAttribute("data-bid-ask"), "none");
  assert.match(readout().title, /^Market closed/);
  view.rerender(<Probe symbol={EURUSD} relay={{ quote: { observedAt: Date.now(), mid: 1.0842 }, status: status("live") }} />);
  await settle(2);
  assert.equal(readout().getAttribute("data-bid-ask"), "none", "a mid is not a bid and an ask");
  view.rerender(<Probe symbol={EURUSD} relay={{ quote, status: status("live") }} />);
  await settle(2);
  assert.equal(readout().getAttribute("data-bid-ask"), "live");
  assert.equal(readout().textContent, "Bid 1.08 · 0.00 · Ask 1.08");
  assert.match(readout().title, /OANDA/);
  view.rerender(<Probe symbol={EURUSD} relay={{ quote: { ...quote, observedAt: Date.now() - 5 * 60_000 }, status: status("live") }} />);
  await settle(2);
  assert.equal(readout().getAttribute("data-bid-ask"), "stale", "a quote replayed on connect keeps its own age");
  assert.equal(server.calls.filter((c) => c.path.startsWith("/api/market/v1/stream/")).length, 0,
    "the relay quote rides the pane's existing stream; no second subscription");
});

// ── the PAPER ticket opens on the chosen side ───────────────────────────────

const ASSUMPTIONS = { feeRatePct: 0.1, referenceMaxAgeMs: 180000,
  separation: "PAPER only (fixture).", reference: "Last fully closed 1-minute bar (fixture).", freshness: "Within 3 minutes (fixture).",
  fees: "0.1% per side (fixture).", slippage: "No slippage (fixture).", limit: "Crossed at submission only (fixture).",
  sizing: "Paper cash is not limited (fixture).", position: "Long only (fixture)." };
const REFERENCE = { price: 2000, basis: "last_close", barOpenAt: Date.UTC(2026, 11, 16, 15, 29), barCloseAt: Date.UTC(2026, 11, 16, 15, 30),
  ageMs: 20_000, source: "Coinbase Exchange" };

function paperFixtures(order: (body: Record<string, unknown>) => Response | object): void {
  server.routes.set(`GET /api/market/v1/instrument/${encodeURIComponent(BTC_CB)}`, () => ({
    contractVersion: "market.v1", providerId: "coinbase", providerSymbol: "BTC-USD",
    instrument: { identity: { canonicalId: BTC_CB, venueId: "COINBASE", instrumentType: "spot", baseAsset: "BTC", quoteAsset: "USD",
      settlementAsset: "USD", assetClass: "crypto", series: { kind: "spot" } }, listing: { status: "active" }, currency: "USD",
    derivative: null, execution: { availability: { paper: false, testnet: false, live: false }, directions: { long: true, short: false } } },
  }));
  server.routes.set("GET /api/shariah/status", () => ({ symbol: "BTCUSD", mode: "off",
    shariah: { mode: "off", policyVersion: null, assetId: null, baseAsset: "BTC", effectiveStatus: "REVIEW", publicationId: null },
    buyAllowed: true, buyBlockedReason: null, sellAllowed: true }));
  server.routes.set("GET /api/paper-trading/state", () => ({ environment: "PAPER", assumptions: ASSUMPTIONS,
    positions: [{ instrumentId: BTC_CB, qty: 0.5, costBasis: 1001, entryPrice: 2000, openedAt: Date.now() }], orders: [] }));
  server.routes.set("GET /api/paper-trading/quote", (_b, url) => ({ environment: "PAPER", instrument: url.searchParams.get("instrument"),
    side: url.searchParams.get("side"), reference: REFERENCE, assumptions: ASSUMPTIONS }));
  server.routes.set("POST /api/paper-trading/orders", (body) => order(body as Record<string, unknown>));
}
const pressed = (name: "BUY" | "SELL") =>
  document.querySelector(`[data-paper-ticket] [aria-label="Order side"] button[aria-pressed="true"]`)?.textContent === name;
const quoteSides = () => server.calls.filter((c) => c.path.startsWith("/api/paper-trading/quote"))
  .map((c) => new URL(c.path, "http://fixture").searchParams.get("side"));

test("PAPER: the chosen side on first open, on an open ticket, on every switch — and nothing is placed until the ticket's own button", async () => {
  const sent: Record<string, unknown>[] = [];
  paperFixtures((body) => { sent.push(body); return new Response(JSON.stringify({ environment: "PAPER", replayed: false,
    order: { id: 9, instrumentId: BTC_CB, side: body.side, orderType: "MARKET", quantity: 0.5, limitPrice: null, reference: REFERENCE,
      feeRatePct: 0.1, status: "filled", fillPrice: 2000, fillQuantity: 0.5, quoteAmount: 1000, fee: 1, realisedPnl: -2,
      positionQtyAfter: 0, detail: null, createdAt: Date.now() }, position: null, assumptions: ASSUMPTIONS }), { status: 201 }); });
  const request = (side: TradeSide, seq: number): TicketSideRequest => ({ side, symbol: BTC_CB, seq });
  const view = render(<WorkstationOrderTicket instrument={BTC_CB} requestedSide={request("SELL", 1)} />);
  await settle(6);
  assert.ok(pressed("SELL"), "opened on Sell");
  assert.deepEqual(quoteSides(), ["SELL"], "the sell reference (bid side) was asked for, never a buy first");
  view.rerender(<WorkstationOrderTicket instrument={BTC_CB} requestedSide={request("BUY", 2)} />);
  await settle(4);
  assert.ok(pressed("BUY"), "an open ticket switches to Buy");
  view.rerender(<WorkstationOrderTicket instrument={BTC_CB} requestedSide={request("SELL", 3)} />);
  await settle(4);
  assert.ok(pressed("SELL"));
  fireEvent.click(screen.getByRole("button", { name: "BUY" }));
  await settle(2);
  view.rerender(<WorkstationOrderTicket instrument={BTC_CB} requestedSide={request("SELL", 3)} />);
  await settle(2);
  assert.ok(pressed("BUY"), "a request already applied never overrides the operator's own later choice");
  view.rerender(<WorkstationOrderTicket instrument={BTC_CB} requestedSide={request("SELL", 4)} />);
  await settle(4);
  assert.ok(pressed("SELL"), "choosing Sell again on the chart is news");
  assert.equal(sent.length, 0, "no side change ever submits");
  assert.equal((screen.getByRole("button", { name: "Place paper sell" }) as HTMLButtonElement).disabled, true,
    "nothing is filled in for the operator");
  fireEvent.change(screen.getByLabelText(/Quantity \(BTC\)/), { target: { value: "0.5" } });
  fireEvent.click(screen.getByRole("button", { name: "Place paper sell" }));
  await settle(6);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0]!.instrument, sent[0]!.side, sent[0]!.orderType, sent[0]!.quantity], [BTC_CB, "SELL", "MARKET", "0.5"]);
  assert.match(document.querySelector("[data-paper-result]")?.textContent ?? "", /Paper SELL filled: 0\.5 BTC at 2,000\.00/);
  assertNoExecutionCalls();
});

// ── the Binance ticket (Execution Bot) opens on the chosen side ─────────────

const position = (id: string, quantity: number): ManualPosition => ({
  id, exchangeAccountId: "acct-test", pair: "SOLUSDT", status: "active", entryPrice: 150,
  currentPrice: 151, quantity, quoteSpent: 50, pnlUsdt: 0, pnlPct: 0,
  manualTpPrice: null, manualSlPrice: null, protectionType: null, protectionState: null,
  createdAt: "2026-11-09T10:00:00.000Z", closedAt: null, closedReason: null,
});
function botFixtures(positions: ManualPosition[]): Record<string, unknown>[] {
  const state: ManualTradingState = {
    enabled: true, mainnetEnabled: false, dryRun: true, mixed: false, tradingHalted: false,
    accounts: [{ id: "acct-test", name: "Testnet", exchange: "binance", marketType: "spot", testnet: true, mode: "testnet" }],
    orders: [], positions,
    protection: { type: "bot-managed", exchangeResting: false, note: "", polling: true, haltedBy: null, mainnetPositionsChecked: false },
  };
  server.routes.set("GET /api/manual-trading/state", () => state);
  server.routes.set("GET /api/manual-trading/account-state", () => ({
    symbol: "SOLUSDT", simulated: true, base: { asset: "SOL", free: 1.2, locked: 0 }, quote: { asset: "USDT", free: 1000, locked: 0 },
    rules: { lotStep: 0.01, minQty: 0.01, priceTick: 0.01, minNotional: 1 },
  }));
  const orders: Record<string, unknown>[] = [];
  server.routes.set("POST /api/manual-trading/orders", (body) => { orders.push(body as Record<string, unknown>); return { id: "o1" }; });
  return orders;
}
const sideTab = (side: "BUY" | "SELL") => screen.getByRole("button", { name: new RegExp(`^${side}`) });

test("Bot ticket: Sell preselects the one open position exactly as its SELL tab does; Buy switches back; nothing is ordered", async () => {
  const orders = botFixtures([position("pos-a", 0.375)]);
  await loadSession();
  const request = (side: TradeSide, seq: number): TicketSideRequest => ({ side, symbol: "SOLUSDT", seq });
  const view = render(<ManualTradingPanel symbol="SOLUSDT" onStateChange={() => {}} requestedSide={request("SELL", 1)} />);
  await settle(8);
  assert.equal(sideTab("SELL").getAttribute("aria-pressed"), "true");
  assert.equal((screen.getByLabelText(/Position to sell/) as HTMLSelectElement).value, "pos-a");
  view.rerender(<ManualTradingPanel symbol="SOLUSDT" onStateChange={() => {}} requestedSide={request("BUY", 2)} />);
  await settle(3);
  assert.equal(sideTab("BUY").getAttribute("aria-pressed"), "true");
  assert.ok(screen.getByLabelText("Quote amount"), "the BUY form, as its own tab shows it");
  view.rerender(<ManualTradingPanel symbol="SOLUSDT" onStateChange={() => {}} requestedSide={request("SELL", 3)} />);
  await settle(3);
  assert.equal(sideTab("SELL").getAttribute("aria-pressed"), "true");
  assert.equal(orders.length, 0, "a side never submits; Review and Confirm remain the only way");
});

// ── on the chart itself ─────────────────────────────────────────────────────

test("on the chart: the status line's Sell opens the ticket on Sell, and Buy switches the already open ticket", async () => {
  botFixtures([]);
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, providers: { google: false, signups: true },
    user: { id: "22222222-2222-4222-8222-222222222222", email: "user@example.test", displayName: "user", avatarUrl: null,
      role: "user", onboarded: true, hasPassword: true, passwordManagedByServer: false, googleLinked: false,
      createdAt: "2026-10-16T00:00:00.000Z" },
  }));
  await loadSession();
  const chart = await mountChart();
  await settle(6);
  const strip = chart.pane(0).querySelector<HTMLElement>("[data-chart-trade]");
  assert.ok(strip, "Buy/Sell are on the status line by default");
  fireEvent.click(strip!.querySelector<HTMLElement>("[data-trade-side=SELL]")!);
  await settle(8);
  assert.equal(sideTab("SELL").getAttribute("aria-pressed"), "true", "the ticket opened on Sell");
  fireEvent.click(chart.pane(0).querySelector<HTMLElement>("[data-chart-trade] [data-trade-side=BUY]")!);
  await settle(4);
  assert.equal(sideTab("BUY").getAttribute("aria-pressed"), "true", "the open ticket switched to Buy");
  assert.equal(server.calls.filter((c) => c.method === "POST" && c.path.includes("orders")).length, 0);
});

test("Settings → Status line offers `Buy/sell buttons` only to an account that can trade, on by default", async () => {
  assert.equal(normalizeChartSettings({}).statusBuySell, true);
  assert.equal(normalizeChartSettings({ statusBuySell: false }).statusBuySell, false);
  const changes: ChartSettings[] = [];
  const dialog = (hasBuySell: boolean) => (
    <ChartSettingsModal open onClose={() => {}} symbol={BTC_CB} interval="1h" chartType="candles"
      scale={DEFAULT_PRICE_SCALE} onScale={() => {}} onReset={() => {}} initialTab="status" hasBuySell={hasBuySell}
      settings={DEFAULT_CHART_SETTINGS} onSettings={(next) => changes.push(next)} />
  );
  const none = render(dialog(false));
  await settle();
  assert.equal(screen.queryByRole("checkbox", { name: "Buy/sell buttons" }), null);
  none.unmount();
  render(dialog(true));
  await settle();
  const row = screen.getByRole("checkbox", { name: "Buy/sell buttons" }) as HTMLInputElement;
  assert.equal(row.checked, true);
  fireEvent.click(row);
  await settle();
  assert.equal(changes.at(-1)?.statusBuySell, false);
});

test("review MEDIUM-1: a chart side is one-shot — reopening the Trade panel later opens on the default side, unprefilled", async () => {
  botFixtures([position("pos-a", 0.375)]);
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, providers: { google: false, signups: true },
    user: { id: "22222222-2222-4222-8222-222222222222", email: "user@example.test", displayName: "user", avatarUrl: null,
      role: "user", onboarded: true, hasPassword: true, passwordManagedByServer: false, googleLinked: false,
      createdAt: "2026-10-16T00:00:00.000Z" },
  }));
  await loadSession();
  const chart = await mountChart();
  await settle(6);
  fireEvent.click(chart.pane(0).querySelector<HTMLElement>("[data-chart-trade] [data-trade-side=SELL]")!);
  await settle(8);
  assert.equal(sideTab("SELL").getAttribute("aria-pressed"), "true");
  assert.equal((screen.getByLabelText(/Position to sell/) as HTMLSelectElement).value, "pos-a", "setup: the Sell click prefilled");
  const rail = () => document.querySelector<HTMLElement>('button[aria-label="Manual order"][aria-pressed]')!;
  fireEvent.click(rail()); // close the Trade panel
  await settle(4);
  assert.equal(document.querySelector('[aria-label="Order side"]'), null, "setup: the ticket closed");
  fireEvent.click(rail()); // reopen it from the rail: nobody chose a side this time
  await settle(8);
  assert.equal(sideTab("BUY").getAttribute("aria-pressed"), "true", "the old Sell is not replayed");
  assert.equal(screen.queryByLabelText(/Position to sell/), null, "no whole-position sell is prefilled unprompted");
  fireEvent.click(chart.pane(0).querySelector<HTMLElement>("[data-chart-trade] [data-trade-side=SELL]")!);
  await settle(6);
  assert.equal(sideTab("SELL").getAttribute("aria-pressed"), "true", "a new click is still honoured");
  assert.equal(server.calls.filter((c) => c.method === "POST" && c.path.includes("orders")).length, 0);
});

test("review MEDIUM-1: each ticket reports the request it applied, so the workspace can consume it", async () => {
  paperFixtures(() => ({}));
  const used: number[] = [];
  const view = render(<WorkstationOrderTicket instrument={BTC_CB} requestedSide={{ side: "SELL", symbol: BTC_CB, seq: 7 }}
    onSideUsed={(seq) => used.push(seq)} />);
  await settle(4);
  assert.deepEqual(used, [7], "applied by the initial state, still consumed");
  view.rerender(<WorkstationOrderTicket instrument={BTC_CB} requestedSide={{ side: "BUY", symbol: BTC_CB, seq: 8 }}
    onSideUsed={(seq) => used.push(seq)} />);
  await settle(4);
  assert.deepEqual(used, [7, 8]);
  assert.ok(pressed("BUY"));
});

test("R24b: a venue whose quote STREAM the server refuses (Binance.US) is quoted from its REST book snapshot, and says the server's reason when there is none", async () => {
  const refuse = () => new Response(JSON.stringify({ error: "Binance.US live stream is not connected in this build; quotes refresh by REST" }),
    { status: 422, headers: { "content-type": "application/json" } });
  for (const key of [`GET /api/market/v1/stream/${encodeURIComponent(BTC_CB)}`, `GET /api/market/v1/stream/${BTC_CB}`]) {
    server.routes.set(key, refuse);
  }
  const now = Date.now();
  server.routes.set("GET /api/market/v1/tickers", (_body, url) => ({
    contractVersion: "market.v1", errors: [], missing: [],
    providers: [{ providerId: "binanceus-spot", observations: (url.searchParams.get("instruments") ?? "").split(",").map((id) => ({
      canonicalInstrumentId: id, providerSymbol: "BTCUSDT", observedAt: now, quoteObservedAt: now - 300,
      values: { last: 45890, bid: 45885.36, ask: 45890.97 }, freshness: { state: "fresh", ageMs: 0 } })) }],
  }));
  render(<Probe symbol={BTC_CB} />);
  await settle(6);
  assert.equal(readout().getAttribute("data-bid-ask"), "live", "the venue's own REST bid/ask is the quote");
  assert.equal(readout().textContent, "Bid 45885.36 · 5.61 · Ask 45890.97");
  assert.match(readout().title, /Binance\.US \(REST snapshot\)/);
  assert.equal(venueSockets().length, 0, "no stream is opened for a refused venue");
  cleanup();

  // No book in the snapshot: nothing is derived from `last`, and the server's reason is shown.
  server.routes.set("GET /api/market/v1/tickers", (_body, url) => ({
    contractVersion: "market.v1", errors: [], missing: [],
    providers: [{ providerId: "binanceus-spot", observations: (url.searchParams.get("instruments") ?? "").split(",").map((id) => ({
      canonicalInstrumentId: id, providerSymbol: "BTCUSDT", observedAt: now, values: { last: 45890 },
      freshness: { state: "fresh", ageMs: 0 } })) }],
  }));
  render(<Probe symbol={BTC_CB} />);
  await settle(6);
  assert.equal(readout().getAttribute("data-bid-ask"), "none");
  assert.match(readout().title, /Binance\.US live stream is not connected in this build/);
});
