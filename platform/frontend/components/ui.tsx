"use client";
/*
 * ── Why this file is a client module now (TVP8 / R6) ───────────────────────
 *
 * The chart-settings dialog's row grammar — checkbox, dropdown, colour swatch,
 * line-style button, number field — is the product's grammar, not that
 * dialog's: contract §7 says the unique pages share the primitives in this
 * file, and a second copy living under `components/tv` would be the "thirteen
 * files retyped the string" failure this file exists to prevent. Those five
 * hold state (a popover is open, a menu row is focused), so the module they
 * live in is a client module.
 *
 * The two server components that import from here — `app/getting-started` and
 * `app/journal/loading` — take `PageShell` / `PageHeader` with children and no
 * function props, which a server component renders through a client boundary
 * unchanged.
 */
import {
  useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
  type ReactNode, type RefObject,
} from "react";
import Link from "next/link";
import { menuItems, moveMenuFocus } from "@/lib/menuKeyboard";
import { useExclusivePopover } from "@/lib/useExclusivePopover";
import { splitAlpha, withAlpha } from "@/lib/colorAlpha";


/*
 * A card is a raised surface first and an outline second. The page ground is
 * `bg`, the card is `surface`, and the hairline groups rather than boxes — the
 * admin-dashboard look was every container at full border weight.
 *
 * ── Two corrections TVP7 made here ─────────────────────────────────────────
 *
 * The radius was `rounded-lg` (8px) while `Modal`'s panel is `rounded-md` (6px)
 * and the whole workstation settled on 6. The product's two primary containers
 * disagreed, in the one place a reader sees both.
 *
 * The border was `border-border/60`, and `--ts-line` is `#2e2e2e` — the exact
 * value of `--ts-bg`, the ground a card sits on. Sixty percent of an invisible
 * line is still invisible, so a page of cards had no edges at all and the
 * hierarchy was carried entirely by the fill. `--ts-line-strong` is the token
 * the workstation already uses for a line that has to be seen against the
 * ground; that is what an outer edge needs. Dividers INSIDE a card keep
 * `border-border`, where `#2e2e2e` on `#0f0f0f` reads perfectly well.
 */
/*
 * ── R25: a card is a PANEL, not an outline ─────────────────────────────────
 *
 * The owner rejected "thin outlined boxes": every group on every page was a
 * 1px rectangle on the black page, so a page read as a stack of identical
 * wireframes and nothing told the reader which box mattered. A panel is now a
 * filled surface one step up from the page (`surface-2`) with only a soft
 * edge (`--ts-line-soft`) that keeps it from dissolving on the white page in
 * light; the hairlines INSIDE it (`border-border`) do the dividing. Lists and
 * tables that are a page's main subject sit in a `Section` instead — unboxed,
 * full width, introduced by a heading.
 */
export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div data-panel="" className={`rounded-md border border-[var(--ts-line-soft)] bg-surface-2 ${className}`}>{children}</div>;
}

/*
 * The header wraps. A `right` block that no longer fits beside the title drops
 * under it, instead of squeezing the title into three lines or clipping a
 * field — measured on /alerts at 390px, where the symbol field lost its last
 * letter. At desktop widths nothing wraps, because everything fits.
 */
export function CardHeader({ title, right, description }: {
  title: ReactNode;
  right?: ReactNode;
  /** R24 F: one muted line under the card's title, instead of a paragraph inside the card. */
  description?: ReactNode;
}) {
  return (
    <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-2">
      {/* The heading stays a direct child of the header row unless there is a line under it:
          callers (and their tests) find the card as the heading's grandparent. */}
      {description ? (
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold text-ink">{title}</h2>
          <p className="mt-0.5 text-[13px] leading-snug text-ink-muted">{description}</p>
        </div>
      ) : <h2 className="text-[15px] font-semibold text-ink">{title}</h2>}
      {right}
    </div>
  );
}

/**
 * One page shell for every first-party route.
 *
 * Sixteen pages each retyped their own wrapper, and between them used four
 * max-widths (1400 / 1200 / 1100 / none), three gutter recipes and two vertical
 * rhythms. Three of those pages were 1100px wide underneath a 1400px
 * navigation bar, so the nav's own controls visibly overhung the content they
 * belonged to.
 *
 * `ts-app` is also what puts these pages inside the shared control-state and
 * menu grammar — see `app/globals.css`. Before it, `.tvc-control` and
 * `.tvc-menu` were scoped to the chart, so a button on Research could not hover
 * the way the same button hovers on the chart even if it asked to.
 */
export function PageShell({
  children, width = "wide", className = "", role, "aria-label": ariaLabel,
}: {
  children: ReactNode;
  /** `narrow` for reading pages; `full` for the Screener's own grid. */
  width?: "wide" | "narrow" | "full";
  className?: string;
  /*
   * TVP8 round two. Six pages hand-rolled this component's exact markup —
   * `ts-app mx-auto w-full max-w-[1400px] space-y-4 px-3 py-4 sm:px-4`, letter
   * for letter — while five used the component, so the product had one page
   * shell with two implementations and `PageShell` had a single caller's worth
   * of authority over a measurement eleven pages depend on.
   *
   * `journal/loading.tsx` was one of them and could not have used it: a
   * loading shell announces itself, and there was no way to put `role` and a
   * label on the element. That is the whole reason these two exist here, and
   * the reason they are named rather than spread — a shell that accepts
   * arbitrary props is a `<div>` with extra steps.
   */
  role?: string;
  "aria-label"?: string;
}) {
  /*
   * R23 V1/D3: the page starts at the rail, not in the middle of the window.
   *
   * `mx-auto` centred a 1400px column in whatever `main` was, so at the
   * owner's 2048px the Automations page began ~330px right of the rail — a
   * giant left margin over a page whose tables wanted the width. The shell is
   * now LEFT-aligned on the same 16/24px gutter as the section header above
   * it, and `wide` is 1680px so a wide table gets the room a wide window has;
   * `narrow` keeps a reading measure for prose pages.
   */
  /*
   * R24c: `wide` fills the panel, as TradingView's pages do. The 1680px cap
   * left a dead black band at the right of every page at the owner's 2048px;
   * prose keeps its reading measure through `max-w-[88ch]` on its own lines.
   */
  const max = width === "narrow" ? "max-w-[1100px]" : "";
  return (
    <div
      role={role}
      aria-label={ariaLabel}
      className={`ts-app w-full ${max} space-y-5 px-4 py-4 sm:px-6 sm:py-5 ${className}`}
    >
      {children}
    </div>
  );
}

/**
 * A page's title, its one-line explanation, and its actions.
 *
 * Seventeen `h1`s across the product used four different sizes — `text-lg`,
 * `text-base`, `text-2xl`, and on the Screener a `text-sm` heading that was
 * really a toolbar label wearing an `h1`. A reader moving between two pages
 * read two different products.
 */
export function PageHeader({ title, description, actions, leading, meta, about, aboutLabel = "Details", tabs }: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /**
   * Rendered before the title, on the same line.
   *
   * TVP8 round two: a DETAIL page puts a back link there — "← Backtests" then
   * the backtest's name — and having nowhere to put it was the reason the
   * research detail page drew its own heading instead of using this. A slot
   * is cheaper than an exemption, and an exemption nobody wrote down is a gap.
   */
  leading?: ReactNode;
  /**
   * R24 F: the page's live state, beside its title — `Chip`s such as "Dry run",
   * "2 active", "Runner off". State a reader needs at a glance belongs here,
   * not in a paragraph under the title.
   */
  meta?: ReactNode;
  /**
   * R24 F: progressive detail. The long explanation a page used to print as a
   * prose wall under its title goes here, one click away, so the title line
   * stays one sentence. Never put a safety warning here: a warning that must
   * be seen is a `Notice` on the page.
   */
  about?: ReactNode;
  aboutLabel?: string;
  /**
   * The page's own views (Execution Bot's Overview · Bots · Exchange accounts,
   * Shariah's views, Profile's sections), as a `TabStrip` of `PAGE_TAB`s. The
   * strip carries the header's one hairline.
   */
  tabs?: ReactNode;
}) {
  /*
   * ── R25 page grammar: the header is a toolbar row, not a hero ────────────
   *
   * The owner rejected R24's header (22px title, a paragraph, pill tabs on a
   * second row, then the page): on every page the first ~170px said what the
   * page was three times before it showed anything. The section and its
   * tabs are already named in the top bar, so the page header is ONE row:
   * the page's title with its live state chips, and its primary action at
   * the right. At most one muted sentence under it, and the long explanation
   * one click away ("Details"). Views of the page are underline tabs on the
   * header's hairline — pills are for filters and presets only.
   */
  return (
    <header data-page-header className="space-y-1.5">
      <div className="flex min-h-[36px] flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {/* `min-w-[min(100%,18rem)]`: on a phone the actions wrap under the title instead of squeezing it to a column. */}
        <div className="flex min-w-[min(100%,18rem)] flex-1 items-center gap-3">
          {leading}
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="text-[20px] font-semibold leading-[26px] tracking-[-0.01em] text-ink">{title}</h1>
            {meta && <div data-page-meta className="flex flex-wrap items-center gap-1.5">{meta}</div>}
          </div>
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {description && (
        <p className="max-w-[110ch] text-[13.5px] leading-[20px] text-ink-muted">{description}</p>
      )}
      {about && <Disclosure summary={aboutLabel} className="max-w-[110ch]">{about}</Disclosure>}
      {tabs && <div data-page-tabs className="pt-1">{tabs}</div>}
    </header>
  );
}

/**
 * R25: a section of a page — a heading on the page's own ground with a
 * hairline under it, then its content. No box. The page's MAIN subject (the
 * Journal's entries, the alerts list, a results table) is a Section, so it
 * reads as the page rather than as one more card; controls that belong
 * together sit in a `Card` panel.
 */
export function Section({ title, count, description, actions, children, className = "", flush = false, id }: {
  title: ReactNode;
  /** A count beside the title ("12"), quieter than the title. */
  count?: ReactNode;
  /** One muted line under the title. */
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** No gap above the content: a table whose header row sits right on the hairline. */
  flush?: boolean;
  id?: string;
}) {
  const headingId = useId();
  return (
    <section data-section="" id={id} aria-labelledby={headingId} className={className}>
      <div className="flex min-h-[36px] flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b border-border pb-2">
        <div className="min-w-0">
          <div className="flex items-baseline gap-2">
            <h2 id={headingId} className="text-[16px] font-semibold leading-[22px] text-ink">{title}</h2>
            {count !== undefined && count !== null && <span className="text-[13px] tabular text-ink-faint">{count}</span>}
          </div>
          {description && <p className="mt-0.5 text-[13px] leading-snug text-ink-muted">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      <div className={flush ? "" : "pt-3"}>{children}</div>
    </section>
  );
}

/** One figure in a `StatRow`. */
export interface Stat {
  label: ReactNode;
  value: ReactNode;
  /** A quieter line under the value ("of no limit", "12 known outcomes"). */
  sub?: ReactNode;
  tone?: "up" | "down" | "warn" | "accent" | "muted";
  help?: string;
  key?: string;
}

/**
 * R25: the page's state at a glance — a band of figures divided by hairlines
 * (Execution Bot's halt / entries / open trades, the Journal's totals,
 * Operations' health). It replaces both the prose status sentence and the
 * grid of oversized bordered zero-tiles. The cells wrap on a narrow window;
 * `-ml-px`/`-mt-px` tuck each row's leading rule under the clipped edge.
 */
export function StatRow({ items, label, className = "" }: {
  items: readonly Stat[];
  /** The band's accessible name ("Your trading at a glance"). */
  label?: string;
  className?: string;
}) {
  // accent-is-meaning: `accent` tones a figure that IS something (paper), never a selection.
  const tone = (t: Stat["tone"]) => t === "up" ? "text-up" : t === "down" ? "text-down" : t === "warn" ? "text-warn"
    : t === "accent" ? "text-accent" : t === "muted" ? "text-ink-muted" : "text-ink";
  return (
    <dl data-stat-row="" aria-label={label}
      className={`flex flex-wrap overflow-hidden rounded-lg border border-[var(--ts-line-soft)] bg-surface-2 ${className}`}>
      {items.map((s, i) => (
        <div key={s.key ?? i} {...(s.help === undefined ? {} : { "data-help": s.help })}
          className="-ml-px -mt-px min-w-[150px] flex-1 border-l border-t border-border px-4 py-3">
          <dt className="text-[12.5px] leading-[16px] text-ink-muted">{s.label}</dt>
          <dd className={`mt-1 text-[18px] font-semibold leading-[24px] tabular ${tone(s.tone)}`}>{s.value}</dd>
          {s.sub !== undefined && s.sub !== null && s.sub !== false && (
            <dd className="mt-0.5 text-[12.5px] leading-[16px] text-ink-faint">{s.sub}</dd>
          )}
        </div>
      ))}
    </dl>
  );
}

/**
 * R25: a settings row — the label and its help in a left column, the control
 * in the right, every row on the same two edges. Settings pages (Profile,
 * a bot's settings, Computers) used label-above fields of random widths,
 * which made a form read as a heap.
 */
export function FormRow({ label, help, children, htmlFor }: {
  label: ReactNode;
  help?: ReactNode;
  children: ReactNode;
  /** The control's id, so the label is its accessible name. */
  htmlFor?: string;
}) {
  return (
    <div data-form-row=""
      className="grid gap-x-8 gap-y-1.5 border-b border-border py-3.5 last:border-b-0 sm:grid-cols-[minmax(160px,240px)_minmax(0,1fr)]">
      <div className="sm:pt-1.5">
        {htmlFor ? <label htmlFor={htmlFor} className="text-[14px] font-medium text-ink">{label}</label>
          : <div className="text-[14px] font-medium text-ink">{label}</div>}
        {help && <p className="mt-0.5 max-w-[42ch] text-[12.5px] leading-snug text-ink-muted">{help}</p>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/**
 * R24 F: a small state label — "Dry run", "Paper", "2 active", "Runner off".
 *
 * Pages each drew their own pill (`rounded bg-accent/15 px-1.5 …`, `rounded-full
 * border px-2 …`) in four sizes. `tone` carries meaning only: `warn` for a
 * caution the reader must notice, `up`/`down` for a good/bad state, `accent`
 * for what something IS (paper), `neutral` for a plain fact.
 */
export function Chip({ tone = "neutral", children, title, help }: {
  tone?: "neutral" | "accent" | "warn" | "up" | "down";
  children: ReactNode;
  title?: string;
  help?: string;
}) {
  const skin = {
    neutral: "border-border-strong text-ink-muted",
    accent: "border-accent/35 bg-accent/10 text-accent",
    warn: "border-warn/40 bg-warn/10 text-warn",
    up: "border-up/35 bg-up/10 text-up",
    down: "border-down/40 bg-down/10 text-down",
  }[tone];
  return (
    <span title={title} {...(help === undefined ? {} : { "data-help": help })}
      className={`inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full border px-2.5 text-[12.5px] font-medium ${skin}`}>
      {children}
    </span>
  );
}

/**
 * R24 F: label/value facts in one wrapping row — a page's or card's summary
 * ("Saved 3 · Active 1 · Runner off") instead of a sentence or a grid of
 * oversized zero cards.
 */
export function Facts({ items, className = "" }: {
  items: ReadonlyArray<{ label: ReactNode; value: ReactNode; tone?: "up" | "down" | "warn"; key?: string }>;
  className?: string;
}) {
  return (
    <dl className={`flex flex-wrap items-baseline gap-x-6 gap-y-1.5 text-[14px] ${className}`}>
      {items.map((f, i) => (
        <div key={f.key ?? i} className="flex items-baseline gap-1.5">
          <dt className="text-ink-muted">{f.label}</dt>
          <dd className={`font-medium tabular ${f.tone === "up" ? "text-up" : f.tone === "down" ? "text-down" : f.tone === "warn" ? "text-warn" : "text-ink"}`}>{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * R24 F: the one disclosure. Forty-seven `<details>` drew their summaries in
 * fourteen ways (uppercase tracking, centred, bold, faint, muted…). This is the
 * product's: a small caret and a muted 12px label that brightens on hover.
 */
export function Disclosure({ summary, children, defaultOpen, open, onToggle, className = "", bodyClassName = "" }: {
  summary: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  /** Controlled open state, for a disclosure that opens itself on attention. */
  open?: boolean;
  onToggle?: (open: boolean) => void;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <details className={`group/disclosure ${className}`}
      {...(open === undefined ? (defaultOpen ? { open: true } : {}) : { open })}
      onToggle={onToggle ? (e) => onToggle((e.currentTarget as HTMLDetailsElement).open) : undefined}>
      <summary className="inline-flex cursor-pointer select-none list-none items-center gap-1 text-[13px] text-ink-muted hover:text-ink [&::-webkit-details-marker]:hidden">
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5"
          aria-hidden="true" className="shrink-0 transition-transform group-open/disclosure:rotate-90">
          <path d="M3.5 2l3 3-3 3" />
        </svg>
        {summary}
      </summary>
      <div className={`mt-1.5 space-y-1.5 text-[13px] leading-snug text-ink-muted ${bodyClassName}`}>{children}</div>
    </details>
  );
}

/**
 * R24 F: the shared table grammar. Forty-four tables used eleven padding and
 * type recipes; these are the one recipe, right-aligned numbers by the
 * caller's `text-right`.
 *
 * R24c: TradingView's table density — 14px rows ~41px tall on a hairline, a
 * muted 13px regular-weight header — instead of 13px rows 32px tall.
 */
export const TABLE = {
  wrap: "overflow-x-auto",
  /* `ts-page-table` (globals.css) carries the type and row height, so a hand-written table opts in with one class. */
  table: "ts-page-table w-full tabular",
  headRow: "border-b border-border text-left",
  th: "px-3 whitespace-nowrap",
  row: "border-b border-border/70 last:border-b-0 hover:bg-state-hover",
  td: "px-3 align-middle",
  /*
   * R25 mobile: a wide table on a phone scrolls sideways with its identity
   * column held (sticky, on the page's ground), so a row is never a price with
   * no name. Put on the `<table>`.
   */
  stickyFirst: "[&_:is(th,td):first-child]:sticky [&_:is(th,td):first-child]:left-0 [&_:is(th,td):first-child]:z-[1] "
    + "[&_:is(th,td):first-child]:bg-surface sm:[&_:is(th,td):first-child]:static sm:[&_:is(th,td):first-child]:bg-transparent",
} as const;

/**
 * R25 mobile (addendum 2 §4, review F5): a wide table becomes a stack of compact
 * row cards below `md` — CSS only, so each row is still ONE element with one set
 * of controls (no duplicated phone list for tests or screen readers to trip on).
 * `lead` is the row's name (first, full width), `end` pushes the row's action
 * right, `hide` drops a column a phone can live without. The header row hides.
 */
export const STACK = {
  table: "max-md:block max-md:!min-w-0",
  head: "max-md:hidden",
  body: "max-md:block",
  row: "max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-3 max-md:gap-y-1 max-md:py-2.5",
  cell: "max-md:!p-0",
  lead: "max-md:order-first max-md:basis-full max-md:!max-w-none max-md:text-[15px] max-md:font-medium",
  end: "max-md:ml-auto",
  hide: "max-md:hidden",
} as const;

/**
 * R25: a page's own views (Execution Bot's Overview · Bots · Exchange
 * accounts, Shariah's views, Profile's sections, a card's Open trades · Trade
 * history) are UNDERLINE tabs on a hairline (`TabStrip`). R24c drew them as
 * the same outlined pills as the Screener's filter presets, so a reader could
 * not tell "go to another view" from "filter this list". Pills (`Segmented`,
 * `.ts-pill`) are filters and presets only. The state is read from
 * `aria-selected` / `aria-pressed` / `aria-current="page"`, so the look and the
 * announced state are one fact.
 */
export const PAGE_TAB = "-mb-px inline-flex h-10 shrink-0 items-center whitespace-nowrap border-b-2 border-transparent "
  + "px-0.5 text-[14px] text-ink-muted hover:text-ink "
  + "aria-selected:border-ink aria-selected:font-medium aria-selected:text-ink "
  + "aria-pressed:border-ink aria-pressed:font-medium aria-pressed:text-ink "
  + "aria-[current=page]:border-ink aria-[current=page]:font-medium aria-[current=page]:text-ink";

/** The hairline a row of `PAGE_TAB`s sits on. */
export function TabStrip({ children, label, role, className = "" }: {
  children: ReactNode;
  label: string;
  /** `tablist` for in-page views; omit for a strip of links (rendered as `nav`). */
  role?: "tablist";
  className?: string;
}) {
  const cls = `no-scrollbar flex items-end gap-6 overflow-x-auto border-b border-border ${className}`;
  return role === "tablist"
    ? <div role="tablist" aria-label={label} className={cls}>{children}</div>
    : <nav aria-label={label} className={cls}>{children}</nav>;
}

/**
 * R24c: an instrument's ticker as TradingView's tables print it — a small
 * filled chip (measured: rgb 34 — the `--ts-line` value — under the ticker),
 * so the identity column reads as identities, not as prose. The
 * text is the caller's, never shortened here (BTCUSDT must not become BTCUSD).
 */
export function TickerChip({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span data-ticker-chip="" title={title}
      className="inline-flex h-[22px] items-center whitespace-nowrap rounded-[4px] bg-border px-2 text-[13px] font-medium text-ink">
      {children}
    </span>
  );
}

/**
 * Anything the page needs to say about itself: an error, a caution, a note.
 *
 * There were nine distinct error treatments and four more for warnings and
 * successes — differing in radius, padding, type size, and in one case using
 * `text-ink` body copy on a red box, which is the hardest of the nine to scan.
 *
 * `tone` carries the meaning and nothing else does. The COPY is always the
 * caller's: this deliberately has no default message, because the product's
 * most valuable habit is distinguishing "we could not read this" from "you
 * have none of these", and a primitive that supplied its own words would erase
 * that distinction wherever it was adopted.
 */
export function Notice({ tone = "info", children, onDismiss, role }: {
  tone?: "error" | "warn" | "info" | "success";
  children: ReactNode;
  onDismiss?: () => void;
  role?: "alert" | "status";
}) {
  const skin = tone === "error" ? "border-down/40 bg-down/10 text-down"
    : tone === "warn" ? "border-warn/40 bg-warn/10 text-warn"
      : tone === "success" ? "border-up/40 bg-up/10 text-up"
        : "border-border-strong bg-surface-2 text-ink";
  return (
    <div role={role} className={`flex items-start gap-2 rounded-md border px-3 py-2 text-sm ${skin}`}>
      <span className="min-w-0 flex-1">{children}</span>
      {onDismiss && (
        <button onClick={onDismiss} aria-label="Dismiss"
          className="tvc-control -mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded">
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor"
            strokeWidth="1.6" aria-hidden="true"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" /></svg>
        </button>
      )}
    </div>
  );
}

/**
 * "Still reading this", as distinct from `Empty`'s "there is nothing here".
 *
 * Seven different loading treatments existed, two of which were `Empty` with
 * the word "Loading…" in it — which is the one thing a loading state must not
 * look like, because `Empty` is what the product says when an answer has
 * arrived and the answer is none.
 */
export function Loading({ children = "Loading…" }: { children?: ReactNode }) {
  return (
    <p role="status" className="py-4 text-sm text-ink-faint [[data-panel]_&]:px-4">{children}</p>
  );
}

/**
 * A backend failure, said the way a reader needs it.
 *
 * TVP8: lifted out of `app/shariah/page.tsx`, which was the one page doing
 * this correctly. `lib/api.ts` sets `Error.message` to the raw status line or
 * to whatever the backend put in its `error` field, and eight places rendered
 * that straight out as the most prominent words on the page — a URL-encoded
 * route path, a 500, or "fixture server has no route for GET /api/…" as a
 * page's headline. The contract has forbidden that on the chart for a campaign
 * and nowhere else, because the rule was scoped to the chart.
 *
 * The raw cause is kept: it is the tooltip, and it is what a support request
 * needs. It is just not the headline.
 *
 * ── REV-UX-01: this is a RE-EXPORT now, and was not before ─────────────────
 *
 * `lib/errorCopy.ts` says in its own docstring that "`ui.tsx` re-exports it.
 * One implementation, reachable from both sides." That was the intent and it
 * was not what the code did: this file carried a second, independent copy of
 * the four branches, so the rule had two implementations that could drift and
 * one of them was invisible to anyone reading the other. They had not drifted
 * yet. Re-exporting is what the comment always claimed.
 */
export { shortReason } from "@/lib/errorCopy";
import { shortReason } from "@/lib/errorCopy";

/**
 * What went wrong, in the reader's words, with the cause on hover.
 *
 * One component so that every page says it the same way and none of them has
 * to remember to pass the raw text to `title` rather than to the body.
 */
export function ErrorNotice({ error, what }: {
  /** The thrown message, as `lib/api` produced it. */
  error: string;
  /** What could not be loaded: "the screener", "this backtest". */
  what: string;
}) {
  return (
    <Notice tone="error" role="alert">
      <span title={error}>
        Could not load {what}. {shortReason(error)}
      </span>
    </Notice>
  );
}

export function Button({
  children, onClick, variant = "default", disabled, type = "button", className = "",
  label, title, pressed, help,
}: {
  children: ReactNode;
  onClick?: () => void;
  /**
   * `contrast` is a DIALOG's confirming action — R6 CH-4.
   *
   * Measured on the reference's settings footer, `Ok` is a light-filled chip
   * with dark text (rgb 242,242,242), the same inversion the selected menu row
   * uses, and `Cancel` beside it carries no border at all. Ours were an
   * accent-blue `Ok` and an outlined `Cancel`, which is the one place in the
   * product where accent reads as "the safe one" rather than as meaning.
   *
   * A variant rather than a re-tokened `primary`: `primary` is the page-level
   * call to action (Save, Run, Deploy) and re-colouring it would repaint forty
   * buttons to fix two.
   */
  variant?: "default" | "primary" | "contrast" | "danger" | "ghost";
  disabled?: boolean;
  type?: "button" | "submit";
  className?: string;
  /**
   * An accessible name that replaces the visible text.
   *
   * This component previously accepted no such prop, so every `aria-label` a
   * caller passed was dropped on the floor — including the one on the Alerts
   * page's bulk Delete, whose visible text is "Delete 7" and whose whole point
   * was to say WHICH seven. Measured in a browser: the rendered button had no
   * aria-label at all.
   */
  label?: string;
  title?: string;
  /** Two-state toggle, so the state is announced and not only tinted. */
  pressed?: boolean;
  /**
   * One or two plain sentences on what the button does, shown by
   * `ChromeTooltip` after a pointer dwell or at once on keyboard focus.
   */
  help?: string;
}) {
  /*
   * One button shape, at the control height the contract measured.
   *
   * `default` was a FILLED chip — `bg-surface-2` with an invisible
   * `border-border` outline — which is the same pre-TVP7 idiom the field
   * primitive already reversed, and at 32px it was a third height beside the
   * 34px controls in the settings dialog and the ~30px ones in the drawing
   * dialog. Three Cancel buttons in three dialogs a user opens within a minute
   * of each other is the clearest internal tell a copy can have, so there is
   * now one: an outline on a transparent ground, 34px, radius 6.
   *
   * `ghost` keeps no background of its own and takes the state chip instead of
   * a full-bleed tint.
   */
  const styles = {
    default: "border border-control-border bg-transparent text-ink tvc-control",
    primary: "bg-accent text-white hover:bg-accent/90",
    // The inverted chip the selected menu row already uses: light on dark,
    // dark on light, one token pair, no second definition of "contrast".
    contrast: "bg-[var(--ts-menu-selected-bg)] text-[var(--ts-menu-selected-ink)] hover:opacity-90",
    danger: "border border-down/30 bg-down/15 text-down hover:bg-down/25",
    ghost: "tvc-control text-ink-muted hover:text-ink",
  }[variant];
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      {...(label === undefined ? {} : { "aria-label": label })}
      {...(title === undefined ? {} : { title })}
      {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
      {...(help === undefined ? {} : { "data-help": help })}
      className={`inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md px-3 text-sm font-medium sm:h-[34px] sm:min-h-0 disabled:opacity-[var(--ts-disabled-opacity)] disabled:cursor-not-allowed ${styles} ${className}`}
    >
      {children}
    </button>
  );
}

/**
 * R24 F: one choice among a few views — the Screener's Overview · Performance ·
 * Technicals · Strategy checklist. One outlined group with the current choice
 * as the neutral selected chip (`aria-pressed`), instead of four separately
 * outlined buttons that read as four unrelated actions.
 */
export function Segmented<T extends string>({ options, value, onChange, label, disabled, filled = false }: {
  options: ReadonlyArray<{ value: T; label: ReactNode; help?: string; title?: string }>;
  value: T;
  onChange: (value: T) => void;
  /** The group's accessible name. */
  label: string;
  disabled?: boolean;
  /**
   * R24 tester: the filled track (`data-seg="filled"`, globals.css) — a
   * report's view switch, as the reference's strategy report draws it — in
   * place of the outlined group. Same buttons, same selected chip grammar.
   */
  filled?: boolean;
}) {
  return (
    /*
     * R24c: the default is TradingView's view/preset chips — separate outlined
     * pills, the current one inverted (`.ts-pill`) — as its screener draws
     * "All stocks · Most capitalized …". `filled` keeps the report's track.
     */
    <span role="group" aria-label={label} {...(filled ? { "data-seg": "filled" } : {})}
      className={`inline-flex flex-wrap items-center ${filled ? "gap-0.5 rounded-md p-0.5" : "gap-2"}`}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={value === o.value} disabled={disabled}
          {...(o.help === undefined ? {} : { "data-help": o.help })}
          {...(o.title === undefined ? {} : { title: o.title })}
          onClick={() => { if (value !== o.value) onChange(o.value); }}
          className={filled
            ? `tvc-control inline-flex h-[28px] items-center whitespace-nowrap rounded px-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-50 ${
              value === o.value ? "font-medium text-ink" : "text-ink-muted hover:text-ink"}`
            : "ts-pill min-h-10 sm:min-h-0 disabled:cursor-not-allowed disabled:opacity-50"}>
          {o.label}
        </button>
      ))}
    </span>
  );
}

/**
 * R24 F: a navigation that looks like a `Button` — an empty state's "Open the
 * chart", a header's "Backtest a strategy first". Pages hand-rolled these as
 * `<Link className="tvc-control inline-flex h-[34px] …">` with drifting styles.
 */
export function LinkButton({ href, children, variant = "default", className = "", help }: {
  href: string;
  children: ReactNode;
  variant?: "default" | "primary" | "ghost";
  className?: string;
  help?: string;
}) {
  const styles = {
    default: "border border-control-border bg-transparent text-ink tvc-control",
    primary: "bg-accent text-white hover:bg-accent/90",
    ghost: "tvc-control text-ink-muted hover:text-ink",
  }[variant];
  return (
    <Link href={href} {...(help === undefined ? {} : { "data-help": help })}
      className={`inline-flex min-h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-3 text-sm font-medium sm:h-[34px] sm:min-h-0 ${styles} ${className}`}>
      {children}
    </Link>
  );
}

/**
 * The close cross and the disclosure caret, drawn.
 *
 * Six controls in the chart chrome typed these instead — `×`, `▼`, and a
 * FULLWIDTH `＋` (U+FF0B), which renders at roughly double width with CJK side
 * bearings. Beside the crisp SVGs everywhere else they read as unfinished, and
 * they land off the optical centre of a 28px button because a glyph's box is
 * not its ink. The product had already written this rule down for itself in
 * two other files and then left six call sites unconverted.
 */
export function CloseGlyph({ size = 10 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 10 10" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" />
    </svg>
  );
}

export function CaretGlyph({ size = 8 }: { size?: number }) {
  return (
    <svg width={size} height={size * 0.75} viewBox="0 0 8 6" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1 1.5L4 4.5L7 1.5" />
    </svg>
  );
}

export function PlusGlyph({ size = 10 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 10 10" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M5 1.5v7M1.5 5h7" />
    </svg>
  );
}

export function StatusBadge({ status, label }: {
  status: string;
  /** The words, when the stored status is not what a reader should be told (the colour still follows `status`). */
  label?: string;
}) {
  const map: Record<string, string> = {
    active: "bg-up/15 text-up border-up/30",
    done: "bg-up/15 text-up border-up/30",
    sent: "bg-up/15 text-up border-up/30",
    running: "bg-accent/15 text-accent border-accent/30",
    queued: "bg-ink-faint/15 text-ink-muted border-border",
    pending: "bg-ink-faint/15 text-ink-muted border-border",
    requested: "bg-ink-faint/15 text-ink-muted border-border",
    submitted: "bg-accent/15 text-accent border-accent/30",
    open: "bg-accent/15 text-accent border-accent/30",
    partially_filled: "bg-warn/15 text-warn border-warn/30",
    filled: "bg-up/15 text-up border-up/30",
    canceled: "bg-ink-faint/15 text-ink-muted border-border",
    rejected: "bg-down/15 text-down border-down/30",
    paused: "bg-ink-faint/15 text-ink-muted border-border",
    stopped: "bg-ink-faint/15 text-ink-muted border-border",
    skipped: "bg-ink-faint/15 text-ink-muted border-border",
    error: "bg-down/15 text-down border-down/30",
    failed: "bg-down/15 text-down border-down/30",
  };
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium capitalize ${map[status] ?? map.pending}`}>
      {label ?? status.replaceAll("_", " ")}
    </span>
  );
}

export function Field({ label, children, help }: { label: string; children: ReactNode; help?: string }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[13px] font-medium text-ink-muted">{label}</span>
      {children}
      {help && <span className="text-[12px] leading-snug text-ink-faint">{help}</span>}
    </label>
  );
}

/*
 * ── A field is an OUTLINE, not a fill ──────────────────────────────────────
 *
 * These were drawn the opposite way round from every field in the workstation:
 * `border-border` — which is `--ts-line`, the same value as the page ground —
 * over a `bg-surface-2` fill. So the outline was invisible and the field was
 * identified by a lighter rectangle instead, which is a dashboard idiom and
 * reads as a chip rather than as somewhere to type.
 *
 * The workstation's dialogs settled on the measured shape: 34px tall, a 1px
 * `--ts-control-border` outline, transparent inside. One edit here reaches
 * every `TextInput` and `Select` in the product.
 *
 * `min-h` rather than `h`, because two journal fields raise themselves to 44px
 * for touch and a fixed height would fight them.
 */
/**
 * The one form-control treatment: an outline on a transparent ground.
 *
 * Exported because thirteen files had each written their own copy of the
 * string it replaced — `border border-border bg-surface-2`, an invisible
 * hairline over a lighter fill — and a primitive nobody can import is a
 * primitive that gets retyped slightly differently thirteen times.
 */
/*
 * R25 mobile (owner addendum 2 §4): 40px on a phone — a touch target, and 16px
 * type so iOS does not zoom the page when the field takes focus; the desktop
 * 34px / 14px from `sm` up.
 */
export const FIELD = "min-h-10 rounded-md border border-control-border bg-transparent px-2.5 "
  + "text-base text-ink outline-none focus:border-accent sm:min-h-[34px] sm:text-sm";

export function TextInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`${FIELD} ${props.className ?? ""}`} />;
}

/** The same field, for prose. There was no primitive and two pages hand-rolled one. */
export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={`${FIELD} min-h-[68px] py-1.5 ${props.className ?? ""}`} />;
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={`${FIELD} ${props.className ?? ""}`} />;
}

/*
 * R23 V2: an empty list is a line, not a room — a bare sentence sits where
 * the list's first row would.
 *
 * R25: an empty state that names something offers ONE next step, under the
 * sentence that explains it. R24 put the title on the left and its buttons at
 * the far right edge of a 1400px card, so the eye read a sentence, crossed a
 * void, and found two equal buttons. Now: title, one or two lines of why,
 * then the action (a primary and at most a quiet secondary) right beneath.
 */
export function Empty({ children, title, action }: {
  children?: ReactNode;
  title?: ReactNode;
  action?: ReactNode;
}) {
  // Inside a panel the state takes the panel's 16px gutter; on a Section it starts at the heading's edge.
  if (!title && !action) return <div className="py-4 text-[14px] text-ink-muted [[data-panel]_&]:px-4">{children}</div>;
  return (
    <div data-empty className="flex flex-col items-start gap-3 py-7 [[data-panel]_&]:px-5">
      <div className="max-w-[70ch]">
        {title && <p className="text-[16px] font-semibold leading-[22px] text-ink">{title}</p>}
        {children && <div className={`${title ? "mt-1 " : ""}text-[14px] leading-[21px] text-ink-muted`}>{children}</div>}
      </div>
      {action && <div className="flex flex-wrap items-center gap-2">{action}</div>}
    </div>
  );
}

/**
 * A vertical hairline between groups of controls.
 *
 * The toolbars used a literal "·" character for this, which is text: it sits on
 * the baseline rather than spanning the control row, inherits whatever text
 * size is nearby, and is read out by a screen reader as a middle dot between
 * every pair of buttons.
 */
export function Separator({ className = "" }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block h-4 w-px shrink-0 bg-border ${className}`}
    />
  );
}

/**
 * An icon-only control.
 *
 * `label` is required and becomes both the accessible name and the tooltip,
 * because an icon button without one is announced as "button" and nothing
 * else — and several of these remove indicators or cancel orders.
 */
export function IconButton({
  label, onClick, children, disabled, active = false, danger = false,
  className = "", pressed,
}: {
  label: string;
  onClick?: () => void;
  children: ReactNode;
  disabled?: boolean;
  /** Currently-on, for a toggle that stays lit. */
  active?: boolean;
  danger?: boolean;
  className?: string;
  /** Set on a two-state toggle so the state is announced, not only coloured. */
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
      className={`tvc-control flex h-7 w-7 shrink-0 items-center justify-center rounded-md disabled:cursor-not-allowed disabled:opacity-[var(--ts-disabled-opacity)] ${
        danger
          ? "text-ink-faint hover:bg-down/15 hover:text-down"
          : active
            ? "text-ink"
            : "text-ink-muted hover:text-ink"
      } ${className}`}
    >
      {children}
    </button>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
 * The settings-row grammar (TVP8 / R6)
 *
 * Five primitives, measured off the reference's chart-settings dialog at
 * 1440×900 dark, and one reason they live in this file rather than beside the
 * dialog that needed them first: contract §7 — the unique pages use the SAME
 * primitives as the workstation. A colour swatch written under `components/tv`
 * is a colour swatch the Screener cannot have.
 *
 * What they replace: a native `<input type="checkbox" class="accent-accent">`,
 * five native `<select>`s (whose OS popup and OS chevron are the most visible
 * "different product" tell a dialog can have), a native `<input type="color">`
 * at 34×26, and a line that was a swatch plus a number plus a select laid out
 * inline, three controls wide, in a row the reference draws as one button.
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * The palette every colour control in the product opens.
 *
 * Two rows of ten: the reference's neutral ramp from white to black, then its
 * chromatic row. `""` — "the theme's own" — is not in here; it is the
 * popover's first cell, because it is a different KIND of answer from a colour.
 *
 * W2A-06: it was two rows of nine and stopped there, where the reference
 * follows them with six rows of tints of the same ten hues (`SWATCH_TINTS`),
 * lightest first — so "a lighter blue" was a trip to the operating system's
 * picker rather than one click.
 */
export const SWATCH_PALETTE: readonly string[] = [
  "#ffffff", "#d1d4dc", "#b2b5be", "#9598a1", "#787b86", "#5d606b", "#434651", "#2a2e39", "#131722", "#000000",
  "#f23645", "#ff9800", "#ffeb3b", "#4caf50", "#089981", "#00bcd4", "#2962ff", "#673ab7", "#9c27b0", "#e91e63",
];

/** The reference's six tint rows under the chromatic row, one column per hue. */
export const SWATCH_TINTS: readonly string[] = [
  "#fccbcd", "#ffe0b2", "#fff9c4", "#c8e6c9", "#ace5dc", "#b2ebf2", "#bbd9fb", "#d1c4e9", "#e1bee7", "#f8bbd0",
  "#faa1a4", "#ffcc80", "#fff59d", "#a5d6a7", "#70ccbd", "#80deea", "#90bff9", "#b39ddb", "#ce93d8", "#f48fb1",
  "#f77c80", "#ffb74d", "#fff176", "#81c784", "#42bda8", "#4dd0e1", "#5b9cf6", "#9575cd", "#ba68c8", "#f06292",
  "#f7525f", "#ffa726", "#ffee58", "#66bb6a", "#22ab94", "#26c6da", "#3179f5", "#7e57c2", "#ab47bc", "#ec407a",
  "#b22833", "#f57c00", "#fbc02d", "#388e3c", "#056656", "#0097a7", "#1848cc", "#512da8", "#7b1fa2", "#c2185b",
  "#801922", "#e65100", "#f57f17", "#1b5e20", "#00332a", "#006064", "#0c3299", "#311b92", "#4a148c", "#880e4f",
];

/**
 * A popover anchored under a control, positioned in VIEWPORT coordinates.
 *
 * `position: fixed`, not `absolute`, and that is the whole reason this helper
 * exists: the settings dialog's tab panel is the scroller (`overflow-y: auto`),
 * and an absolutely-positioned popover inside a scroll container is CLIPPED by
 * it — a palette opened from the last row of the Canvas tab would have been
 * cut in half. Fixed coordinates are computed from the trigger's own rect when
 * the popover opens, and flipped above the trigger when there is no room below.
 */
function useAnchor(open: boolean, trigger: RefObject<HTMLElement>, box: RefObject<HTMLElement>): {
  left: number; top: number;
} {
  const [pos, setPos] = useState({ left: 0, top: 0 });
  useLayoutEffect(() => {
    if (!open) return;
    const t = trigger.current?.getBoundingClientRect();
    if (!t) return;
    const height = box.current?.offsetHeight ?? 0;
    const width = box.current?.offsetWidth ?? 0;
    const below = t.bottom + 4;
    const top = height > 0 && below + height > window.innerHeight - 8
      ? Math.max(8, t.top - 4 - height)
      : below;
    const left = width > 0
      ? Math.max(8, Math.min(t.left, window.innerWidth - 8 - width))
      : t.left;
    setPos({ left, top });
  }, [open, trigger, box]);
  return pos;
}

/** Outside-click and Escape, the two ways every popover in the product closes. */
function useDismiss(
  open: boolean, onClose: () => void,
  ...within: RefObject<HTMLElement>[]
): void {
  const refs = useRef(within);
  refs.current = within;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node;
      if (refs.current.some((r) => r.current?.contains(target))) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      // The dialog behind this one must not close as well: a popover is the
      // innermost thing on screen and Escape belongs to it first.
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, onClose]);
}

/**
 * A checkbox at the size and weight the reference draws one.
 *
 * 18px, radius 3, and CHECKED is the contrast fill — light ground, dark tick,
 * the same inversion as `Button variant="contrast"` and the selected menu row.
 * It was `accent-accent`: the browser's own box tinted product blue, which is
 * both the wrong shape and the one use of accent the contract forbids.
 *
 * A real `<input type="checkbox">` under the paint, so it is announced,
 * focusable, and `checked` is readable by a test rather than inferred.
 */
export function Checkbox({ checked, onChange, label, disabled = false, id }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** The accessible name. Required: an unlabelled box says only "checkbox". */
  label: string;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <span className="relative inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange(e.target.checked)}
        className="peer h-[18px] w-[18px] shrink-0 cursor-pointer appearance-none rounded-[3px]
          border border-control-border bg-transparent
          checked:border-transparent checked:bg-[var(--ts-menu-selected-bg)]
          disabled:cursor-not-allowed disabled:opacity-[var(--ts-disabled-opacity)]"
      />
      <svg
        width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true"
        className="pointer-events-none absolute hidden peer-checked:block"
        stroke="var(--ts-menu-selected-ink)" strokeWidth="2"
        strokeLinecap="round" strokeLinejoin="round"
      >
        <path d="M2 6.2l2.8 2.8L10 3.6" />
      </svg>
      {/*
        R25 mobile (review F6) / R26: on a phone the 18px box answers a 44px touch (18 + 2×13). A transparent hit area over
        and around it toggles the same state; `preventDefault` stops a wrapping <label> toggling it twice.
        Keyboard and screen readers still use the input itself.
      */}
      <span aria-hidden="true" data-checkbox-hit=""
        onClick={(e) => { e.preventDefault(); if (!disabled) onChange(!checked); }}
        className="absolute -inset-[13px] cursor-pointer sm:hidden" />
    </span>
  );
}

/**
 * A list of choices, drawn by this product rather than by the operating system.
 *
 * A native `<select>` renders the OS's own chevron and opens the OS's own
 * popup — a different font, a different row height, a different selection
 * colour, and on macOS a list that overlays the trigger. Five of them in one
 * dialog is the single loudest "this is not that product" signal in a
 * screenshot. This is a 34px `.tvc-control` button that opens the `.tvc-menu`
 * every other menu in the workstation uses.
 *
 * B-27: at the DROPDOWN row, 40px. It opened the 32px context-menu row
 * (`.tvc-menu--compact`), and the contract's density table is explicit that
 * a dropdown row is 40 and only a context menu is the denser 32.
 *
 * `role="listbox"` / `role="option"`, not `menu`/`menuitem`: it has a VALUE.
 */
export function Dropdown({
  value, onChange, options, label, width = 150, disabled = false, id, variant = "field", title,
}: {
  value: string;
  onChange: (next: string) => void;
  /** `title`: the option's tooltip, for a choice whose label needs a sentence behind it. */
  options: readonly { value: string; label: string; title?: string }[];
  /** The accessible name — the row's own label, e.g. "Precision". */
  label: string;
  /** 100 / 150 / 180, per the row's measured width in the reference. */
  width?: number;
  disabled?: boolean;
  /**
   * This popover's name in the registry (`lib/popoverGroup`), so only one
   * popover in the product is open at a time. Defaults to the accessible name,
   * which is already unique within a dialog; pass one explicitly where two
   * instances could share a label.
   */
  id?: string;
  /**
   * `field` (default): the 34px dialog control. `inline` (OWNER17 CH-01): the
   * same control set as text inside a status line — the chart legend's
   * series choice — with the same `.tvc-menu` listbox and keyboard. Not a
   * second dropdown: one component, two trigger sizes.
   */
  variant?: "field" | "inline";
  /** The trigger's tooltip (the inline variant says what the current value means). */
  title?: string;
}) {
  const popoverId = id ?? label;
  const [open, setOpen] = useExclusivePopover(`ui-dropdown:${popoverId}`);
  const boxRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    boxRef.current?.querySelector("button")?.focus();
  }, [setOpen]);
  useDismiss(open, close, boxRef, menuRef);
  const pos = useAnchor(open, boxRef, menuRef);
  useEffect(() => {
    if (!open) return;
    const items = menuItems(menuRef.current);
    (items.find((el) => el.getAttribute("aria-selected") === "true") ?? items[0])?.focus();
  }, [open]);

  const current = options.find((o) => o.value === value);
  return (
    <div ref={boxRef} className={variant === "inline" ? "relative inline-flex" : "relative"}>
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        title={title}
        onClick={() => setOpen(!open)}
        style={variant === "inline" ? undefined : { width }}
        className={variant === "inline"
          ? `tvc-control -mx-0.5 inline-flex h-5 items-center gap-0.5 rounded-md px-0.5 text-[10px]
            font-medium text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-[var(--ts-disabled-opacity)]`
          : `tvc-control flex h-[34px] items-center justify-between gap-1.5 rounded-md
          border border-control-border bg-transparent px-2.5 text-sm text-ink
          disabled:cursor-not-allowed disabled:opacity-[var(--ts-disabled-opacity)]`}
      >
        <span className="truncate">{current?.label ?? value}</span>
        <CaretGlyph size={variant === "inline" ? 7 : 10} />
      </button>
      {open && (
        <div
          ref={menuRef}
          role="listbox"
          aria-label={label}
          style={{ position: "fixed", left: pos.left, top: pos.top, minWidth: width, zIndex: 60 }}
          onKeyDown={(e) => {
            if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
              e.preventDefault();
              moveMenuFocus(menuItems(menuRef.current), document.activeElement, e.key);
            }
          }}
          className="tvc-menu"
        >
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="option"
              aria-selected={o.value === value}
              title={o.title}
              onClick={() => { onChange(o.value); close(); }}
              className="tvc-menu-row px-2.5 text-left text-sm text-ink"
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The palette grid every colour control opens: ramp, hues, tints, the custom
 * `+`, and — where the setting can carry it — Opacity.
 *
 * W2A-06, measured on the reference's drawing toolbar: 18px cells at a 23px
 * pitch, ten to a row; the neutral and chromatic rows, a gap, six tint rows; a
 * hairline; `+` for a colour of your own; and an `Opacity` slider with its
 * percentage beside it. The selected cell wears the ink ring.
 *
 * Opacity is OPT-IN (`allowOpacity`). It travels in the colour string as
 * `#rrggbbaa` (`lib/colorAlpha`), which a drawing's canvas reads natively —
 * but chart settings feed lightweight-charts options and the Pine inputs feed
 * a script, and neither was written to receive eight digits. A slider that
 * moved a value its consumer then misread would be worse than no slider.
 */
function Palette({ value, onChange, allowTheme, allowOpacity = false, onDone }: {
  value: string;
  onChange: (next: string) => void;
  /** Whether `""` — "follow the theme" — is a legal answer for this setting. */
  allowTheme: boolean;
  /** Whether this setting stores an alpha (see above). */
  allowOpacity?: boolean;
  onDone: () => void;
}) {
  const { hex, opacity } = splitAlpha(value);
  const six = /^#[0-9a-f]{6}$/i.test(hex);
  const known = six && (SWATCH_PALETTE.includes(hex.toLowerCase()) || SWATCH_TINTS.includes(hex.toLowerCase()));
  // A swatch replaces the HUE; the opacity the user already chose survives it.
  const pick = (next: string): void => {
    onChange(allowOpacity ? withAlpha(next, opacity) : next);
    onDone();
  };
  const cell = (colour: string) => (
    <button
      key={colour}
      type="button"
      aria-label={colour}
      title={colour}
      aria-pressed={colour === hex.toLowerCase()}
      onClick={() => pick(colour)}
      style={{ backgroundColor: colour }}
      className={`h-[18px] w-[18px] rounded-[3px] border ${
        colour === hex.toLowerCase()
          ? "border-ink outline outline-1 outline-ink [outline-offset:1px]"
          : "border-black/20"
      }`}
    />
  );
  return (
    <div className="p-3">
      {allowTheme && (
        <button
          type="button"
          aria-label="Theme colour"
          title="Follow the active theme"
          onClick={() => { onChange(""); onDone(); }}
          className="tvc-control mb-2 flex h-7 items-center gap-2 rounded-md px-1 text-sm text-ink-muted hover:text-ink"
        >
          <span className="relative h-[18px] w-[18px] rounded-[3px] border border-control-border">
            <svg viewBox="0 0 18 18" className="absolute inset-0 h-full w-full" aria-hidden="true">
              <path d="M2 16L16 2" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </span>
          Theme
        </button>
      )}
      <div className="grid grid-cols-[repeat(10,18px)] gap-[5px]">{SWATCH_PALETTE.map(cell)}</div>
      <div className="mt-3 grid grid-cols-[repeat(10,18px)] gap-[5px]">{SWATCH_TINTS.map(cell)}</div>
      <div className="my-3 h-px bg-border" />
      <div className="flex items-center gap-[5px]">
        {/*
          The native picker, kept reachable rather than replaced, behind the
          reference's `+`. A colour picked there that is in none of the rows
          above is shown beside it, selected, so the current colour is always
          on screen somewhere in the popover.
        */}
        <label
          title="Custom colour…"
          className="tvc-control flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-ink"
        >
          <PlusGlyph size={14} />
          <input
            type="color"
            value={six ? hex : "#ffffff"}
            aria-label="Custom colour"
            onChange={(e) => onChange(allowOpacity ? withAlpha(e.target.value, opacity) : e.target.value)}
            className="h-0 w-0 opacity-0"
          />
        </label>
        {six && !known && cell(hex.toLowerCase())}
      </div>
      {allowOpacity && (
        <div className="mt-3">
          <div className="mb-2 text-xs text-ink-muted">Opacity</div>
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={opacity}
              aria-label="Opacity"
              disabled={!six}
              onChange={(e) => onChange(withAlpha(hex, Number(e.target.value)))}
              style={{ background: six ? `linear-gradient(to right, ${hex}00, ${hex})` : undefined }}
              className="h-2 min-w-0 flex-1 cursor-pointer appearance-none rounded-full border border-control-border
                disabled:cursor-not-allowed disabled:opacity-[var(--ts-disabled-opacity)]
                [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:appearance-none
                [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-black/30
                [&::-webkit-slider-thumb]:bg-white
                [&::-moz-range-thumb]:h-4 [&::-moz-range-thumb]:w-4 [&::-moz-range-thumb]:rounded-full
                [&::-moz-range-thumb]:border [&::-moz-range-thumb]:border-black/30 [&::-moz-range-thumb]:bg-white"
            />
            <span className="tabular flex h-7 w-[52px] items-center justify-end rounded-md border border-control-border px-2 text-sm text-ink">
              {opacity}%
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A colour, as a 34×34 well with a 24px centre — the reference's own geometry.
 *
 * It was a bare `<input type="color">` at 34×26: the browser's well, the
 * browser's border radius, and no way to say "follow the theme" except a
 * separate 26px button that appeared beside it when a colour was pinned.
 * `Theme` is the first cell of the palette now, so `""` is reachable from the
 * same place every other answer is.
 */
export function Swatch({
  value, onChange, label, allowTheme = false, allowOpacity = false, disabled = false, id, effectiveColor,
}: {
  /** A `#rrggbb` literal (`#rrggbbaa` with `allowOpacity`), or `""` for "the theme's own" when `allowTheme`. */
  value: string;
  onChange: (next: string) => void;
  label: string;
  allowTheme?: boolean;
  /** The setting stores an alpha, so the palette offers Opacity (see `Palette`). */
  allowOpacity?: boolean;
  disabled?: boolean;
  /** See `Dropdown.id` — the registry name for this popover. */
  id?: string;
  /** Concrete/token colour currently supplied by the theme when value is empty. */
  effectiveColor?: string;
}) {
  const popoverId = id ?? label;
  const [open, setOpen] = useExclusivePopover(`ui-swatch:${popoverId}`);
  const boxRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), [setOpen]);
  useDismiss(open, close, boxRef, popRef);
  const pos = useAnchor(open, boxRef, popRef);

  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={value || effectiveColor || "Theme colour"}
        onClick={() => setOpen(!open)}
        className="tvc-control flex h-[34px] w-[34px] items-center justify-center rounded-md
          border border-control-border disabled:cursor-not-allowed disabled:opacity-[var(--ts-disabled-opacity)]"
      >
        <span
          className="h-6 w-6 rounded-[3px] border border-black/20"
          style={{ backgroundColor: value || effectiveColor || "var(--ts-surface-2)" }}
        >
          {value === "" && !effectiveColor && (
            <svg viewBox="0 0 24 24" className="h-full w-full text-ink-faint" aria-hidden="true">
              <path d="M3 21L21 3" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          )}
        </span>
      </button>
      {open && (
        <div
          ref={popRef}
          style={{ position: "fixed", left: pos.left, top: pos.top, zIndex: 60 }}
          className="tvc-popover"
        >
          <Palette value={value} onChange={onChange} allowTheme={allowTheme}
            allowOpacity={allowOpacity} onDone={close} />
        </div>
      )}
    </div>
  );
}

/** The three dash patterns, as an SVG dash array at a given width. */
function dashArray(style: "solid" | "dotted" | "dashed", width: number): string | undefined {
  if (style === "solid") return undefined;
  return style === "dotted" ? `${width} ${width * 2}` : `${width * 4} ${width * 2}`;
}

/**
 * Colour, width and dash pattern behind ONE 75×34 button.
 *
 * The reference uses this row shape five times on Scales and three times on
 * Canvas; this product had the same three settings laid out inline — a swatch,
 * a 56px number and a 104px select — so a row that is one control there was
 * three here, and they mounted and unmounted as their checkbox was toggled,
 * which made the row jump.
 *
 * The button shows what it will draw: the colour square, then a preview line in
 * the current width and pattern.
 */
export function LineStyleButton({
  color, width, style, onChange, label, allowTheme = false, allowOpacity = false, disabled = false, id,
  effectiveColor,
}: {
  color: string;
  width: number;
  style: "solid" | "dotted" | "dashed";
  onChange: (next: { color: string; width: number; style: "solid" | "dotted" | "dashed" }) => void;
  label: string;
  allowTheme?: boolean;
  /** The setting stores an alpha, so the palette offers Opacity (see `Palette`). */
  allowOpacity?: boolean;
  disabled?: boolean;
  /** See `Dropdown.id` — the registry name for this popover. */
  id?: string;
  /** Concrete/token colour currently supplied by the theme when color is empty. */
  effectiveColor?: string;
}) {
  const popoverId = id ?? label;
  const [open, setOpen] = useExclusivePopover(`ui-line-style:${popoverId}`);
  const boxRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), [setOpen]);
  useDismiss(open, close, boxRef, popRef);
  const pos = useAnchor(open, boxRef, popRef);
  const stroke = color || effectiveColor || "currentColor";

  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="tvc-control flex h-[34px] w-[75px] items-center justify-center rounded-md
          border border-control-border text-ink
          disabled:cursor-not-allowed disabled:opacity-[var(--ts-disabled-opacity)]"
      >
        <svg width="40" height="12" viewBox="0 0 40 12" className="shrink-0" aria-hidden="true">
          <path
            d="M0 6h40" stroke={stroke} strokeWidth={Math.max(2, width)}
            strokeDasharray={dashArray(style, Math.max(2, width))} strokeLinecap="round"
          />
        </svg>
      </button>
      {open && (
        <div
          ref={popRef}
          style={{ position: "fixed", left: pos.left, top: pos.top, zIndex: 60 }}
          className="tvc-popover"
        >
          <Palette
            value={color}
            onChange={(next) => onChange({ color: next, width, style })}
            allowTheme={allowTheme}
            allowOpacity={allowOpacity}
            onDone={close}
          />
          <WidthPicker value={width} onChange={(w) => onChange({ color, width: w, style })} />
          <DashPicker value={style} width={width} onChange={(s) => onChange({ color, width, style: s })} />
        </div>
      )}
    </div>
  );
}

/**
 * The line-width row of `LineStyleButton`'s popover, on its own.
 *
 * Exported so a surface that offers width as its OWN control — the selected
 * drawing's floating toolbar (B-11) — opens these same four widths rather
 * than a second picker that would drift from this one.
 *
 * W2A-06: two shapes of one picker. Inside `LineStyleButton` it is the
 * reference dialog's row of four unlabelled samples, under the palette. Behind
 * a toolbar trigger of its own it is the reference's `layout="list"`: a 32px
 * row per width, `1px` … `4px` beside its sample, the current one on the
 * selected chip — four bare samples in a popover said nothing about which one
 * was on, or what number the trigger's `2px` referred to.
 */
export function WidthPicker({ value, onChange, layout = "row" }: {
  value: number;
  onChange: (next: number) => void;
  layout?: "row" | "list";
}) {
  if (layout === "list") {
    return (
      <div role="listbox" aria-label="Line width" className="tvc-menu--compact py-1.5 text-sm">
        {[1, 2, 3, 4].map((w) => (
          <button
            key={w}
            type="button"
            role="option"
            aria-selected={w === value}
            onClick={() => onChange(w)}
            className="tvc-menu-row gap-3 pl-3 pr-5 text-left text-ink"
          >
            <svg width="18" height="12" viewBox="0 0 18 12" className="shrink-0" aria-hidden="true">
              <path d="M0 6h18" stroke="currentColor" strokeWidth={w} />
            </svg>
            {w}px
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1 px-1.5 pb-1.5 first:pt-1.5">
      {[1, 2, 3, 4].map((w) => (
        <button
          key={w}
          type="button"
          aria-label={`Width ${w}`}
          aria-pressed={w === value}
          onClick={() => onChange(w)}
          className="tvc-control flex h-8 min-w-[44px] flex-1 items-center justify-center rounded-md text-ink"
        >
          <svg width="22" height="12" viewBox="0 0 22 12" aria-hidden="true">
            <path d="M0 6h22" stroke="currentColor" strokeWidth={w} strokeLinecap="round" />
          </svg>
        </button>
      ))}
    </div>
  );
}

/**
 * M1 / F-10: the floating toolbar's font-size list for a text drawing — the
 * reference's `14` widget. The same 32px labelled rows as `WidthPicker`'s list
 * layout, the current size on the selected chip.
 */
export function FontSizePicker({ value, sizes, onChange }: {
  value: number;
  sizes: readonly number[];
  onChange: (next: number) => void;
}) {
  return (
    <div role="listbox" aria-label="Font size" className="tvc-menu--compact max-h-[328px] overflow-y-auto py-1.5 text-sm">
      {sizes.map((size) => (
        <button
          key={size}
          type="button"
          role="option"
          aria-selected={size === value}
          onClick={() => onChange(size)}
          className="tvc-menu-row tabular min-w-[64px] pl-3 pr-5 text-left text-ink"
        >
          {size}
        </button>
      ))}
    </div>
  );
}

/** The reference's names for the three patterns, in its order. */
const DASH_NAMES: readonly { value: "solid" | "dotted" | "dashed"; label: string }[] = [
  { value: "solid", label: "Line" },
  { value: "dashed", label: "Dashed line" },
  { value: "dotted", label: "Dotted line" },
];

/**
 * The dash-pattern row of `LineStyleButton`'s popover, on its own (see
 * `WidthPicker`, whose two layouts this mirrors: `Line` / `Dashed line` /
 * `Dotted line` as labelled 32px rows behind a toolbar trigger).
 */
export function DashPicker({ value, width, onChange, layout = "row" }: {
  value: "solid" | "dotted" | "dashed";
  width: number;
  onChange: (next: "solid" | "dotted" | "dashed") => void;
  layout?: "row" | "list";
}) {
  if (layout === "list") {
    return (
      <div role="listbox" aria-label="Line style" className="tvc-menu--compact py-1.5 text-sm">
        {DASH_NAMES.map(({ value: s, label }) => (
          <button
            key={s}
            type="button"
            role="option"
            aria-selected={s === value}
            onClick={() => onChange(s)}
            className="tvc-menu-row gap-3 pl-3 pr-5 text-left text-ink"
          >
            <svg width="18" height="12" viewBox="0 0 18 12" className="shrink-0" aria-hidden="true">
              <path d="M0 6h18" stroke="currentColor" strokeWidth={1.5}
                strokeDasharray={s === "solid" ? undefined : s === "dotted" ? "1.5 2.5" : "4 3"} />
            </svg>
            {label}
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1 px-1.5 pb-1.5 first:pt-1.5">
      {(["solid", "dotted", "dashed"] as const).map((s) => (
        <button
          key={s}
          type="button"
          aria-label={s[0]!.toUpperCase() + s.slice(1)}
          aria-pressed={s === value}
          onClick={() => onChange(s)}
          className="tvc-control flex h-8 min-w-[60px] flex-1 items-center justify-center rounded-md text-ink"
        >
          <svg width="42" height="12" viewBox="0 0 42 12" aria-hidden="true">
            <path
              d="M0 6h42" stroke="currentColor" strokeWidth={width}
              strokeDasharray={dashArray(s, width)} strokeLinecap="round"
            />
          </svg>
        </button>
      ))}
    </div>
  );
}

/** The colour grid `Swatch` and `LineStyleButton` open, for a surface with its own trigger. */
export function ColourPalette(props: {
  value: string;
  onChange: (next: string) => void;
  onDone: () => void;
  allowOpacity?: boolean;
}) {
  return <Palette {...props} allowTheme={false} />;
}

/**
 * A trigger that opens one of the pickers above, for a surface whose buttons
 * are not dialog form controls — the selected drawing's floating toolbar.
 *
 * The popover machinery is the dialog's own — `useExclusivePopover`, so one
 * popover is open at a time; `useDismiss`, so outside-click and Escape close
 * it; `useAnchor`, so it is placed in viewport coordinates and flips above the
 * trigger near the bottom of the screen. Only the trigger's shape is the
 * caller's, because a toolbar button is 38px and borderless where a dialog's
 * is 34px and outlined.
 */
export function PopoverButton({ label, title, className, children, popover, id, popoverClassName = "" }: {
  label: string;
  title?: string;
  className: string;
  children: ReactNode;
  /** The popover's body; `close` dismisses it, for a pick that is final. */
  popover: (close: () => void) => ReactNode;
  /** See `Dropdown.id`. */
  id?: string;
  popoverClassName?: string;
}) {
  const [open, setOpen] = useExclusivePopover(`ui-popover-button:${id ?? label}`);
  const boxRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), [setOpen]);
  useDismiss(open, close, boxRef, popRef);
  const pos = useAnchor(open, boxRef, popRef);
  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        aria-label={label}
        title={title ?? label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={className}
      >
        {children}
      </button>
      {open && (
        <div
          ref={popRef}
          style={{ position: "fixed", left: pos.left, top: pos.top, zIndex: 60 }}
          className={`tvc-popover ${popoverClassName}`}
        >
          {popover(close)}
        </div>
      )}
    </div>
  );
}

/**
 * A number, at the size the reference's settings dialog draws one.
 *
 * 70×28 with the unit as plain 14px muted text AFTER the field — not a suffix
 * inside it, and not a 34px control: the reference's number fields are the one
 * thing in that dialog shorter than its buttons, which is why `%` and `bars`
 * read as words rather than as part of the box.
 */
export function NumberField({
  value, onChange, min, max, step = 1, label, unit, width = 70, disabled = false,
}: {
  value: number;
  onChange: (next: number) => void;
  min: number;
  max: number;
  step?: number;
  label: string;
  /** `%`, `bars`, `min` — rendered beside the field, never inside it. */
  unit?: string;
  width?: number;
  disabled?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-2">
      <input
        type="number"
        value={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange(Math.max(min, Math.min(max, Number(e.target.value) || 0)))}
        style={{ width }}
        className="tabular h-[28px] rounded-md border border-control-border bg-transparent px-2
          text-right text-sm text-ink outline-none focus:border-accent
          disabled:cursor-not-allowed disabled:opacity-[var(--ts-disabled-opacity)]"
      />
      {unit && <span className="text-sm text-ink-faint">{unit}</span>}
    </span>
  );
}

/**
 * The workstation's own tooltip.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 *
 * Measured across the chrome: 38 of 65 buttons carried a native `title` and 27
 * carried nothing, so hovering a control either produced the OPERATING
 * SYSTEM's bubble — its font, its delay, its corner, its shadow — or produced
 * silence. The reference draws its own chip on every control and sets
 * `title=null`, and an OS bubble in the middle of a workstation is an instant
 * "this is a web page". Several of the `title` strings here are word-for-word
 * the reference's tooltip copy, so the intent was always to match; only the
 * mechanism was wrong.
 *
 * ── Why one listener rather than a chip per control ───────────────────────
 *
 * The drawing rail already draws a correct chip, as a sibling span revealed by
 * `peer-hover`. That works there because a rail cell is a fixed 52px box with
 * room beside it. A toolbar button is 38px in a `flex-nowrap` row, and 38
 * copies of an absolutely-positioned span inside it is 38 chances to clip one
 * against a scroll container. This renders ONE element at the document level
 * and moves it, which also means a control opts in by naming itself
 * (`data-tooltip`) rather than by being wrapped.
 *
 * Geometry is the reference's, measured 2026-09-18: 24px tall, 13px text,
 * `--ts-tooltip-bg`, radius 2, padding 3px 8px, 4px below the control.
 *
 * ── Two stages: the name, then what it does (UX-01) ───────────────────────
 *
 * A control may also carry `data-help` — one or two plain sentences saying
 * what it is or what happens when you use it. The NAME still appears after
 * 260 ms; if the pointer keeps resting on the control, the explanation joins
 * it in the same bubble after `HELP_DWELL_MS`. Nobody waits for the name, and
 * nobody who already knows the control is shown a paragraph on the way past.
 * A control with `data-help` and no `data-tooltip` (a text link, which names
 * itself) gets the explanation alone, at the same dwell.
 *
 * Keyboard focus is hovering without the wait: tabbing onto a control shows
 * the name and the explanation at once, and points the control's
 * `aria-describedby` at the bubble so a screen reader reads the explanation
 * too. A focus that a click caused does not — the pointer path already
 * handles that control, and a paragraph popping up under every click is
 * noise.
 *
 * Escape, any pointer press, any scroll and the window losing focus close it;
 * so does focus leaving the control. With the explanation showing, the bubble
 * can be moved onto (WCAG 1.4.13) — a short grace lets the pointer cross the
 * 4px gap. It is always placed against the CONTROL, below it or above it when
 * there is no room, and clamped 8px inside the window: never at the pointer,
 * so it cannot sit on a chart's crosshair. Candles and table cells carry no
 * attribute, so they never get one. There is no animation, so a
 * reduced-motion preference has nothing to turn off.
 *
 * Touch has no hover (UX-03). A finger held still on a control for
 * `LONG_PRESS_MS` shows the name and the explanation together, and the click
 * the lift would otherwise make is swallowed, so asking what a button does
 * never also presses it. Moving more than a few pixels is a scroll or a drag,
 * and cancels it. The bubble stays until the next press, scroll or blur.
 *
 * Mounted by `PageFrame` for every page and by the chart for itself; however
 * many are mounted, only the first one listens and draws, so a control never
 * gets two bubbles.
 */
export const TOOLTIP_NAME_DELAY_MS = 260;
export const HELP_DWELL_MS = 1750;
/** A touch held this long, without moving, shows the name and the explanation. */
export const LONG_PRESS_MS = 500;
/** Further than this (px) and a held finger is scrolling or dragging, not asking. */
const LONG_PRESS_SLOP = 10;
/** How long a bubble showing an explanation survives the pointer leaving its control. */
const HELP_LEAVE_GRACE_MS = 150;
const TOOLTIP_MAX_WIDTH = 320;
const VIEWPORT_MARGIN = 8;

const TOOLTIP_TARGET = "[data-tooltip],[data-help]";

/** Only one mounted `ChromeTooltip` is live; the rest wait their turn. */
const tooltipHosts: symbol[] = [];
const tooltipHostListeners = new Set<() => void>();

function useIsTooltipHost(): boolean {
  const [active, setActive] = useState(false);
  useEffect(() => {
    const me = Symbol("chrome-tooltip");
    const check = (): void => setActive(tooltipHosts[0] === me);
    tooltipHosts.push(me);
    tooltipHostListeners.add(check);
    tooltipHostListeners.forEach((fn) => fn());
    return () => {
      tooltipHosts.splice(tooltipHosts.indexOf(me), 1);
      tooltipHostListeners.delete(check);
      tooltipHostListeners.forEach((fn) => fn());
    };
  }, []);
  return active;
}

interface TipState {
  name: string | null;
  help: string | null;
  box: { left: number; top: number; bottom: number; width: number };
}

function addToken(el: Element, attr: string, token: string): void {
  const tokens = (el.getAttribute(attr) ?? "").split(/\s+/).filter(Boolean);
  if (!tokens.includes(token)) el.setAttribute(attr, [...tokens, token].join(" "));
}

function removeToken(el: Element, attr: string, token: string): void {
  const tokens = (el.getAttribute(attr) ?? "").split(/\s+/).filter((t) => t && t !== token);
  if (tokens.length) el.setAttribute(attr, tokens.join(" "));
  else el.removeAttribute(attr);
}

export function ChromeTooltip() {
  const active = useIsTooltipHost();
  const [tip, setTip] = useState<TipState | null>(null);
  const [left, setLeft] = useState<number | null>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const id = `ts-chrome-tooltip-${useId().replace(/:/g, "")}`;

  useEffect(() => {
    if (!active) return;
    let target: HTMLElement | null = null;
    let described: HTMLElement | null = null;
    let helpShown = false;
    // A focus that a pointer press caused is not a keyboard visit.
    let pointerDriven = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let leaveTimer: ReturnType<typeof setTimeout> | null = null;
    // Touch: the press being timed, and the control whose next click is the lift.
    let press: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | null = null;
    let swallowClickOn: HTMLElement | null = null;
    const cancelPress = (): void => { if (press) { clearTimeout(press.timer); press = null; } };

    const clearTimers = (): void => { timers.splice(0).forEach(clearTimeout); };
    const cancelLeave = (): void => { if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; } };
    const undescribe = (): void => {
      if (described) removeToken(described, "aria-describedby", id);
      described = null;
    };
    const hide = (): void => {
      clearTimers();
      cancelLeave();
      undescribe();
      target = null;
      helpShown = false;
      setTip(null);
    };

    const show = (el: HTMLElement, withHelp: boolean, touch = false): void => {
      if (!el.isConnected) { hide(); return; }
      // A control whose name is drawn by its own hover pill (the drawing rail)
      // has no `data-tooltip`; a finger never sees that pill, so the bubble names it.
      const name = el.getAttribute("data-tooltip") || (touch ? el.getAttribute("aria-label") : null) || null;
      const help = withHelp ? el.getAttribute("data-help") || null : null;
      if (!name && !help) return;
      const box = el.getBoundingClientRect();
      helpShown = !!help;
      if (help) { described = el; addToken(el, "aria-describedby", id); }
      setTip({ name, help, box: { left: box.left, top: box.top, bottom: box.bottom, width: box.width } });
    };

    const targetOf = (node: EventTarget | null): HTMLElement | null => {
      const el = (node as Element | null)?.closest?.(TOOLTIP_TARGET);
      if (!(el instanceof HTMLElement)) return null;
      return el.getAttribute("data-tooltip") || el.getAttribute("data-help") ? el : null;
    };

    const over = (event: PointerEvent): void => {
      // R25 (theme-B-J #7): a TAP also fires pointerover; on touch the name is the long press's
      // job (below), so a tap on a menu row never drops a hover chip over the row it chose.
      if (event.pointerType === "touch") return;
      if (bubble.current?.contains(event.target as Node)) { cancelLeave(); return; }
      const el = targetOf(event.target);
      if (el && el === target) { cancelLeave(); return; }
      if (!el) {
        if (!target) return;
        if (helpShown) {
          cancelLeave();
          leaveTimer = setTimeout(hide, HELP_LEAVE_GRACE_MS);
        } else hide();
        return;
      }
      // A disabled control still explains itself — that is usually when the
      // reader most wants to know what it is.
      hide();
      target = el;
      if (el.getAttribute("data-tooltip")) {
        timers.push(setTimeout(() => show(el, false), TOOLTIP_NAME_DELAY_MS));
      }
      if (el.getAttribute("data-help")) {
        timers.push(setTimeout(() => show(el, true), HELP_DWELL_MS));
      }
    };

    const focusIn = (event: FocusEvent): void => {
      if (pointerDriven) return;
      const el = targetOf(event.target);
      if (!el) return;
      hide();
      target = el;
      show(el, true);
    };

    const focusOut = (event: FocusEvent): void => {
      if (!target) return;
      const next = event.relatedTarget as Node | null;
      if (next && (target.contains(next) || bubble.current?.contains(next))) return;
      if (target.contains(event.target as Node)) hide();
    };

    const down = (event: PointerEvent): void => {
      pointerDriven = true;
      cancelPress();
      swallowClickOn = null;
      hide();
      if (event.pointerType !== "touch") return;
      const el = targetOf(event.target);
      // A control with its own hold gesture (a rail cell's flyout) keeps it.
      if (!el || el.closest("[data-hold-action]")) return;
      press = {
        x: event.clientX, y: event.clientY,
        timer: setTimeout(() => {
          press = null;
          target = el;
          swallowClickOn = el;
          show(el, true, true);
        }, LONG_PRESS_MS),
      };
    };
    const move = (event: PointerEvent): void => {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > LONG_PRESS_SLOP) cancelPress();
    };
    // The lift after a long press is not a tap: the reader asked, they did not choose.
    const click = (event: MouseEvent): void => {
      const held = swallowClickOn;
      swallowClickOn = null;
      if (held && held.contains(event.target as Node)) { event.preventDefault(); event.stopPropagation(); }
    };
    // A held link opens the platform's own menu (copy, open in new tab) on some phones.
    const menu = (event: Event): void => {
      if (swallowClickOn && swallowClickOn.contains(event.target as Node)) event.preventDefault();
    };
    const key = (event: KeyboardEvent): void => {
      pointerDriven = false;
      if (event.key === "Escape" && target) hide();
    };

    document.addEventListener("pointerover", over, true);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointerup", cancelPress, true);
    document.addEventListener("pointercancel", cancelPress, true);
    document.addEventListener("click", click, true);
    document.addEventListener("contextmenu", menu, true);
    document.addEventListener("focusin", focusIn, true);
    document.addEventListener("focusout", focusOut, true);
    document.addEventListener("keydown", key, true);
    // A control that scrolls or unmounts under the pointer must not leave its
    // chip behind.
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      hide();
      cancelPress();
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", cancelPress, true);
      document.removeEventListener("pointercancel", cancelPress, true);
      document.removeEventListener("click", click, true);
      document.removeEventListener("contextmenu", menu, true);
      document.removeEventListener("focusin", focusIn, true);
      document.removeEventListener("focusout", focusOut, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, [active, id]);

  // Clamp inside the window once the bubble's width is known. Runs before
  // paint, so an unclamped bubble is never seen.
  useLayoutEffect(() => {
    if (!tip || !bubble.current) { setLeft(null); return; }
    const width = Math.min(bubble.current.getBoundingClientRect().width, TOOLTIP_MAX_WIDTH);
    const centre = tip.box.left + tip.box.width / 2;
    const max = window.innerWidth - VIEWPORT_MARGIN - width;
    setLeft(Math.round(Math.max(VIEWPORT_MARGIN, Math.min(centre - width / 2, max))));
  }, [tip]);

  if (!tip) return null;
  const { box } = tip;
  const below = box.bottom + 4;
  const roomBelow = window.innerHeight - box.bottom;
  // Above the control only when below is cramped and above is roomier.
  const flip = !!tip.help && roomBelow < 160 && box.top > roomBelow;
  return (
    <div
      ref={bubble}
      id={id}
      role="tooltip"
      data-chrome-tooltip="true"
      data-placement={flip ? "above" : "below"}
      style={{
        position: "fixed",
        left: left ?? Math.round(box.left + box.width / 2),
        ...(flip ? { bottom: Math.round(window.innerHeight - box.top + 4) } : { top: Math.round(below) }),
        transform: left === null ? "translateX(-50%)" : undefined,
        backgroundColor: "var(--ts-tooltip-bg)",
      }}
      className={`${tip.help ? "pointer-events-auto" : "pointer-events-none"} z-[200] max-w-[320px]
        rounded-[2px] text-[13px] text-white`}
    >
      {tip.name && (
        <div className="flex h-[24px] items-center overflow-hidden whitespace-nowrap px-2 leading-none">
          {tip.name}
        </div>
      )}
      {tip.help && (
        <p data-chrome-help="true"
          className={`whitespace-normal px-2 pb-1.5 leading-[18px] text-white/85 ${tip.name ? "" : "pt-1.5"}`}>
          {tip.help}
        </p>
      )}
    </div>
  );
}

/**
 * An explanation for someone who cannot hover: a small ⓘ that opens the same
 * kind of text on tap or click, for a touch screen and for an explanation too
 * long or too important to leave to a dwell.
 *
 * A disclosure, not a dialog: the button says whether it is open
 * (`aria-expanded`) and which element it opened (`aria-controls`); focus stays
 * on the button; Escape, a press outside, or the button again close it. It goes
 * through the exclusive-popover registry like every other popover, so opening
 * one closes whatever else was open.
 *
 * Put it AFTER a field's control, or outside the `<label>`: a button is itself
 * a labelable element, so one placed before the input inside a `<label>` would
 * become what the label points at.
 *
 * Help is never the only carrier of a limit or a reason — those are visible
 * text on the page. This is for "what does this mean".
 */
export function InfoTip({ label, children }: {
  /** What the explanation is about; the button is named "About <label>". */
  label: string;
  children: ReactNode;
}) {
  const popoverId = `ts-infotip-${useId().replace(/:/g, "")}`;
  const [open, setOpen] = useExclusivePopover(`ui-infotip:${popoverId}`);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  const close = useCallback(() => setOpen(false), [setOpen]);
  useDismiss(open, close, triggerRef, popRef);
  const pos = useAnchor(open, triggerRef, popRef);
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`About ${label}`}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen(!open)}
        className="tvc-control inline-flex h-6 w-6 shrink-0 items-center justify-center align-middle text-ink-faint"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
          strokeLinecap="round" aria-hidden="true">
          <circle cx="8" cy="8" r="6.3" />
          <path d="M8 7.2v4" />
          <path d="M8 4.8h.01" />
        </svg>
      </button>
      {open && (
        // A span, so an ⓘ can sit inside a sentence without breaking its <p>.
        <span
          ref={popRef}
          id={popoverId}
          role="note"
          style={{ position: "fixed", left: pos.left, top: pos.top, zIndex: 60 }}
          className="tvc-popover ts-app block max-w-[320px] whitespace-normal px-3 py-2 text-left text-[13px] font-normal leading-[18px] text-ink"
        >
          {children}
        </span>
      )}
    </>
  );
}
