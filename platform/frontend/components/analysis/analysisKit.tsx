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
import { Disclosure, InfoTip, Notice, PopoverButton } from "@/components/ui";
import { AnalyticsChart } from "@/components/analysis/AnalyticsChart";
import { httpHref } from "@/lib/externalLink";

export interface KeyFigure {
  key: string;
  label: string;
  value: string;
  /** A unit written small after the number ("906.70 B" + "USD"), as the reference sets it. */
  unit?: string;
  /** A signed change shown inline after the value ("−1.47%"), coloured by its sign. */
  change?: { text: string; tone: "up" | "down" | "flat" };
  /** One short qualifier ("of 21 M max", "#1 by market cap"): in the label's tooltip; written out on a phone (no hover). */
  sub?: ReactNode;
  /** Why the value is missing — always written out under the dash. */
  missing?: string | null;
  help?: string;
  tone?: "up" | "down";
  /** A qualifier that must stay visible on every screen (e.g. "preliminary"). */
  note?: ReactNode;
}

/**
 * R26 visual parity: the reference's key figures — a five-column grid (a sixth figure wraps to a second row, as
 * its Derivatives summary does), a 16px label over an 18px semibold value with its unit set small. No cards,
 * no rules, no qualifier lines competing with the numbers: a qualifier is the label's tooltip (and written out
 * on a phone, which has no hover); only a missing value's reason or a `note` is always shown.
 */
export function KeyFigures({ items, label }: { items: KeyFigure[]; label: string; size?: "default" | "primary" }): ReactNode {
  if (items.length === 0) return null;
  return (
    <dl aria-label={label} data-key-figures=""
      className="grid gap-x-8 gap-y-[26px] [grid-template-columns:repeat(auto-fill,minmax(max(150px,calc((100%-128px)/5)),1fr))] sm:[grid-template-columns:repeat(auto-fill,minmax(max(200px,calc((100%-128px)/5)),1fr))]">
      {items.map((f) => {
        const tip = [typeof f.sub === "string" ? f.sub : null, f.help].filter(Boolean).join(" — ") || undefined;
        return (
          <div key={f.key} className="min-w-0" data-fact={f.key}>
            <dt className={`text-[16px] leading-6 text-ink-muted ${tip ? "cursor-help" : ""}`} title={tip}>{f.label}</dt>
            <dd className="tabular mt-0.5 flex flex-wrap items-baseline gap-x-1.5 text-[18px] font-semibold leading-6">
              <span className={f.tone === "up" ? "text-up" : f.tone === "down" ? "text-down" : "text-ink-muted"}>{f.value}</span>
              {f.unit && f.value !== "—" && <span className="-ml-1 text-[11px] font-semibold leading-none text-ink-muted">{f.unit}</span>}
              {f.change && <span className={`text-[16px] font-normal ${f.change.tone === "up" ? "text-up" : f.change.tone === "down" ? "text-down" : "text-ink-faint"}`}>{f.change.text}</span>}
            </dd>
            {f.missing ? (
              <dd className="mt-0.5 text-[13px] leading-[18px] text-ink-faint">{f.missing}</dd>
            ) : f.note || f.sub ? (
              <dd className={`mt-0.5 text-[13px] leading-[18px] text-ink-faint ${f.note ? "" : "sm:hidden"}`}>{f.note ?? f.sub}</dd>
            ) : null}
          </div>
        );
      })}
    </dl>
  );
}

/** Kept for callers of the R26 two-tier summary: the secondary figures join the same grid (one presentation). */
export function SecondaryFigures({ items, label }: { items: KeyFigure[]; label: string }): ReactNode {
  return <KeyFigures items={items} label={label} />;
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

/** The panel's own sources, for its ⓘ: attribution (linked), licence, and through which day — off the chart itself. */
export function panelSourceNote(panel: Panel, sources: AnalysisSource[]): ReactNode {
  const mine = panel.sources.map((id) => sources.find((s) => s.id === id)).filter((s): s is AnalysisSource => !!s);
  const last = panel.series.filter((s) => s.role !== "price").map((s) => {
    for (let i = s.values.length - 1; i >= 0; i--) if (s.values[i] !== null) return s.t0 + i * 86_400_000;
    return 0;
  });
  const through = last.length ? new Date(Math.max(...last)).toISOString().slice(0, 10) : null;
  if (mine.length === 0 && !through) return null;
  return (
    <span data-panel-sources="">
      Source: {mine.map((s, i) => (
        <span key={s.id}>{i > 0 && " · "}
          <a href={httpHref(s.url)} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
            {s.attribution}{s.licence?.startsWith("CC") ? ` (${s.licence.split(" —")[0]})` : ""}
          </a>
          {s.stale && <span className="text-warn"> · older copy</span>}
        </span>
      ))}
      {through && <span> · daily, UTC, through {through}</span>}
    </span>
  );
}

function PanelCard({ panels, sources, wide = false }: { panels: Panel[]; sources: AnalysisSource[]; wide?: boolean }): ReactNode {
  const [active, setActive] = useState(panels[0]!.key);
  const panel = panels.find((p) => p.key === active) ?? panels[0]!;
  return (
    <section className={`min-w-0 ${wide ? "xl:col-span-2" : ""}`} data-panel={panel.key} data-panel-width={wide ? "full" : "half"}>
      <AnalyticsChart key={panel.key} panel={panel} size={wide ? "section" : "card"} sourceNote={panelSourceNote(panel, sources)}
        switcher={panels.length > 1 ? (
          <span role="group" aria-label={`${panel.title}: measure`} className="flex flex-wrap gap-2">
            {panels.map((p) => (
              <button key={p.key} type="button" aria-pressed={p.key === panel.key} onClick={() => setActive(p.key)} className="ts-analysis-pill">
                {p.tab ?? p.title}
              </button>
            ))}
          </span>
        ) : undefined} />
    </section>
  );
}

/** A row of the reference's pills (one pressed) — a view's own filter or mode switch, e.g. News "Headlines | SEC filings". */
export function Pills<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: ReadonlyArray<{ value: T; label: string }>; onChange: (v: T) => void;
}): ReactNode {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2" data-pills="">
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)} className="ts-analysis-pill">
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * R26 visual parity: a view's panels in the reference page's order (`order` = panel keys; a group's tabs follow the
 * same order). Panels the order does not name keep their server order AFTER the named ones — a new panel is never
 * dropped.
 */
export function referenceOrder(panels: Panel[], order: readonly string[]): Panel[] {
  const rank = (p: Panel) => { const i = order.indexOf(p.key); return i < 0 ? order.length : i; };
  return panels.map((p, i) => ({ p, i })).sort((x, y) => rank(x.p) - rank(y.p) || x.i - y.i).map((x) => x.p);
}

/**
 * R26 visual parity — one block of a reference page: the panel keys that draw it (several = one card with a pill
 * switch, in this order), full or half width, and — when none of them came — the slot that keeps the block IN PLACE:
 * the reference's title and one-line description over a quiet "Not available — <reason>" box (no axes, no data).
 * The reason is the server's, from the first `unavailable` key it sent; `action` names what would unlock it.
 */
export interface LayoutBlock {
  keys: readonly string[];
  full?: boolean;
  slot?: { title: string; description: string; unavailable: readonly string[]; action?: string };
}
export type ResolvedBlock =
  | { kind: "panels"; panels: Panel[]; full: boolean }
  | { kind: "slot"; block: LayoutBlock; reason: string; full: boolean };

/**
 * Blocks in the reference's order; a block with neither a panel nor a server reason is skipped (nothing invented).
 * `slotted` = the unavailable keys a slot already explains (the footer's "Not shown" omits them — no duplication);
 * `rest` = panels no block names (this product's extras), drawn after the reference's blocks. Exported for tests.
 */
export function resolveLayout(panels: readonly Panel[], unavailable: readonly Unavailable[], layout: readonly LayoutBlock[]):
  { blocks: ResolvedBlock[]; rest: Panel[]; slotted: Set<string> } {
  const blocks: ResolvedBlock[] = [];
  const used = new Set<string>(), slotted = new Set<string>();
  for (const b of layout) {
    const mine = b.keys.map((k) => panels.find((p) => p.key === k)).filter((p): p is Panel => !!p);
    if (mine.length > 0) {
      mine.forEach((p) => used.add(p.key));
      blocks.push({ kind: "panels", panels: mine, full: !!b.full });
      continue;
    }
    const why = b.slot ? unavailable.find((u) => b.slot!.unavailable.includes(u.key)) : undefined;
    if (b.slot && why) {
      slotted.add(why.key);
      blocks.push({ kind: "slot", block: b, reason: why.reason, full: !!b.full });
    }
  }
  // A half block left without a partner spans the row (an empty half is never left).
  let run: ResolvedBlock[] = [];
  const close = () => { if (run.length % 2 === 1) run[run.length - 1]!.full = true; run = []; };
  for (const b of blocks) { if (b.full) close(); else run.push(b); }
  close();
  return { blocks, rest: panels.filter((p) => !used.has(p.key)), slotted };
}

/** A reference block we cannot draw, in place: its title and description, then why — in a quiet chart-height box. */
function UnavailableSlot({ block, reason }: { block: LayoutBlock; reason: string }): ReactNode {
  const s = block.slot!, wide = !!block.full;
  return (
    <section className={`min-w-0 ${wide ? "xl:col-span-2" : ""}`} data-unavailable-slot={s.unavailable[0]} data-panel-width={wide ? "full" : "half"}>
      <h3 className={`font-semibold text-ink-muted ${wide ? "text-[20px] leading-7" : "text-[16px] leading-6"}`}>{s.title}</h3>
      <p className={`text-ink-muted ${wide ? "mt-1 text-[18px] leading-[26px]" : "mt-0.5 text-[16px] leading-6"}`}>{s.description}</p>
      {/* R26 review 2 (N1, N2): a quiet 104px band with ONE plain line; the exact reason (sources, metric ids) is in the ⓘ. */}
      <div className="mt-5 flex h-[104px] items-center justify-center rounded-md px-8" style={{ backgroundColor: "var(--ts-surface-2)" }}>
        <p className="flex items-center gap-1.5 text-center text-[15px] leading-[22px] text-ink-faint">
          <span><span className="font-medium text-ink-muted">Not available</span>{s.action ? <> — {s.action}</> : null}</span>
          <InfoTip label={`Why ${s.title} is not available`}>{reason}</InfoTip>
        </p>
      </div>
    </section>
  );
}

/**
 * The reference's chart layout: two charts side by side, ~72px apart, ~88px between rows; a chart that tells
 * a long story (valuation vs cost basis, mining, distribution…) takes the full width with a section-size
 * heading. `full` names those panels; an odd last card spans the row instead of leaving an empty half.
 */
export function PanelGrid({ panels, sources, full = [], layout, unavailable = [] }: {
  panels: Panel[]; sources: AnalysisSource[]; full?: readonly string[];
  /** R26: the reference page's blocks, in order — each drawn as its chart, or in place as a "Not available" slot. */
  layout?: readonly LayoutBlock[];
  /** The server's reasons, for the slots. */
  unavailable?: readonly Unavailable[];
}): ReactNode {
  if (layout) {
    const r = resolveLayout(panels, unavailable, layout);
    return (
      <div className="space-y-[88px]">
        <div className="grid grid-cols-1 gap-x-[72px] gap-y-[88px] xl:grid-cols-2" data-panel-grid="" data-layout="reference">
          {r.blocks.map((b) => b.kind === "panels"
            ? <PanelCard key={b.panels[0]!.key} panels={b.panels} sources={sources} wide={b.full} />
            : <UnavailableSlot key={b.block.slot!.title} block={b.block} reason={b.reason} />)}
        </div>
        {r.rest.length > 0 && <PanelGrid panels={r.rest} sources={sources} full={full} />}
      </div>
    );
  }
  const cards: Panel[][] = [];
  for (const p of panels) {
    const group = p.group ? cards.find((c) => c[0]!.group === p.group) : undefined;
    if (group) group.push(p); else cards.push([p]);
  }
  // Half-width cards pair up between full-width ones; a half card left without a partner spans the row.
  const isFull = (c: Panel[]) => c.some((p) => full.includes(p.key));
  const wide = new Set<number>();
  let run: number[] = [];
  const close = () => { if (run.length % 2 === 1) wide.add(run[run.length - 1]!); run = []; };
  cards.forEach((c, i) => { if (isFull(c)) { close(); wide.add(i); } else run.push(i); });
  close();
  return (
    <div className="grid grid-cols-1 gap-x-[72px] gap-y-[88px] xl:grid-cols-2" data-panel-grid="">
      {cards.map((c, i) => <PanelCard key={c[0]!.key} panels={c} sources={sources} wide={wide.has(i) && cards.length > 0} />)}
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
export function Coverage({ panels, notShown, inPlace = 0 }: { panels: Panel[]; notShown: number; inPlace?: number }): ReactNode {
  let first = Infinity, last = -Infinity;
  for (const p of panels) for (const s of p.series) {
    if (s.role === "price") continue;
    const i0 = s.values.findIndex((v) => v !== null);
    if (i0 < 0) continue;
    let i1 = s.values.length - 1;
    while (i1 > i0 && s.values[i1] === null) i1--;
    first = Math.min(first, s.t0 + i0 * 86_400_000); last = Math.max(last, s.t0 + i1 * 86_400_000);
  }
  if (!Number.isFinite(first) && notShown === 0 && inPlace === 0) return null;
  const d = (t: number) => new Date(t).toISOString().slice(0, 10);
  // R26 review 2 (N5): a chart is a BLOCK on the page — a group's measures switch inside one chart.
  const charts = new Set(panels.map((p) => p.group ?? p.key)).size;
  const parts = [
    Number.isFinite(first) ? `${charts} chart${charts === 1 ? "" : "s"} · daily values, UTC · ${d(first)} to ${d(last)}` : null,
    inPlace > 0 ? `${inPlace} not available (marked in place above)` : null,
    notShown > 0 ? `${notShown} more not shown (reasons below)` : null,
  ].filter(Boolean);
  return <p className="text-[14px] text-ink-faint" data-coverage="">{parts.join(" · ")}</p>;
}

/** A section heading inside a view (Open interest, Liquidations, …): the reference's 20px title and 18px description. */
export function ViewHeading({ children, right, description }: { children: ReactNode; right?: ReactNode; description?: ReactNode }): ReactNode {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1" data-view-heading="">
      <div className="min-w-0">
        <h2 className="text-[20px] font-semibold leading-7 text-ink-muted">{children}</h2>
        {description && <p className="mt-1 text-[18px] leading-[26px] text-ink-muted">{description}</p>}
      </div>
      {right}
    </div>
  );
}

/**
 * R26 visual parity: provenance moves OFF the data and to the end of the view, where the reference puts its
 * disclaimer — every source with its attribution link, licence and read time (CoinGecko's attribution stays on
 * the page that shows its figures), the span the charts cover, the definitions, and what is not shown and why.
 */
export function ViewFooter({ sources, panels, notShown = [], what, definitions = [], notShownOpen, inPlace = 0, children }: {
  /** Reference blocks shown in place as "Not available" (counted in the coverage line). */
  inPlace?: number;
  sources: AnalysisSource[];
  panels?: Panel[];
  notShown?: Unavailable[];
  /** "Bitcoin" — completes "Not shown for …". */
  what: string;
  definitions?: Array<{ term: string; text: ReactNode }>;
  notShownOpen?: boolean;
  children?: ReactNode;
}): ReactNode {
  return (
    <footer className="mt-[88px] space-y-3 text-[14px] leading-[22px] text-ink-faint" data-view-footer="">
      <h2 className="text-[18px] font-semibold leading-7 text-ink-muted">Sources and coverage</h2>
      {sources.length > 0 && (
        <ul className="space-y-0.5" data-footer-sources="">
          {sources.map((s) => (
            <li key={s.id ?? s.name}>
              <a href={httpHref(s.url)} target="_blank" rel="noopener noreferrer" className="text-ink-muted underline underline-offset-2 hover:text-ink">{s.attribution}</a>
              {s.licence && <span> · {s.licence}</span>}
              <span> · read {when(s.fetchedAt)}</span>
              {s.note && <span className="text-warn"> · {s.note}</span>}
              {s.error && <span className="text-warn"> · not read: {s.error}</span>}
            </li>
          ))}
        </ul>
      )}
      {panels && <Coverage panels={panels} notShown={notShown.length} inPlace={inPlace} />}
      {children}
      <div className="space-y-1">
        <Definitions items={definitions} />
        <NotShown what={what} items={notShown} defaultOpen={notShownOpen} />
      </div>
      <p>Reference data only — not advice, and not a Shariah decision.</p>
    </footer>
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
        <p role="status" className="text-[16px] text-ink-muted">Loading {what}…</p>
        <div aria-hidden="true" className="grid grid-cols-2 gap-x-8 gap-y-4 lg:grid-cols-5">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="space-y-2"><div className="h-3 w-24 rounded bg-surface-2" /><div className="h-7 w-32 animate-pulse rounded bg-surface-2" /></div>
          ))}
        </div>
        <div aria-hidden="true" className="grid grid-cols-1 gap-x-[72px] gap-y-10 pt-14 xl:grid-cols-2">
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
