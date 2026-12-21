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
import { Coverage, Definitions, KeyFigures, NotShown, PanelGrid, SecondaryFigures, SourceChip, ViewHeading, ViewState, type KeyFigure } from "@/components/analysis/analysisKit";

/** `symbol` null reads nothing (a contract listing has no asset record of its own). */
export function useCryptoAnalysis(symbol: string | null): [SectionLoad<CryptoAnalysis>, () => void] {
  const id = symbol === null ? null : analysisInstrumentId(symbol) ?? symbol;
  return useSectionLoad(id === null ? null : `crypto|${id}`, (signal) => api.analysisCrypto(id!, signal));
}

const usd = (v: number) => `$${compact(v)}`;
const day = (iso: string) => {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${d.toLocaleString("en-US", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}`;
};

/** The headline and secondary groups (R26 §2), each figure with one qualifier. Exported for tests. */
export function financialFigures(a: CryptoAnalysis): { primary: KeyFigure[]; secondary: KeyFigure[] } {
  const f = (key: string): Fact | undefined => a.facts.find((x) => x.key === key);
  const v = (key: string) => f(key)?.value ?? null;
  const why = (key: string) => f(key)?.value === null ? (f(key)?.reason ?? "not reported") : null;
  const symbol = f("circulating_supply")?.unit ?? a.identity.entryId;
  const amount = (n: number | null) => n === null ? "—" : `${compact(n)} ${symbol}`;
  const cap = v("market_cap"), fdv = v("fdv"), circ = v("circulating_supply"), total = v("total_supply"), max = v("max_supply");
  const ath = v("ath"), athDate = f("ath")?.note?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  const dd = v("ath_drawdown"), mcapTvl = v("mcap_tvl"), rank = v("rank"), price = v("price_aggregate");
  const primary: KeyFigure[] = [
    { key: "market_cap", label: "Market capitalization", value: cap === null ? "—" : usd(cap), missing: why("market_cap"),
      sub: rank !== null ? `#${rank} by market cap` : undefined, help: "Circulating supply × aggregate price (CoinGecko)." },
    { key: "fdv", label: "Fully diluted valuation", value: fdv === null ? "—" : usd(fdv), missing: why("fdv"),
      sub: cap !== null && fdv && cap / fdv < 0.9995 ? `market cap is ${((cap / fdv) * 100).toFixed(1)}% of it`
        : price !== null && max !== null ? `at max supply ${usd(price * max)}` : "equal to market cap at the source",
      help: "Price × total supply, as CoinGecko reports it (CoinGecko's FDV uses total supply; the figure at maximum supply is in the qualifier)." },
    { key: "circulating_supply", label: "Circulating supply", value: amount(circ), missing: why("circulating_supply"),
      sub: max !== null && circ !== null ? `${((circ / max) * 100).toFixed(1)}% of maximum issued` : total !== null && total !== circ ? `total ${amount(total)}` : undefined },
    { key: "max_supply", label: "Maximum supply", value: max === null ? "No maximum" : amount(max),
      sub: max === null ? "no cap reported by CoinGecko" : total !== null && total !== circ ? `total ${amount(total)}` : "fixed by the protocol" },
  ];
  const secondary: KeyFigure[] = [
    { key: "volume_24h", label: "24h volume", value: v("volume_24h") === null ? "—" : usd(v("volume_24h")!), missing: why("volume_24h"),
      sub: "rolling 24 h, all venues CoinGecko tracks", help: f("volume_24h")?.note },
    { key: "dominance", label: "Dominance (today)", value: v("dominance") === null ? "—" : `${v("dominance")!.toFixed(2)}%`, missing: why("dominance"),
      sub: "share of all crypto market cap — not a size", help: f("dominance")?.note },
    { key: "ath_drawdown", label: "Below all-time high", value: dd === null ? "—" : `${dd < 0 ? "−" : ""}${Math.abs(dd).toFixed(1)}%`, missing: why("ath_drawdown"),
      tone: dd !== null && dd < 0 ? "down" : undefined, sub: "vs the intraday high (CoinGecko)" },
    { key: "ath", label: "All-time high", value: ath === null ? "—" : usd(ath), missing: why("ath"),
      sub: athDate ? `intraday, ${day(athDate)}` : "intraday" },
    { key: "tvl", label: "DeFi TVL on the network", value: v("tvl") === null ? "—" : usd(v("tvl")!), missing: why("tvl"), help: f("tvl")?.note,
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
 * Reading order (R26 §2): the charts that answer a question lead — market share against price (only when a real
 * history exists), drawdown against price, valuation against holders' cost basis; size, supply and usage follow.
 */
const LEAD = ["dominance", "drawdown", "mvrv"];
const REST = ["mvrv", "market_cap", "supply", "supply_in_profit", "sopr", "tvl"];
export function orderFinancialPanels(panels: Panel[]): { lead: Panel[]; rest: Panel[] } {
  // An older server's drawdown carries no loss tone: it is a loss measure all the same.
  const marked = panels.map((p) => p.key !== "drawdown" ? p
    : { ...p, series: p.series.map((s) => s.key === "drawdown" && !s.tone ? { ...s, tone: "loss" as const } : s) });
  const lead = LEAD.map((k) => marked.find((p) => p.key === k)).filter((p): p is Panel => !!p).slice(0, 2);
  const rank = (p: Panel) => { const i = REST.indexOf(p.key); return i < 0 ? REST.length : i; };
  const rest = marked.filter((p) => !lead.includes(p)).sort((x, y) => rank(x) - rank(y));
  return { lead, rest };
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
    { term: "Fully diluted valuation (FDV)", text: `Price × total supply as CoinGecko reports it${f("max_supply")?.value ? "; the qualifier also gives price × maximum supply" : ""}. Coins not yet issued are valued at today's price — an upper bound, not a forecast.` },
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
  const { lead, rest } = orderFinancialPanels(panels);
  const { primary, secondary } = financialFigures(a);
  const cgFailed = a.sources.find((s) => s.name === "CoinGecko")?.error;
  return (
    <div className="space-y-8 pb-6" data-financials="crypto">
      <section className="space-y-5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <p className="min-w-0 text-[13px] text-ink-muted [&>*]:align-middle [&>*+*]:ml-1">
            <b className="font-medium text-ink">{a.identity.entryName}</b>
            <span>· asset-level figures<span className="hidden sm:inline"> across venues, not this listing&apos;s quote</span></span>
            <InfoTip label="how this listing maps to the asset">
              {a.identity.definition} This listing ({a.identity.venueId} {a.identity.baseAsset}) is matched to the asset by the
              verified asset mapping (each venue's own metadata names the native asset), never by its ticker. {a.identity.evidence}
            </InfoTip>
          </p>
          <SourceChip sources={a.sources.filter((s) => s.id !== "coinmetrics")} label="Summary sources" />
        </div>
        {cgFailed && <Notice tone="warn">CoinGecko could not be read ({cgFailed}); its figures are missing below, not zero.</Notice>}
        <KeyFigures size="primary" label={`${a.identity.entryName} key figures`} items={primary} />
        <SecondaryFigures label={`${a.identity.entryName} more figures`} items={secondary.filter((x) => x.value !== "—" || x.key !== "mcap_tvl" || !!x.missing)} />
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
          <Definitions items={definitions(a, panels)} />
          <Coverage panels={panels} notShown={(a.unavailable ?? []).length} />
        </div>
      </section>
      {lead.length > 0 && <PanelGrid panels={lead} sources={a.sources} />}
      {rest.length > 0 && (
        <section className="space-y-4" data-financials-more="">
          <ViewHeading>Size, supply and usage</ViewHeading>
          <PanelGrid panels={rest} sources={a.sources} />
        </section>
      )}
      <NotShown what={a.identity.entryName} items={a.unavailable ?? []} />
    </div>
  );
}
