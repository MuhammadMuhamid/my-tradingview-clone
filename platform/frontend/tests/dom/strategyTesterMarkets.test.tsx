/**
 * UX-04: the chart's Strategy Tester said "This installed strategy engine is
 * Binance Spot only" and refused every other chart, although the backtest
 * engine runs crypto spot on any venue, U.S. stocks/ETFs and OANDA FX
 * (RESBT-01/02). It now sends the canonical id, as the Research form does,
 * and refuses only what the engine refuses, in the engine's words.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { StrategyTester } from "@/components/tv/StrategyTester";
import { DEFAULT_PROPERTIES } from "@/components/tv/StrategySettingsModal";
import type { Strategy } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const strategy: Strategy = { id: 1, key: "ma_rr_v9", name: "MA + R:R", description: null, pineSource: null };

function mount(symbol: string, properties = DEFAULT_PROPERTIES) {
  return render(<StrategyTester symbol={symbol} timeframe={"15m" as never} strategies={[strategy]} strategy={strategy}
    onStrategyChange={() => {}} onOpenSettings={() => {}} properties={properties} params={{}}
    onTrades={() => {}} />);
}

function capture(): { body: Record<string, unknown> | null } {
  const seen: { body: Record<string, unknown> | null } = { body: null };
  server.routes.set("POST /api/backtests", (body) => {
    seen.body = body as Record<string, unknown>;
    return { id: "bt-1", status: "queued" };
  });
  return seen;
}

test("a Coinbase chart runs on its canonical id at Coinbase's default fee; no 'Binance Spot only'", async () => {
  const seen = capture();
  const coinbase = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
  mount(coinbase);
  assert.equal(screen.queryByText(/Binance Spot only/), null);
  const run = screen.getByRole("button", { name: "Run backtest" }) as HTMLButtonElement;
  assert.equal(run.disabled, false);
  fireEvent.click(run);
  await settle();
  assert.equal(seen.body?.symbol, coinbase);
  assert.equal("commissionPct" in (seen.body ?? {}), false, "the server applies Coinbase's own fee");
});

test("an OANDA FX chart runs; a commission the reader set is still sent", async () => {
  const seen = capture();
  const eur = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
  mount(eur, { ...DEFAULT_PROPERTIES, commissionPct: 0.02 });
  fireEvent.click(screen.getByRole("button", { name: "Run backtest" }));
  await settle();
  assert.equal(seen.body?.symbol, eur);
  assert.equal(seen.body?.commissionPct, 0.02);
});

test("a Binance pair still goes as its store ticker with the chart's commission", async () => {
  const seen = capture();
  mount("instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot");
  fireEvent.click(screen.getByRole("button", { name: "Run backtest" }));
  await settle();
  assert.equal(seen.body?.symbol, "BTCUSDT");
  assert.equal(seen.body?.commissionPct, DEFAULT_PROPERTIES.commissionPct);
});

test("a perpetual is refused in the engine's words, and nothing is sent", async () => {
  const seen = capture();
  mount("instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual");
  const run = screen.getByRole("button", { name: "Run backtest" }) as HTMLButtonElement;
  assert.equal(run.disabled, true);
  assert.match(screen.getByRole("status").textContent ?? "",
    /^Backtests run on crypto spot markets, U\.S\. stocks and ETFs, and OANDA FX and metals; .* is a perpetual futures contract\. Chart studies remain available\.$/);
  fireEvent.click(run);
  await settle();
  assert.equal(seen.body, null);
});

test("R26-D1: Capital and execution says that a built-in strategy's stops and targets fill at the bar's close", async () => {
  mount("BTCUSDT");
  fireEvent.click(screen.getByRole("button", { name: /Capital and execution/ }));
  await settle();
  const fills = document.querySelector("[data-fill-model]")?.textContent ?? "";
  assert.match(fills, /How orders fill — built-in strategy, engine default/);
  assert.match(fills, /fills at that bar's CLOSE plus adverse slippage/);
  assert.match(fills, /TradingView fills at the order price/);
});
