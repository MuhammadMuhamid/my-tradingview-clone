"use client";
/**
 * The Technicals view (R23 C1): the public 26-input Technical Ratings method
 * for one instrument and timeframe — three groups with counts, every input's
 * value and vote — and the standard pivot table from the previous completed
 * period. Self-contained (instrument + initial timeframe in, everything else
 * loaded here), so the chart's side panel and a later instrument-analysis
 * workspace render the same component over the same calculations.
 *
 * Read-only. Ratings describe technical conditions; they are not a
 * probability, a recommendation to transact or Shariah clearance, and nothing
 * here places, stages or arms anything.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Resolution } from "@/lib/resolution";
import { parseResolution } from "@/lib/resolution";
import { useEdgeFade } from "@/lib/useEdgeFade";
import type { Candle } from "@/lib/types";
import { useTechnicals, TECHNICALS_BARS } from "@/lib/useTechnicals";
import {
  METHOD, MIN_BARS, lastCompletedIndex, technicalRatings,
  type GroupResult, type RatingCategory, type SummaryResult, type TechnicalRatings, type Vote,
} from "@/lib/technicals/ratings";
import {
  PIVOT_PERIOD_LABEL, PIVOT_ROWS, autoPivotPeriod, previousCompletedPeriod, standardPivotTable,
} from "@/lib/technicals/pivots";
import { quotedDecimals } from "@/lib/native/shared";
import { displaySymbol, isSessionMarketId, marketCalendarFor, volumeIsTickCount } from "@/lib/instrument";
import { marketDay } from "@/lib/resolution";
import { usePriceTick } from "@/lib/instrumentTick";
import { autoAxisDigits } from "@/lib/priceTick";
import { EQUITY_ADJUSTMENT_LABEL, type EquityAdjustment } from "@/lib/equityAdjustment";
import { RatingGauge } from "@/components/technicals/RatingGauge";

export const TECHNICALS_TIMEFRAMES: readonly { id: Resolution; label: string }[] = [
  { id: "1m", label: "1m" }, { id: "5m", label: "5m" }, { id: "15m", label: "15m" },
  { id: "30m", label: "30m" }, { id: "1h", label: "1h" }, { id: "2h", label: "2h" },
  { id: "4h", label: "4h" }, { id: "1d", label: "1D" }, { id: "1W", label: "1W" }, { id: "1M", label: "1M" },
];

/** The chart's timeframe when the view offers it, otherwise daily. */
export function initialTechnicalsTimeframe(chart: Resolution | string | null | undefined): Resolution {
  return TECHNICALS_TIMEFRAMES.find((t) => t.id === chart)?.id ?? "1d";
}

const CATEGORY_CLASS: Record<RatingCategory, string> = {
  "Strong Sell": "text-down font-semibold", Sell: "text-down",
  Neutral: "text-ink-muted", Buy: "text-buy", "Strong Buy": "text-buy font-semibold",
};

const VOTE_LABEL: Record<string, string> = { "1": "Buy", "-1": "Sell", "0": "Neutral" };
const VOTE_CLASS: Record<string, string> = { "1": "text-buy", "-1": "text-down", "0": "text-ink-muted" };

function formatUtc(ms: number | null): string {
  if (ms === null) return "—";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** Pure: everything the view shows, from loaded bars. Exported for tests. */
export function technicalsModel(
  bars: readonly Candle[], pivotBars: readonly Candle[], interval: Resolution, nowMs: number, preview: boolean,
) {
  const completed = lastCompletedIndex(bars, nowMs);
  const formingExists = bars.length > 0 && completed < bars.length - 1;
  const index = preview && formingExists ? bars.length - 1 : completed;
  const ratings = technicalRatings(bars, { index, confirmed: index === completed });
  const ms = parseResolution(interval)?.ms ?? 86_400_000;
  const period = autoPivotPeriod(ms);
  const source = previousCompletedPeriod(pivotBars, nowMs);
  const pivots = source ? standardPivotTable(source.prev, source.currentOpen) : null;
  return {
    ratings, formingExists, period, pivots,
    pivotSource: source,
    decimals: quotedDecimals(bars),
  };
}

export function TechnicalsView({ symbol, defaultTimeframe, nowMs, variant = "panel", adjustment }: {
  symbol: string;
  /** The chart pane's price series for a stock/ETF (R25 review T-1); omitted → split-adjusted. */
  adjustment?: EquityAdjustment;
  defaultTimeframe?: Resolution | string | null;
  /**
   * "panel": the chart's 360px side panel. "wide": the full chart area or the
   * analysis page — the same content, laid out in columns (R24 B).
   */
  variant?: "panel" | "wide";
  /** Clock override for tests. */
  nowMs?: number;
}): ReactNode {
  const [timeframe, setTimeframe] = useState<Resolution>(initialTechnicalsTimeframe(defaultTimeframe));
  const [preview, setPreview] = useState(false);
  const ms = parseResolution(timeframe)?.ms ?? 86_400_000;
  const period = autoPivotPeriod(ms);
  const data = useTechnicals(symbol, timeframe, period, true, adjustment);
  const tick = usePriceTick(symbol);
  const model = useMemo(() => {
    if (data.status !== "ready") return null;
    const m = technicalsModel(data.bars, data.pivotBars, timeframe, nowMs ?? Date.now(), preview);
    // R25 review T-4: prices at the instrument's published tick (US equities: cents), not digits inferred from prints.
    const last = data.bars.length ? data.bars[data.bars.length - 1]!.close : null;
    return { ...m, decimals: tick !== null || isSessionMarketId(symbol) ? autoAxisDigits(tick, last, symbol) : m.decimals };
  }, [data, timeframe, preview, nowMs, tick, symbol]);
  const tickVolume = volumeIsTickCount(symbol);

  const wide = variant === "wide";
  if (wide) {
    return (
      <TechnicalsWorkspace symbol={symbol} timeframe={timeframe} onTimeframe={setTimeframe} data={data} model={model}
        adjustment={data.adjustment}
        preview={preview} onPreview={setPreview} tickVolume={tickVolume} />
    );
  }

  return (
    <div className={wide ? "flex flex-col" : "flex min-h-0 flex-1 flex-col"} data-testid="technicals-view" data-variant={variant}>
      <div role="group" aria-label="Technicals timeframe"
        className={wide ? "flex flex-wrap items-center gap-1 border-b border-border pb-1.5" : "flex flex-wrap gap-1 border-b border-border px-2.5 py-2"}>
        {wide && <span className="mr-1 text-[11px] text-ink-faint">Timeframe</span>}
        {TECHNICALS_TIMEFRAMES.map((t) => (
          <button key={t.id} type="button" aria-pressed={t.id === timeframe}
            onClick={() => setTimeframe(t.id)}
            className={`tvc-control min-h-[24px] px-1.5 tabular-nums ${wide ? "text-[12px]" : "text-[11px]"} ${
              t.id === timeframe ? "font-medium text-ink" : "text-ink-muted"}`}>
            {t.label}
          </button>
        ))}
      </div>

      <div className={wide ? "pt-2 text-[12px]" : "min-h-0 flex-1 overflow-auto px-2.5 py-2 text-[11px]"}>
        {data.status === "loading" && <p role="status" className="text-ink-faint">Loading {displaySymbol(symbol)} {timeframe} bars…</p>}
        {data.status === "error" && (
          <p role="alert" className="text-down" title={data.errorDetail ?? undefined}>
            Technicals unavailable: {data.error}
          </p>
        )}
        {model && (
          <>
            <AsOf ratings={model.ratings} timeframe={timeframe} preview={preview}
              formingExists={model.formingExists} onPreview={setPreview} source={displaySymbol(symbol)} />
            {model.ratings.bars < MIN_BARS && (
              <p className="mt-1 text-ink-faint">
                Only {model.ratings.bars} {timeframe} bars exist for this instrument; the method needs at least {MIN_BARS}.
              </p>
            )}
            <div className={`mt-2 grid grid-cols-3 ${wide ? "max-w-[960px] gap-3" : "gap-1.5"}`} data-testid="technicals-groups">
              <GroupCard title="Oscillators" group={model.ratings.osc} wide={wide} />
              <SummaryCard summary={model.ratings.summary} wide={wide} />
              <GroupCard title="Moving averages" group={model.ratings.ma} wide={wide} />
            </div>
            <div className={wide ? "mt-1 grid grid-cols-[repeat(auto-fit,minmax(300px,1fr))] gap-x-6" : ""}>
              <ConstituentTable title="Oscillators" ratings={model.ratings} group="osc" decimals={2}
                priceDecimals={model.decimals} />
              <div>
                <ConstituentTable title="Moving averages" ratings={model.ratings} group="ma" decimals={model.decimals}
                  priceDecimals={model.decimals} />
                {tickVolume && (
                  <p className="mt-1 text-ink-faint">VWMA here weights by tick volume (quote updates), not traded volume.</p>
                )}
              </div>
              <div>
                <PivotTable model={model} decimals={model.decimals} />
                <MethodNotes open={wide} />
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function AsOf({ ratings, timeframe, preview, formingExists, onPreview, source }: {
  ratings: TechnicalRatings; timeframe: Resolution; preview: boolean; formingExists: boolean;
  onPreview: (v: boolean) => void; source: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-ink-muted" data-testid="technicals-asof">
      <span>
        {ratings.confirmed ? "Closed" : "Forming (preview)"} {timeframe} bar opened {formatUtc(ratings.asOf)} · {ratings.bars} bars
        <span className="text-ink-faint"> · source: this listing&apos;s own bars ({source})</span>
      </span>
      {formingExists && (
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={preview} onChange={(e) => onPreview(e.target.checked)} />
          Forming bar
        </label>
      )}
    </div>
  );
}

function Meter({ score, category }: { score: number | null; category: RatingCategory | null }) {
  if (score === null) return <div className="mt-1 h-1 rounded bg-surface-3" aria-hidden />;
  const left = `${((score + 1) / 2) * 100}%`;
  const tone = category === null || category === "Neutral" ? "bg-ink-muted"
    : category.endsWith("Buy") ? "bg-up" : "bg-down";
  return (
    <div className="relative mt-1 h-1 rounded bg-surface-3" aria-hidden>
      <span className="absolute left-1/2 top-0 h-1 w-px bg-border-strong" />
      <span className={`absolute -top-0.5 h-2 w-1 -translate-x-1/2 rounded-sm ${tone}`} style={{ left }} />
    </div>
  );
}

function Counts({ sell, neutral, buy, missing }: { sell: number; neutral: number; buy: number; missing: number }) {
  return (
    <dl className="mt-1 grid grid-cols-3 text-center text-[10px] tabular-nums">
      <div className="min-w-0"><dt className="truncate text-[9px] text-ink-faint">Sell</dt><dd className="text-ink">{sell}</dd></div>
      <div className="min-w-0"><dt className="truncate text-[9px] text-ink-faint" title="Neutral">Neutral</dt><dd className="text-ink">{neutral}</dd></div>
      <div className="min-w-0"><dt className="truncate text-[9px] text-ink-faint">Buy</dt><dd className="text-ink">{buy}</dd></div>
      {missing > 0 && <div className="col-span-3 text-ink-faint">{missing} without a value yet</div>}
    </dl>
  );
}

function GroupCard({ title, group, wide = false }: { title: string; group: GroupResult; wide?: boolean }) {
  return (
    <section className={`rounded border border-border bg-surface-2 ${wide ? "px-3 py-2" : "p-1.5"}`} aria-label={`${title} rating`}>
      <h3 className={`truncate text-ink-faint ${wide ? "text-[11px]" : "text-[10px]"}`}>{title}</h3>
      <p className={`truncate ${wide ? "text-[15px]" : "text-[12px]"} ${group.category ? CATEGORY_CLASS[group.category] : "text-ink-faint"}`}>
        {group.category ?? "Incomplete"}
      </p>
      <Meter score={group.score} category={group.category} />
      <Counts {...group} />
    </section>
  );
}

function SummaryCard({ summary, wide = false }: { summary: SummaryResult; wide?: boolean }) {
  return (
    <section className={`rounded border border-border-strong bg-surface-2 ${wide ? "px-3 py-2" : "p-1.5"}`} aria-label="Summary rating">
      <h3 className={`text-ink-faint ${wide ? "text-[11px]" : "text-[10px]"}`}>Summary</h3>
      <p className={`truncate ${wide ? "text-[17px] font-semibold" : "text-[13px]"} ${summary.category ? CATEGORY_CLASS[summary.category] : "text-ink-faint"}`}
        data-testid="technicals-summary">
        {summary.category ?? "Withheld"}
      </p>
      <Meter score={summary.score} category={summary.category} />
      <Counts {...summary} />
    </section>
  );
}

function voteKey(v: Vote | null): string { return v === null ? "null" : String(v); }

/** Oscillators measured in PRICE units, shown at the instrument's precision. */
const PRICE_UNIT_INPUTS = new Set(["ao", "mom", "macd", "bbp"]);

function ConstituentTable({ title, ratings, group, decimals, priceDecimals }: {
  title: string; ratings: TechnicalRatings; group: "ma" | "osc"; decimals: number; priceDecimals: number;
}) {
  const rows = ratings.constituents.filter((c) => c.group === group);
  return (
    <div className="mt-3 overflow-x-auto">
    <table className="w-full min-w-[280px] border-collapse text-[11px]">
      <caption className="pb-1 text-left text-[10px] font-semibold uppercase tracking-wide text-ink-faint">{title}</caption>
      <thead>
        <tr className="text-[10px] text-ink-faint">
          <th scope="col" className="text-left font-normal">Name</th>
          <th scope="col" className="text-right font-normal">Value</th>
          <th scope="col" className="w-14 text-right font-normal">Action</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((c) => (
          <tr key={c.id} className="border-t border-border">
            <th scope="row" className="py-0.5 pr-1 text-left font-normal text-ink" title={c.rule}>{c.name}</th>
            <td className="py-0.5 text-right tabular-nums text-ink-muted">
              {c.value === null ? "—"
                : c.value.toFixed(PRICE_UNIT_INPUTS.has(c.id) ? Math.max(priceDecimals, 2) : decimals)}
            </td>
            <td className={`py-0.5 text-right ${c.vote === null ? "text-ink-faint" : VOTE_CLASS[voteKey(c.vote)]}`}
              title={c.vote === null ? "Not enough bars or valid input yet — not counted as neutral" : undefined}>
              {c.vote === null ? "—" : VOTE_LABEL[voteKey(c.vote)]}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}

function PivotTable({ model, decimals }: { model: ReturnType<typeof technicalsModel>; decimals: number }) {
  const { pivots, pivotSource, period } = model;
  return (
    <section className="mt-3" aria-label="Pivot points">
      <h3 className="text-[10px] font-semibold uppercase tracking-wide text-ink-faint">Pivots</h3>
      {!pivots || !pivotSource ? (
        <p className="text-ink-faint">No completed {PIVOT_PERIOD_LABEL[period].toLowerCase()} period is available yet.</p>
      ) : (
        <>
          <p className="text-[10px] text-ink-faint" data-testid="pivot-basis">
            {PIVOT_PERIOD_LABEL[period]} pivots from the last completed {PIVOT_PERIOD_LABEL[period].toLowerCase()} bar
            ({formatUtc(pivotSource.prev.openTime)} to {formatUtc(pivotSource.prev.closeTime + 1)}: its high, low and
            close){pivotSource.currentOpen !== null ? "; Woodie uses the current period's open" : ""}{
            partialNote(pivotSource.prev)}. Not part of the rating.
          </p>
          <div className="overflow-x-auto">
            <table className="mt-1 w-full min-w-[300px] border-collapse text-[10px] tabular-nums">
              <thead>
                <tr className="text-ink-faint">
                  <th scope="col" className="text-left font-normal">Pivot</th>
                  {pivots.map((c) => (
                    <th key={c.method} scope="col" className="text-right font-normal" title={c.unavailable}>
                      {c.method === "DeMark" ? "DM" : c.method === "Fibonacci" ? "Fib" : c.method}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {PIVOT_ROWS.map((row) => (
                  <tr key={row} className="border-t border-border">
                    <th scope="row" className="py-0.5 text-left font-normal text-ink">{row}</th>
                    {pivots.map((c) => {
                      const v = c.levels[row];
                      return (
                        <td key={c.method} className="py-0.5 text-right text-ink-muted">
                          {v === undefined ? "—" : v.toFixed(decimals)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

/** A calendar bar built from fewer trading days than its period has says so. */
function partialNote(bar: { sourceBarCount?: number; expectedSourceBarCount?: number }): string {
  const have = bar.sourceBarCount, want = bar.expectedSourceBarCount;
  return have !== undefined && want !== undefined && have < want
    ? `; that bar was built from ${have} of ${want} trading days` : "";
}

/**
 * The method, split the way the contract asks: what the PUBLISHED rules fix,
 * and where this implementation had to choose because they do not.
 */
function MethodNotes({ open = false }: { open?: boolean }) {
  return (
    <details className="mt-3 text-[11px] text-ink-muted" open={open} data-testid="technicals-method">
      <summary className="cursor-pointer text-ink-faint">Method {METHOD.label} v{METHOD.version}</summary>
      <h4 className="mt-1 font-medium text-ink">Published method</h4>
      <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
        <li>15 moving-average and 11 oscillator inputs each vote buy (+1), neutral (0) or sell (−1). Each group is the mean of its votes; the summary is the mean of the two groups.</li>
        <li>Strong sell below −0.5, sell to −0.1, neutral −0.1 to +0.1, buy to +0.5, strong buy above.</li>
        <li>Per-input conditions from the <a className="underline" href={METHOD.primarySource} target="_blank" rel="noreferrer">Technical Ratings</a> article (checked {METHOD.checked}); ADX follows that primary article where the Screener help differs.</li>
      </ul>
      <h4 className="mt-1.5 font-medium text-ink">Trading Scene interpretation (documented, not certified)</h4>
      <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
        <li>{METHOD.trendRule} — for Stochastic RSI and Bull Bear Power; the public rules do not define the trend.</li>
        <li>{METHOD.aoRule}. {METHOD.cciSource}. Ichimoku compares the cloud drawn at the evaluated bar (no future values).</li>
        <li>An input without enough bars has no vote; its group and the summary are then withheld, not reweighted.</li>
        <li>Computed from up to {TECHNICALS_BARS} bars of this listing; long averages are seeded from the first bars loaded. Exact parity with any other platform is not claimed.</li>
      </ul>
      <p className="mt-1.5 text-ink-faint">{METHOD.disclaimer} Informational only — not an alert or execution signal.</p>
    </details>
  );
}

// ── R25 §3D: the wide Technicals workspace ──────────────────────────────────
//
// R26 visual parity — the reference's Technicals page, top to bottom: the
// timeframe words (the active one on a filled chip); three gauges (Summary
// larger, centred) each over its Sell · Neutral · Buy counts; "Oscillators ›"
// and "Moving Averages ›" tables (Name with its parameters · Value · Action)
// side by side when the workspace is wide enough (stacked otherwise —
// container-driven, so the right panel being open counts); "Pivots ›"; and a
// closing "Disclaimer" section that carries what bar the ratings describe, the
// pivot basis, the qualification and the full method. Same model, same
// numbers as the chart's side panel.

const TF_TITLE: Record<string, string> = {
  "1m": "1 minute", "5m": "5 minutes", "15m": "15 minutes", "30m": "30 minutes", "1h": "1 hour", "2h": "2 hours",
  "4h": "4 hours", "1d": "1 day", "1W": "1 week", "1M": "1 month",
};

/** The chip's own label ("1D", not "1d"), everywhere the timeframe is named. */
function tfLabel(t: Resolution): string {
  return TECHNICALS_TIMEFRAMES.find((x) => x.id === t)?.label ?? t;
}

/**
 * R25 review T-6: a session market's pivot period named by its session ("Fri 18 Dec session",
 * "week of 14 Dec", "Nov 2026"), not by UTC bar boundaries; crypto keeps the UTC range.
 */
function pivotPeriodName(symbol: string, prev: { openTime: number; closeTime: number }, period: Resolution): string {
  if (!isSessionMarketId(symbol)) return `${formatUtc(prev.openTime)} to ${formatUtc(prev.closeTime + 1)}`;
  const day = new Date(marketDay(prev.openTime, marketCalendarFor(symbol)) * 86_400_000);
  const dd = day.getUTCDate(), mon = day.toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
  if (period === "1d") return `${day.toLocaleString("en-GB", { weekday: "short", timeZone: "UTC" })} ${dd} ${mon} session`;
  if (period === "1W") return `week of ${dd} ${mon}`;
  if (period === "12M") return String(day.getUTCFullYear());
  return day.toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}

function formatNumber(v: number, decimals: number): string {
  const s = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return v < 0 ? `−${s}` : s;
}

/**
 * The workspace's own width (not the viewport's): the chart's right panel or a
 * phone both narrow it. No container-query plugin in this build, so measured.
 */
export function useBoxWidth(): [React.RefObject<HTMLDivElement>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1200);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setWidth(el.getBoundingClientRect().width || 1200);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

function TechnicalsWorkspace({ symbol, timeframe, onTimeframe, data, model, preview, onPreview, tickVolume, adjustment }: {
  adjustment: EquityAdjustment | undefined;
  symbol: string;
  timeframe: Resolution;
  onTimeframe: (t: Resolution) => void;
  data: ReturnType<typeof useTechnicals>;
  model: (ReturnType<typeof technicalsModel>) | null;
  preview: boolean;
  onPreview: (v: boolean) => void;
  tickVolume: boolean;
}): ReactNode {
  const [box, width] = useBoxWidth();
  const row = width >= 620;
  const twoTables = width >= 900;
  const compact = width < 560;
  // The reference writes the timeframes out ("1 minute … 1 month"); a phone keeps the short chips so they fit.
  const words = width >= 940;
  return (
    <div ref={box} className="flex flex-col" data-testid="technicals-view" data-variant="wide" data-layout={row ? "row" : "stack"}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <div role="group" aria-label="Technicals timeframe" className="flex max-w-full flex-wrap items-center gap-x-2.5 gap-y-1"
          data-technicals-timeframes="">
          {TECHNICALS_TIMEFRAMES.map((t) => (
            <button key={t.id} type="button" aria-pressed={t.id === timeframe} title={words ? undefined : TF_TITLE[t.id]}
              onClick={() => onTimeframe(t.id)} className={`ts-analysis-range ${words ? "" : "tabular-nums"}`}>
              {words ? TF_TITLE[t.id] : t.label}
            </button>
          ))}
        </div>
        {model?.formingExists && (
          <label className="flex cursor-pointer items-center gap-2 text-[14px] text-ink-faint hover:text-ink-muted"
            title="Rate the bar still forming instead of the last closed one (a preview — it changes until the bar closes)">
            <input type="checkbox" checked={preview} onChange={(e) => onPreview(e.target.checked)} />
            Forming bar
          </label>
        )}
      </div>

      {data.status === "loading" && (
        <div role="status" className="flex h-[320px] items-center justify-center text-[16px] text-ink-faint">
          Loading {displaySymbol(symbol)} {TF_TITLE[timeframe] ?? timeframe} bars…
        </div>
      )}
      {data.status === "error" && (
        <div role="alert" className="mt-8 flex flex-wrap items-center gap-3 text-[16px]" title={data.errorDetail ?? undefined}>
          <span className="text-down">Technicals unavailable: {data.error}</span>
          <button type="button" onClick={data.retry} className="ts-analysis-pill">Try again</button>
        </div>
      )}

      {model && model.ratings.bars === 0 && (
        <div role="status" data-technicals-empty="" className="flex h-[240px] flex-col items-center justify-center gap-2 text-center text-[16px] text-ink-muted">
          <p>No {TF_TITLE[timeframe] ?? tfLabel(timeframe)} bars are available for this listing from its price provider right now.</p>
          <p className="text-[14px] text-ink-faint">Try a longer timeframe, or come back when the market has traded.</p>
        </div>
      )}

      {model && model.ratings.bars > 0 && (
        <>
          <div data-testid="technicals-groups"
            className={`mt-[30px] grid items-end justify-items-center ${row ? "grid-cols-3 gap-x-4" : "grid-cols-2 gap-x-3 gap-y-8"}`}>
            <div className={`flex w-full justify-center ${row ? "order-1" : "order-2"}`}>
              <RatingGauge title="Oscillators" score={model.ratings.osc.score} category={model.ratings.osc.category}
                counts={model.ratings.osc} withheldLabel="Incomplete" />
            </div>
            <div className={`flex w-full justify-center ${row ? "order-2" : "order-1 col-span-2"}`}>
              <RatingGauge title="Summary" size="main" score={model.ratings.summary.score} category={model.ratings.summary.category}
                counts={model.ratings.summary} testId="technicals-summary" />
            </div>
            <div className="order-3 flex w-full justify-center">
              <RatingGauge title="Moving Averages" score={model.ratings.ma.score} category={model.ratings.ma.category}
                counts={model.ratings.ma} withheldLabel="Incomplete" />
            </div>
          </div>
          {model.ratings.bars < MIN_BARS && (
            <p className="mt-6 text-center text-[16px] text-ink-faint">
              {model.ratings.bars} {tfLabel(timeframe)} bars are available from this listing&apos;s price provider; the method needs at least {MIN_BARS}, so
              inputs without enough bars have no value and the summary is withheld.
            </p>
          )}

          <div className={`mt-12 grid gap-x-16 gap-y-14 ${twoTables ? "grid-cols-2" : "grid-cols-1"}`}>
            <WideConstituentTable title="Oscillators" ratings={model.ratings} group="osc" decimals={2}
              priceDecimals={model.decimals} compact={compact} />
            <WideConstituentTable title="Moving Averages" ratings={model.ratings} group="ma" decimals={model.decimals}
              priceDecimals={model.decimals} compact={compact} />
          </div>

          <WidePivots model={model} decimals={model.decimals} />

          <Disclaimer>
            <p data-testid="technicals-asof">
              {model.ratings.confirmed ? "Closed" : "Forming (preview)"} {tfLabel(timeframe)} bar{" "}
              {isSessionMarketId(symbol) && (timeframe === "1d" || timeframe === "1W" || timeframe === "1M") && model.ratings.asOf !== null
                ? `(${pivotPeriodName(symbol, { openTime: model.ratings.asOf, closeTime: model.ratings.asOf }, timeframe)})`
                : `opened ${formatUtc(model.ratings.asOf)}`} · {model.ratings.bars} bars · {displaySymbol(symbol)}
              {adjustment && <span data-price-basis=""> · {EQUITY_ADJUSTMENT_LABEL[adjustment]} prices</span>}
              {" "}— the ratings and tables above describe this bar.
            </p>
            <p data-technicals-qualification="">
              26 public inputs vote buy, neutral or sell; each group is the mean of its votes and the summary is the mean
              of the two groups. Technical conditions only — not a forecast, advice or Shariah clearance.
            </p>
            {model.pivots && model.pivotSource && (
              <p data-testid="pivot-basis">
                {PIVOT_PERIOD_LABEL[model.period]} pivots from the last completed {PIVOT_PERIOD_LABEL[model.period].toLowerCase()} bar
                ({pivotPeriodName(symbol, model.pivotSource.prev, model.period)}){
                model.pivotSource.currentOpen !== null ? "; Woodie uses the current period's open" : ""}{partialNote(model.pivotSource.prev)}. Not part of the rating.
              </p>
            )}
            {tickVolume && <p>VWMA here weights by tick volume (quote updates), not traded volume.</p>}
            <MethodDisclosure />
          </Disclaimer>
        </>
      )}
    </div>
  );
}

const METHOD_ID = "technicals-method";

/** "Oscillators ›": the reference's section heading; the chevron opens how the section is calculated. */
function SectionHeading({ children }: { children: ReactNode }): ReactNode {
  const open = (e: React.MouseEvent) => {
    const el = document.getElementById(METHOD_ID) as HTMLDetailsElement | null;
    if (!el) return;
    e.preventDefault();
    el.open = true;
    el.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  return (
    <h3 className="border-b border-border pb-[13px] text-[18px] font-semibold leading-6 text-ink-muted" data-technicals-heading="">
      <a href={`#${METHOD_ID}`} onClick={open} title="How this is calculated"
        className="inline-flex items-center gap-1 rounded hover:text-ink focus-visible:outline focus-visible:outline-2">
        {children}<span aria-hidden="true" className="text-[20px] leading-none">›</span>
      </a>
    </h3>
  );
}

function WideConstituentTable({ title, ratings, group, decimals, priceDecimals, compact = false }: {
  title: string; ratings: TechnicalRatings; group: "ma" | "osc"; decimals: number; priceDecimals: number;
  /** Phone width: a narrower Action column so it never scrolls away. */
  compact?: boolean;
}): ReactNode {
  const rows = ratings.constituents.filter((c) => c.group === group);
  return (
    <section aria-label={title} className="min-w-0">
      <SectionHeading>{title}</SectionHeading>
      <div className="overflow-x-auto">
      <table className="w-full min-w-[300px] border-collapse text-[16px]">
        <caption className="sr-only">{title}</caption>
        <thead>
          <tr className="text-ink-faint">
            <th scope="col" className="h-[53px] text-left font-normal">Name</th>
            <th scope="col" className="h-[53px] pl-3 text-right font-normal">Value</th>
            <th scope="col" className={`h-[53px] text-left font-normal ${compact ? "w-[84px] pl-4" : "w-[140px] pl-[80px] sm:w-[160px] sm:pl-[100px]"}`}>Action</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => {
            const d = PRICE_UNIT_INPUTS.has(c.id) ? Math.max(priceDecimals, 2) : decimals;
            return (
              <tr key={c.id} className="border-t border-border">
                <th scope="row" className="h-10 py-2 pr-2 text-left font-normal leading-tight text-ink-muted" title={c.rule}>{c.name}</th>
                <td className="h-10 whitespace-nowrap pl-3 text-right tabular-nums text-ink-muted">
                  {c.value === null ? "—" : formatNumber(c.value, d)}
                </td>
                <td className={`h-10 whitespace-nowrap text-left ${compact ? "pl-4" : "pl-[80px] sm:pl-[100px]"} ${c.vote === null ? "text-ink-faint" : VOTE_CLASS[voteKey(c.vote)]}`}
                  title={c.vote === null ? "Not enough bars or valid input yet — not counted as neutral" : undefined}>
                  {c.vote === null ? "—" : VOTE_LABEL[voteKey(c.vote)]}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
    </section>
  );
}

function WidePivots({ model, decimals }: { model: ReturnType<typeof technicalsModel>; decimals: number }): ReactNode {
  const [fadeRef, fade, onFadeScroll] = useEdgeFade<HTMLDivElement>();
  const { pivots, pivotSource, period } = model;
  return (
    <section aria-label="Pivot points" className="mt-[60px] min-w-0">
      <SectionHeading>Pivots</SectionHeading>
      {!pivots || !pivotSource ? (
        <p className="mt-4 text-[16px] text-ink-faint">No completed {PIVOT_PERIOD_LABEL[period].toLowerCase()} period is available yet.</p>
      ) : (
        /* Review T-5: on a phone the methods scroll sideways under a sticky Pivot column, with a fade at the edge. */
        <div className="overflow-x-auto" data-pivots-scroll="" ref={fadeRef} style={fade} onScroll={onFadeScroll}
          data-faded={fade ? "" : undefined}>
          <table className="w-full min-w-[560px] border-collapse text-[16px] tabular-nums">
            <caption className="sr-only">Pivot points</caption>
            <thead>
              <tr className="text-ink-faint">
                <th scope="col" className="sticky left-0 h-[53px] bg-surface pr-3 text-left font-normal">Pivot</th>
                {pivots.map((c) => (
                  <th key={c.method} scope="col" className="h-[53px] pl-3 text-right font-normal" title={c.unavailable ?? (c.method === "DeMark" ? "DeMark" : undefined)}>
                    {c.method === "DeMark" ? "DM" : c.method}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {PIVOT_ROWS.map((row) => (
                <tr key={row} className="border-t border-border">
                  <th scope="row" className="sticky left-0 h-10 bg-surface pr-3 text-left font-normal text-ink-muted">{row}</th>
                  {pivots.map((c) => {
                    const v = c.levels[row];
                    return (
                      <td key={c.method} className="h-10 pl-3 text-right text-ink-muted">
                        {v === undefined ? <span className="text-ink-faint">—</span> : formatNumber(v, decimals)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** The reference closes the page with a "Disclaimer" section: our qualifications, basis and method live there. */
function Disclaimer({ children }: { children: ReactNode }): ReactNode {
  return (
    <section aria-labelledby="technicals-disclaimer" className="mt-[72px] space-y-2 text-[16px] leading-6 text-ink-muted" data-technicals-disclaimer="">
      <h2 id="technicals-disclaimer" className="text-[20px] font-semibold leading-7 text-ink-muted">Disclaimer</h2>
      <p>This is not investment advice and doesn&apos;t take into account your personal circumstances. It isn&apos;t a recommendation to buy,
        sell, or hold any asset, and it is not a Shariah decision. Always do your own research.</p>
      {children}
    </section>
  );
}

/** The full method, collapsed: what the published rules fix, and where this implementation chose. */
function MethodDisclosure(): ReactNode {
  return (
    <details id={METHOD_ID} className="group scroll-mt-6 pt-1 text-[16px] text-ink-muted" data-testid="technicals-method">
      <summary className="flex w-max cursor-pointer list-none items-center gap-1.5 rounded-md py-1 text-ink-faint hover:text-ink">
        <span aria-hidden="true" className="inline-block transition-transform group-open:rotate-90">›</span>
        How ratings are calculated
      </summary>
      <div className="mt-3 max-w-[1100px] space-y-4 text-left text-[15px] leading-[22px]">
        <div>
          <h4 className="font-medium text-ink-muted">Published method</h4>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-ink-faint">
            <li>15 moving-average inputs (SMA and EMA 10/20/30/50/100/200, Ichimoku base line, VWMA 20, Hull MA 9) and 11
              oscillators each vote buy (+1), neutral (0) or sell (−1).</li>
            <li>Each group is the mean of its votes; the summary is the mean of the two groups — so each group carries half the
              summary, whatever its size.</li>
            <li>Strong sell below −0.5, sell to −0.1, neutral −0.1 to +0.1, buy to +0.5, strong buy above. The gauges&apos; arcs are
              drawn at exactly these boundaries.</li>
            <li>Per-input conditions from the <a className="underline" href={METHOD.primarySource} target="_blank" rel="noreferrer">Technical
              Ratings</a> article (checked {METHOD.checked}); ADX follows that article where the Screener help differs.</li>
          </ul>
        </div>
        <div>
          <h4 className="font-medium text-ink-muted">Trading Scene interpretation (documented, not certified)</h4>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-ink-faint">
            <li>{METHOD.trendRule} — for Stochastic RSI and Bull Bear Power; the public rules do not define the trend.</li>
            <li>{METHOD.aoRule}. {METHOD.cciSource}. Ichimoku compares the cloud drawn at the evaluated bar (no future values).</li>
            <li>An input without enough bars has no vote; its group and the summary are then withheld, not reweighted.</li>
            <li>Computed from up to {TECHNICALS_BARS} bars of this listing; long averages are seeded from the first bars loaded.
              Exact parity with any other platform is not claimed.</li>
            <li>Prices: the same series the chart draws — for a stock or ETF its pane&apos;s adjustment (split-adjusted by default),
              so a split never reads as a crash. Crypto and FX have no adjustment.</li>
            <li>Pivots use the previous completed period: daily for timeframes up to 15m, weekly for 30m–4h, monthly for 1D and longer.
              They are not part of the rating.</li>
          </ul>
        </div>
        <p className="text-ink-faint">{METHOD.disclaimer} Informational only — not an alert or execution signal.</p>
      </div>
    </details>
  );
}
