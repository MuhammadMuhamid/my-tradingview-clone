"use client";

import Link from "next/link";
import { AccountPage } from "@/components/AccountPage";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button, Card, Chip, Disclosure, Empty, LinkButton, ErrorNotice, Field, Loading, PageShell, Section, Select, TextInput, PageHeader } from "@/components/ui";
import {
  api, type JournalEnvironment, type JournalResponse, type JournalRow, type JournalSource,
  type JournalSummarySlice,
} from "@/lib/api";
import { fmtDateTime, fmtNum, fmtPrice, signClass, LOCAL_TIME_NOTE } from "@/lib/format";
import { EXECUTION_ENVIRONMENT_LABEL, EXECUTION_ENVIRONMENT_TONE } from "@/lib/executionEnvironment";
import { displayTicker } from "@/lib/instrument";

const dateOnly = (date: Date) => date.toISOString().slice(0, 10);
const today = () => {
  const end = new Date();
  const start = new Date(end.getTime() - 29 * 86_400_000);
  return { from: dateOnly(start), to: dateOnly(end) };
};

function money(value: number | null): string {
  if (value === null) return "Unknown";
  return `${value >= 0 ? "+" : "−"}$${Math.abs(value).toLocaleString(undefined, {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  })}`;
}

function duration(ms: number | null): string {
  if (ms === null) return "Unknown";
  const hours = ms / 3_600_000;
  if (hours < 24) return `${hours.toFixed(hours < 1 ? 1 : 0)}h`;
  return `${(hours / 24).toFixed(1)}d`;
}

const sourceStyle: Record<JournalSource, string> = {
  MANUAL: "border-accent/30 bg-accent/10 text-accent",
  AUTOMATED: "border-up/30 bg-up/10 text-up",
  PAPER: "border-warn/30 bg-warn/10 text-warn",
};

/*
 * R20-06: the reader's words for the backend's enums. The enum values are the
 * API contract and filter values; they are never printed as page copy.
 */
const SOURCE_LABEL: Record<JournalSource, string> = {
  // R25 review F10: a summary line groups manual paper orders and paper automations, so it names both.
  MANUAL: "Manual order", AUTOMATED: "Automation", PAPER: "Paper (manual or automation)",
};
/** R20-Q1: a PAPER row with no automation is a manual paper order from the chart ticket. */
const sourceLabel = (row: JournalRow): string =>
  row.source === "PAPER" ? (row.identifiers.paperOrderId ? "Manual paper order" : "Paper automation") : SOURCE_LABEL[row.source];
const KIND_LABEL: Record<JournalRow["kind"], string> = {
  ACTIVITY: "Activity", REALIZATION: "Realization", CLOSED_TRADE: "Closed trade",
};

/*
 * Which money a row is about. The backend decides it from the row's own
 * evidence (journal/environment): REAL only on proof, UNKNOWN otherwise. The
 * words and colours are the chart chip's own (lib/executionEnvironment):
 * `warn` where it could be real money (REAL, UNKNOWN), neutral where it cannot
 * (TESTNET, DRY RUN). PAPER keeps the page's existing PAPER style.
 */
const ENVIRONMENT_LABEL: Record<JournalEnvironment, string> = {
  ...EXECUTION_ENVIRONMENT_LABEL, PAPER: "PAPER",
};
const ENVIRONMENT_STYLE: Record<JournalEnvironment, string> = {
  ...EXECUTION_ENVIRONMENT_TONE, PAPER: sourceStyle.PAPER,
};
const ENVIRONMENT_MEANING: Record<JournalEnvironment, string> = {
  REAL: "Real money: this row's own evidence proves a mainnet exchange order.",
  PAPER: "Paper: simulated by the Platform's paper engine. No exchange order was sent.",
  TESTNET: "Testnet account: not real funds.",
  DRY_RUN: "Dry run: simulated by the execution bot. Nothing reached the exchange.",
  UNKNOWN: "Environment unknown: nothing in this row's evidence proves which exchange it reached, so it is never counted as real money.",
};

function EnvironmentBadge({ environment }: { environment: JournalEnvironment }) {
  return (
    // `relative` contains the absolutely positioned sr-only label: without a
    // positioned ancestor it escaped the scroll container and lengthened the
    // document, so scrolling past the list moved the whole app (walkthrough D-5).
    <span data-environment={environment} title={ENVIRONMENT_MEANING[environment]}
      className={`relative rounded-full border px-2 py-0.5 text-[12px] font-semibold ${ENVIRONMENT_STYLE[environment]}`}>
      <span className="sr-only">Environment: </span>{ENVIRONMENT_LABEL[environment]}
    </span>
  );
}

/** Every row is counted once: as a known result or as unknown economics. */
const rowsIn = (scope: JournalSummarySlice): number => scope.knownRealizedRows + scope.unknownEconomicRows;

/**
 * The rows the real card does NOT count, named — "1 unknown-environment and 2
 * testnet rows below" — or null when there are none.
 */
function notCountedAsReal(counts: { unknown: number; testnet: number; dryRun: number }): string | null {
  const parts = [
    counts.unknown ? `${counts.unknown} unknown-environment` : null,
    counts.testnet ? `${counts.testnet} testnet` : null,
    counts.dryRun ? `${counts.dryRun} dry-run` : null,
  ].filter((part): part is string => part !== null);
  if (parts.length === 0) return null;
  const total = counts.unknown + counts.testnet + counts.dryRun;
  const list = parts.length === 1 ? parts[0]
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `${list} row${total === 1 ? "" : "s"} below`;
}

function SummaryCard({ title, scope, environment, notCounted = null }: {
  title: string; scope: JournalSummarySlice; environment: JournalEnvironment;
  /** Real card only: the unproven rows it excludes. */
  notCounted?: string | null;
}) {
  const known = scope.knownRealizedRows > 0;
  // Nothing in range is not the same fact as "economics unknown": the first is
  // an empty period, the second is activity whose cost basis is missing.
  const empty = !known && scope.realizationRows === 0 && scope.unknownEconomicRows === 0
    && scope.incompleteRows === 0;
  const paper = environment === "PAPER";
  return (
    <Card>
      <div className="px-4 py-3.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[14px] font-semibold text-ink">{title}</h2>
          <EnvironmentBadge environment={environment} />
        </div>
        <p className={`mt-1.5 tabular text-[24px] font-semibold leading-[30px] ${known ? signClass(scope.knownRealizedPnl) : "text-ink-muted"}`}>
          {known ? money(scope.knownRealizedPnl) : empty ? "—" : "Unknown"}
        </p>
        {/* Contract §7: could not read is not "you have none". An empty real
            slice beside unknown-environment results is not an empty range. */}
        <p className="mt-1 text-[13px] text-ink-muted">
          {empty
            ? notCounted ? `No result in this range is proven real money · ${notCounted}` : "No realized results in this range"
            : <>{paper ? "Known realized net" : "Known realized P&L"} · {scope.knownRealizedRows} known outcome{scope.knownRealizedRows === 1 ? "" : "s"}</>}
        </p>
        {!empty && notCounted && <p className="mt-0.5 text-[13px] text-ink-muted">Not counted here: {notCounted}</p>}
        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 border-t border-border pt-3 text-[13px] sm:grid-cols-4">
          <div><dt className="text-ink-faint">Known fees</dt><dd className="mt-0.5 tabular text-ink">
            {scope.feeKnownRows > 0 ? `$${fmtNum(scope.knownFees)}` : empty ? "—" : "Unknown"}
          </dd></div>
          <div><dt className="text-ink-faint">Wins / losses</dt><dd className="mt-0.5 tabular text-ink">
            {scope.wins} / {scope.losses}
          </dd></div>
          <div><dt className="text-ink-faint">Incomplete rows</dt><dd className="mt-0.5 tabular text-ink">
            {scope.incompleteRows}
          </dd></div>
          <div><dt className="text-ink-faint">Average duration</dt><dd className="mt-0.5 tabular text-ink">
            {empty ? "—" : duration(scope.averageDurationMs)}
          </dd></div>
        </dl>
      </div>
    </Card>
  );
}

/*
 * R24 F: the Journal is a dense list, one compact row per record. Each row was
 * a 150px card with eight labelled metric tiles (owner: "oversized cards");
 * now the columns are named once in a header and each record is two short
 * lines — what happened, then its badges — with its provenance, gross P&L and
 * duration one click away. Below `lg` the same cells wrap with their labels.
 */
const JOURNAL_COLUMNS = "lg:grid lg:grid-cols-[136px_minmax(260px,1fr)_44px_92px_100px_100px_72px_96px_104px] lg:items-start lg:gap-x-3";

function JournalHead() {
  return (
    <div aria-hidden="true" className={`hidden border-b border-border px-1 py-2 text-[13px] text-ink-faint ${JOURNAL_COLUMNS}`}>
      <span>Time</span><span>Market · event</span><span>Side</span>
      <span className="text-right">Quantity</span><span className="text-right">Entry</span>
      <span className="text-right">Exit</span><span className="text-right">Fees</span>
      <span className="text-right">Net P&amp;L</span><span className="text-right">Known P&amp;L</span>
    </div>
  );
}

function Metric({ label, value, unknown = false, strong = false, tone = "" }: {
  label: string; value: string; unknown?: boolean; strong?: boolean; tone?: string;
}) {
  return (
    <div className="flex items-baseline gap-1 lg:block lg:text-right">
      <dt className="text-[12px] text-ink-faint lg:sr-only">{label}</dt>
      <dd className={`tabular text-[14px] ${strong ? "font-semibold" : ""} ${unknown ? "text-ink-faint" : tone || "text-ink"}`}>{value}</dd>
    </div>
  );
}

function JournalItem({ row }: { row: JournalRow }) {
  const pnlKnown = row.realizedPnl !== null;
  return (
    <article className="border-b border-border/70 px-1 py-2.5 last:border-b-0 hover:bg-state-hover" aria-labelledby={`${row.id}-title`}>
      <dl className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${JOURNAL_COLUMNS}`}>
        <div className="basis-full lg:basis-auto">
          <dt className="sr-only">Time</dt>
          <dd className="text-[13px] tabular text-ink-muted">{fmtDateTime(row.occurredAt)}</dd>
        </div>
        <div className="min-w-0 basis-full lg:basis-auto">
          <dt className="sr-only">Market and event</dt>
          <dd>
            <h3 id={`${row.id}-title`} className="truncate text-[14px] font-medium text-ink" title={`${displayTicker(row.symbol)} · ${row.title}`}>
              {displayTicker(row.symbol)} · {row.title}
            </h3>
            <div className="mt-0.5 flex flex-wrap items-center gap-1">
              <span className={`rounded border px-1.5 text-[12px] font-medium leading-[18px] ${sourceStyle[row.source]}`}>
                {sourceLabel(row)}
              </span>
              <EnvironmentBadge environment={row.environment} />
              <span className="rounded border border-border px-1.5 text-[12px] leading-[18px] text-ink-muted">
                {KIND_LABEL[row.kind] ?? row.kind}
              </span>
              {row.evidenceState === "INCOMPLETE" && <span className="rounded border border-border px-1.5 text-[12px] leading-[18px] text-ink-muted">
                Incomplete evidence
              </span>}
              {/* R23 D3: how the record was made is one click away on every row, not a paragraph under each.
                  R24 F: the disclosure sits at the end of the badge line, so a closed row is two lines. */}
              <details className="min-w-0 text-[12px] [&[open]]:basis-full" data-journal-evidence>
                <summary className="w-fit cursor-pointer px-1 text-ink-faint hover:text-ink" title="How this was recorded">Evidence</summary>
                <p className="mt-1 leading-5 text-ink-muted">{row.evidenceDetail}</p>
                <p className="mt-0.5 tabular text-ink-muted">
                  Gross P&amp;L {money(row.grossRealizedPnl)} · Known P&amp;L {money(row.realizedPnl)} · Duration {duration(row.durationMs)}
                </p>
                {(row.strategy || row.deploymentId) && <p className="mt-0.5 truncate text-ink-faint">
                  {row.strategy ? `Strategy ${row.strategy.name ?? row.strategy.key ?? row.strategy.id}` : ""}
                  {row.config ? ` · Config ${row.config.name ?? row.config.id}` : ""}
                  {row.deploymentId ? ` · Deployment ${row.deploymentId}` : ""}
                </p>}
                {row.deploymentId ? <Link href="/trading" className="mt-0.5 inline-block underline text-ink-muted hover:text-ink">
                  Open deployment timeline
                </Link> : row.source === "MANUAL" ? <Link href="/chart" className="mt-0.5 inline-block underline text-ink-muted hover:text-ink">
                  Open manual trading
                </Link> : null}
              </details>
            </div>
          </dd>
        </div>
        <Metric label="Side" value={row.side ?? "—"} unknown={!row.side} />
        <Metric label="Quantity" value={row.quantity === null ? "Unknown" : fmtNum(row.quantity, 6)} unknown={row.quantity === null} />
        <Metric label="Entry" value={row.entryPrice === null ? "Unknown" : fmtPrice(row.entryPrice)} unknown={row.entryPrice === null} />
        <Metric label="Exit" value={row.exitPrice === null ? "Unknown" : fmtPrice(row.exitPrice)} unknown={row.exitPrice === null} />
        <Metric label="Fees" value={row.fees === null ? "Unknown" : `$${fmtNum(row.fees)}`} unknown={row.fees === null} />
        <Metric label="Net P&L" value={money(row.netRealizedPnl)} unknown={row.netRealizedPnl === null}
          tone={row.netRealizedPnl === null ? "" : signClass(row.netRealizedPnl)} />
        <Metric label="Known realized P&L" value={money(row.realizedPnl)} strong
          tone={pnlKnown ? signClass(row.realizedPnl) : "text-ink-muted"} />
      </dl>
    </article>
  );
}

function JournalView() {
  const defaults = today();
  const [from, setFrom] = useState(defaults.from);
  const [to, setTo] = useState(defaults.to);
  const [source, setSource] = useState<JournalSource | "">("");
  const [symbol, setSymbol] = useState("");
  const [period, setPeriod] = useState<"day" | "week" | "month">("day");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<JournalResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const initialLoad = useRef(false);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const load = useCallback(async (pageNumber: number) => {
    setLoading(true);
    try {
      const next = await api.journal({ from, to, source, symbol: symbol.trim().toUpperCase(),
        period, page: pageNumber, limit: 50 });
      setData(next); setError(null); setPage(pageNumber);
    } catch (cause) { setError((cause as Error).message); }
    finally { setLoading(false); }
  }, [from, to, source, symbol, period]);

  useEffect(() => {
    if (initialLoad.current) return;
    initialLoad.current = true;
    void load(1);
  }, [load]);
  const submit = (event: FormEvent) => { event.preventDefault(); void load(1); };

  return (
    <PageShell>
      <PageHeader
        title="Journal"
        description="Your account's own manual orders, automation signals and paper fills, newest first. Real money, paper, testnet and dry runs are totalled separately."
        about={<>
          <p>{"Trades of a bot driven only by its own webhook are in the Execution Bot's trade history."}</p>
          <p>{"In every total, a result the record cannot prove is shown as Unknown, never estimated."}</p>
          {/*
            The one zone statement this page needs: row times are the reader's own, the From/Through
            filter is built from the UTC date (the chart's axis is UTC). Two unlabelled zones are not fine.
          */}
          <p>{LOCAL_TIME_NOTE} The From / Through filter is inclusive and uses the UTC date, matching
            the exchange bar timestamps on the chart.</p>
        </>}
        aboutLabel="Times, Unknown results and Bot trades"
      />

      {/* R25: the filters are the list's toolbar — one row on the page's ground, not a boxed form. */}
      {/* R25 review F11: on a phone the filters fold into one line (what is applied, and a toggle); from sm they are the toolbar. */}
      <button type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((o) => !o)}
        className="tvc-control flex min-h-10 w-full items-center justify-between rounded-md border border-control-border px-3 text-left text-[14px] text-ink sm:hidden">
        <span className="min-w-0 truncate">Filters · {from} → {to}{source ? ` · ${source.toLowerCase()}` : ""}{symbol ? ` · ${symbol}` : ""}</span>
        <span aria-hidden="true" className="text-ink-faint">{filtersOpen ? "Hide" : "Change"}</span>
      </button>
      <form onSubmit={submit} aria-label="Journal filters"
        className={`${filtersOpen ? "" : "max-sm:hidden"} grid min-w-0 grid-cols-2 items-end gap-x-3 gap-y-2 sm:grid-cols-3 lg:grid-cols-[repeat(5,minmax(0,200px))_auto]`}>
          <Field label="From (UTC date)"><TextInput className="min-h-11 min-w-0 w-full sm:min-h-[34px]" type="date" value={from} onChange={(event) => setFrom(event.target.value)} required /></Field>
          <Field label="Through (UTC date)"><TextInput className="min-h-11 min-w-0 w-full sm:min-h-[34px]" type="date" value={to} onChange={(event) => setTo(event.target.value)} required /></Field>
          <Field label="Source"><Select className="min-h-11 min-w-0 w-full sm:min-h-[34px]" value={source} onChange={(event) => setSource(event.target.value as JournalSource | "")}>
            <option value="">All sources</option><option value="MANUAL">Manual orders</option>
            <option value="AUTOMATED">Automations</option><option value="PAPER">Paper (automations and manual)</option>
          </Select></Field>
          <Field label="Symbol"><TextInput className="min-h-11 min-w-0 w-full sm:min-h-[34px]" value={symbol} onChange={(event) => setSymbol(event.target.value.toUpperCase())} placeholder="All symbols" maxLength={20} /></Field>
          <Field label="Summary"><Select className="min-h-11 min-w-0 w-full sm:min-h-[34px]" value={period} onChange={(event) => setPeriod(event.target.value as typeof period)}>
            <option value="day">Daily</option><option value="week">Weekly</option><option value="month">Monthly</option>
          </Select></Field>
          {/* 44px is the phone touch target; from `sm` up the row is one
              height — 34px, like the fields beside it. */}
          <Button type="submit" variant="primary" disabled={loading} className="min-h-11 sm:min-h-0 lg:w-24">
            {loading ? "Loading…" : "Apply"}
          </Button>
      </form>

      {/* TVP8: the raw thrown message was the whole of this banner. */}
      {error && <ErrorNotice error={error} what="the Journal evidence" />}
      {loading && !data && <Loading>Loading Journal evidence…</Loading>}

      {data && <>
        {/* R23 D3: the totals — real money apart from paper, testnet and dry run — before the rows they total. */}
        <section aria-label="Known realized summaries" className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <SummaryCard title="Real money evidence" scope={data.summary.real} environment="REAL"
              notCounted={notCountedAsReal({ unknown: rowsIn(data.summary.unknownEnvironment),
                testnet: rowsIn(data.summary.testnet), dryRun: rowsIn(data.summary.dryRun) })} />
            {/* "Simulation" was this card's own word for what its badge, its
                filter option and the delivery mode itself all call PAPER. */}
            <SummaryCard title="Paper evidence" scope={data.summary.paper} environment="PAPER" />
          </div>
          {/* D3: testnet, dry-run and unproven rows used to be counted in the
              real card. Each now has its own, and none is ever added to it. */}
          {/*
            Three more large cards of dashes on a first visit made an empty
            Journal look like a dashboard to decode. When none of the three
            has a row in range the fact is one line; any row brings all three
            cards back, so a non-real result is never hidden.
          */}
          {[data.summary.testnet, data.summary.dryRun, data.summary.unknownEnvironment]
            .every((scope) => rowsIn(scope) === 0 && scope.realizationRows === 0 && scope.incompleteRows === 0) ? (
            <p className="text-[12.5px] text-ink-faint" data-journal-other-environments="empty">
              No testnet, dry-run or unknown-environment rows in this range. When there are, they get their own
              totals here and are never counted as real money.
            </p>
          ) : <>
          <p className="text-[12.5px] text-ink-faint">
            Testnet, dry-run and unknown-environment rows are kept apart here and never counted as real money.
          </p>
          <div className="grid gap-3 md:grid-cols-3">
            <SummaryCard title="Testnet evidence" scope={data.summary.testnet} environment="TESTNET" />
            <SummaryCard title="Dry-run evidence" scope={data.summary.dryRun} environment="DRY_RUN" />
            <SummaryCard title="Unknown environment" scope={data.summary.unknownEnvironment} environment="UNKNOWN" />
          </div>
          </>}
        </section>
        {/* R25: the entries are the page's subject — a Section on the page's ground, the totals above it. */}
        <Section title="Activity & realizations" flush
          count={`Newest first · ${data.summary.incompleteRows} incomplete evidence row${data.summary.incompleteRows === 1 ? "" : "s"}`}
          actions={data.summary.truncated ? <Chip tone="warn">Summary bound reached</Chip> : undefined}>
          {data.rows.length === 0 ? <Empty title="Nothing recorded between these dates"
              action={<><LinkButton href="/chart">Open the chart</LinkButton>
                <LinkButton href="/trading" variant="ghost">Automations</LinkButton></>}>
              Entries appear here when you place an order from the
              chart&apos;s Trade panel, or when a Paper or Live automation acts. Widen the dates to look further
              back; for one automation&apos;s exact order history, open its Timeline under Automations.
            </Empty>
            : <div><JournalHead />{data.rows.map((row) => <JournalItem key={row.id} row={row} />)}</div>}
          {/* R25 review F11: no pager under an empty first page. */}
          {(data.rows.length > 0 || page > 1 || data.page.hasNext) && <div className="flex items-center justify-between border-t border-border py-2">
            <Button variant="ghost" disabled={loading || page <= 1} onClick={() => void load(page - 1)} className="min-h-11 sm:min-h-0">Previous</Button>
            <span className="text-[12.5px] text-ink-faint">Page {page}</span>
            <Button variant="ghost" disabled={loading || !data.page.hasNext} onClick={() => void load(page + 1)} className="min-h-11 sm:min-h-0">Next</Button>
          </div>}
        </Section>


        {(data.summary.byPeriod.length > 0 || data.summary.bySymbol.length > 0) && <div className="grid gap-x-8 gap-y-5 lg:grid-cols-2">
          <Section flush title={`${period === "day" ? "Daily" : period === "week" ? "Weekly" : "Monthly"} realized outcomes`}><div className="divide-y divide-border">
            {data.summary.byPeriod.slice(0, 12).map((item) => <div key={`${item.bucket}-${item.source}-${item.environment}`} className="flex items-center justify-between gap-3 px-1 py-2 text-[13px]">
              <span className="text-ink-muted">{item.bucket} · {SOURCE_LABEL[item.source]} · {ENVIRONMENT_LABEL[item.environment]}</span>
              <span className={`tabular ${item.summary.knownRealizedRows ? signClass(item.summary.knownRealizedPnl) : "text-ink-muted"}`}>
                {item.summary.knownRealizedRows ? money(item.summary.knownRealizedPnl) : "Unknown"}
              </span>
            </div>)}
          </div></Section>
          <Section flush title="Per symbol">
            <div className="divide-y divide-border">{data.summary.bySymbol.slice(0, 12).map((item) => <div key={`${item.symbol}-${item.source}-${item.environment}`} className="flex items-center justify-between gap-3 px-1 py-2 text-[13px]">
              {/* R21: a manual paper row's symbol is its exact canonical id — shown as the ticker, the id on hover. */}
              <span className="text-ink-muted" title={item.symbol}>{displayTicker(item.symbol)} · {SOURCE_LABEL[item.source]} · {ENVIRONMENT_LABEL[item.environment]}</span>
              <span className={`tabular ${item.summary.knownRealizedRows ? signClass(item.summary.knownRealizedPnl) : "text-ink-muted"}`}>
                {item.summary.knownRealizedRows ? money(item.summary.knownRealizedPnl) : "Unknown"}
              </span>
            </div>)}</div>
          </Section>
        </div>}

        <Disclosure summary="Evidence limits">
          <ul className="list-disc space-y-1 pl-5">{data.limitations.map((item) => <li key={item}>{item}</li>)}</ul>
        </Disclosure>
      </>}
    </PageShell>
  );
}

/** OWNER17 ACCT-C: every signed-in account's own page (its own rows only, enforced by the backend and the Bot). */
export default function JournalPage() {
  return <AccountPage title="Journal"><JournalView /></AccountPage>;
}
