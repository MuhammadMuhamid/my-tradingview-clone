/*
 * R20-10: an optional bid/ask readout in the status line, from the authorised
 * quote feed the bid/ask lines already read (Binance's public book ticker).
 * A quote, labelled as one; never made up from candles; "No live quote" when
 * the stream is not live. Offered only where that feed exists; off by default.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, settle } from "./harness/env";
import { BidAskReadout } from "@/components/CandleChart";
import { ChartSettingsModal } from "@/components/tv/ChartSettingsModal";
import { DEFAULT_CHART_SETTINGS, normalizeChartSettings, type ChartSettings } from "@/lib/chartSettings";
import { DEFAULT_PRICE_SCALE } from "@/lib/priceScale";

beforeEach(() => resetBrowser());
after(() => closeBrowser());

const fmt = (n: number) => n.toFixed(2);

test("a live quote reads bid, spread and ask, with its source and age on hover", () => {
  const view = render(<BidAskReadout quote={{ bid: 100.1, ask: 100.3, at: 5_000, source: "Binance" }} format={fmt} now={7_000} />);
  const el = view.container.querySelector<HTMLElement>("[data-bid-ask]")!;
  assert.equal(el.getAttribute("data-bid-ask"), "live");
  assert.equal(el.textContent, "Bid 100.10 · 0.20 · Ask 100.30");
  assert.match(el.title, /Binance/);
  assert.match(el.title, /2s ago/);
  assert.match(el.title, /not a trade/);
});

test("R22-02: a quote past the freshness bound keeps its age beside it and is never called live", () => {
  const view = render(<BidAskReadout quote={{ bid: 1.0841, ask: 1.0843, at: 5_000, source: "OANDA" }}
    format={(n) => n.toFixed(4)} now={5_000 + 45_000} />);
  const el = view.container.querySelector<HTMLElement>("[data-bid-ask]")!;
  assert.equal(el.getAttribute("data-bid-ask"), "stale");
  assert.match(el.textContent ?? "", /45s ago$/);
  assert.match(el.title, /OANDA/);
  assert.match(el.title, /not current/);
});

test("no quote is said, not invented", () => {
  const view = render(<BidAskReadout quote={null} format={fmt} />);
  const el = view.container.querySelector<HTMLElement>("[data-bid-ask]")!;
  assert.equal(el.getAttribute("data-bid-ask"), "none");
  assert.equal(el.textContent, "No live quote");
  assert.doesNotMatch(el.textContent ?? "", /\d/);
});

test("off by default; the Status line row is offered only where the feed answers", async () => {
  assert.equal(normalizeChartSettings({}).statusBidAsk, false);
  const changes: ChartSettings[] = [];
  const dialog = (hasBidAsk: boolean) => (
    <ChartSettingsModal open onClose={() => {}} symbol="BTCUSDT" interval="1h" chartType="candles"
      scale={DEFAULT_PRICE_SCALE} onScale={() => {}} onReset={() => {}} initialTab="status" hasBidAsk={hasBidAsk}
      settings={DEFAULT_CHART_SETTINGS} onSettings={(next) => changes.push(next)} />
  );
  const none = render(dialog(false));
  await settle();
  assertAbsent(screen.queryByRole("checkbox", { name: "Bid and ask" }), "a row for a feed that is not there");
  none.unmount();
  render(dialog(true));
  await settle();
  fireEvent.click(screen.getByRole("checkbox", { name: "Bid and ask" }));
  await settle();
  assert.equal(changes.at(-1)?.statusBidAsk, true);
  assert.equal(changes.at(-1)?.bidAskLines, "hidden", "the readout and the price lines are separate choices");
});
