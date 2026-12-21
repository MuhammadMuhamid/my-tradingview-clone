"use client";
/**
 * Financials (R23 C3) for a U.S. stock listing: a filing-based overview from
 * SEC EDGAR — annual figures as reported, by fiscal period end, each linked
 * to the form and filing date behind it, revisions marked. Valuation is
 * computed here only when a price and a filing figure are compatible: the
 * listing's latest completed RAW daily close, against the latest annual
 * diluted EPS and the cover-page share count, and only after the provider's
 * corporate actions show no split since that fiscal year ended. Otherwise it
 * is withheld with the reason. Nothing here is a Shariah decision.
 */
import type { ReactNode } from "react";
import { api } from "@/lib/api";
import type { ConceptKey, FilingsAnalysis, FiledValue } from "@/lib/analysis/types";
import { loadCandleWindow } from "@/lib/useCandleHistory";
import { marketCalendarFor } from "@/lib/instrument";
import { marketDay } from "@/lib/resolution";
import { isoDay } from "@/lib/analysis/seasonality";
import { InfoTip, Notice } from "@/components/ui";
import { AnnualBars, compact } from "@/components/analysis/charts";
import { ChartHeading } from "@/components/analysis/AnalyticsChart";
import { KeyFigures, SecondaryFigures, SourceChip, ViewHeading, type KeyFigure } from "@/components/analysis/analysisKit";

const PRIMARY_EQUITY = ["market_value", "pe", "revenue", "net_income"];
import { useSectionLoad } from "@/components/analysis/useSectionLoad";

const ROWS: Array<{ key: ConceptKey; label: string; eps?: boolean }> = [
  { key: "revenue", label: "Revenue" },
  { key: "grossProfit", label: "Gross profit" },
  { key: "operatingIncome", label: "Operating income" },
  { key: "netIncome", label: "Net income" },
  { key: "epsDiluted", label: "Diluted EPS", eps: true },
  { key: "operatingCashFlow", label: "Operating cash flow" },
  { key: "capex", label: "Capital expenditure" },
  { key: "cash", label: "Cash and equivalents" },
  { key: "longTermDebt", label: "Long-term debt (incl. current)" },
  { key: "longTermDebtNoncurrent", label: "Long-term debt (non-current)" },
  { key: "currentAssets", label: "Current assets" },
  { key: "currentLiabilities", label: "Current liabilities" },
  { key: "totalAssets", label: "Total assets" },
  { key: "totalLiabilities", label: "Total liabilities" },
  { key: "equity", label: "Shareholders' equity" },
  { key: "dividendsPerShare", label: "Dividends declared per share", eps: true },
];

const money = (v: number) => `${v < 0 ? "−" : ""}$${compact(Math.abs(v))}`;
const pct = (r: number | null) => r === null ? "—" : `${(r * 100).toFixed(1)}%`;

function filed(v: FiledValue): string {
  return `${v.form} filed ${v.filed} (accession ${v.accession}) · tag ${v.tag} · ${v.unit}` +
    (v.revised ? " · revised: a later filing or amendment replaced the first reported value" : "");
}

export interface Valuation {
  close: { value: number; date: string } | null;
  pe: number | null;
  marketValue: number | null;
  reason: string | null;
}

/** Pure: valuation from a compatible price, or the reason it is withheld. Exported for tests. */
export function valuationOf(a: FilingsAnalysis, close: { value: number; date: string } | null,
  splitSince: boolean | null): Valuation {
  const fy = a.overview.years[0];
  const eps = fy?.values.epsDiluted;
  const shares = a.overview.sharesOutstanding;
  if (!close) return { close, pe: null, marketValue: null, reason: "No completed daily close for this listing." };
  if (splitSince === null) return { close, pe: null, marketValue: null, reason: "Corporate actions could not be checked, so a split since the fiscal year end cannot be ruled out." };
  if (splitSince) return { close, pe: null, marketValue: null, reason: "A split since the fiscal year end makes the filed per-share figures incomparable with today's price." };
  const pe = eps && eps.value > 0 ? close.value / eps.value : null;
  const marketValue = shares ? close.value * shares.value : null;
  const reason = [
    !eps ? "no annual diluted EPS" : eps.value <= 0 ? "P/E not meaningful with non-positive EPS" : null,
    !shares ? (a.overview.sharesNote ?? "no single cover-page share count") : null,
  ].filter(Boolean).join("; ") || null;
  return { close, pe, marketValue, reason };
}

export function FilingsView({ symbol }: { symbol: string }): ReactNode {
  const [load, retry] = useSectionLoad(`filings|${symbol}`, (signal) => api.analysisFilings(symbol, signal));
  const fyEnd = load.status === "ready" ? load.value.overview.years[0]?.periodEnd ?? null : null;
  const [val] = useSectionLoad<{ close: { value: number; date: string } | null; splitSince: boolean | null }>(
    fyEnd ? `valuation|${symbol}|${fyEnd}` : null, async (signal) => {
      if (!fyEnd) return { close: null, splitSince: null };
      const bars = await loadCandleWindow({ symbol, interval: "1d", bars: 10, adjustment: "raw" }, signal);
      const today = new Date().toISOString().slice(0, 10);
      // Completed = a session before today's market date (New York), as the seasonality rule.
      const calendar = marketCalendarFor(symbol);
      const now = marketDay(Date.now(), calendar);
      const done = bars.filter((b) => marketDay(b.openTime, calendar) < now);
      const last = done[done.length - 1];
      let splitSince: boolean | null = null;
      try {
        const ca = await api.corporateActions(symbol, fyEnd, today, signal);
        splitSince = ca.actions.some((x) => x.type === "split" && x.exDate > fyEnd);
      } catch { splitSince = null; }
      return { close: last ? { value: last.close, date: isoDay(marketDay(last.openTime, calendar)) } : null, splitSince };
    });

  if (load.status === "loading") return <p role="status" className="py-8 text-sm text-ink-muted">Loading SEC filings…</p>;
  if (load.status === "refused") return <Notice tone="info">{load.reason}</Notice>;
  if (load.status === "error") {
    return <Notice tone="error">SEC filings could not be loaded: {load.reason}{" "}
      <button type="button" onClick={retry} className="underline">Try again</button></Notice>;
  }
  const a = load.value;
  const years = a.overview.years;
  if (years.length === 0) return <Notice tone="info">{a.identity.name} has no annual (10-K) figures in SEC&apos;s company facts.</Notice>;
  // A price that could not be read withholds the valuation with the reason (never "checking…" forever).
  const v = val.status === "ready" ? valuationOf(a, val.value.close, val.value.splitSince)
    : val.status === "error" || val.status === "refused" ? { ...valuationOf(a, null, null), reason: `this listing's daily closes could not be read (${val.reason})` } : null;
  const latest = years[0]!;
  const derived: Array<{ label: string; get: (y: typeof latest) => string; title: string }> = [
    { label: "Gross margin", get: (y) => pct(y.derived.grossMargin), title: "Gross profit ÷ revenue, same fiscal year" },
    { label: "Operating margin", get: (y) => pct(y.derived.operatingMargin), title: "Operating income ÷ revenue, same fiscal year" },
    { label: "Net margin", get: (y) => pct(y.derived.netMargin), title: "Net income ÷ revenue, same fiscal year" },
    { label: "Free cash flow", get: (y) => y.derived.freeCashFlow === null ? "—" : money(y.derived.freeCashFlow), title: "Operating cash flow − capital expenditure, same fiscal year" },
    { label: "Current ratio", get: (y) => y.derived.currentRatio === null ? "—" : `${y.derived.currentRatio.toFixed(2)}×`, title: "Current assets ÷ current liabilities, same balance-sheet date" },
    { label: "Return on equity", get: (y) => pct(y.derived.returnOnEquity ?? null), title: "Net income ÷ shareholders' equity at the same fiscal year end (year-end equity; withheld when equity is not positive)" },
    { label: "Debt to equity", get: (y) => y.derived.debtToEquity == null ? "—" : `${y.derived.debtToEquity.toFixed(2)}×`, title: "Long-term debt (incl. current portion) ÷ shareholders' equity, same balance-sheet date (withheld when equity is not positive)" },
  ];

  const tableYears = years.slice(0, 5);
  const chartYears = [...years].reverse().map((y) => ({ key: y.periodEnd, label: `FY${y.periodEnd.slice(2, 4)}`,
    values: {
      revenue: y.values.revenue?.value ?? null, operatingIncome: y.values.operatingIncome?.value ?? null,
      netIncome: y.values.netIncome?.value ?? null, fcf: y.derived.freeCashFlow,
      assets: y.values.totalAssets?.value ?? null, liabilities: y.values.totalLiabilities?.value ?? null, equity: y.values.equity?.value ?? null,
      gross: y.derived.grossMargin === null ? null : y.derived.grossMargin * 100,
      operating: y.derived.operatingMargin === null ? null : y.derived.operatingMargin * 100,
      net: y.derived.netMargin === null ? null : y.derived.netMargin * 100,
    } }));
  const fyLabel = `FY to ${latest.periodEnd}`;
  const figures: KeyFigure[] = [
    { key: "close", label: "Last completed close", value: v?.close ? `$${v.close.value.toFixed(2)}` : "—",
      sub: v?.close ? `${v.close.date} · unadjusted` : v ? "no completed daily close" : "checking…" },
    { key: "pe", label: "P/E", value: v?.pe == null ? "—" : v.pe.toFixed(1),
      sub: latest.values.epsDiluted ? `÷ diluted EPS $${latest.values.epsDiluted.value} (${fyLabel})` : "no annual diluted EPS",
      missing: v && v.pe === null && v.reason ? `withheld: ${v.reason}` : null },
    { key: "market_value", label: "Market value", value: v?.marketValue == null ? "—" : money(v.marketValue),
      sub: a.overview.sharesOutstanding ? `× ${compact(a.overview.sharesOutstanding.value)} shares (${a.overview.sharesOutstanding.asOf})` : undefined },
    { key: "revenue", label: "Revenue", value: latest.values.revenue ? money(latest.values.revenue.value) : "—", sub: fyLabel },
    { key: "net_income", label: "Net income", value: latest.values.netIncome ? money(latest.values.netIncome.value) : "—", sub: fyLabel,
      tone: latest.values.netIncome && latest.values.netIncome.value < 0 ? "down" : undefined },
    { key: "net_margin", label: "Net margin", value: pct(latest.derived.netMargin), sub: "net income ÷ revenue" },
    { key: "fcf", label: "Free cash flow", value: latest.derived.freeCashFlow === null ? "—" : money(latest.derived.freeCashFlow), sub: "operating cash flow − capex" },
    { key: "current_ratio", label: "Current ratio", value: latest.derived.currentRatio === null ? "—" : `${latest.derived.currentRatio.toFixed(2)}×`, sub: "current assets ÷ liabilities" },
  ];
  const source = { id: "sec", name: "SEC EDGAR", url: a.source.filingUrl ?? a.source.url, attribution: "Source: SEC EDGAR company facts",
    licence: "U.S. public-domain filings; SEC fair-access policy", fetchedAt: a.source.fetchedAt, stale: a.source.stale, note: a.source.note, error: null };
  const SLOT4 = "var(--ts-viz-4, light-dark(#8a5ae0, #a477f2))", SLOT5 = "var(--ts-viz-5, light-dark(#b08000, #c99400))";
  // Fiscal quarter label from the period end ("Jun 26"); * marks a derived fourth quarter.
  const quarterBars = [...(a.overview.quarters ?? [])].reverse().map((q) => {
    const d = new Date(`${q.periodEnd}T00:00:00Z`);
    const derived = Object.values(q.values).some((v) => v?.derived);
    return { key: q.periodEnd, label: `${d.toLocaleString("en-US", { month: "short", timeZone: "UTC" })} ${String(d.getUTCFullYear()).slice(2)}${derived ? "*" : ""}`,
      values: { revenue: q.values.revenue?.value ?? null, operatingIncome: q.values.operatingIncome?.value ?? null, netIncome: q.values.netIncome?.value ?? null } };
  });

  return (
    <div className="space-y-8 pb-6" data-financials="company">
      <section className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <p className="min-w-0 text-[13px] text-ink-muted [&>*]:align-middle [&>*+*]:ml-1">
            <b className="font-medium text-ink">{a.identity.name}</b>
            <span>· {a.identity.ticker} on {a.identity.exchange}{a.identity.fiscalYearEnd && ` · fiscal year ends ${a.identity.fiscalYearEnd.slice(0, 2)}/${a.identity.fiscalYearEnd.slice(2)}`}</span>
            <InfoTip label="how the company is identified">
              SEC CIK {a.identity.cik}. The registrant is confirmed by SEC&apos;s own record listing this ticker on this exchange.
              {a.overview.latestFiling && ` Latest filing: ${a.overview.latestFiling.form}, filed ${a.overview.latestFiling.filed}.`}
            </InfoTip>
          </p>
          <SourceChip sources={[source]} />
        </div>
        {/* R26 §2: the same hierarchy as crypto Financials — size and earnings power first, the rest quieter. */}
        <KeyFigures size="primary" label={`${a.identity.name} key figures`} items={PRIMARY_EQUITY.map((k) => figures.find((f) => f.key === k)!)} />
        <SecondaryFigures label={`${a.identity.name} more figures`} items={figures.filter((f) => !PRIMARY_EQUITY.includes(f.key))} />
        <p className="text-[12px] text-ink-faint">Valuation uses this listing&apos;s last completed raw close against the latest annual filing, only when no split has happened since that fiscal year ended.</p>
      </section>

      {chartYears.length > 1 && (
        <div className="grid grid-cols-1 gap-x-10 gap-y-10 xl:grid-cols-2">
          <figure className="min-w-0">
            <figcaption className="mb-2 flex">
              <ChartHeading title="Revenue, profit and free cash flow" description={`Each fiscal year as filed in the annual report (10-K), USD.`} />
            </figcaption>
            <AnnualBars label="Revenue, operating income, net income and free cash flow by fiscal year" years={chartYears} format={money}
              measures={[{ key: "revenue", label: "Revenue", colour: "var(--ts-viz-1)" }, { key: "operatingIncome", label: "Operating income", colour: "var(--ts-viz-3)" },
                { key: "netIncome", label: "Net income", colour: SLOT4 }, { key: "fcf", label: "Free cash flow", colour: SLOT5 }]} />
          </figure>
          <figure className="min-w-0">
            <figcaption className="mb-2 flex">
              <ChartHeading title="Margins" description={`Profit as a share of revenue, each from the same fiscal year.`} />
            </figcaption>
            <AnnualBars label="Gross, operating and net margin by fiscal year" years={chartYears} format={(x) => `${x.toFixed(0)}%`}
              measures={[{ key: "gross", label: "Gross margin", colour: "var(--ts-viz-1)" }, { key: "operating", label: "Operating margin", colour: "var(--ts-viz-3)" },
                { key: "net", label: "Net margin", colour: SLOT4 }]} />
          </figure>
          {quarterBars.length > 1 && (
            <figure className="min-w-0">
              <figcaption className="mb-2 flex">
                <ChartHeading title="Quarterly revenue and profit"
                  description={`Three-month figures from quarterly reports, USD.${quarterBars.some((q) => q.label.endsWith("*")) ? " * = fourth quarter derived." : ""}`}
                  definition={quarterBars.some((q) => q.label.endsWith("*")) ? "* Fourth quarter = annual figure − the year's first three quarters (not filed on its own)." : undefined} />
              </figcaption>
              <AnnualBars label="Quarterly revenue, operating income and net income" years={quarterBars} format={money}
                period={(l) => l.endsWith("*") ? `Quarter ending ${l.slice(0, -1)} (derived: annual − Q1..Q3)` : `Quarter ending ${l}`}
                measures={[{ key: "revenue", label: "Revenue", colour: "var(--ts-viz-1)" }, { key: "operatingIncome", label: "Operating income", colour: "var(--ts-viz-3)" },
                  { key: "netIncome", label: "Net income", colour: SLOT4 }]} />
            </figure>
          )}
          {chartYears.some((y) => y.values.assets !== null || y.values.equity !== null) && (
            <figure className="min-w-0">
              <figcaption className="mb-2 flex">
              <ChartHeading title="Balance sheet" description={`Total assets, total liabilities and shareholders' equity at each fiscal year end, as filed.`} />
            </figcaption>
              <AnnualBars label="Total assets, total liabilities and shareholders' equity by fiscal year" years={chartYears} format={money}
                measures={[{ key: "assets", label: "Total assets", colour: "var(--ts-viz-1)" }, { key: "liabilities", label: "Total liabilities", colour: "var(--ts-viz-3)" },
                  { key: "equity", label: "Shareholders' equity", colour: SLOT4 }]} />
            </figure>
          )}
        </div>
      )}

      <section aria-label="Annual figures" className="space-y-2">
        <ViewHeading right={<span className="text-[12px] text-ink-faint">USD, as filed (10-K / 10-K/A) · latest {tableYears.length} fiscal years</span>}>Annual figures</ViewHeading>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse whitespace-nowrap text-[13px]">
            <thead><tr className="text-[12px] text-ink-muted">
              <th scope="col" className="sticky left-0 border-b border-border bg-surface px-2 py-1.5 text-left font-medium">Fiscal year ending</th>
              {tableYears.map((y) => <th key={y.periodEnd} scope="col" className="border-b border-border px-2 py-1.5 text-right font-medium tabular">{y.periodEnd}</th>)}
            </tr></thead>
            <tbody>
              {ROWS.filter((r) => tableYears.some((y) => y.values[r.key])).map((r) => (
                <tr key={r.key} className="border-b border-border">
                  <th scope="row" className="sticky left-0 bg-surface px-2 py-1.5 text-left font-medium text-ink-muted">{r.label}</th>
                  {tableYears.map((y) => {
                    const cell = y.values[r.key];
                    return <td key={y.periodEnd} title={cell ? filed(cell) : "not reported for this period"}
                      className="px-2 py-1.5 text-right tabular text-ink">
                      {cell ? (r.eps ? `$${cell.value.toFixed(2)}` : money(cell.value)) : "—"}
                      {cell?.revised && <sup className="text-warn" aria-label="revised">†</sup>}
                    </td>;
                  })}
                </tr>
              ))}
              {derived.map((d) => (
                <tr key={d.label} className="border-b border-border">
                  <th scope="row" title={d.title} className="sticky left-0 bg-surface px-2 py-1.5 text-left font-medium text-ink-muted">{d.label}</th>
                  {tableYears.map((y) => <td key={y.periodEnd} className="px-2 py-1.5 text-right tabular text-ink-muted">{d.get(y)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-[11.5px] text-ink-faint">
          Hover a figure for its form, filing date, accession and XBRL tag. † revised by a later filing or amendment.
          {a.overview.missing.length > 0 && ` Not shown: ${a.overview.missing.map((m) => `${m.label} (${m.reason})`).join("; ")}.`}
          {" "}Figures as the company reported them; not audited or adjusted here. Not advice, and not a Shariah screening.
        </p>
      </section>
    </div>
  );
}
