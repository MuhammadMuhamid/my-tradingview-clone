"use client";
/**
 * Asset facts (R23 C3) for a crypto spot listing: what public reference
 * sources report about the ASSET (market cap, supply, aggregate volume,
 * dominance, all-time high, network TVL), reached only through the verified
 * cross-venue identity — never through the ticker. Every figure carries its
 * source and time; a figure the source does not report says so. One read when
 * opened; the server caches and attributes.
 */
import type { ReactNode } from "react";
import { api } from "@/lib/api";
import type { CryptoAnalysis, Fact } from "@/lib/analysis/types";
import { analysisInstrumentId } from "@/lib/analysis/workspace";
import { Notice } from "@/components/ui";
import { MiniLineChart, compact } from "@/components/analysis/charts";
import { useSectionLoad, type SectionLoad } from "@/components/analysis/useSectionLoad";

/** `symbol` null reads nothing (a contract listing has no asset record of its own). */
export function useCryptoAnalysis(symbol: string | null): [SectionLoad<CryptoAnalysis>, () => void] {
  const id = symbol === null ? null : analysisInstrumentId(symbol) ?? symbol;
  return useSectionLoad(id === null ? null : `crypto|${id}`, (signal) => api.analysisCrypto(id!, signal));
}

function factValue(f: Fact): string {
  if (f.value === null) return "—";
  switch (f.unit) {
    case "USD": return `$${compact(f.value)}`;
    case "%": return `${f.value < 0 ? "−" : ""}${Math.abs(f.value).toFixed(2)}%`;
    case "rank": return `#${f.value}`;
    case "ratio": return `${f.value.toFixed(2)}×`;
    default: return `${compact(f.value)} ${f.unit}`;
  }
}

const when = (iso: string | null) => iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "time not reported";

export function AssetFactsView({ symbol }: { symbol: string }): ReactNode {
  const [load, retry] = useCryptoAnalysis(symbol);
  if (load.status === "loading") return <p role="status" className="py-8 text-sm text-ink-muted">Loading asset facts…</p>;
  if (load.status === "refused") return <Notice tone="info">{load.reason}</Notice>;
  if (load.status === "error") {
    return <Notice tone="error">Asset facts could not be loaded: {load.reason}{" "}
      <button type="button" onClick={retry} className="underline">Try again</button></Notice>;
  }
  const a = load.value;
  const cg = a.sources.find((s) => s.name === "CoinGecko");
  return (
    <div className="space-y-5">
      <p className="text-[13px] text-ink-muted">
        <b className="font-medium text-ink">{a.identity.entryName}</b> — {a.identity.definition}{" "}
        <span className="text-ink-faint" title={a.identity.evidence}>
          This listing ({a.identity.venueId} {a.identity.baseAsset}) is matched to the asset by Trading Scene&apos;s <span title={`Mapping ${a.identity.mappingVersion}`}>verified asset mapping</span>, not by its ticker.
        </span>
      </p>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 lg:grid-cols-4">
        {a.facts.map((f) => (
          <div key={f.key} className="min-w-0" data-fact={f.key}>
            <dt className="text-[12px] text-ink-muted" title={f.note}>{f.label}</dt>
            <dd className="tabular text-[18px] font-semibold leading-tight text-ink">{factValue(f)}</dd>
            <dd className="text-[11px] text-ink-faint" title={f.reason ?? f.note}>
              {f.value === null ? (f.reason ?? "not reported") : `${f.source} · ${when(f.asOf)}`}
            </dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-5 lg:grid-cols-2">
        {a.series.marketCap ? (
          <figure>
            <figcaption className="mb-1 text-[13px] font-semibold text-ink">Market capitalization, last year <span className="font-normal text-ink-faint">· daily, USD · {a.series.marketCap.source}</span></figcaption>
            <MiniLineChart points={a.series.marketCap.points} label="Market capitalization in USD" format={(v) => `$${compact(v)}`} />
          </figure>
        ) : <p className="text-[12px] text-ink-faint">Market-cap history is not available from the source right now.</p>}
        {a.series.tvl ? (
          <figure>
            <figcaption className="mb-1 text-[13px] font-semibold text-ink">DeFi TVL on {a.series.tvl.chain}, last year <span className="font-normal text-ink-faint">· daily, USD · {a.series.tvl.source}</span></figcaption>
            <MiniLineChart points={a.series.tvl.points} label={`DeFi total value locked on ${a.series.tvl.chain} in USD`} format={(v) => `$${compact(v)}`} color="var(--ts-viz-3)" />
          </figure>
        ) : <p className="text-[12px] text-ink-faint">Network TVL history is not available for this asset.</p>}
      </div>
      <footer className="space-y-1 border-t border-border pt-2 text-[11px] text-ink-faint">
        {a.sources.map((s) => (
          <p key={s.name}>
            <a href={s.url} target="_blank" rel="noopener noreferrer" className="font-medium text-ink-muted underline">{s.attribution}</a>
            {s.fetchedAt && ` · read ${when(s.fetchedAt)}`}
            {s.note && <span className="text-warn"> · {s.note}</span>}
            {s.error && <span className="text-warn"> · {s.error}</span>}
          </p>
        ))}
        <p>Aggregate figures describe the asset across venues; they are not this listing&apos;s price or volume. Reference data only — not advice, and not a Shariah decision.</p>
        {cg?.error && <p>Figures from CoinGecko are missing because it could not be read.</p>}
      </footer>
    </div>
  );
}
