/**
 * R26 §2 Financials: the headline group (capitalization, FDV, circulating and maximum supply) is separate from
 * the secondary figures (nothing dropped), dominance is labelled as today's share, and the charts that answer a
 * question lead — a drawdown always reads as a loss.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CryptoAnalysis, Panel } from "../lib/analysis/types";
import { financialFigures, keyFigures, orderFinancialPanels } from "../components/analysis/AssetFactsView";
import { seriesColour } from "../components/analysis/AnalyticsChart";

const fact = (key: string, value: number | null, extra: Record<string, unknown> = {}) =>
  ({ key, label: key, value, unit: key.includes("supply") ? "BTC" : "USD", source: "CoinGecko", asOf: null, ...extra });
const analysis = {
  identity: { entryId: "BTC", entryName: "Bitcoin" },
  facts: [fact("market_cap", 9e11), fact("fdv", 9e11), fact("circulating_supply", 20.12e6), fact("total_supply", 20.12e6), fact("max_supply", 21e6),
    fact("price_aggregate", 45_000), fact("rank", 1), fact("volume_24h", 2e10), fact("dominance", 53.84), fact("ath", 126_080, { note: "on 2025-10-06" }),
    fact("ath_drawdown", -64.5), fact("tvl", 5.2e8), fact("mcap_tvl", null, { reason: "not meaningful for Bitcoin" })],
  sources: [], unavailable: [],
} as unknown as CryptoAnalysis;

test("Financials figures: four headline figures, the rest secondary; nothing dropped; dominance is today's share", () => {
  const { primary, secondary } = financialFigures(analysis);
  assert.deepEqual(primary.map((f) => f.key), ["market_cap", "fdv", "circulating_supply", "max_supply"]);
  assert.deepEqual(secondary.map((f) => f.key), ["volume_24h", "dominance", "ath_drawdown", "ath", "tvl", "mcap_tvl"]);
  assert.equal(keyFigures(analysis).length, 10, "every R25 figure still present (plus the all-time high on its own)");
  const dom = secondary.find((f) => f.key === "dominance")!;
  assert.match(dom.label, /today/);
  assert.equal(dom.value, "53.84%");
  assert.equal(primary.find((f) => f.key === "fdv")!.sub, "at max supply $945 B");
  assert.equal(secondary.find((f) => f.key === "ath_drawdown")!.tone, "down");
  assert.equal(secondary.find((f) => f.key === "mcap_tvl")!.missing, "not meaningful for Bitcoin", "unavailable is explained, not zero");
});

const panel = (key: string, extra: Partial<Panel> = {}): Panel => ({ key, title: key, description: "", definition: "", logAllowed: false, scale: "linear",
  defaultRange: "All", sources: [], series: [{ key, label: key, unit: "%", axis: "left", kind: "area", role: "metric", t0: 0, values: [0, -10] }], ...extra });

test("Financials order: dominance (only when a real history came) then drawdown lead; market cap is never the dominance chart", () => {
  const noDom = orderFinancialPanels([panel("market_cap"), panel("supply"), panel("drawdown"), panel("mvrv"), panel("tvl")]);
  assert.deepEqual(noDom.lead.map((p) => p.key), ["drawdown", "mvrv"]);
  assert.deepEqual(noDom.rest.map((p) => p.key), ["market_cap", "supply", "tvl"]);
  const withDom = orderFinancialPanels([panel("market_cap"), panel("dominance"), panel("drawdown"), panel("mvrv")]);
  assert.deepEqual(withDom.lead.map((p) => p.key), ["dominance", "drawdown"]);
  assert.deepEqual(withDom.rest.map((p) => p.key), ["mvrv", "market_cap"]);
  // An older server's drawdown (no tone) still wears the loss colour.
  const dd = noDom.lead[0]!.series[0]!;
  assert.equal(dd.tone, "loss");
  assert.equal(seriesColour(dd, 0), "var(--ts-negative)");
});
