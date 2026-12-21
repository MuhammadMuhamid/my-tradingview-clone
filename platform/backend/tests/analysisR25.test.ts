/**
 * R25 analysis panels: Coin Metrics Community parsing and caching, the
 * definitional formulas (drawdown, realized price, Puell, hashprice, exchange
 * share), capability rules (mining only for proof-of-work; refusals with the
 * reason), derivatives history (funding interval measured and annualised,
 * venues never summed, partial days dropped) and the routes over a stubbed
 * network. No real network: fixtures are shaped like the providers'
 * observed answers (read 2026-12-21).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { CM_ASSETS, coinMetricsEnabled, coinMetricsOffReason, createCoinMetrics, parseCmRows } from "../src/analysis/coinMetrics";
import { BTC_GENESIS_MS, buildFinancialPanels, buildNetworkPanels, buildOwnershipPanels, drawdownFromHigh, mvrvZScore, normalizeChainFees, powerLawModel, stockToFlowModel } from "../src/analysis/onchainAnalysis";
import { DAY_MS, toDaily, trailingMean, type Point } from "../src/analysis/panels";
import {
  annualise, buildDerivativesHistory, fundingIntervalMs, parseGateStats, parseOkxOiVolume,
  parseHtxOi, parseKrakenOi, parseKrakenMark, parseOkxLiquidations, liquidationWindow, sumLiquidations, sumOnCommonDays,
} from "../src/analysis/derivativesHistory";
import { instrumentAnalysisRoutes } from "../src/api/routes/instrumentAnalysis";
import type { Fetcher } from "../src/analysis/sourceCache";

const D0 = Date.UTC(2026, 0, 1);
const days = (n: number, f: (i: number) => number, from = D0): Point[] => Array.from({ length: n }, (_, i) => [from + i * DAY_MS, f(i)]);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ── Coin Metrics ───────────────────────────────────────────────────────────

test("Coin Metrics rows: string decimals → numbers, null skipped (a gap, not zero), next page only on its own host", () => {
  const { data, next } = parseCmRows({ data: [
    { asset: "btc", time: "2026-12-19T00:00:00.000000000Z", PriceUSD: "46000.5", AdrActCnt: null },
    { asset: "btc", time: "2026-12-20T00:00:00.000000000Z", PriceUSD: "46324.26", AdrActCnt: "520055" },
  ], next_page_url: "https://evil.example/v4/x" }, ["PriceUSD", "AdrActCnt"]);
  assert.deepEqual(data.PriceUSD, [[Date.UTC(2026, 11, 19), 46000.5], [Date.UTC(2026, 11, 20), 46324.26]]);
  assert.deepEqual(data.AdrActCnt, [[Date.UTC(2026, 11, 20), 520055]]);
  assert.equal(next, null, "a next page off the Coin Metrics host is never followed");
  assert.throws(() => parseCmRows({ error: { type: "forbidden" } }, ["PriceUSD"]), /no data rows/);
});

test("Coin Metrics: one request per asset, cached; only catalogued community metrics are asked; can be switched off", async () => {
  const urls: string[] = [];
  const fetcher: Fetcher = async (url) => { urls.push(url); return json({ data: [{ time: "2026-12-20T00:00:00Z", PriceUSD: "1" }] }); };
  const cm = createCoinMetrics({ fetcher });
  await cm.read(CM_ASSETS.SOL!);
  await cm.read(CM_ASSETS.SOL!);
  assert.equal(urls.length, 1, "second read is served from the cache");
  assert.match(urls[0]!, /assets=sol&metrics=PriceUSD,CapMrktEstUSD&frequency=1d&page_size=10000/);
  assert.equal(CM_ASSETS.BTC!.proofOfWork, true);
  assert.equal(CM_ASSETS.ETH!.proofOfWork, false, "Ethereum is proof of stake: no mining metrics");
  assert.ok(!CM_ASSETS.ETH!.metrics.includes("HashRate"));
  assert.equal(coinMetricsEnabled({ ANALYSIS_PERSONAL_USE: "1", COINMETRICS_COMMUNITY: "off" }), false);
  assert.equal(coinMetricsEnabled({ ANALYSIS_PERSONAL_USE: "1" }), true);
  // R26-B2: CC BY-NC data is not read unless the owner's personal-use flag is set (code default OFF).
  assert.equal(coinMetricsEnabled({}), false);
  assert.match(coinMetricsOffReason({}), /ANALYSIS_PERSONAL_USE=1/);
});

// ── formulas ───────────────────────────────────────────────────────────────

test("daily series: gaps stay null; mean/sum/last per day; trailing mean needs a full window of consecutive days", () => {
  const d = toDaily([[D0, 1], [D0 + 2 * DAY_MS, 3], [D0 + 2 * DAY_MS + 3_600_000, 5]], "mean")!;
  assert.deepEqual(d.values, [1, null, 4]);
  assert.deepEqual(toDaily([[D0, 1], [D0 + 1000, 2]], "sum")!.values, [3]);
  assert.deepEqual(trailingMean(days(4, (i) => i + 1), 3).map((p) => p[1]), [2, 3]);
  // A missing day breaks the window.
  assert.deepEqual(trailingMean([[D0, 1], [D0 + DAY_MS, 2], [D0 + 3 * DAY_MS, 3]], 3), []);
});

test("drawdown is measured from the running daily high, 0 at a new high", () => {
  const dd = drawdownFromHigh([[D0, 100], [D0 + DAY_MS, 50], [D0 + 2 * DAY_MS, 200], [D0 + 3 * DAY_MS, 150]]);
  assert.deepEqual(dd.map((p) => p[1]), [0, -50, 0, -25]);
});

test("financial panels: realized price = price ÷ MVRV the same day; CoinGecko's year when Coin Metrics has no cap; refusals listed", () => {
  const cm = { PriceUSD: days(3, () => 100), CapMVRVCur: days(3, (i) => [2, 1, 0.5][i]!), CapMrktCurUSD: days(3, () => 1e9), SplyCur: days(3, (i) => 19e6 + i) };
  const { panels, unavailable } = buildFinancialPanels({ entryId: "BTC", entryName: "Bitcoin", symbol: "BTC", cmEntry: CM_ASSETS.BTC!, cm, cmWhy: null,
    marketCap365: null, maxSupply: 21e6, tvl: { chain: "Bitcoin", points: days(3, () => 5e8) }, tvlWhy: null });
  const mvrv = panels.find((p) => p.key === "mvrv")!;
  assert.deepEqual(mvrv.series.find((s) => s.key === "realized_price")!.values, [50, 100, 200]);
  assert.deepEqual(panels.find((p) => p.key === "supply")!.refLines, [{ value: 21e6, label: "Maximum supply", axis: "left" }]);
  // R26 §2: a drawdown is a loss measure — signed, drawn in the loss colour.
  assert.equal(panels.find((p) => p.key === "drawdown")!.series.find((s) => s.key === "drawdown")!.tone, "loss");
  assert.ok(unavailable.some((u) => u.key === "nvt" && /paid tier/.test(u.reason)));
  // R26: models are drawn when Coin Metrics has supply + issuance (BTC); here IssTotNtv is missing → listed with the reason.
  assert.ok(unavailable.some((u) => u.key === "valuation_models"));
  // Solana: Coin Metrics has price only → market cap is CoinGecko's year, supply/MVRV refused with the reason.
  const sol = buildFinancialPanels({ entryId: "SOL", entryName: "Solana", symbol: "SOL", cmEntry: CM_ASSETS.SOL!, cm: { PriceUSD: days(3, () => 60) }, cmWhy: null,
    marketCap365: days(3, () => 3.5e10), maxSupply: null, tvl: null, tvlWhy: "DefiLlama did not answer" });
  assert.match(sol.panels.find((p) => p.key === "market_cap")!.definition, /365 days/, "without Coin Metrics' estimate, CoinGecko's year");
  const solEst = buildFinancialPanels({ entryId: "SOL", entryName: "Solana", symbol: "SOL", cmEntry: CM_ASSETS.SOL!,
    cm: { PriceUSD: days(3, () => 60), CapMrktEstUSD: days(3, () => 3e10) }, cmWhy: null, marketCap365: days(3, () => 3.5e10), maxSupply: null, tvl: null, tvlWhy: null });
  assert.match(solEst.panels.find((p) => p.key === "market_cap")!.definition, /ESTIMATE/);
  assert.equal(solEst.panels.find((p) => p.key === "market_cap")!.series[0]!.label, "Market cap (estimated supply)");
  assert.deepEqual(sol.panels.find((p) => p.key === "market_cap")!.sources, ["coingecko"]);
  assert.ok(sol.unavailable.some((u) => u.key === "mvrv"));
  assert.equal(sol.unavailable.find((u) => u.key === "tvl")!.reason, "DefiLlama did not answer");
});

test("R26: MVRV Z-Score = (cap − cap ÷ MVRV) ÷ σ(cap up to that day); no day uses later data", () => {
  const cap = days(5, (i) => [10, 20, 30, 40, 50][i]!), mvrv = days(5, () => 2);
  const z = mvrvZScore(cap, mvrv, 3);
  assert.equal(z.length, 3, "a day enters once minDays of history exist");
  // Day 3 (cap 30): σ of [10, 20, 30] = √(200/3); realized = 15 → (30 − 15) ÷ σ.
  assert.ok(Math.abs(z[0]![1] - 15 / Math.sqrt(200 / 3)) < 1e-9);
  // Changing a LATER day does not change an earlier value.
  const z2 = mvrvZScore(days(5, (i) => [10, 20, 30, 40, 5000][i]!), mvrv, 3);
  assert.equal(z2[0]![1], z[0]![1]);
});

test("R26: power-law and stock-to-flow MODELS recover exact fits; drawn for Bitcoin only, labelled as models", () => {
  // price = 10^-17 × days^5.8 exactly → the fit returns those coefficients.
  const price: Array<[number, number]> = Array.from({ length: 400 }, (_, k) => { const d = 1000 + k * 10; return [BTC_GENESIS_MS + d * DAY_MS, 10 ** (-17 + 5.8 * Math.log10(d))]; });
  const pl = powerLawModel(price)!;
  assert.ok(Math.abs(pl.b - 5.8) < 1e-6 && Math.abs(pl.a + 17) < 1e-5 && pl.r2 > 0.999999);
  // Supply grows, issuance halves on day 500: SF = supply ÷ 365-day issuance; cap = e^3 × SF^2 exactly.
  const n = 900, iss = days(n, (i) => (i < 500 ? 100 : 50));
  let acc = 1e6; const supply = iss.map(([t, v]) => [t, (acc += v)] as [number, number]);
  const flow = (i: number) => iss.slice(Math.max(0, i - 364), i + 1).reduce((s, [, v]) => s + v, 0);
  const cap = supply.map(([t, sp], i) => [t, Math.exp(3) * (sp / flow(i)) ** 2] as [number, number]);
  const s2f = stockToFlowModel(supply, iss, cap)!;
  assert.ok(Math.abs(s2f.b - 2) < 1e-6 && Math.abs(s2f.a - 3) < 1e-5);
  assert.equal(s2f.points.length, n - 364, "a day enters once 365 days of issuance exist");
  const last = s2f.points[s2f.points.length - 1]!;
  assert.ok(Math.abs(last[1] - cap[n - 1]![1] / supply[n - 1]![1]) / last[1] < 1e-6, "model price = model cap ÷ supply");
  const cm = { PriceUSD: price.map(([t, p]) => [t, p] as [number, number]), CapMVRVCur: days(3, () => 2), CapMrktCurUSD: cap, SplyCur: supply, IssTotNtv: iss };
  const btc = buildFinancialPanels({ entryId: "BTC", entryName: "Bitcoin", symbol: "BTC", cmEntry: CM_ASSETS.BTC!, cm, cmWhy: null, marketCap365: null, maxSupply: 21e6, tvl: null, tvlWhy: null });
  const models = btc.panels.find((p) => p.key === "models")!;
  assert.deepEqual(models.series.map((s) => s.key), ["s2f_model", "power_law_model", "price"]);
  assert.match(models.description, /not forecasts or fair values/);
  assert.match(models.definition, /MODELS, not forecasts/);
  assert.ok(!btc.unavailable.some((u) => u.key === "valuation_models"));
  const eth = buildFinancialPanels({ entryId: "ETH", entryName: "Ether", symbol: "ETH", cmEntry: CM_ASSETS.ETH!, cm, cmWhy: null, marketCap365: null, maxSupply: null, tvl: null, tvlWhy: null });
  assert.ok(!eth.panels.some((p) => p.key === "models"));
  assert.match(eth.unavailable.find((u) => u.key === "valuation_models")!.reason, /Bitcoin's fixed issuance/);
});

test("R26: cost-basis group = MVRV Z-Score | MVRV, in the reference's order", () => {
  const n = 400;
  const cm = { PriceUSD: days(n, (i) => 100 + i), CapMVRVCur: days(n, () => 2), CapMrktCurUSD: days(n, (i) => 1e9 + i * 1e6), SplyCur: days(n, () => 19e6) };
  const { panels } = buildFinancialPanels({ entryId: "BTC", entryName: "Bitcoin", symbol: "BTC", cmEntry: CM_ASSETS.BTC!, cm, cmWhy: null, marketCap365: null, maxSupply: 21e6, tvl: null, tvlWhy: null });
  const keys = panels.map((p) => p.key);
  assert.ok(keys.indexOf("drawdown") < keys.indexOf("mvrv_z") && keys.indexOf("mvrv_z") < keys.indexOf("mvrv") && keys.indexOf("mvrv") < keys.indexOf("market_cap"));
  const z = panels.find((p) => p.key === "mvrv_z")!;
  assert.equal(z.group, "cost_basis"); assert.equal(panels.find((p) => p.key === "mvrv")!.group, "cost_basis");
  assert.deepEqual(z.series.map((s) => s.key), ["mvrv_z", "realized_price", "price"]);
  assert.equal(z.series[0]!.values.filter((v) => v !== null).length, n - 364);
});

test("network panels: mining only for proof of work; Puell and hashprice by their stated definitions", () => {
  const n = 400;
  const cm = { PriceUSD: days(n, () => 50_000), IssTotUSD: days(n, (i) => (i < 365 ? 10 : 20)), FeeTotNtv: days(n, () => 1),
    HashRate: days(n, () => 1_000_000), AdrActCnt: days(n, () => 5e5), TxCnt: days(n, () => 4e5), TxTfrCnt: days(n, () => 9e5) };
  const btc = buildNetworkPanels({ entryName: "Bitcoin", symbol: "BTC", cmEntry: CM_ASSETS.BTC!, cm, cmWhy: null, fees: null, feesWhy: "x" });
  const puell = btc.panels.find((p) => p.key === "puell")!.series[0]!;
  assert.equal(puell.values[0], 1, "first Puell day = issuance ÷ its own 365-day mean (all 10)");
  assert.equal(puell.values[puell.values.length - 1], Number((20 / ((330 * 10 + 35 * 20) / 365)).toPrecision(6)));
  // revenue = issuance + fees × price = 20 + 50,000; hashprice = revenue ÷ (1e6 TH/s ÷ 1000) = per PH/s.
  const hp = btc.panels.find((p) => p.key === "hashprice")!.series[0]!;
  assert.equal(hp.values[hp.values.length - 1], Number(((20 + 50_000) / 1000).toPrecision(6)));
  assert.ok(btc.panels.some((p) => p.key === "hashrate"));
  assert.ok(btc.unavailable.some((u) => u.key === "difficulty"));
  assert.ok(btc.unavailable.some((u) => u.key === "new_addresses" && /AdrNewCnt/.test(u.reason)));
  const withFees = buildNetworkPanels({ entryName: "Bitcoin", symbol: "BTC", cmEntry: CM_ASSETS.BTC!, cm, cmWhy: null, fees: { chain: "Bitcoin", points: days(n, () => 1e6) }, feesWhy: null });
  const fees = withFees.panels.find((p) => p.key === "fees")!;
  assert.equal(fees.series[0]!.kind, "bar");
  // mean fee = 1 BTC × 50,000 ÷ 400,000 transactions = 0.125 USD — labelled as an average, not the reference's median.
  const mf = fees.series.find((s) => s.key === "mean_fee")!;
  assert.equal(mf.values[mf.values.length - 1], 0.125);
  assert.match(fees.definition, /MEAN; the median/);
  const eth = buildNetworkPanels({ entryName: "Ether", symbol: "ETH", cmEntry: CM_ASSETS.ETH!, cm, cmWhy: null, fees: null, feesWhy: "x" });
  assert.ok(!eth.panels.some((p) => ["hashrate", "puell", "hashprice", "miner_revenue"].includes(p.key)), "no mining panels for proof of stake");
  assert.ok(eth.panels.find((p) => p.key === "address_activity")!.definition.includes("Addresses are not users"));
});

test("ownership: exchange share = exchange supply ÷ supply; net flow = in − out; unpublished families refused", () => {
  const cm = { SplyExNtv: days(3, () => 2e6), SplyCur: days(3, () => 2e7), FlowInExUSD: days(3, () => 5), FlowOutExUSD: days(3, () => 8), AdrBalCnt: days(3, () => 5.7e7) };
  const { panels, unavailable } = buildOwnershipPanels({ entryName: "Bitcoin", symbol: "BTC", cm, cmWhy: null });
  assert.deepEqual(panels.find((p) => p.key === "exchange_supply")!.series[0]!.values, [10, 10, 10]);
  assert.deepEqual(panels.find((p) => p.key === "exchange_netflow")!.series[0]!.values, [-3, -3, -3]);
  assert.deepEqual(unavailable.map((u) => u.key), ["active_supply", "balance_bands", "concentration"]);
  assert.match(panels[0]!.definition, /not a count of owners/);
});

test("DefiLlama fees are taken only from the record for the verified coin", () => {
  const raw = { name: "Bitcoin", gecko_id: "bitcoin", totalDataChart: [[1797638400, 82618], [1797724800, -1]] };
  assert.deepEqual(normalizeChainFees(raw, "bitcoin").points, [[1797638400000, 82618]]);
  assert.throws(() => normalizeChainFees({ ...raw, gecko_id: "bitcoin-cash" }, "bitcoin"), /not bitcoin/);
});

// ── derivatives history ────────────────────────────────────────────────────

test("funding: the interval is measured from the venue's own timestamps and every rate annualised on it", () => {
  const eight = [0, 1, 2, 3].map((k) => ({ at: D0 + k * 8 * 3_600_000, rate: 0.0001 }));
  assert.equal(fundingIntervalMs(eight), 8 * 3_600_000);
  assert.equal(annualise(eight, 8 * 3_600_000)[0]![1], 0.0001 * 1095 * 100);
  const hourly = [0, 1, 2].map((k) => ({ at: D0 + k * 3_600_000, rate: 0.0001 }));
  assert.equal(Math.round(annualise(hourly, fundingIntervalMs(hourly)!)[0]![1] * 100) / 100, 87.6);
  assert.equal(fundingIntervalMs([{ at: D0, rate: 0 }]), null);
});

test("derivatives history: venues stacked, their total only on common days, partial days of flows dropped, failures named", () => {
  const now = D0 + 3 * DAY_MS + 3_600_000; // day 3 is in progress
  const okx = parseOkxOiVolume({ code: "0", data: [[String(D0 + 3 * DAY_MS), "3", "1"], [String(D0), "2", "4"], [String(D0 + DAY_MS), "2", "2"]] });
  const gate = parseGateStats([0, 1, 2, 3].map((k) => ({ time: (D0 + k * DAY_MS) / 1000, open_interest_usd: 10, long_liq_usd: 7, short_liq_usd: 4, mark_price: 100 })));
  const at = (v: unknown) => ({ value: v, fetchedAt: now, stale: false, staleReason: null });
  const h = buildDerivativesHistory({ entryId: "BTC", entryName: "Bitcoin", now, okxOi: at(okx) as never, gate: at(gate) as never,
    funding: { okx: at([0, 1, 2].map((k) => ({ at: D0 + k * 8 * 3_600_000, rate: 0.0001 }))) as never, gate: new Error("Gate answered HTTP 500"),
      kraken: at([]) as never, hyperliquid: at([0, 1].map((k) => ({ at: D0 + k * 3_600_000, rate: 0.00001 }))) as never } });
  const oi = h.panels.find((p) => p.key === "oi_breakdown")!;
  assert.equal(oi.stacked, true);
  assert.deepEqual(oi.series.filter((s) => s.role === "metric").map((s) => s.key), ["oi_okx", "oi_gate"], "one layer per venue");
  assert.deepEqual(oi.series.find((s) => s.key === "oi_gate")!.values, [5, 5, 5, 5], "Gate's two-sided statistics halved to one-sided open interest");
  // R26: the covered venues' total only on days BOTH report (OKX has days 0, 1, 3 — day 2 is missing, not zero).
  const total = h.panels.find((p) => p.key === "oi_total")!.series.find((s) => s.key === "oi_total")!;
  assert.deepEqual(total.values, [7, 7, null, 8]);
  assert.match(h.panels.find((p) => p.key === "oi_total")!.definition, /never counted as zero/);
  assert.deepEqual(h.panels.find((p) => p.key === "liquidations")!.series.find((s) => s.key === "liq_short")!.tone, "down");
  const liq = h.panels.find((p) => p.key === "liquidations")!;
  assert.equal(liq.series.find((s) => s.key === "liq_long")!.values.length, 3, "the day in progress is left out");
  assert.deepEqual(liq.series.find((s) => s.key === "liq_short")!.values, [-4, -4, -4]);
  assert.deepEqual(liq.series.filter((s) => s.role === "metric").map((s) => s.label), ["Long (Gate)", "Short (Gate)"], "the one venue is named in the legend");
  assert.ok(h.unavailable.some((u) => u.key === "oi_history_venues" && /Hyperliquid.*Deribit/.test(u.title)), "venues without OI history are named");
  const ratio = h.panels.find((p) => p.key === "oi_volume")!.series[0]!;
  assert.deepEqual(ratio.values, [0.5, 1], "OI ÷ volume on complete days only");
  assert.deepEqual(h.fundingIntervals, { okx: 8 * 3_600_000, gate: null, kraken: null, hyperliquid: 3_600_000, deribit: null });
  assert.match(h.sources.find((s) => s.id === "gate")!.error ?? "", /HTTP 500/);
  assert.ok(h.unavailable.some((u) => u.key === "binance_bybit"));
  assert.deepEqual(h.liquidations24h.venues, [], "no 24-hour read given: no venue row, nothing invented");
});

test("R26 derivatives: HTX/Kraken open interest, OKX liquidation orders, the 24-hour window, the common-day sum", () => {
  assert.deepEqual(parseHtxOi({ status: "ok", data: { tick: [{ ts: D0 + DAY_MS, value: "2" }, { ts: D0, value: 1 }, { ts: D0, value: -1 }] } }), [[D0, 1], [D0 + DAY_MS, 2]]);
  assert.throws(() => parseHtxOi({ status: "error" }), /HTX/);
  assert.deepEqual(parseKrakenOi({ result: { timestamp: [D0 / 1000], data: [["1", "3", "0.5", "2"]] } }), [[D0, 2]], "the day's close");
  assert.deepEqual(parseKrakenMark({ candles: [{ time: D0, close: "100" }, { time: D0 + DAY_MS, close: "0" }] }), [[D0, 100]]);
  const orders = parseOkxLiquidations({ code: "0", data: [{ details: [
    { ts: String(D0 + 10), posSide: "long", sz: "2", bkPx: "100" }, { ts: String(D0 + 20), posSide: "short", sz: "1", bkPx: "100" },
    { ts: String(D0 + 30), posSide: "net", side: "sell", sz: "1", bkPx: "50" }] }] }, 0.01);
  assert.deepEqual(orders.map((o) => [o.side, o.usd]), [["long", 2], ["short", 1], ["long", 0.5]], "contracts × contract value × bankruptcy price; net-mode sell = long closed");
  const w = liquidationWindow(D0 + DAY_MS + 90 * 60_000);
  assert.deepEqual(w, { from: D0 + 3_600_000, to: D0 + DAY_MS + 3_600_000 }, "the last 24 complete hours");
  assert.deepEqual(sumLiquidations(orders, { from: D0, to: D0 + 25 }), { long: 2, short: 1 });
  assert.deepEqual(sumOnCommonDays([[[D0, 1], [D0 + DAY_MS, 2]], [[D0 + DAY_MS, 3]]]), [[D0 + DAY_MS, 5]]);
  const now = D0 + 3 * DAY_MS;
  const at = (v: unknown) => ({ value: v, fetchedAt: now, stale: false, staleReason: null });
  const h = buildDerivativesHistory({ entryId: "BTC", entryName: "Bitcoin", now, okxOi: new Error("x"), gate: new Error("Gate answered HTTP 500"),
    funding: { okx: at([]) as never, gate: at([]) as never, kraken: at([]) as never, hyperliquid: at([]) as never },
    htxOi: at([[D0, 10], [D0 + DAY_MS, 20]]) as never, krakenOi: new Error("Kraken did not answer"),
    liq24h: { okx: at({ long: 3, short: 1 }) as never, gate: new Error("Gate sent fewer than 24 hourly rows") } });
  assert.deepEqual(h.panels.find((p) => p.key === "oi_total")!.series[0]!.values, [10, 20], "one venue left: its own figures, named");
  assert.ok(h.unavailable.some((u) => u.key === "oi_kraken" && /missing, not zero/.test(u.reason)));
  assert.deepEqual(h.liquidations24h.venues.map((v) => v.venue), ["OKX"]);
  assert.deepEqual(h.liquidations24h.missing, [{ venue: "Gate", reason: "Gate sent fewer than 24 hourly rows" }]);
});

// ── routes ─────────────────────────────────────────────────────────────────

test("routes: network for Bitcoin from Coin Metrics + DefiLlama; ownership for Solana refused (422) with the reason; derivatives for a contract refused", async () => {
  const cmRows = Array.from({ length: 5 }, (_, i) => ({ time: new Date(D0 + i * DAY_MS).toISOString(), PriceUSD: "100", AdrActCnt: "5", TxCnt: "4", TxTfrCnt: "6",
    FeeTotNtv: "1", IssTotUSD: "10", HashRate: "1000", AdrBalCnt: "9", SplyExNtv: "1", SplyCur: "10", FlowInExUSD: "2", FlowOutExUSD: "1" }));
  const urls: string[] = [];
  const fetcher: Fetcher = async (url) => {
    urls.push(url);
    if (url.includes("coinmetrics")) return json({ data: cmRows });
    if (url.includes("summary/fees/bitcoin")) return json({ name: "Bitcoin", gecko_id: "bitcoin", totalDataChart: [[D0 / 1000, 1], [D0 / 1000 + 86400, 2]] });
    return json({}, 404);
  };
  const app = Fastify();
  await app.register(instrumentAnalysisRoutes({ fetcher, env: { ANALYSIS_PERSONAL_USE: "1" } }));
  const btc = encodeURIComponent("instrument:v1:COINBASE:spot:BTC:USD:USD:spot");
  const net = await app.inject({ method: "GET", url: `/api/market/v1/analysis/network/${btc}` });
  assert.equal(net.statusCode, 200);
  const body = net.json() as { panels: Array<{ key: string }>; sources: Array<{ id: string; licence: string }> };
  assert.ok(body.panels.some((p) => p.key === "fees") && body.panels.some((p) => p.key === "hashrate"));
  assert.match(body.sources.find((s) => s.id === "coinmetrics")!.licence, /CC BY-NC 4.0/);
  const own = await app.inject({ method: "GET", url: `/api/market/v1/analysis/ownership/${btc}` });
  assert.equal(own.statusCode, 200);
  assert.equal(urls.filter((u) => u.includes("coinmetrics")).length, 1, "network and ownership share one cached Coin Metrics read");
  const sol = encodeURIComponent("instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot");
  const solOwn = await app.inject({ method: "GET", url: `/api/market/v1/analysis/ownership/${sol}` });
  assert.equal(solOwn.statusCode, 422);
  assert.match((solOwn.json() as { error: string }).error, /No free source/);
  const perp = encodeURIComponent("instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual");
  assert.equal((await app.inject({ method: "GET", url: `/api/market/v1/analysis/derivatives/${perp}` })).statusCode, 422);
  assert.equal((await app.inject({ method: "POST", url: `/api/market/v1/analysis/network/${btc}` })).statusCode, 404, "GET only");
  await app.close();
});

test("routes: Coin Metrics switched off → Bitcoin network shows only DefiLlama fees and says why", async () => {
  const fetcher: Fetcher = async (url) => url.includes("summary/fees/bitcoin")
    ? json({ name: "Bitcoin", gecko_id: "bitcoin", totalDataChart: [[D0 / 1000, 1], [D0 / 1000 + 86400, 2]] }) : json({}, 500);
  const app = Fastify();
  await app.register(instrumentAnalysisRoutes({ fetcher, env: { ANALYSIS_PERSONAL_USE: "1", COINMETRICS_COMMUNITY: "off" } }));
  const res = await app.inject({ method: "GET", url: `/api/market/v1/analysis/network/${encodeURIComponent("instrument:v1:COINBASE:spot:BTC:USD:USD:spot")}` });
  const body = res.json() as { panels: Array<{ key: string }>; unavailable: Array<{ key: string; reason: string }>; sources: Array<{ id: string }> };
  assert.deepEqual(body.panels.map((p) => p.key), ["fees"]);
  assert.match(body.unavailable.find((u) => u.key === "address_activity")!.reason, /switched off/);
  assert.ok(!body.sources.some((s) => s.id === "coinmetrics"));
  await app.close();
});

// ── R26-B2: personal-use gate and mempool.space ────────────────────────────

import { createMempool, parseMempoolMining } from "../src/analysis/mempoolSpace";
import { analysisPersonalUse } from "../src/analysis/personalUse";

const MP_FIXTURE = { // shaped like https://mempool.space/api/v1/mining/hashrate/all (read 2026-12-21)
  hashrates: [0, 1, 2, 3, 4].map((i) => ({ timestamp: (D0 + i * DAY_MS) / 1000, avgHashrate: 5e20 + i * 1e19 })),
  difficulty: [{ time: (D0 - 3 * DAY_MS) / 1000, height: 1000, difficulty: 100, adjustment: 1 },
    { time: (D0 + 2 * DAY_MS + 3_600_000) / 1000, height: 3016, difficulty: 110, adjustment: 1.1 }],
  currentHashrate: 5e20, currentDifficulty: 110 };

test("personal-use flag: default off; 1/true/on enable", () => {
  assert.equal(analysisPersonalUse({}), false);
  assert.equal(analysisPersonalUse({ ANALYSIS_PERSONAL_USE: "0" }), false);
  for (const v of ["1", "true", "ON", " yes "]) assert.equal(analysisPersonalUse({ ANALYSIS_PERSONAL_USE: v }), true);
});

test("mempool.space: daily difficulty = value in effect at the end of each UTC day (step, never interpolated); hash rate daily", () => {
  const m = parseMempoolMining(MP_FIXTURE);
  assert.deepEqual(m.difficulty.map((p) => p[1]), [100, 100, 100, 100, 100, 110, 110, 110]);
  assert.equal(m.difficulty[0]![0], D0 - 3 * DAY_MS);
  assert.equal(m.difficulty[m.difficulty.length - 1]![0], D0 + 4 * DAY_MS, "forward-filled to the last hash-rate day");
  assert.equal(m.difficulty.find((p) => p[0] === D0 + 2 * DAY_MS)![1], 110, "a retarget during the day counts at that day's end");
  assert.equal(m.difficulty.find((p) => p[0] === D0 + DAY_MS)![1], 100);
  assert.equal(m.hashrate.length, 5);
  assert.throws(() => parseMempoolMining({ hashrates: [] }), /no mining record/);
  assert.throws(() => parseMempoolMining({ hashrates: [], difficulty: [{ time: "x", difficulty: -1 }] }), /no difficulty events/);
});

test("mempool.space: one request per 12 h, served from the cache; refresh failure serves the last copy stale", async () => {
  let calls = 0, fail = false, t = 1_000_000;
  const fetcher: Fetcher = async (url) => { calls++; assert.match(url, /^https:\/\/mempool\.space\/api\/v1\/mining\/hashrate\/all$/); return fail ? new Response("x", { status: 500 }) : json(MP_FIXTURE); };
  const mp = createMempool({ fetcher, now: () => t });
  await mp.read(); await mp.read();
  assert.equal(calls, 1);
  t += 13 * 3_600_000; fail = true;
  const r = await mp.read();
  assert.equal(r.stale, true);
  assert.equal(calls, 2);
});

test("routes: with the flag Bitcoin network gets mempool.space difficulty (attributed); without it nothing is requested from mempool or Coin Metrics", async () => {
  const cmRows = Array.from({ length: 5 }, (_, i) => ({ time: new Date(D0 + i * DAY_MS).toISOString(), PriceUSD: "100", AdrActCnt: "5", TxCnt: "4", TxTfrCnt: "6",
    FeeTotNtv: "1", IssTotUSD: "10", HashRate: "1000", AdrBalCnt: "9", SplyExNtv: "1", SplyCur: "10", FlowInExUSD: "2", FlowOutExUSD: "1" }));
  const urls: string[] = [];
  const fetcher: Fetcher = async (url) => {
    urls.push(url);
    if (url.includes("coinmetrics")) return json({ data: cmRows });
    if (url.includes("mempool.space")) return json(MP_FIXTURE);
    if (url.includes("summary/fees/bitcoin")) return json({ name: "Bitcoin", gecko_id: "bitcoin", totalDataChart: [[D0 / 1000, 1], [D0 / 1000 + 86400, 2]] });
    return json({}, 404);
  };
  const btc = encodeURIComponent("instrument:v1:COINBASE:spot:BTC:USD:USD:spot");
  const on = Fastify();
  await on.register(instrumentAnalysisRoutes({ fetcher, env: { ANALYSIS_PERSONAL_USE: "1" } }));
  const a = (await on.inject({ method: "GET", url: `/api/market/v1/analysis/network/${btc}` })).json() as
    { panels: Array<{ key: string; sources: string[]; series: Array<{ key: string }> }>; unavailable: Array<{ key: string }>; sources: Array<{ id: string; attribution: string }> };
  const hr = a.panels.find((p) => p.key === "hashrate")!;
  assert.ok(hr.series.some((s) => s.key === "difficulty") && hr.sources.includes("mempool"));
  assert.equal(a.sources.find((s) => s.id === "mempool")!.attribution, "Source: mempool.space");
  assert.ok(!a.unavailable.some((u) => u.key === "difficulty"));
  await on.close();
  urls.length = 0;
  const off = Fastify();
  await off.register(instrumentAnalysisRoutes({ fetcher, env: {} }));
  const b = (await off.inject({ method: "GET", url: `/api/market/v1/analysis/network/${btc}` })).json() as
    { panels: Array<{ key: string }>; unavailable: Array<{ key: string; reason: string }>; sources: Array<{ id: string }> };
  assert.ok(!urls.some((u) => u.includes("mempool.space") || u.includes("coinmetrics")), "default: no non-commercial source is requested");
  assert.match(b.unavailable.find((u) => u.key === "address_activity")!.reason, /ANALYSIS_PERSONAL_USE=1/);
  assert.match(b.unavailable.find((u) => u.key === "difficulty")?.reason ?? "", /ANALYSIS_PERSONAL_USE=1/);
  assert.ok(!b.sources.some((s) => s.id === "mempool" || s.id === "coinmetrics"));
  await off.close();
});

// ── news / social (second investigation) ───────────────────────────────────

import { cleanGdeltTitle, createNewsSocial, parseGdeltArticles, parseWikiViews } from "../src/analysis/newsSocial";

test("GDELT articles: http(s) links only, titles tidied, duplicates dropped, empty answer = no articles", () => {
  const list = parseGdeltArticles({ articles: [
    { url: "https://a.example/1", title: "Bitcoin falls : what next ? ", seendate: "20261220T101500Z", domain: "a.example", sourcecountry: "United States" },
    { url: "https://a.example/1", title: "dup" }, { url: "javascript:alert(1)", title: "x" }, { url: "https://b.example/2", title: "" },
  ] });
  assert.deepEqual(list, [{ title: "Bitcoin falls: what next?", url: "https://a.example/1", domain: "a.example", seen: "2026-12-20T10:15:00Z", country: "United States" }]);
  assert.deepEqual(parseGdeltArticles({}), []);
  assert.throws(() => parseGdeltArticles("Please limit requests"), /no article list/);
});

test("GDELT requests are spaced across the server and cached; a 429 serves the last list marked stale", async () => {
  let t = 1_000_000;
  const calls: number[] = [];
  let fail = false;
  const fetcher: Fetcher = async () => { calls.push(t); return fail ? new Response("Please limit requests", { status: 429 }) : json({ articles: [{ url: "https://a.example/1", title: "Bitcoin T" }] }); };
  const ns = createNewsSocial({ fetcher, now: () => t, minGapMs: 0 });
  const a = await ns.news("BTC", "Bitcoin");
  assert.equal(a.articles.length, 1);
  await ns.news("BTC", "Bitcoin");
  assert.equal(calls.length, 1, "served from the 1 h cache");
  t += 4 * 3_600_000; fail = true; // past the 3 h freshness
  const b0 = await ns.news("BTC", "Bitcoin");
  assert.equal(b0.articles.length, 1, "past its freshness the last list is answered at once while it refreshes in the background");
  await new Promise((r) => setTimeout(r, 0));
  const b = await ns.news("BTC", "Bitcoin");
  assert.equal(b.sources[0]!.stale, true);
  assert.match(b.sources[0]!.note ?? "", /refresh failed: .*next try after \d\d:\d\d UTC/);
  // No copy at all and a failing source: the error names the next attempt, not "a minute".
  const fresh = createNewsSocial({ fetcher: async () => new Response("Please limit requests", { status: 429 }), now: () => t, minGapMs: 0 });
  const empty = await fresh.news("ETH", "Ether");
  assert.deepEqual(empty.articles, []);
  assert.match(empty.notice ?? "", /rate limit reached; next try after \d\d:\d\d UTC.*No headlines are shown/);
});

test("Wikipedia page views: daily points; social panel is labelled attention, social-media families refused", async () => {
  assert.deepEqual(parseWikiViews({ items: [{ timestamp: "2026122000", views: 12000 }, { timestamp: "bad", views: 1 }] }), [[Date.UTC(2026, 11, 20), 12000]]);
  const fetcher: Fetcher = async () => json({ items: [{ timestamp: "2026121900", views: 10 }, { timestamp: "2026122000", views: 12 }] });
  const ns = createNewsSocial({ fetcher, now: () => Date.UTC(2026, 11, 21) });
  const s = await ns.social("x", { entryId: "SOL", entryName: "Solana" }, null);
  assert.equal(s.panels[0]!.title, "Public attention");
  assert.match(s.panels[0]!.definition, /not social-media activity or sentiment/);
  assert.deepEqual(s.unavailable.map((u) => u.key), ["social_rank", "social_dominance", "sentiment"]);
});

test("BGeometrics (Bitcoin): supply in profit = BTC in profit ÷ supply the same day; SOPR and NVT as published; parsed from unixTs", async () => {
  const { parseBgSeries } = await import("../src/analysis/bgeometrics");
  assert.deepEqual(parseBgSeries([{ d: "2026-12-13", unixTs: 1797120000, sopr: 0.97 }, { d: "x", sopr: "n/a" }], "sopr"), [[1797120000000, 0.97]]);
  const cm = { PriceUSD: days(3, () => 100), SplyCur: days(3, () => 20e6) };
  const { panels } = buildFinancialPanels({ entryId: "BTC", entryName: "Bitcoin", symbol: "BTC", cmEntry: CM_ASSETS.BTC!, cm, cmWhy: null,
    marketCap365: null, maxSupply: 21e6, tvl: null, tvlWhy: null,
    bg: { supplyProfit: days(3, () => 10e6), sopr: days(3, () => 1.01), nvt: days(3, () => 3) }, bgWhy: null });
  assert.deepEqual(panels.find((p) => p.key === "supply_in_profit")!.series[0]!.values, [50, 50, 50]);
  assert.match(panels.find((p) => p.key === "sopr")!.definition, /withholds the latest 7 days/);
  assert.equal(panels.find((p) => p.key === "nvt"), undefined, "BGeometrics' NVT has no documented definition: not drawn");
  const eth = buildFinancialPanels({ entryId: "ETH", entryName: "Ether", symbol: "ETH", cmEntry: CM_ASSETS.ETH!, cm, cmWhy: null,
    marketCap365: null, maxSupply: null, tvl: null, tvlWhy: null });
  assert.ok(eth.unavailable.some((u) => u.key === "sopr" && /Bitcoin only/.test(u.reason)));
});

test("Deribit funding: hourly interest_1h rows, annualised on the measured 1 h interval", async () => {
  const { parseDeribitFunding } = await import("../src/analysis/derivativesHistory");
  const ev = parseDeribitFunding({ result: [{ timestamp: D0, interest_1h: 0.00001, interest_8h: 0.00008 }, { timestamp: D0 + 3_600_000, interest_1h: 0.00002 }] });
  assert.equal(fundingIntervalMs(ev), 3_600_000);
  assert.ok(Math.abs(annualise(ev, 3_600_000)[0]![1] - 0.00001 * 8760 * 100) < 1e-9);
  assert.throws(() => parseDeribitFunding({ error: { message: "x" } }), /no funding rows/);
});

test("shared price line: sent once, every panel's copy restored exactly; differing copies are not folded", async () => {
  const { foldShared, hydrateShared } = await import("../src/analysis/panels");
  type S = import("../src/analysis/panels").DailySeries;
  const price: S = { key: "price", label: "Price", unit: "USD", axis: "right", kind: "line", role: "price", t0: D0, values: [1, 2, null, 4] };
  const other: S = { ...price, values: [9, 9] };
  const metric: S = { ...price, key: "m", role: "metric", axis: "left", values: [5, 6] };
  const panel = (key: string, s: S[]) => ({ key, title: key, description: "", definition: "", logAllowed: false, scale: "linear" as const,
    defaultRange: "All" as const, series: s, sources: [] as string[] });
  const answer = { panels: [panel("a", [metric, { ...price }]), panel("b", [{ ...price, values: [...price.values] }]), panel("c", [other])] };
  const folded = foldShared(answer);
  assert.deepEqual(Object.keys(folded.shared), ["price", "price2"]);
  assert.deepEqual(folded.panels[0]!.series[1]!.values, []);
  assert.deepEqual(folded.panels[0]!.series[0]!.values, [5, 6], "metrics are never folded");
  assert.deepEqual(hydrateShared(folded).panels.map((p) => p.series.map((s) => s.values)), answer.panels.map((p) => p.series.map((s) => s.values)));
});

test("BGeometrics budget: answers kept on disk across restarts; the source's own hourly/day limit stops further requests; stale copy served", async () => {
  const { createBgeometrics } = await import("../src/analysis/bgeometrics");
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "bg-test-"));
  let t = D0, calls = 0, remainingHour = 1;
  const fetcher: Fetcher = async () => { calls++; remainingHour--; return new Response(JSON.stringify([{ d: "2026-01-01", unixTs: D0 / 1000, difficultyBtc: 5 }]),
    { status: 200, headers: { "x-ratelimit-remaining-hour": String(remainingHour), "x-ratelimit-reset-hour": String((t + 3_600_000) / 1000),
      "x-ratelimit-remaining-day": "9", "x-ratelimit-reset-day": String((t + 86_400_000) / 1000) } }); };
  const a = createBgeometrics({ fetcher, now: () => t, cacheDir: dir });
  assert.deepEqual((await a.read(["difficulty"])).data.difficulty, [[D0, 5]]);
  const b = createBgeometrics({ fetcher, now: () => t, cacheDir: dir }); // "restart"
  await b.read(["difficulty"]);
  assert.equal(calls, 1, "the restarted client reads the disk copy, not the network");
  t += 25 * 3_600_000; // past the 24 h freshness, but the hour budget said 0 left at the last answer… which has since reset
  await b.read(["difficulty"]);
  assert.equal(calls, 2);
  t += 25 * 3_600_000;
  const r = await b.read(["difficulty"]); // remaining-hour hit 0 at the previous answer, reset was 1 h after it: now past → allowed
  assert.equal(calls, 3);
  assert.equal((r.reads[0] as { stale: boolean }).stale, false);
  // Within the blocked window: no request, last copy served stale.
  t += 25 * 3_600_000 - 1; remainingHour = 0;
  const c = createBgeometrics({ fetcher: async () => { calls++; return new Response("x", { status: 429 }); }, now: () => t, cacheDir: dir });
  const s = await c.read(["difficulty"]);
  assert.equal((s.reads[0] as { stale: boolean }).stale, true);
});

test("non-spot refusal names what the listing is: contract → open the spot listing; stock/FX → not a crypto asset (never contract wording)", async () => {
  const { resolveCryptoAsset } = await import("../src/analysis/cryptoFundamentals");
  const perp = resolveCryptoAsset("instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual");
  assert.match(!perp.ok ? perp.reason : "", /contract on the asset is not the asset itself/);
  const stock = resolveCryptoAsset("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash");
  assert.match(!stock.ok ? stock.reason : "", /this listing is a stock/);
  assert.doesNotMatch(!stock.ok ? stock.reason : "", /contract/);
  const fx = resolveCryptoAsset("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash");
  assert.match(!fx.ok ? fx.reason : "", /a currency pair/);
});

test("BGeometrics is off unless the owner enables it", async () => {
  const { bgeometricsEnabled } = await import("../src/analysis/bgeometrics");
  assert.equal(bgeometricsEnabled({}), false);
  assert.equal(bgeometricsEnabled({ BGEOMETRICS: "on" }), false, "on without a key stays off");
  assert.equal(bgeometricsEnabled({ BGEOMETRICS: "on", BGEOMETRICS_API_KEY: "k" }), true);
  const { bgeometricsOffReason } = await import("../src/analysis/bgeometrics");
  assert.match(bgeometricsOffReason({ BGEOMETRICS: "on" }), /no BGEOMETRICS_API_KEY/);
});

test("disk cache: the last good answer survives a restart", async () => {
  const { DiskCache } = await import("../src/analysis/diskCache");
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "dc-test-"));
  let t = D0;
  const a = new DiskCache<number[]>("x", { ttlMs: 1000, maxStaleMs: 10_000, retryAfterMs: 500, now: () => t, dir });
  assert.deepEqual((await a.get("k", async () => [1])).value, [1]);
  const b = new DiskCache<number[]>("x", { ttlMs: 1000, maxStaleMs: 10_000, retryAfterMs: 500, now: () => t, dir });
  let called = 0;
  assert.deepEqual((await b.get("k", async () => { called++; return [2]; })).value, [1]);
  assert.equal(called, 0, "read from disk, not the source");
  t += 20_000;
  await assert.rejects(b.get("k", async () => { throw new Error("down"); }), /down and the last copy is too old to show; next try after/);
});

test("R26 N2: GDELT number-spacing artefacts are rejoined; other text is untouched", () => {
  assert.equal(cleanGdeltTitle("Bitcoin between $18, 930 and $31, 550"), "Bitcoin between $18,930 and $31,550");
  assert.equal(cleanGdeltTitle("Binance Loss Inflows Hit 14, 600 BTC"), "Binance Loss Inflows Hit 14,600 BTC");
  assert.equal(cleanGdeltTitle("raises $2. 5 billion and 1, 234, 567 users"), "raises $2.5 billion and 1,234,567 users");
  assert.equal(cleanGdeltTitle("In 2025, 300 firms joined. 5 left"), "In 2025, 300 firms joined. 5 left", "a year, then a count; a sentence end");
  assert.equal(cleanGdeltTitle("Fed, SEC and ETFs: what next?"), "Fed, SEC and ETFs: what next?");
  assert.equal(parseGdeltArticles({ articles: [{ url: "https://x.test/a", title: "BTC at $45, 000", seendate: "20261221T120000Z" }] })[0]!.title, "BTC at $45,000");
});

test("R26-C7: the disk cache writes private files and ignores a copy others can write", async () => {
  const { DiskCache } = await import("../src/analysis/diskCache");
  const { mkdtempSync, statSync, chmodSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "dc-priv-")), "cache");
  const a = new DiskCache<number[]>("x", { ttlMs: 1000, maxStaleMs: 10_000, retryAfterMs: 500, now: () => D0, dir });
  await a.get("k", async () => [1]);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "x-k.json")).mode & 0o777, 0o600);
  // A world-writable (planted or tampered) copy is not trusted: the source is asked instead.
  const planted = join(dir, "x-p.json");
  writeFileSync(planted, JSON.stringify({ value: [666], fetchedAt: D0 }));
  chmodSync(planted, 0o666);
  const b = new DiskCache<number[]>("x", { ttlMs: 1000, maxStaleMs: 10_000, retryAfterMs: 500, now: () => D0, dir });
  assert.deepEqual((await b.get("p", async () => [2])).value, [2]);
});
