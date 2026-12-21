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
  // The reference's labels and value style ("906.70 B" + a small "USD").
  assert.deepEqual(primary.map((f) => f.label), ["Market capitalization", "Fully diluted market cap", "Circulating supply", "Max supply"]);
  assert.deepEqual([primary[0]!.value, primary[0]!.unit, primary[2]!.value, primary[3]!.value], ["900.00\u2009B", "USD", "20.12\u2009M", "21.00\u2009M"]);
  assert.equal(dom.value, "53.84%");
  // R26 review C1: the reference's fully diluted market cap = price × MAX supply (45,000 × 21 M), not CoinGecko's total-supply FDV.
  const fdmc = primary.find((f) => f.key === "fdv")!;
  assert.equal(fdmc.value, "945.00\u2009B");
  assert.match(fdmc.sub as string, /max supply/);
  assert.match(fdmc.help!, /CoinGecko's own FDV uses total supply instead: \$900 B/);
  const noMax = financialFigures({ ...analysis, facts: analysis.facts.map((x) => x.key === "max_supply" ? { ...x, value: null } : x) } as CryptoAnalysis);
  assert.equal(noMax.primary.find((f) => f.key === "fdv")!.value, "900.00\u2009B", "no maximum: CoinGecko's FDV, said so");
  assert.match(noMax.primary.find((f) => f.key === "fdv")!.help!, /total supply/);
  assert.equal(secondary.find((f) => f.key === "ath_drawdown")!.tone, "down");
  assert.equal(secondary.find((f) => f.key === "ath_drawdown")!.value, "−64.50%");
  assert.equal(secondary.find((f) => f.key === "mcap_tvl")!.missing, "not meaningful for Bitcoin", "unavailable is explained, not zero");
});

const panel = (key: string, extra: Partial<Panel> = {}): Panel => ({ key, title: key, description: "", definition: "", logAllowed: false, scale: "linear",
  defaultRange: "All", sources: [], series: [{ key, label: key, unit: "%", axis: "left", kind: "area", role: "metric", t0: 0, values: [0, -10] }], ...extra });

test("Financials order (R26 visual parity): the reference's order, extras after; nothing moved into a missing chart's slot", () => {
  const noDom = orderFinancialPanels([panel("market_cap"), panel("supply"), panel("drawdown"), panel("mvrv"), panel("tvl"), panel("models"), panel("mvrv_z")]);
  assert.deepEqual(noDom.map((p) => p.key), ["drawdown", "mvrv_z", "mvrv", "tvl", "models", "market_cap", "supply"]);
  const withDom = orderFinancialPanels([panel("market_cap"), panel("dominance"), panel("drawdown"), panel("sopr"), panel("supply_in_profit"), panel("new_one")]);
  assert.deepEqual(withDom.map((p) => p.key), ["dominance", "drawdown", "supply_in_profit", "sopr", "market_cap", "new_one"], "an unnamed panel is kept, last");
  // An older server's drawdown (no tone) still wears the loss colour.
  const dd = noDom[0]!.series[0]!;
  assert.equal(dd.tone, "loss");
  assert.equal(seriesColour(dd, 0), "var(--ts-negative)");
});

test("liquidations (R26 visual parity, as the reference draws them): long liquidations up in the gain colour, short down in the loss colour", () => {
  const bar = (key: string, tone: "up" | "down") => ({ key, label: key, unit: "USD", axis: "left" as const, kind: "bar" as const, role: "metric" as const, tone, t0: 0, values: [1] });
  assert.equal(seriesColour(bar("liq_long", "up"), 0), "var(--ts-positive)");
  assert.equal(seriesColour(bar("liq_short", "down"), 1), "var(--ts-negative)");
});

test("Seasonals summary: the year in progress against the complete-year average on the same date; part-years counted, never averaged", async () => {
  const { seasonalSummary, averagePath } = await import("../lib/analysis/seasonality");
  const year = (y: number, pcts: number[], flags: string[] = [], returnPct: number | null = pcts[pcts.length - 1]!) => ({
    year: y, basis: "prior_year_close", basisClose: 100, basisDate: `${y - 1}-12-31`, firstDate: `${y}-01-01`, lastDate: `${y}-12-31`,
    points: pcts.map((pct, i) => ({ x: i * 100, date: `${y}-0${i + 1}-01`, pct })), flags, returnPct: flags.length ? null : returnPct, missingDays: 0,
  }) as unknown as import("../lib/analysis/seasonality").YearPath;
  const full = [year(2023, [0, 10, 20, 40]), year(2024, [0, -10, -20, -30])];
  const part = year(2022, [0, 5], ["starts_late"]);
  const cur = year(2026, [0, 30], ["current_year"]);
  const s = seasonalSummary([part, ...full, cur], full, averagePath(full));
  assert.deepEqual(s.current, { year: 2026, pct: 30, asOf: "2026-02-01", x: 100 });
  assert.equal(s.averageAtDate, 0, "mean of +10 and −10 on the same date");
  assert.deepEqual(s.best, { year: 2023, pct: 40 });
  assert.deepEqual(s.worst, { year: 2024, pct: -30 });
  assert.deepEqual(s.complete, [2023, 2024]);
  assert.deepEqual(s.partial, [2022]);
  assert.equal(s.up, 1);
});

test("an /analysis link opens the section it names, even when the listing lacks it (the view then states why) — never a different view", async () => {
  const { initialAnalysisView } = await import("../components/analysis/AnalysisWorkspace");
  const { instrumentView } = await import("../lib/analysis/workspace");
  const SOL = "instrument:v1:COINBASE:spot:SOL:USD:USD:spot";
  assert.equal(initialAnalysisView({ symbol: SOL, section: "ownership" } as never), "ownership");
  const entry = instrumentView(SOL, "ownership");
  if (!entry.available) assert.ok(entry.reason, "an unavailable view carries its reason for the notice");
  assert.equal(initialAnalysisView({ symbol: SOL } as never), "technicals");
});

test("R26 review M1–M3: reference blocks stay in place — a missing chart becomes a 'Not available' slot with the server's reason; slotted reasons leave the footer", async () => {
  const { resolveLayout } = await import("../components/analysis/analysisKit");
  const { FINANCIAL_LAYOUT } = await import("../components/analysis/AssetFactsView");
  const { ONCHAIN_LAYOUT } = await import("../components/analysis/OnchainView");
  const un = (key: string) => ({ key, title: key, reason: `why ${key}` });
  const r = resolveLayout([panel("drawdown"), panel("mvrv_z"), panel("mvrv"), panel("tvl"), panel("models"), panel("market_cap"), panel("supply")],
    [un("dominance_history"), un("supply_in_profit"), un("sopr"), un("nvt"), un("fdv_history")], FINANCIAL_LAYOUT);
  assert.deepEqual(r.blocks.map((b) => b.kind === "panels" ? b.panels.map((p) => p.key).join("+") : `slot:${b.block.slot!.title}`),
    ["slot:Market cap dominance", "drawdown", "mvrv_z+mvrv", "slot:Supply in profit", "slot:Spent output profit ratio (SOPR)", "tvl",
      "slot:Valuation vs. network activity", "models"]);
  assert.deepEqual(r.blocks.map((b) => b.full), [false, false, true, false, false, true, true, true], "the reference's pairs are kept");
  assert.equal(r.blocks[0]!.kind === "slot" && r.blocks[0]!.reason, "why dominance_history");
  assert.deepEqual(r.rest.map((p) => p.key), ["market_cap", "supply"], "this product's extras after the reference's blocks");
  assert.deepEqual([...r.slotted].sort(), ["dominance_history", "nvt", "sopr", "supply_in_profit"], "fdv_history stays under Not shown");
  // Network: [Transaction count | Large transactions] stays a pair; a block with neither a panel nor a reason is skipped.
  const n = resolveLayout([panel("address_activity"), panel("fees"), panel("transactions"), panel("miner_revenue"), panel("puell")],
    [un("large_transactions"), un("new_addresses")], ONCHAIN_LAYOUT.network);
  assert.deepEqual(n.blocks.map((b) => [b.kind, b.full]), [["panels", false], ["panels", false], ["panels", false], ["slot", false], ["panels", true]]);
  assert.deepEqual((n.blocks[4] as { panels: Panel[] }).panels.map((p) => p.key), ["puell", "miner_revenue"], "the reference's tab order");
  // A half block without its partner spans the row (no empty half).
  const o = resolveLayout([panel("addresses_with_balance")], [], ONCHAIN_LAYOUT.ownership);
  assert.equal(o.blocks.length, 1); assert.equal(o.blocks[0]!.full, true);
});
