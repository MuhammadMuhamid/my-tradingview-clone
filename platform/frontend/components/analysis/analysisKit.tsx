"use client";
/**
 * R25: the shared pieces of the fundamentals views (Financials, Network,
 * Ownership, Derivatives) — so the four read as one product:
 *
 *  - KeyFigures: the at-a-glance summary — a few BIG numbers, each with at
 *    most one short qualifier, instead of a grid of small values each
 *    carrying its provider and timestamp.
 *  - SourceChip: provenance kept, but compact — the source names (the
 *    attribution their terms ask for stays visible and linked) and the
 *    freshness; licence, read time, stale copies and failures open on demand.
 *  - PanelGrid: AnalyticsCharts two-up on wide screens; panels of one group
 *    (e.g. miner revenue · Puell · hashprice) share one card with a switch.
 *  - NotShown: every family the view cannot show, with the exact reason,
 *    folded away — honest, but not competing with the data.
 */
import { useState, type ReactNode } from "react";
import type { AnalysisSource, Panel, Unavailable } from "@/lib/analysis/types";
import { Disclosure, Notice, PopoverButton, Segmented } from "@/components/ui";
import { AnalyticsChart } from "@/components/analysis/AnalyticsChart";
import { httpHref } from "@/lib/externalLink";

export interface KeyFigure {
  key: string;
  label: string;
  value: string;
  /** One short qualifier under the number ("of 21 M max", "#1 by market cap"). */
  sub?: ReactNode;
  /** Why the value is missing (shown in place of the qualifier). */
  missing?: string | null;
  help?: string;
  tone?: "up" | "down";
}

/** Up to six figures sit in ONE row on a wide screen; more wrap into rows of four. Literal classes (Tailwind scans them). */
const WIDE_COLS: Record<number, string> = { 5: "xl:grid-cols-5", 6: "xl:grid-cols-6" };

/**
 * `primary`: the view's headline group — a few large numbers (R26 §2: capitalization, FDV, supply).
 * `default`: the at-a-glance row of Network / Ownership / Derivatives.
 */
export function KeyFigures({ items, label, size = "default" }: { items: KeyFigure[]; label: string; size?: "default" | "primary" }): ReactNode {
  const primary = size === "primary";
  return (
    <dl aria-label={label} data-key-figures={size}
      className={primary ? "grid grid-cols-2 gap-x-8 gap-y-5 lg:grid-cols-4"
        : `grid grid-cols-2 gap-x-8 gap-y-5 sm:grid-cols-3 lg:grid-cols-4 ${WIDE_COLS[items.length] ?? ""}`}>
      {items.map((f) => (
        <div key={f.key} className="min-w-0" data-fact={f.key}>
          <dt className="truncate text-[13px] text-ink-muted" title={f.help}>{f.label}</dt>
          <dd className={`tabular mt-0.5 font-semibold ${primary ? "text-[22px] leading-7 sm:text-[26px] sm:leading-8" : "text-[22px] leading-7"} ${
            f.tone === "up" ? "text-up" : f.tone === "down" ? "text-down" : "text-ink"}`}>
            {f.value}
          </dd>
          {(f.missing || f.sub) && (
            // One line under the number; the whole qualifier stays in the DOM and in the tooltip.
            // R26 review A4: a phone has no hover — there the whole qualifier (and a missing value's reason) wraps in view.
            <dd className="mt-0.5 text-[12px] leading-4 text-ink-faint sm:truncate" title={f.missing ?? (typeof f.sub === "string" ? f.sub : f.help)}>
              {f.missing ?? f.sub}
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}

/**
 * R26 §2: the secondary metrics, organised but quieter than the headline group — label, value and one
 * qualifier in a compact ruled grid. Nothing useful is dropped; it just does not compete with the primary figures.
 */
export function SecondaryFigures({ items, label }: { items: KeyFigure[]; label: string }): ReactNode {
  if (items.length === 0) return null;
  return (
    <dl aria-label={label} data-secondary-figures=""
      className={`grid grid-cols-2 gap-x-6 gap-y-3 border-y border-border py-3 sm:grid-cols-3 lg:grid-cols-4 ${items.length > 4 ? "xl:grid-cols-6" : ""}`}>
      {items.map((f) => (
        <div key={f.key} className="min-w-0" data-fact={f.key}>
          <dt className="truncate text-[12px] leading-4 text-ink-muted" title={f.help}>{f.label}</dt>
          <dd className={`tabular mt-0.5 text-[15px] font-semibold leading-5 ${f.tone === "up" ? "text-up" : f.tone === "down" ? "text-down" : "text-ink"}`}>
            {f.value}
          </dd>
          {(f.missing || f.sub) && (
            <dd className="mt-0.5 text-[11.5px] leading-4 text-ink-faint sm:line-clamp-2" title={f.missing ?? (typeof f.sub === "string" ? f.sub : f.help)}>
              {f.missing ?? f.sub}
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}

/** "How these figures are defined" — the definitions that keep similar-sounding figures apart, folded. */
export function Definitions({ items, summary = "How these figures are defined" }: { items: Array<{ term: string; text: ReactNode }>; summary?: string }): ReactNode {
  if (items.length === 0) return null;
  return (
    <Disclosure summary={summary}>
      {/* Two balanced text columns (no ragged grid rows between definitions of different lengths). */}
      <dl className="max-w-[1100px] gap-x-8 pt-1 text-[12.5px] leading-[18px] md:columns-2" data-definitions="">
        {items.map((d) => (
          <div key={d.term} className="mb-2 break-inside-avoid"><dt className="inline font-medium text-ink">{d.term}. </dt><dd className="inline text-ink-muted">{d.text}</dd></div>
        ))}
      </dl>
    </Disclosure>
  );
}

const when = (iso: string | null) => iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "time not reported";

/** "Powered by CoinGecko · DefiLlama · read 04:05 UTC ⓘ" — the details on demand. */
export function SourceChip({ sources, label = "Sources" }: { sources: AnalysisSource[]; label?: string }): ReactNode {
  if (sources.length === 0) return null;
  const latest = sources.map((s) => s.fetchedAt).filter((x): x is string => !!x).sort().pop() ?? null;
  const flagged = sources.some((s) => s.stale || s.error);
  const details = () => (
    <div className="ts-app w-[min(320px,calc(100vw-32px))] space-y-2 whitespace-normal px-3 py-2.5 text-[12.5px] leading-[18px] text-ink">
      {sources.map((s) => (
        <div key={s.id ?? s.name}>
          <a href={httpHref(s.url)} target="_blank" rel="noopener noreferrer" className="font-medium underline underline-offset-2">{s.attribution}</a>
          {s.licence && <div className="text-ink-muted">Licence: {s.licence}</div>}
          <div className="text-ink-muted">Read {when(s.fetchedAt)}</div>
          {s.note && <div className="text-warn">{s.note}</div>}
          {s.error && <div className="text-warn">Not read: {s.error}</div>}
        </div>
      ))}
      <p className="border-t border-border pt-2 text-ink-faint">Reference data only — not advice, and not a Shariah decision.</p>
    </div>
  );
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-ink-faint" data-source-chip="">
      {/*
       * R26 review A6 — phone: ONE row and ONE 44px target. The first attribution stays visible as the button's text
       * (CoinGecko's terms ask for it near the data), with the read time; every source's link, licence and state is in
       * the popover it opens.
       */}
      <PopoverButton label={`${label}: ${sources[0]!.attribution}${sources.length > 1 ? ` and ${sources.length - 1} more` : ""} — details`}
        title="Source details — licence, read time, failures"
        className={`tvc-control inline-flex items-center rounded px-1 text-left text-[12px] sm:hidden ${flagged ? "text-warn" : "text-ink-muted"}`}
        popover={details}>
        <span className="underline underline-offset-2">{sources[0]!.attribution}</span>
        {sources.length > 1 && <span className="ml-1 text-ink-faint">+{sources.length - 1}</span>}
        {latest && <span className="ml-2 text-ink-faint">{latest.slice(11, 16)} UTC</span>}
        <span className="ml-2 text-ink-faint">{flagged ? "· stale or missing" : "· details"}</span>
      </PopoverButton>
      {sources.map((s) => (
        <span key={s.id ?? s.name} className="hidden items-center whitespace-nowrap sm:inline-flex">
          <a href={httpHref(s.url)} target="_blank" rel="noopener noreferrer" className="text-ink-muted underline underline-offset-2 hover:text-ink">
            {s.attribution}
          </a>
        </span>
      ))}
      {/* "read hh:mm UTC" and "details" stay together on one line. */}
      <span className="hidden items-center gap-x-1.5 whitespace-nowrap sm:inline-flex">
      {latest && <span>read {latest.slice(11, 16)} UTC</span>}
      <PopoverButton label={`${label}: details`} title="Source details — licence, read time, failures"
        className={`tvc-control inline-flex h-5 items-center rounded px-1.5 text-[11px] ${flagged ? "text-warn" : "text-ink-faint"}`}
        popover={details}>
        {flagged ? "stale or missing · details" : "details"}
      </PopoverButton>
      </span>
    </span>
  );
}

/** The panel's own sources line, under its chart. */
function PanelSources({ panel, sources }: { panel: Panel; sources: AnalysisSource[] }): ReactNode {
  const mine = panel.sources.map((id) => sources.find((s) => s.id === id)).filter((s): s is AnalysisSource => !!s);
  const last = panel.series.filter((s) => s.role !== "price").map((s) => {
    for (let i = s.values.length - 1; i >= 0; i--) if (s.values[i] !== null) return s.t0 + i * 86_400_000;
    return 0;
  });
  const through = last.length ? new Date(Math.max(...last)).toISOString().slice(0, 10) : null;
  return (
    <p className="mt-1 text-[11.5px] text-ink-faint" data-panel-sources="">
      {mine.map((s, i) => (
        <span key={s.id}>{i > 0 && " · "}
          <a href={httpHref(s.url)} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-ink-muted">
            {s.attribution}{s.licence?.startsWith("CC") ? ` (${s.licence.split(" —")[0]})` : ""}
          </a>
          {s.stale && <span className="text-warn"> · older copy</span>}
        </span>
      ))}
      {through && <span> · daily, through {through}</span>}
    </p>
  );
}

function PanelCard({ panels, sources, wide = false }: { panels: Panel[]; sources: AnalysisSource[]; wide?: boolean }): ReactNode {
  const [active, setActive] = useState(panels[0]!.key);
  const panel = panels.find((p) => p.key === active) ?? panels[0]!;
  return (
    <section className={`min-w-0 ${wide ? "xl:col-span-2" : ""}`} data-panel={panel.key}>
      <AnalyticsChart key={panel.key} panel={panel}
        toolbar={panels.length > 1 ? (
          <Segmented label={`${panel.title}: measure`} value={panel.key} onChange={setActive}
            options={panels.map((p) => ({ value: p.key, label: p.tab ?? p.title }))} />
        ) : undefined} />
      <PanelSources panel={panel} sources={sources} />
    </section>
  );
}

export function PanelGrid({ panels, sources }: { panels: Panel[]; sources: AnalysisSource[] }): ReactNode {
  const cards: Panel[][] = [];
  for (const p of panels) {
    const group = p.group ? cards.find((c) => c[0]!.group === p.group) : undefined;
    if (group) group.push(p); else cards.push([p]);
  }
  return (
    <div className={`grid grid-cols-1 gap-x-10 gap-y-10 ${cards.length > 1 ? "xl:grid-cols-2" : ""}`} data-panel-grid="">
      {/* An odd last card spans the row instead of leaving an empty half. */}
      {cards.map((c, i) => <PanelCard key={c[0]!.key} panels={c} sources={sources} wide={cards.length > 1 && cards.length % 2 === 1 && i === cards.length - 1} />)}
    </div>
  );
}

export function NotShown({ items, what, defaultOpen }: { items: Unavailable[]; what: string; defaultOpen?: boolean }): ReactNode {
  if (items.length === 0) return null;
  return (
    <Disclosure defaultOpen={defaultOpen} summary={`Not shown for ${what} (${items.length}) — why`}>
      <ul className="max-w-[860px] space-y-1.5 pt-1 text-[12.5px] leading-[18px]" data-not-shown="">
        {items.map((u) => (
          <li key={u.key}><b className="font-medium text-ink">{u.title}.</b> <span className="text-ink-muted">{u.reason}</span></li>
        ))}
      </ul>
    </Disclosure>
  );
}

/**
 * R26 §2: what the view covers, truthfully — the daily span its charts draw and how many families it cannot
 * show (their reasons are in "Not shown" at the end of the view).
 */
export function Coverage({ panels, notShown }: { panels: Panel[]; notShown: number }): ReactNode {
  let first = Infinity, last = -Infinity;
  for (const p of panels) for (const s of p.series) {
    if (s.role === "price") continue;
    const i0 = s.values.findIndex((v) => v !== null);
    if (i0 < 0) continue;
    let i1 = s.values.length - 1;
    while (i1 > i0 && s.values[i1] === null) i1--;
    first = Math.min(first, s.t0 + i0 * 86_400_000); last = Math.max(last, s.t0 + i1 * 86_400_000);
  }
  if (!Number.isFinite(first) && notShown === 0) return null;
  const d = (t: number) => new Date(t).toISOString().slice(0, 10);
  return (
    <p className="text-[12px] text-ink-faint" data-coverage="">
      {Number.isFinite(first) && <>{panels.length} chart{panels.length === 1 ? "" : "s"} · daily, UTC · {d(first)} to {d(last)}</>}
      {notShown > 0 && <>{Number.isFinite(first) ? " · " : ""}{notShown} not shown (reasons at the end)</>}
    </p>
  );
}

/** A section heading inside a view (Open interest, Funding, …). */
export function ViewHeading({ children, right }: { children: ReactNode; right?: ReactNode }): ReactNode {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h2 className="text-[17px] font-semibold text-ink">{children}</h2>
      {right}
    </div>
  );
}

/**
 * The one loading / refused / error presentation for every analysis view:
 * a quiet status line while reading, the server's own reason when a view does
 * not apply, and the failure with a retry — never an empty chart.
 */
export function ViewState({ state, what, retry }: {
  state: { status: "loading" } | { status: "refused"; reason: string } | { status: "error"; reason: string };
  /** "financials", "network data" — completes "Loading …" and "… could not be loaded". */
  what: string;
  retry?: () => void;
}): ReactNode {
  if (state.status === "loading") {
    // R26 review A6: a cold read can take seconds — the page's shape (figures, then two chart cards) appears at once.
    return (
      <div data-view-state="loading" className="space-y-6 pt-2">
        <p role="status" className="text-[13px] text-ink-muted">Loading {what}…</p>
        <div aria-hidden="true" className="grid grid-cols-2 gap-x-8 gap-y-4 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="space-y-2"><div className="h-3 w-24 rounded bg-surface-2" /><div className="h-7 w-32 animate-pulse rounded bg-surface-2" /></div>
          ))}
        </div>
        <div aria-hidden="true" className="grid grid-cols-1 gap-10 xl:grid-cols-2">
          {[0, 1].map((i) => <div key={i} className="h-[300px] animate-pulse rounded-md bg-surface-2" />)}
        </div>
      </div>
    );
  }
  if (state.status === "refused") return <div data-view-state="refused"><Notice tone="info">{state.reason}</Notice></div>;
  return (
    <div data-view-state="error">
      <Notice tone="error">The {what} could not be loaded: {state.reason}
        {retry && <>{" "}<button type="button" onClick={retry} className="underline">Try again</button></>}</Notice>
    </div>
  );
}
