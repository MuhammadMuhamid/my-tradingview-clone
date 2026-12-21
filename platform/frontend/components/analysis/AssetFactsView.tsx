"use client";
/**
 * Financials for a crypto spot listing (R23 C3 "Asset facts", R25 rebuilt).
 *
 * About the ASSET (reached only through the verified cross-venue identity,
 * never the ticker): a prominent key-figures summary, then the history
 * panels the server could build from permissible free sources — market cap,
 * supply, drawdown from the high, MVRV and realized price, network TVL —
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
import { KeyFigures, NotShown, PanelGrid, SourceChip, type KeyFigure } from "@/components/analysis/analysisKit";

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

/** The summary: eight figures, each with one qualifier. Exported for tests. */
export function keyFigures(a: CryptoAnalysis): KeyFigure[] {
  const f = (key: string): Fact | undefined => a.facts.find((x) => x.key === key);
  const v = (key: string) => f(key)?.value ?? null;
  const why = (key: string) => f(key)?.value === null ? (f(key)?.reason ?? "not reported") : null;
  const symbol = f("circulating_supply")?.unit ?? a.identity.entryId;
  const amount = (n: number | null) => n === null ? "—" : `${compact(n)} ${symbol}`;
  const cap = v("market_cap"), fdv = v("fdv"), circ = v("circulating_supply"), total = v("total_supply"), max = v("max_supply");
  const ath = v("ath"), athDate = f("ath")?.note?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  const dd = v("ath_drawdown"), mcapTvl = v("mcap_tvl"), rank = v("rank");
  return [
    { key: "market_cap", label: "Market capitalization", value: cap === null ? "—" : usd(cap), missing: why("market_cap"),
      sub: rank !== null ? `#${rank} by market cap` : undefined, help: "Circulating supply × aggregate price (CoinGecko)." },
    { key: "fdv", label: "Fully diluted valuation", value: fdv === null ? "—" : usd(fdv), missing: why("fdv"),
      sub: cap !== null && fdv && cap / fdv < 0.9995 ? `market cap is ${((cap / fdv) * 100).toFixed(1)}% of it`
        : v("price_aggregate") !== null && max !== null ? `CoinGecko uses total supply; at max supply ${usd(v("price_aggregate")! * max)}` : "equal to market cap at the source",
      help: "Price × maximum (or total) supply, as CoinGecko reports it." },
    { key: "circulating_supply", label: "Circulating supply", value: amount(circ), missing: why("circulating_supply"),
      sub: total !== null && total !== circ ? `total ${amount(total)}` : undefined },
    { key: "max_supply", label: "Maximum supply", value: max === null ? "No maximum" : amount(max),
      sub: max !== null && circ !== null ? `${((circ / max) * 100).toFixed(1)}% issued` : "no cap reported by CoinGecko" },
    { key: "volume_24h", label: "24h volume", value: v("volume_24h") === null ? "—" : usd(v("volume_24h")!), missing: why("volume_24h"),
      sub: "all venues CoinGecko tracks", help: f("volume_24h")?.note },
    { key: "dominance", label: "Market-cap dominance", value: v("dominance") === null ? "—" : `${v("dominance")!.toFixed(2)}%`, missing: why("dominance"),
      sub: "of total crypto market cap", help: f("dominance")?.note },
    { key: "ath_drawdown", label: "From all-time high", value: dd === null ? "—" : `${dd < 0 ? "−" : ""}${Math.abs(dd).toFixed(1)}%`, missing: why("ath_drawdown"),
      tone: dd !== null && dd < 0 ? "down" : undefined,
      sub: ath !== null ? `high ${usd(ath)}${athDate ? ` on ${day(athDate)}` : ""}` : undefined },
    { key: "tvl", label: "DeFi TVL on the network", value: v("tvl") === null ? "—" : usd(v("tvl")!), missing: why("tvl"),
      sub: mcapTvl !== null ? `market cap ÷ TVL ${mcapTvl.toFixed(1)}×` : undefined, help: f("tvl")?.note },
  ];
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
  if (load.status === "loading") return <p role="status" className="py-8 text-sm text-ink-muted">Loading financials…</p>;
  if (load.status === "refused") return <Notice tone="info">{load.reason}</Notice>;
  if (load.status === "error") {
    return <Notice tone="error">Financials could not be loaded: {load.reason}{" "}
      <button type="button" onClick={retry} className="underline">Try again</button></Notice>;
  }
  const a = load.value;
  const panels = a.panels ?? fallbackPanels(a);
  const cgFailed = a.sources.find((s) => s.name === "CoinGecko")?.error;
  return (
    <div className="space-y-8 pb-6" data-financials="crypto">
      <section className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <p className="flex items-center gap-1 text-[13px] text-ink-muted">
            <b className="font-medium text-ink">{a.identity.entryName}</b>
            <span>· asset-level figures across venues, not this listing&apos;s quote</span>
            <InfoTip label="how this listing maps to the asset">
              {a.identity.definition} This listing ({a.identity.venueId} {a.identity.baseAsset}) is matched to the asset by the
              verified asset mapping (each venue's own metadata names the native asset), never by its ticker. {a.identity.evidence}
            </InfoTip>
          </p>
          <SourceChip sources={a.sources.filter((s) => s.id !== "coinmetrics")} label="Summary sources" />
        </div>
        {cgFailed && <Notice tone="warn">CoinGecko could not be read ({cgFailed}); its figures are missing below, not zero.</Notice>}
        <KeyFigures label={`${a.identity.entryName} key figures`} items={keyFigures(a)} />
      </section>
      {panels.length > 0 && <PanelGrid panels={panels} sources={a.sources} />}
      <NotShown what={a.identity.entryName} items={a.unavailable ?? []} />
    </div>
  );
}
