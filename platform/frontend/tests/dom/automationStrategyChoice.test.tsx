/**
 * R20-05 — the New automation form offers the runner's own strategies and the
 * account's saved settings, and only markets the runner actually watches.
 *
 * Owner evidence (2026-12-18 16:35): symbol / timeframe / delivery / "Buy size
 * (quote USDT)" / parameters, but no strategy choice — the form hard-coded
 * ma_rr_v9 while the server lists three automatable strategies. Strategy and
 * settings rows below are labelled fixtures; nothing is activated.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { DeploymentForm } from "@/components/DeploymentForm";
import type { SymbolInfo } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const SYMBOLS = [
  { symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", venue: "BINANCE", assetClass: "crypto_spot" },
  { symbol: "ETHBTC", baseAsset: "ETH", quoteAsset: "BTC", venue: "BINANCE", assetClass: "crypto_spot" },
  { symbol: "BTCUSDT.P", baseAsset: "BTC", quoteAsset: "USDT", venue: "BINANCE", assetClass: "crypto_derivative" },
  { symbol: "COINBASE:BTCUSD", baseAsset: "BTC", quoteAsset: "USD", venue: "COINBASE", assetClass: "crypto_spot" },
] as unknown as SymbolInfo[];

function serve(): void {
  server.routes.set("GET /api/deployments/automatable-strategies", () => ({ keys: ["ma_rr_v9", "srtrend_v10"] }));
  server.routes.set("GET /api/strategies", () => [
    { id: 1, key: "ma_rr_v9", name: "MA risk/reward v9 (fixture)", description: null, pineSource: null },
    { id: 2, key: "srtrend_v10", name: "SR trend v10 (fixture)", description: null, pineSource: null },
    { id: 3, key: "msb_st", name: "MSB research only (fixture)", description: null, pineSource: null },
  ]);
  server.routes.set("GET /api/strategies/srtrend_v10/configs", () => [
    { id: "cfg-1", strategyId: 2, name: "My SR 1h (fixture)", symbol: "ETHBTC", timeframe: "1h",
      params: { fixtureParam: 7 }, isDefault: false, createdAt: "", updatedAt: "" },
  ]);
  server.routes.set("GET /api/strategies/ma_rr_v9/configs", () => []);
  server.routes.set("POST /api/deployments", () => ({ id: "x" }));
}

test("strategy choice lists only automatable strategies; a saved setting prefills and the request names both", async () => {
  serve();
  render(<DeploymentForm symbols={SYMBOLS} onCreated={() => undefined} />);
  await settle(4);
  const strategy = screen.getByLabelText(/^Strategy/) as HTMLSelectElement;
  assert.deepEqual([...strategy.options].map((o) => o.textContent),
    ["MA risk/reward v9 (fixture)", "SR trend v10 (fixture)"], "research-only strategies are never offered");
  // Only Binance Spot rows: the runner watches Binance Spot klines.
  const symbol = screen.getByLabelText(/^Symbol/) as HTMLSelectElement;
  assert.deepEqual([...symbol.options].map((o) => o.value), ["BTCUSDT", "ETHBTC"]);
  assert.ok(screen.getByText("Buy size (USDT)"));

  fireEvent.change(strategy, { target: { value: "srtrend_v10" } });
  await settle(4);
  const saved = screen.getByLabelText(/^Saved settings/) as HTMLSelectElement;
  fireEvent.change(saved, { target: { value: "cfg-1" } });
  await settle(2);
  assert.equal(symbol.value, "ETHBTC");
  assert.equal((screen.getByLabelText(/^Timeframe/) as HTMLSelectElement).value, "1h");
  // The size is in the selected pair's quote, not a fixed USDT.
  assert.ok(screen.getByText("Buy size (BTC)"));

  fireEvent.click(screen.getByRole("button", { name: "Create automation" }));
  await settle(4);
  const writes = server.callsTo("/api/deployments").filter((call) => call.method === "POST");
  assert.equal(writes.length, 1);
  const sent = writes[0]!.body as { strategyKey: string; configId?: string; symbol: string; timeframe: string;
    delivery: string; params: Record<string, unknown> };
  assert.equal(sent.strategyKey, "srtrend_v10");
  assert.equal(sent.configId, "cfg-1");
  assert.equal(sent.symbol, "ETHBTC");
  assert.equal(sent.timeframe, "1h");
  assert.equal(sent.delivery, "paper");
  assert.equal(sent.params.fixtureParam, 7);
  // Creating never activates: no activation call is made by the form.
  assert.equal(server.calls.filter((c) => /activate|resume/.test(c.path)).length, 0);
});

test("an unreadable strategy list keeps the previous single strategy, never an empty choice", async () => {
  server.routes.set("GET /api/deployments/automatable-strategies", () => new Response("{}", { status: 503 }));
  server.routes.set("POST /api/deployments", () => ({ id: "x" }));
  render(<DeploymentForm symbols={SYMBOLS} onCreated={() => undefined} />);
  await settle(4);
  const strategy = screen.getByLabelText(/^Strategy/) as HTMLSelectElement;
  assert.deepEqual([...strategy.options].map((o) => o.value), ["ma_rr_v9"]);
});
