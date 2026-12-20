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
import { Notice } from "@/components/ui";
import { compact } from "@/components/analysis/charts";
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
  const v = val.status === "ready" ? valuationOf(a, val.value.close, val.value.splitSince) : null;
  const latest = years[0]!;
  const derived: Array<{ label: string; get: (y: typeof latest) => string; title: string }> = [
    { label: "Gross margin", get: (y) => pct(y.derived.grossMargin), title: "Gross profit ÷ revenue, same fiscal year" },
    { label: "Operating margin", get: (y) => pct(y.derived.operatingMargin), title: "Operating income ÷ revenue, same fiscal year" },
    { label: "Net margin", get: (y) => pct(y.derived.netMargin), title: "Net income ÷ revenue, same fiscal year" },
    { label: "Free cash flow", get: (y) => y.derived.freeCashFlow === null ? "—" : money(y.derived.freeCashFlow), title: "Operating cash flow − capital expenditure, same fiscal year" },
    { label: "Current ratio", get: (y) => y.derived.currentRatio === null ? "—" : `${y.derived.currentRatio.toFixed(2)}×`, title: "Current assets ÷ current liabilities, same balance-sheet date" },
  ];

  return (
    <div className="space-y-5">
      <p className="text-[13px] text-ink-muted">
        <b className="font-medium text-ink">{a.identity.name}</b> · SEC CIK {a.identity.cik} · {a.identity.ticker} on {a.identity.exchange}
        {a.identity.fiscalYearEnd && ` · fiscal year ends ${a.identity.fiscalYearEnd.slice(0, 2)}/${a.identity.fiscalYearEnd.slice(2)}`}.{" "}
        <span className="text-ink-faint">The registrant is confirmed by SEC&apos;s own record listing this ticker on this exchange.</span>
      </p>

      <section aria-label="Valuation">
        <h3 className="mb-1 text-[13px] font-semibold text-ink">Valuation</h3>
        {!v ? <p role="status" className="text-[12px] text-ink-muted">Checking price and corporate actions…</p> : (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-4">
            <div><dt className="text-[12px] text-ink-muted">Last completed close</dt>
              <dd className="tabular text-[18px] font-semibold text-ink">{v.close ? `$${v.close.value.toFixed(2)}` : "—"}</dd>
              <dd className="text-[11px] text-ink-faint">{v.close ? `${v.close.date} · this listing, unadjusted` : ""}</dd></div>
            <div><dt className="text-[12px] text-ink-muted">P/E (latest fiscal year)</dt>
              <dd className="tabular text-[18px] font-semibold text-ink">{v.pe === null ? "—" : v.pe.toFixed(1)}</dd>
              <dd className="text-[11px] text-ink-faint">{latest.values.epsDiluted ? `÷ diluted EPS $${latest.values.epsDiluted.value} (FY to ${latest.periodEnd})` : ""}</dd></div>
            <div><dt className="text-[12px] text-ink-muted">Market value</dt>
              <dd className="tabular text-[18px] font-semibold text-ink">{v.marketValue === null ? "—" : money(v.marketValue)}</dd>
              <dd className="text-[11px] text-ink-faint">{a.overview.sharesOutstanding ? `× ${compact(a.overview.sharesOutstanding.value)} shares (cover page, ${a.overview.sharesOutstanding.asOf})` : ""}</dd></div>
          </dl>
        )}
        {v?.reason && <p className="mt-1 text-[12px] text-ink-faint">Withheld: {v.reason}.</p>}
      </section>

      <section aria-label="Annual figures">
        <h3 className="mb-1 text-[13px] font-semibold text-ink">Annual figures <span className="font-normal text-ink-faint">· USD, as filed (10-K / 10-K/A)</span></h3>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse text-[12px]">
            <thead><tr className="text-ink-muted">
              <th scope="col" className="sticky left-0 bg-surface px-2 py-1 text-left font-medium">Fiscal year ending</th>
              {years.map((y) => <th key={y.periodEnd} scope="col" className="px-2 py-1 text-right font-medium tabular">{y.periodEnd}</th>)}
            </tr></thead>
            <tbody>
              {ROWS.filter((r) => years.some((y) => y.values[r.key])).map((r) => (
                <tr key={r.key} className="border-t border-border">
                  <th scope="row" className="sticky left-0 bg-surface px-2 py-1 text-left font-medium text-ink-muted">{r.label}</th>
                  {years.map((y) => {
                    const cell = y.values[r.key];
                    return <td key={y.periodEnd} title={cell ? filed(cell) : "not reported for this period"}
                      className="px-2 py-1 text-right tabular text-ink">
                      {cell ? (r.eps ? `$${cell.value.toFixed(2)}` : money(cell.value)) : "—"}
                      {cell?.revised && <sup className="text-warn" aria-label="revised">†</sup>}
                    </td>;
                  })}
                </tr>
              ))}
              {derived.map((d) => (
                <tr key={d.label} className="border-t border-border">
                  <th scope="row" title={d.title} className="sticky left-0 bg-surface px-2 py-1 text-left font-medium text-ink-muted">{d.label}</th>
                  {years.map((y) => <td key={y.periodEnd} className="px-2 py-1 text-right tabular text-ink-muted">{d.get(y)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-1 text-[11px] text-ink-faint">
          Hover a figure for its form, filing date, accession and XBRL tag. † revised by a later filing or amendment.
          {a.overview.missing.length > 0 && ` Not shown: ${a.overview.missing.map((m) => `${m.label} (${m.reason})`).join("; ")}.`}
        </p>
      </section>

      <footer className="space-y-1 border-t border-border pt-2 text-[11px] text-ink-faint">
        <p>
          Source: <a href={a.source.url} target="_blank" rel="noopener noreferrer" className="font-medium text-ink-muted underline">SEC EDGAR</a>
          {a.source.filingUrl && <> · <a href={a.source.filingUrl} target="_blank" rel="noopener noreferrer" className="underline">latest filing</a></>}
          {a.overview.latestFiling && ` (${a.overview.latestFiling.form}, ${a.overview.latestFiling.filed})`}
          {` · read ${a.source.fetchedAt.slice(0, 16).replace("T", " ")} UTC`}
          {a.source.note && <span className="text-warn"> · {a.source.note}</span>}
        </p>
        <p>Figures as the company reported them; not audited or adjusted here. Not advice, and not a Shariah screening — those use your own adopted equity facts.</p>
      </footer>
    </div>
  );
}
