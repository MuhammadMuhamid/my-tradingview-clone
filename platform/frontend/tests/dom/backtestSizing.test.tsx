import {after, beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {fireEvent, screen, within} from "@testing-library/react";
import {closeBrowser, render, resetBrowser, server, settle} from "./harness/env";
import {BacktestForm} from "@/components/BacktestForm";
import {INTERVAL_VALUES, type Strategy, type SymbolInfo} from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);
const symbols = [{symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", priceTick: 0.01, qtyStep: 0.01, minNotional: 5, isActive: true, venue: "BINANCE", assetClass: "crypto_spot"}] as SymbolInfo[];
const strategies: Strategy[] = [{id: 1, key: "ma_rr_v9", name: "MA + R:R", description: null, pineSource: null}];

test("fixed cash and equity sizing send canonical request inputs and all native intervals are selectable", async () => {
  let payload: Record<string, unknown> | null = null;
  server.routes.set("POST /api/backtests", (body) => { payload = body as Record<string, unknown>; return {id: "run-1"}; });
  render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => {}} />);
  // Run waits for the server's market answer (here: none, so the form proceeds on its own default).
  await settle();
  const timeframe = screen.getByLabelText("Timeframe");
  assert.deepEqual(within(timeframe).getAllByRole("option").map(o => (o as HTMLOptionElement).value), [...INTERVAL_VALUES]);
  fireEvent.change(screen.getByLabelText("Initial capital"), {target: {value: "500"}});
  fireEvent.change(screen.getByLabelText(/^Cash per entry/), {target: {value: "200"}});
  fireEvent.change(timeframe, {target: {value: "1d"}});
  fireEvent.click(screen.getByRole("button", {name: /Run backtest|Queue backtest/}));
  await settle();
  assert.equal(((payload as Record<string, unknown> | null)?.params as Record<string, unknown>).qty_cash, 200);
  assert.equal((payload as Record<string, unknown> | null)?.timeframe, "1d");
  fireEvent.change(screen.getByLabelText(/^Position size/), {target: {value: "equity"}});
  fireEvent.change(screen.getByLabelText(/^Equity per entry/), {target: {value: ""}});
  assert.equal((screen.getByLabelText(/^Position size/) as HTMLSelectElement).value, "equity");
  fireEvent.click(screen.getByRole("button", {name: /Run backtest|Queue backtest/}));
  assert.ok(screen.getByText(/Enter an equity percentage greater than 0/));
  fireEvent.change(screen.getByLabelText(/^Equity per entry/), {target: {value: "25"}});
  fireEvent.click(screen.getByRole("button", {name: /Run backtest|Queue backtest/}));
  await settle();
  assert.equal(((payload as Record<string, unknown> | null)?.params as Record<string, unknown>).qty_pct_equity, 25);
});

test("the Symbol field names each market by its ticker, as the chart and Stress do", () => {
  // A canonical identity (`instrument:v1:…`) used to render through
  // `displaySymbol` as `BINANCE:SOL/USDT · SPOT`, truncated in a 207px field.
  const canonical = [
    {...symbols[0]!, symbol: "SOLUSDT", baseAsset: "SOL", canonicalId: "instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot"},
    {...symbols[0]!, symbol: "BTCUSDT", canonicalId: null},
  ] as SymbolInfo[];
  render(<BacktestForm symbols={canonical} strategies={strategies} onQueued={() => {}} />);
  const field = screen.getByLabelText("Symbol");
  // RESBT-01: the last entry is the "Search all markets…" action, not a market.
  const options = (within(field).getAllByRole("option") as HTMLOptionElement[])
    .filter((o) => o.value !== "__search_all_markets__");
  assert.deepEqual(options.map((o) => o.textContent), ["SOLUSDT", "BTCUSDT"]);
  assert.deepEqual(options.map((o) => o.value), ["SOLUSDT", "BTCUSDT"], "the value sent is unchanged");
  for (const o of options) assert.doesNotMatch(o.textContent ?? "", /BINANCE:|·|\//);
});

/*
 * RESBT-01: on a server Binance refuses (HTTP 451) the form starts on a
 * market this server can read, charged that venue's fee, and says so.
 */
const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const KRAKEN = "instrument:v1:KRAKEN:spot:XBT:USD:USD:spot";
const markets = (state: "reachable" | "refused_here") => ({
  binance: {provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state,
    sentence: state === "reachable" ? null : "Binance refuses market-data requests from this server's location.", detail: null, checkedAt: ""},
  suggestions: [
    {symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE", venueLabel: "Coinbase", providerId: "coinbase-spot"},
    {symbol: KRAKEN, label: "Kraken BTC/USD", venueId: "KRAKEN", venueLabel: "Kraken", providerId: "kraken-spot"},
  ],
  defaultMarket: state === "reachable" ? null : {symbol: COINBASE, label: "Coinbase BTC/USD", venueId: "COINBASE",
    venueLabel: "Coinbase", providerId: "coinbase-spot", reason: "Binance refuses market-data requests from this server's location, so Coinbase BTC/USD is chosen instead."},
  fees: {
    BINANCE: {venueId: "BINANCE", takerPct: 0.1, basis: "Binance Spot regular-user taker", source: "https://www.binance.com/en/fee/schedule", checked: "2026-12-15"},
    COINBASE: {venueId: "COINBASE", takerPct: 0.6, basis: "Coinbase Exchange $0–10K tier taker", source: "https://help.coinbase.com/", checked: "2026-12-15"},
    KRAKEN: {venueId: "KRAKEN", takerPct: 0.8, basis: "Kraken Pro Tier 1 ($0–2.5K) spot taker", source: "https://www.kraken.com/pro/fees", checked: "2026-12-15"},
  },
});

test("on a 451 host the form starts on Coinbase at Coinbase's fee and sends its exact id", async () => {
  let payload: Record<string, unknown> | null = null;
  server.routes.set("GET /api/optimizer/runs/markets", () => markets("refused_here"));
  server.routes.set("POST /api/backtests", (body) => { payload = body as Record<string, unknown>; return {id: "run-2"}; });
  render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => {}} />);
  await settle();
  const field = screen.getByLabelText(/^Symbol/) as HTMLSelectElement;
  assert.equal(field.value, COINBASE);
  // The field shows the ticker; the group names the venue (UI contract: never the canonical id).
  assert.equal(field.selectedOptions[0]!.textContent, "BTCUSD");
  assert.equal((field.selectedOptions[0]!.parentElement as HTMLOptGroupElement).label, "Coinbase · readable from this server");
  assert.ok(screen.getByText(/so Coinbase BTC\/USD is chosen instead/));
  assert.equal((screen.getByLabelText(/^Commission % per fill/) as HTMLInputElement).value, "0.6");
  assert.ok(screen.getByText(/Charged: 0\.6% per fill, Coinbase's default \(Coinbase Exchange \$0–10K tier taker\)/));
  fireEvent.click(screen.getByRole("button", {name: /Run backtest/}));
  await settle();
  assert.equal((payload as Record<string, unknown> | null)?.symbol, COINBASE);
  // Not sent: the server charges the venue's own default (review F4).
  assert.equal("commissionPct" in (payload as unknown as Record<string, unknown>), false);
});

test("Run waits until the server has said which market it can read (no quick click on the built-in Binance default)", async () => {
  let answer: (v: unknown) => void = () => {};
  let posted = 0;
  server.routes.set("GET /api/optimizer/runs/markets", () => new Promise((resolve) => { answer = resolve; }));
  server.routes.set("POST /api/backtests", () => { posted += 1; return {id: "run-3"}; });
  render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => {}} />);
  await settle();
  const run = screen.getByRole("button", {name: /Finding a market this server can read/}) as HTMLButtonElement;
  assert.equal(run.disabled, true);
  fireEvent.click(run);
  await settle();
  assert.equal(posted, 0, "nothing queued while the default is unknown");
  answer(markets("refused_here"));
  await settle();
  assert.equal((screen.getByLabelText(/^Symbol/) as HTMLSelectElement).value, COINBASE);
  assert.equal((screen.getByRole("button", {name: /^Run backtest$/}) as HTMLButtonElement).disabled, false);
});

test("changing the market sets that venue's fee, and a typed fee is said to be the reader's", async () => {
  server.routes.set("GET /api/optimizer/runs/markets", () => markets("refused_here"));
  render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => {}} />);
  await settle();
  fireEvent.change(screen.getByLabelText(/^Symbol/), {target: {value: KRAKEN}});
  const fee = screen.getByLabelText(/^Commission % per fill/) as HTMLInputElement;
  assert.equal(fee.value, "0.8");
  assert.ok(screen.getByText(/Charged: 0\.8% per fill, Kraken's default \(Kraken Pro Tier 1/));
  fireEvent.change(fee, {target: {value: "0.25"}});
  assert.ok(screen.getByText(/Charged: 0\.25% per fill, your figure\. Kraken's default is 0\.8%/));
  fireEvent.change(screen.getByLabelText(/^Symbol/), {target: {value: "BTCUSDT"}});
  assert.equal((screen.getByLabelText(/^Commission % per fill/) as HTMLInputElement).value, "0.1");
});

test("with Binance reachable the form keeps its Binance default", async () => {
  server.routes.set("GET /api/optimizer/runs/markets", () => markets("reachable"));
  render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => {}} />);
  await settle();
  assert.equal((screen.getByLabelText(/^Symbol/) as HTMLSelectElement).value, "BTCUSDT");
  assert.equal((screen.getByLabelText(/^Commission % per fill/) as HTMLInputElement).value, "0.1");
});

test("a market the engine cannot run is refused before anything is sent", async () => {
  let posted = false;
  server.routes.set("POST /api/backtests", () => { posted = true; return {id: "x"}; });
  const preset = {id: "p", strategyId: 1, symbol: "instrument:v1:CME:future:ES:USD:USD:dated-20270319", timeframe: "1d",
    startTime: "2026-01-01T00:00:00Z", endTime: "2026-02-01T00:00:00Z", params: {qty_cash: 100}, initialCapital: 1000,
    commissionPct: 0.1, slippageTicks: 2, holdoutFraction: null} as never;
  render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => {}} preset={preset} />);
  await settle();
  assert.ok(screen.getAllByText(/Backtests run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX and metals; .* is a dated futures contract\./).length > 0);
  fireEvent.click(screen.getByRole("button", {name: /Run backtest/}));
  await settle();
  assert.equal(posted, false);
});

/*
 * Review F4: the form used to send Binance's 0.1 % for any market until the
 * market list answered — or always, when it failed. A commission is now sent
 * only when the reader typed one; otherwise the server applies the venue's.
 */
test("with no market list, the form sends no commission and says the server applies the venue's default", async () => {
  let payload: Record<string, unknown> | null = null;
  server.routes.set("GET /api/optimizer/runs/markets", () => new Response(JSON.stringify({error: "market list unavailable"}), {status: 503, headers: {"content-type": "application/json"}}));
  server.routes.set("POST /api/backtests", (body) => { payload = body as Record<string, unknown>; return {id: "run-3"}; });
  render(<BacktestForm symbols={symbols} strategies={strategies} onQueued={() => {}} />);
  await settle();
  assert.equal((screen.getByLabelText(/^Commission % per fill/) as HTMLInputElement).value, "");
  assert.ok(screen.getByText(/Charged: Binance's default fee, set by the server when the run is queued\./));
  fireEvent.click(screen.getByRole("button", {name: /Run backtest/}));
  await settle();
  assert.ok(payload, "the run was queued");
  assert.equal("commissionPct" in (payload as unknown as Record<string, unknown>), false, "no fee was assumed");

  // A typed figure is the reader's, and is sent as typed.
  fireEvent.change(screen.getByLabelText(/^Commission % per fill/), {target: {value: "0.3"}});
  fireEvent.click(screen.getByRole("button", {name: /Run backtest/}));
  await settle();
  assert.equal((payload as Record<string, unknown> | null)?.commissionPct, 0.3);
});
