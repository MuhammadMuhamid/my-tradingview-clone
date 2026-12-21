"use client";
/**
 * R25 Network and Ownership views for a crypto spot listing's VERIFIED
 * asset. The server decides what can be shown (Coin Metrics Community,
 * DefiLlama) and says why the rest cannot; this view draws the panels, a
 * short latest-values summary, and the reasons — folded. Mining panels
 * appear only for proof-of-work chains (server rule). Addresses are not
 * users or holders: every address panel says so in its definition.
 */
import type { ReactNode } from "react";
import { api } from "@/lib/api";
import type { OnchainAnalysis, Panel } from "@/lib/analysis/types";
import { analysisInstrumentId } from "@/lib/analysis/workspace";
import { useSectionLoad } from "@/components/analysis/useSectionLoad";
import { formatValue } from "@/components/analysis/AnalyticsChart";
import { Coverage, KeyFigures, NotShown, PanelGrid, SourceChip, ViewHeading, ViewState, type KeyFigure } from "@/components/analysis/analysisKit";

/** The newest value of a panel's first metric series, with the change over 30 days. Exported for tests. */
export function latestFigure(p: Panel, seriesKey?: string, label?: string): KeyFigure | null {
  const s = p.series.find((x) => (seriesKey ? x.key === seriesKey : x.role === "metric"));
  if (!s) return null;
  let i = s.values.length - 1;
  while (i >= 0 && s.values[i] === null) i--;
  if (i < 0) return null;
  const v = s.values[i]!;
  // Daily counts swing with the weekday: compare 7-day averages, not two single days.
  const avg7 = (end: number) => {
    const w = s.values.slice(Math.max(0, end - 6), end + 1).filter((x): x is number => x !== null);
    return w.length >= 5 ? w.reduce((a, b) => a + b, 0) / w.length : null;
  };
  const now7 = avg7(i), prev7 = i >= 36 ? avg7(i - 30) : null;
  const change = now7 !== null && prev7 !== null && prev7 !== 0 && s.unit !== "%" ? ((now7 - prev7) / Math.abs(prev7)) * 100 : null;
  const on = new Date(s.t0 + i * 86_400_000).toISOString().slice(0, 10);
  return { key: `${p.key}:${s.key}`, label: label ?? s.label, value: formatValue(v, s.unit),
    // Short enough for one line under the number; the exact comparison is in the tooltip.
    sub: change === null ? `on ${on}` : `${change >= 0 ? "+" : "−"}${Math.abs(change).toFixed(1)}% vs 30 days earlier`,
    help: change === null ? `${s.label} on ${on} (daily).`
      : `${s.label} on ${on} (daily). Change: the 7-day average to ${on} against the 7-day average 30 days earlier (daily counts swing with the weekday).` };
}

const SUMMARY: Record<"network" | "ownership" | "social", Array<[panel: string, series?: string, label?: string]>> = {
  social: [["wikipedia_views", "wikipedia_views", "Wikipedia page views per day"]],
  network: [["address_activity", "active_addresses"], ["transactions", "transactions", "Transactions per day"], ["fees", "fees", "Fees per day"],
    ["miner_revenue", "miner_revenue", "Miner revenue per day"], ["hashrate", "hashrate"]],
  ownership: [["addresses_with_balance", "addresses_with_balance"], ["exchange_supply", "exchange_share"], ["exchange_supply", "exchange_supply"]],
};

/**
 * R26 §2: each view is organised by the question its panels answer, not as one uniform grid. Panels the
 * server sends that no group names still appear (under "More"), so a new panel is never dropped.
 */
const SECTIONS: Record<"network" | "ownership" | "social", Array<[title: string, keys: string[]]>> = {
  network: [["Usage — who transacts, how much, at what cost", ["address_activity", "transactions", "fees"]],
    ["Mining and security", ["miner_revenue", "puell", "hashprice", "hashrate", "difficulty"]]],
  ownership: [["Holders", ["addresses_with_balance"]], ["Exchange holdings and flows", ["exchange_supply", "exchange_netflow"]]],
  social: [["Attention", ["wikipedia_views"]]],
};
export function sectionPanels(kind: "network" | "ownership" | "social", panels: Panel[]): Array<{ title: string; panels: Panel[] }> {
  const named = SECTIONS[kind].map(([title, keys]) => ({ title, panels: panels.filter((p) => keys.includes(p.key)) }));
  const rest = panels.filter((p) => !SECTIONS[kind].some(([, keys]) => keys.includes(p.key)));
  return [...named, { title: "More", panels: rest }].filter((g) => g.panels.length > 0);
}

export function OnchainView({ symbol, kind }: { symbol: string; kind: "network" | "ownership" | "social" }): ReactNode {
  const id = analysisInstrumentId(symbol) ?? symbol;
  const [load, retry] = useSectionLoad(`${kind}|${id}`, (signal) => api.analysisOnchain(kind, id, signal));
  const noun = kind === "network" ? "network data" : kind === "ownership" ? "ownership data" : "attention data";
  if (load.status !== "ready") return <ViewState state={load} what={noun} retry={retry} />;
  const a: OnchainAnalysis = load.value;
  const sections = sectionPanels(kind, a.panels);
  const figures = SUMMARY[kind].map(([pk, sk, label]) => {
    const p = a.panels.find((x) => x.key === pk);
    return p ? latestFigure(p, sk, label) : null;
  }).filter((f): f is KeyFigure => f !== null)
    // Coin Metrics' exchange figures are preliminary ("flash") for recent days: the card says so, not only the ⓘ.
    .map((f) => f.key.startsWith("exchange_supply") ? { ...f, sub: <>{f.sub} · <span className="text-warn">preliminary</span></>,
      help: `${f.help ?? ""} Coin Metrics marks recent exchange figures "flash" (preliminary); they can be revised.` } : f);
  return (
    <div className="space-y-8 pb-6" data-onchain={kind}>
      <section className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <p className="text-[13px] text-ink-muted">
            <b className="font-medium text-ink">{a.identity.entryName}</b> · {kind === "network"
              ? "on-chain activity of the network, by UTC day"
              : kind === "ownership" ? "how the supply is held, as far as addresses show it — addresses are not owners"
                : "public attention, not social-media activity or sentiment"}
          </p>
          <SourceChip sources={a.sources} />
        </div>
        {figures.length > 0 && <KeyFigures label={`${a.identity.entryName} ${kind} latest`} items={figures} />}
        <Coverage panels={a.panels} notShown={a.unavailable.length} />
      </section>
      {sections.map((g) => (
        <section key={g.title} className="space-y-4" data-view-section={g.title}>
          {sections.length > 1 && <ViewHeading>{g.title}</ViewHeading>}
          <PanelGrid panels={g.panels} sources={a.sources} />
        </section>
      ))}
      {/* Social: what is missing IS most of the story (no permissible social-media source) — the reasons start open. */}
      <NotShown what={a.identity.entryName} items={a.unavailable} defaultOpen={kind === "social"} />
    </div>
  );
}
