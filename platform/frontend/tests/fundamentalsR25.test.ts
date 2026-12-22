/**
 * R25 fundamentals: the pure pieces behind Financials / Derivatives — USD
 * notional only where exact, funding annualised on each venue's interval,
 * venues without a USD-exact figure counted out by name, chart formatting,
 * calendar/log ticks and the offered time ranges.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DerivativeInstrument, DerivativeObservation } from "../lib/api";
import { aggregateFunding, annualised, withDepth, derivativeSummary, usdNotional } from "../components/analysis/DerivativesView";
import { availableRanges, formatValue, logTicks, timeTicks } from "../components/analysis/AnalyticsChart";

const instrument = (venueId: string, quote: string, size: { value: number; unit: "base" | "quote" }, settlement: "linear" | "inverse" = "linear", multiplier = 1) => ({
  identity: { canonicalId: `instrument:v1:${venueId}:perpetual:BTC:${quote}:${quote}:perpetual`, venueId, instrumentType: "perpetual", baseAsset: "BTC",
    quoteAsset: quote, settlementAsset: settlement === "inverse" ? "BTC" : quote, series: { kind: "perpetual" } },
  listing: { providerId: venueId.toLowerCase(), providerSymbol: `BTC-${quote}`, status: "active" },
  derivative: { kind: "contract", contractSize: size, multiplier, quantityUnit: "contracts", settlement, maturity: { kind: "perpetual" } },
}) as unknown as DerivativeInstrument;

test("USD notional: venue-stated USD first; contracts × contract size (never × a repeated multiplier); stablecoins named; other quotes refused", () => {
  const gate = instrument("GATEIO", "USDT", { value: 0.0001, unit: "base" }, "linear", 0.0001);
  const r = usdNotional({ value: 366_738_482, unit: "contracts" }, gate, 45_635.4);
  assert.ok(Math.abs(r.usd! - 366_738_482 * 0.0001 * 45_635.4) < 1, "Gate's quanto multiplier is the contract size, applied once");
  assert.match(r.how, /USDT counted 1:1/);
  const inverse = instrument("OKX", "USD", { value: 100, unit: "quote" }, "inverse");
  assert.equal(usdNotional({ value: 5_020_000, unit: "contracts" }, inverse, 45_598.6).usd, 502_000_000);
  assert.equal(usdNotional({ value: 2_570, unit: "base", converted: { value: 117e6, unit: "usd" } }, instrument("KRAKEN", "USD", { value: 1, unit: "base" }), 45_620).usd, 117e6);
  assert.equal(usdNotional({ value: 10, unit: "base" }, instrument("X", "USD", { value: 1, unit: "base" }), undefined).usd, null, "no mark → no conversion");
  assert.equal(usdNotional({ value: 10, unit: "quote" }, instrument("X", "EUR", { value: 1, unit: "base" }), 1).usd, null, "EUR is not converted");
  assert.equal(usdNotional(null, gate, 1).how, "not reported");
});

test("funding annualised on the venue's interval; the summary counts out what is not USD-exact and never treats missing as zero", () => {
  assert.equal(annualised(0.0001, 8 * 3_600_000), 0.0001 * 1095 * 100);
  assert.ok(Math.abs(annualised(0.0001, 3_600_000) - 87.6) < 1e-9);
  const obs = (oi: DerivativeObservation["openInterest"], funding: DerivativeObservation["funding"], mark = 100) =>
    ({ canonicalInstrumentId: "x", providerSymbol: "x", observedAt: 0, prices: { mark }, funding, openInterest: oi, volume24h: null, basis: null, liquidation: null }) as DerivativeObservation;
  const { figures, excluded } = derivativeSummary([
    { instrument: instrument("A", "USDT", { value: 1, unit: "base" }), quote: obs({ value: 10, unit: "base" }, { rate: 0.0001, intervalMs: 8 * 3_600_000, nextFundingAt: null }) },
    { instrument: instrument("B", "EUR", { value: 1, unit: "base" }), quote: obs({ value: 5, unit: "base" }, null) },
    { instrument: instrument("C", "USD", { value: 1, unit: "base" }), quote: undefined },
  ]);
  assert.equal(figures.find((f) => f.key === "oi")!.value, "1.00 K", "R26 review 2: two fixed decimals, like the reference");
  assert.equal(figures.find((f) => f.key === "oi")!.unit, "USD");
  assert.match(String(figures.find((f) => f.key === "oi")!.sub), /1 of 3 contracts/);
  assert.equal(excluded.length, 2);
  assert.equal(figures.find((f) => f.key === "volume")!.value, "—", "no venue reported volume: shown as unavailable, not $0");
  // R26: the reference's funding figure is a rate per 8 hours; the yearly equivalent stays in its qualifier.
  assert.equal(figures.find((f) => f.key === "funding")!.value, "+0.0100%");
  assert.match(String(figures.find((f) => f.key === "funding")!.sub), /\+10\.95% a year/);
  assert.deepEqual(figures.map((f) => f.key), ["oi", "oi_volume", "funding", "volume"]);
});

test("R26 funding aggregate: OI-weighted over the venues reporting that day, per 8h; drawn only when they hold half the weight", () => {
  const D = 86_400_000, T0 = Date.UTC(2026, 0, 1);
  const s = (key: string, values: Array<number | null>, t0 = T0) => ({ key, label: key, unit: "%", axis: "left" as const, kind: "line" as const, role: "metric" as const, t0, values });
  const panel = { key: "funding", title: "", description: "", definition: "", logAllowed: false, scale: "linear" as const, defaultRange: "All" as const,
    series: [s("funding_okx", [null, 10.95, 21.9, 10.95]), s("funding_hyperliquid", [0, 0, null, null]), s("funding_deribit", [50, 50, 50, 50])], sources: ["okx"] };
  const r = aggregateFunding(panel, { OKX: 3, Hyperliquid: 1 })!;
  assert.deepEqual(r.used, ["OKX", "Hyperliquid"]);
  assert.deepEqual(r.left, ["Deribit"], "a venue without open interest has no weight and is named, not averaged in");
  const v = r.panel.series[0]!.values.map((x) => x === null ? null : Math.round(x * 1e6) / 1e6);
  // day 0: only Hyperliquid (25% of the weight) → not drawn (trimmed); day 1: (10.95×3 + 0×1)/4 = 8.2125 %/yr → /1095;
  // days 2–3: OKX alone holds 75% → its own rate.
  assert.equal(r.panel.series[0]!.t0, T0 + D);
  assert.deepEqual(v, [0.0075, 0.02, 0.01]);
  assert.equal(r.panel.series[0]!.unit, "%/8h");
  assert.match(r.panel.definition, /OKX 75%, Hyperliquid 25%/);
  assert.equal(aggregateFunding(panel, {}), null, "no weights: no aggregate (never an unweighted guess)");
});

test("chart formatting and ticks", () => {
  assert.equal(formatValue(910_491_374, "TH/s"), "910.5 EH/s");
  assert.equal(formatValue(-63.8, "%"), "−63.8%");
  assert.equal(formatValue(46_324.26, "USD", true), "$46,324.26");
  assert.equal(formatValue(932_414_495_039, "USD"), "$932.4 B");
  assert.equal(formatValue(null, "USD"), "—");
  const wide = logTicks(0.05, 200_000, 6);
  assert.ok(wide.length > 0 && wide.length <= 6 && wide.every((v) => v >= 0.05 && v <= 200_000), String(wide));
  assert.ok(logTicks(10, 1000).includes(100));
  const years = timeTicks(Date.UTC(2010, 6, 1), Date.UTC(2026, 11, 20), 8);
  assert.ok(years.every((t) => t.major && /^\d{4}$/.test(t.label)) && years.length <= 9);
  const months = timeTicks(Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 20), 12);
  assert.ok(months.some((t) => t.label === "Jul"));
  assert.deepEqual(availableRanges(181), ["1M", "3M", "All"]);
  assert.deepEqual(availableRanges(6500), ["1M", "6M", "1Y", "5Y", "All"], "R26 visual parity: the reference's presets");
});

test("R26 polish: logTicks thins from the bottom, so the highest decade always survives", () => {
  for (const [lo, hi] of [[0.045, 55_000], [0.036, 66_000], [0.001, 11_000_000], [0.3, 1_100_000]] as const) {
    const ticks = logTicks(lo, hi);
    const top = Math.max(...ticks);
    assert.ok(ticks.length >= 2 && ticks.length <= 5, String(ticks));
    assert.ok(top * 10 > hi, `top tick ${top} is within a decade of ${hi}: ${ticks}`);
  }
  assert.ok(logTicks(0.045, 55_000).includes(10_000));
});

test("R26 review M6: derivatives history charts offer the reference's presets (no 3M) and state their depth in the ⓘ", () => {
  const T0 = Date.UTC(2026, 5, 1), D = 86_400_000;
  const p = withDepth({ key: "oi_total", title: "", description: "", definition: "Def.", logAllowed: false, scale: "linear", defaultRange: "3M", sources: [],
    series: [{ key: "oi_total", label: "x", unit: "USD", axis: "left", kind: "bar", role: "metric", t0: T0, values: [null, 1, 2, null] },
      { key: "price", label: "p", unit: "USD", axis: "right", kind: "line", role: "price", t0: T0 - 10 * D, values: [1, 1] }] });
  assert.deepEqual(p.ranges, ["1M", "1Y"]);
  assert.equal(p.defaultRange, "All");
  assert.match(p.definition, /^Def\. History: 2026-06-02 to 2026-06-03 \(2 days\)/, "the measure's span, not the context price's");
});
