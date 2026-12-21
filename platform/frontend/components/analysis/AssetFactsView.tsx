"use client";
/**
 * Financials for a crypto spot listing (R23 C3 "Asset facts", R25 rebuilt, R26 §2 reorganised).
 *
 * About the ASSET (reached only through the verified cross-venue identity,
 * never the ticker): a headline group (capitalization, FDV, circulating and
 * maximum supply), the secondary figures in a quieter ruled grid, the
 * definitions that keep look-alike figures apart, then the history panels
 * the server could build from permissible free sources — the question-
 * answering charts first (dominance only from a real history, drawdown vs
 * price, valuation vs holders' cost basis), size / supply / TVL after —
 * each drawn by the shared AnalyticsChart with its definition and source.
 * Families no permissible source covers are listed with the reason, folded.
 * No corporate statements: a coin has no income statement, and nothing here
 * pretends one. One read when opened; the server caches and attributes.
 */
import type { ReactNode } from "react";
import { api } from "@/lib/api";
import type { CryptoAnalysis, Fact, Panel } from "@/lib/analysis/types";
import { analysisInstrumentId } from "@/lib/analysis/workspace";
import { InfoTip, Notice } from "@/components/ui";
import { compact } from "@/components/analysis/charts";
import { useSectionLoad, type SectionLoad } from "@/components/analysis/useSectionLoad";
import { KeyFigures, PanelGrid, ViewFooter, ViewState, referenceOrder, resolveLayout, type KeyFigure, type LayoutBlock } from "@/components/analysis/analysisKit";

/** `symbol` null reads nothing (a contract listing has no asset record of its own). */
export function useCryptoAnalysis(symbol: string | null): [SectionLoad<CryptoAnalysis>, () => void] {
  const id = symbol === null ? null : analysisInstrumentId(symbol) ?? symbol;
  return useSectionLoad(id === null ? null : `crypto|${id}`, (signal) => api.analysisCrypto(id!, signal));
}

const usd = (v: number) => `$${compact(v)}`;
/** The reference's figure style: two decimals and a unit letter ("906.70 B"), the currency set small after it. */
export function fixed2(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  const [d, u] = a >= 1e12 ? [1e12, "T"] : a >= 1e9 ? [1e9, "B"] : a >= 1e6 ? [1e6, "M"] : a >= 1e3 ? [1e3, "K"] : [1, ""];
  return `${(v / d).toFixed(2)}${u ? `\u2009${u}` : ""}`; // a thin space, set tight as the reference does
}
const day = (iso: string) => {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${d.toLocaleString("en-US", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}`;
};

/**
 * The reference's four figures (Market capitalization · Fully diluted market cap · Circulating supply · Max supply,
 * "906.70 B" + "USD") and, on a second row, this product's extra figures — nothing dropped. Exported for tests.
 */
export function financialFigures(a: CryptoAnalysis): { primary: KeyFigure[]; secondary: KeyFigure[] } {
  const f = (key: string): Fact | undefined => a.facts.find((x) => x.key === key);
  const v = (key: string) => f(key)?.value ?? null;
  const why = (key: string) => f(key)?.value === null ? (f(key)?.reason ?? "not reported") : null;
  const symbol = f("circulating_supply")?.unit ?? a.identity.entryId;
  const amount = (n: number | null) => n === null ? "—" : `${compact(n)} ${symbol}`;
  const cap = v("market_cap"), fdv = v("fdv"), circ = v("circulating_supply"), total = v("total_supply"), max = v("max_supply");
  const ath = v("ath"), athDate = f("ath")?.note?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  const dd = v("ath_drawdown"), mcapTvl = v("mcap_tvl"), rank = v("rank"), price = v("price_aggregate");
  const fdmcAtMax = price !== null && max !== null && max > 0 ? price * max : null;
  const primary: KeyFigure[] = [
    { key: "market_cap", label: "Market capitalization", value: fixed2(cap), unit: "USD", missing: why("market_cap"),
      sub: rank !== null ? `#${rank} by market cap` : undefined, help: "Circulating supply × aggregate price (CoinGecko)." },
    // R26 review C1 — the reference's definition: price × MAXIMUM supply when the protocol has one (Bitcoin: × 21 M);
    // without a maximum, CoinGecko's FDV (price × total supply), and the tooltip says which.
    fdmcAtMax !== null
      ? { key: "fdv", label: "Fully diluted market cap", value: fixed2(fdmcAtMax), unit: "USD",
        sub: `price × max supply (${compact(max!)} ${symbol})`,
        help: `CoinGecko price × maximum supply.${fdv !== null ? ` CoinGecko's own FDV uses total supply instead: ${usd(fdv)}.` : ""}` }
      : { key: "fdv", label: "Fully diluted market cap", value: fixed2(fdv), unit: "USD", missing: why("fdv"),
        sub: "price × total supply (no maximum supply)",
        help: "No maximum supply is reported, so this is CoinGecko's FDV: price × total supply." },
    { key: "circulating_supply", label: "Circulating supply", value: fixed2(circ), unit: symbol, missing: why("circulating_supply"),
      sub: max !== null && circ !== null ? `${((circ / max) * 100).toFixed(1)}% of maximum issued` : total !== null && total !== circ ? `total ${amount(total)}` : undefined },
    { key: "max_supply", label: "Max supply", value: max === null ? "No maximum" : fixed2(max), unit: max === null ? undefined : symbol,
      sub: max === null ? "no cap reported by CoinGecko" : total !== null && total !== circ ? `total ${amount(total)}` : "fixed by the protocol" },
  ];
  const secondary: KeyFigure[] = [
    { key: "volume_24h", label: "24h volume", value: fixed2(v("volume_24h")), unit: "USD", missing: why("volume_24h"),
      sub: "rolling 24 h, all venues CoinGecko tracks", help: f("volume_24h")?.note },
    { key: "dominance", label: "Market cap dominance today", value: v("dominance") === null ? "—" : `${v("dominance")!.toFixed(2)}%`, missing: why("dominance"),
      sub: "share of all crypto market cap — not a size", help: f("dominance")?.note },
    { key: "ath_drawdown", label: "Below all-time high", value: dd === null ? "—" : `${dd < 0 ? "−" : ""}${Math.abs(dd).toFixed(2)}%`, missing: why("ath_drawdown"),
      tone: dd !== null && dd < 0 ? "down" : undefined, sub: "vs the intraday high (CoinGecko)" },
    { key: "ath", label: "All-time high", value: fixed2(ath), unit: "USD", missing: why("ath"),
      sub: athDate ? `intraday, ${day(athDate)}` : "intraday" },
    // Market cap ÷ TVL joins the row only when it has a value; when it is not meaningful its reason is in the TVL tooltip.
    { key: "tvl", label: "DeFi TVL on the network", value: fixed2(v("tvl")), unit: "USD", missing: why("tvl"),
      help: [f("tvl")?.note, mcapTvl === null && why("mcap_tvl") ? `Market cap ÷ TVL: ${why("mcap_tvl")}.` : null].filter(Boolean).join(" ") || undefined,
      sub: "deposits in DeFi on the chain, not the coin's value" },
    { key: "mcap_tvl", label: "Market cap ÷ TVL", value: mcapTvl === null ? "—" : `${mcapTvl.toFixed(1)}×`, missing: why("mcap_tvl"), help: f("mcap_tvl")?.note },
  ];
  return { primary, secondary };
}

/** Back-compat for readers of the R25 one-row summary (all figures, headline first). */
export function keyFigures(a: CryptoAnalysis): KeyFigure[] {
  const { primary, secondary } = financialFigures(a);
  return [...primary, ...secondary];
}

/**
 * R26 visual parity — the reference's Financials, in its order: [Market cap dominance | Drawdown from all-time high],
 * FULL "Valuation vs. holders' cost basis" (MVRV Z-Score | MVRV), [Supply in profit | SOPR], FULL "Total value
 * locked (TVL)", FULL "Stock-to-Flow and Power law models"; then this product's extra charts (market cap | supply).
 * A panel the server could not build is absent (its reason is under "Not shown"); a half-width chart left without
 * its partner spans the row — nothing else is moved into the reference's slot.
 */
export const FINANCIAL_ORDER = ["dominance", "drawdown", "mvrv_z", "mvrv", "supply_in_profit", "sopr", "tvl", "models", "market_cap", "supply"] as const;
export const FINANCIAL_FULL = ["mvrv_z", "mvrv", "tvl", "models"] as const;
const BG_ACTION = "a free BGeometrics API key (BGEOMETRICS=on with BGEOMETRICS_API_KEY) — an owner decision";
/** R26 review M2: the reference's blocks, each drawn or kept in place as a "Not available" slot; extras after. */
export const FINANCIAL_LAYOUT: readonly LayoutBlock[] = [
  { keys: ["dominance"], slot: { title: "Market cap dominance", description: "The coin's share of the whole crypto market's value, against its price.", unavailable: ["dominance_history"], action: BG_ACTION } },
  { keys: ["drawdown"], slot: { title: "Drawdown from all-time high", description: "How far the price sits below its highest daily close so far.", unavailable: ["drawdown"] } },
  { keys: ["mvrv_z", "mvrv"], full: true, slot: { title: "Valuation vs. holders' cost basis", description: "Market value against the value at which each coin last moved.", unavailable: ["mvrv"] } },
  { keys: ["supply_in_profit"], slot: { title: "Supply in profit", description: "The share of coins worth more now than when they last moved.", unavailable: ["supply_in_profit"], action: BG_ACTION } },
  { keys: ["sopr"], slot: { title: "Spent output profit ratio (SOPR)", description: "Whether coins moved each day were sold at a profit or a loss.", unavailable: ["sopr"], action: BG_ACTION } },
  { keys: ["tvl"], full: true, slot: { title: "Total value locked (TVL)", description: "The value deposited in the DeFi protocols running on the network.", unavailable: ["tvl"] } },
  { keys: ["nvt"], full: true, slot: { title: "Valuation vs. network activity", description: "NVT and RVT — the valuation against on-chain transfer value.", unavailable: ["nvt"], action: "a Coin Metrics licence (transfer value is paid-tier)" } },
  { keys: ["models"], full: true, slot: { title: "Stock-to-Flow and Power law models", description: "The price against two popular model curves — not forecasts or fair values.", unavailable: ["valuation_models"] } },
];
export function orderFinancialPanels(panels: Panel[]): Panel[] {
  // An older server's drawdown carries no loss tone: it is a loss measure all the same.
  const marked = panels.map((p) => p.key !== "drawdown" ? p
    : { ...p, series: p.series.map((s) => s.key === "drawdown" && !s.tone ? { ...s, tone: "loss" as const } : s) });
  return referenceOrder(marked, FINANCIAL_ORDER);
}

/** The definitions that keep similar-sounding figures apart, from this answer's own data. */
function definitions(a: CryptoAnalysis, panels: Panel[]): Array<{ term: string; text: ReactNode }> {
  const f = (key: string) => a.facts.find((x) => x.key === key);
  const has = (k: string) => panels.some((p) => p.key === k);
  const domWhy = a.unavailable?.some((u) => u.key === "dominance_history");
  const out: Array<{ term: string; text: ReactNode }> = [
    { term: "Market capitalization", text: "Circulating supply × price: the asset's size in dollars. In the summary CoinGecko's live figure; the history chart uses Coin Metrics' daily reference rate and supply, so the two can differ slightly." },
    { term: "Market-cap dominance", text: <>This asset's market cap ÷ the market cap of every crypto asset CoinGecko tracks — a share in %, not a size. {has("dominance")
      ? "The dominance chart is BGeometrics' daily series; today's figure in the summary is CoinGecko's (different coin universes)."
      : `Only today's value is shown: no free source this product may use publishes its history${domWhy ? " (the exact reason is under \"Not shown\")" : ""}. The market-cap chart is not a dominance chart.`}</> },
    { term: "Fully diluted market cap", text: `${f("max_supply")?.value ? "CoinGecko price × maximum supply (the coins that will ever exist); CoinGecko's own FDV uses total supply instead and is in the figure's tooltip" : "No maximum supply is reported: CoinGecko's FDV, price × total supply"}. Coins not yet issued are valued at today's price — an upper bound, not a forecast.` },
    { term: "Drawdown vs all-time high", text: "The summary's \"Below all-time high\" compares the live price with CoinGecko's intraday high. The drawdown chart uses daily closes (Coin Metrics' reference rate), so its high is lower and its percentages are smaller in magnitude." },
    { term: "Time windows", text: `Summary figures are live reads (see "read" time); 24h volume is a rolling 24 hours. Charts are UTC daily values; each chart's sources line says through which day. CoinGecko's free history covers the last 365 days only.` },
  ];
  if (has("mvrv")) out.push({ term: "Holders' cost basis", text: "Realized price — the value of every coin at the price it last moved, divided by supply. MVRV = market value ÷ realized value; above 1 the average holder is in profit. Descriptive history, not a fair value." });
  return out;
}

/** An older server sends only the two one-year series: draw them with the same chart. */
function fallbackPanels(a: CryptoAnalysis): Panel[] {
  const toDaily = (points: Array<[number, number]>) => {
    const t0 = Math.floor(points[0]![0] / 86_400_000) * 86_400_000;
    const values: Array<number | null> = [];
    for (const [t, v] of points) values[Math.round((Math.floor(t / 86_400_000) * 86_400_000 - t0) / 86_400_000)] = v;
    return { t0, values: Array.from(values, (v) => v ?? null) };
  };
  const out: Panel[] = [];
  if (a.series.marketCap) out.push({ key: "market_cap", title: "Market capitalization", description: "The asset's total value at the market price, day by day.",
    definition: "CoinGecko's daily market capitalization, last 365 days.", logAllowed: true, scale: "linear", defaultRange: "1Y", sources: ["coingecko"],
    series: [{ key: "market_cap", label: "Market cap", unit: "USD", axis: "left", kind: "area", role: "metric", ...toDaily(a.series.marketCap.points) }] });
  if (a.series.tvl) out.push({ key: "tvl", title: "Total value locked on the network", description: `Value deposited in DeFi protocols on ${a.series.tvl.chain}.`,
    definition: "DefiLlama's chain TVL, last 365 days.", logAllowed: false, scale: "linear", defaultRange: "1Y", sources: ["defillama"],
    series: [{ key: "tvl", label: `DeFi TVL on ${a.series.tvl.chain}`, unit: "USD", axis: "left", kind: "area", role: "metric", ...toDaily(a.series.tvl.points) }] });
  return out;
}

export function AssetFactsView({ symbol }: { symbol: string }): ReactNode {
  const [load, retry] = useCryptoAnalysis(symbol);
  if (load.status !== "ready") return <ViewState state={load} what="financials" retry={retry} />;
  const a = load.value;
  const panels = a.panels ?? fallbackPanels(a);
  const ordered = orderFinancialPanels(panels);
  const { slotted } = resolveLayout(ordered, a.unavailable ?? [], FINANCIAL_LAYOUT);
  const { primary, secondary } = financialFigures(a);
  const cgFailed = a.sources.find((s) => s.name === "CoinGecko")?.error;
  return (
    <div data-financials="crypto">
      {cgFailed && <div className="mb-6"><Notice tone="warn">CoinGecko could not be read ({cgFailed}); its figures are missing below, not zero.</Notice></div>}
      {/* The reference's four figures on the first row; this product's extra figures on a second row of the same grid. */}
      <KeyFigures label={`${a.identity.entryName} key figures`} items={primary} />
      <div className="mt-[26px]">
        <KeyFigures label={`${a.identity.entryName} more figures`} items={secondary.filter((x) => x.key !== "mcap_tvl" || x.value !== "—")} />
      </div>
      <div className="mt-[84px]"><PanelGrid panels={ordered} sources={a.sources} full={FINANCIAL_FULL} layout={FINANCIAL_LAYOUT} unavailable={a.unavailable ?? []} /></div>
      <ViewFooter what={a.identity.entryName} sources={a.sources} panels={panels} notShown={(a.unavailable ?? []).filter((u) => !slotted.has(u.key))} definitions={definitions(a, panels)}>
        <p>
          {a.identity.entryName}: asset-level figures across venues, not this listing&apos;s quote.{" "}
          <InfoTip label="how this listing maps to the asset">
            {a.identity.definition} This listing ({a.identity.venueId} {a.identity.baseAsset}) is matched to the asset by the
            verified asset mapping (each venue's own metadata names the native asset), never by its ticker. {a.identity.evidence}
          </InfoTip>
        </p>
      </ViewFooter>
    </div>
  );
}
