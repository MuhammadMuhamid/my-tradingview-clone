"use client";
/**
 * Seasonality (R23 C2) for one listing: annual paths on one calendar axis and
 * the month-by-year return table with per-month statistics, from the
 * listing's own completed daily bars (`lib/analysis/seasonality`). One bounded
 * read (about ten years of daily bars, through the chart's own loader and
 * cache), only while this section is open. History, never a forecast.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useEdgeFade } from "@/lib/useEdgeFade";
import type { Candle } from "@/lib/types";
import { loadCandleWindow } from "@/lib/useCandleHistory";
import { api } from "@/lib/api";
import { CancellableRequest, LatestRequest, isAbortError } from "@/lib/requestGuard";
import { causeText, failureReason } from "@/lib/errorCopy";
import { isEquityInstrumentId, isSessionMarketId, marketCalendarFor } from "@/lib/instrument";
import {
  MONTHS, SEASONALITY_BARS, averageEligible, averagePath, seasonalReadout, seasonalSummary, seasonality, templateLabel,
  type MonthCell, type Seasonality, type YearPath,
} from "@/lib/analysis/seasonality";
import { niceTicks, useWidth } from "@/components/analysis/charts";
import { Notice } from "@/components/ui";
import { KeyFigures, ViewFooter, ViewState, type KeyFigure } from "@/components/analysis/analysisKit";

const MEMO_MS = 60_000;
/** true: proven first bar · false: bounded, more exists · "unknown": the older read failed · null: checking. */
type Inception = boolean | "unknown" | null;
const memo = new Map<string, { at: number; bars: Candle[]; inception: Inception }>();
const DAY_MS = 86_400_000;
/** Older reads per listing, each up to this many days: about 22 more years at most. */
const PAGE_DAYS = 2000, MAX_PAGES = 4;

/**
 * Review A2-3: the first window is bounded (SEASONALITY_BARS), so its first bar is NOT the listing's
 * inception. Page back until the provider returns nothing (inception proven) or the bound is reached.
 */
export async function pageToInception(symbol: string, bars: Candle[], adjustment: "split" | undefined,
  signal: AbortSignal): Promise<{ bars: Candle[]; inception: boolean }> {
  let out = bars;
  for (let i = 0; i < MAX_PAGES; i++) {
    if (out.length === 0) return { bars: out, inception: true };
    const first = out[0]!.openTime;
    const older = (await api.candlesRange(symbol, "1d", first - PAGE_DAYS * DAY_MS, first - 1, PAGE_DAYS, signal, "chart",
      adjustment ?? "raw")).filter((c) => c.openTime < first);
    if (older.length === 0) return { bars: out, inception: true };
    out = [...older, ...out];
  }
  return { bars: out, inception: false };
}
export function clearSeasonalityMemo(): void { memo.clear(); }

type Load = { status: "loading" } | { status: "ready"; bars: Candle[]; at: number; inception: Inception }
  | { status: "error"; error: string; detail: string | null };

function useDailyBars(symbol: string): [Load, () => void] {
  const [state, setState] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(new LatestRequest());
  const inFlight = useRef(new CancellableRequest());
  useEffect(() => {
    const token = seq.current.next();
    const signal = inFlight.current.start();
    const adjustment = isEquityInstrumentId(symbol) ? "split" as const : undefined;
    const key = `${symbol}|${adjustment ?? ""}`;
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < MEMO_MS) { setState({ status: "ready", bars: hit.bars, at: hit.at, inception: hit.inception }); return; }
    setState({ status: "loading" });
    void loadCandleWindow({ symbol, interval: "1d", bars: SEASONALITY_BARS, ...(adjustment ? { adjustment } : {}) }, signal)
      .then(async (bars) => {
        if (!seq.current.isCurrent(token)) return;
        // The bounded window shows at once; older years join when the inception read answers.
        setState({ status: "ready", bars, at: Date.now(), inception: null });
        let deep: { bars: Candle[]; inception: Inception };
        try { deep = await pageToInception(symbol, bars, adjustment, signal); }
        catch (cause) { if (isAbortError(cause)) return; deep = { bars, inception: "unknown" }; }
        if (!seq.current.isCurrent(token)) return;
        const at = Date.now();
        memo.set(key, { at, bars: deep.bars, inception: deep.inception });
        if (memo.size > 8) memo.delete(memo.keys().next().value!);
        setState({ status: "ready", bars: deep.bars, at, inception: deep.inception });
      })
      .catch((cause) => {
        if (isAbortError(cause) || !seq.current.isCurrent(token)) return;
        setState({ status: "error", error: failureReason(cause), detail: causeText(cause) });
      });
    return () => { inFlight.current.cancel(); };
  }, [symbol, attempt]);
  return [state, () => setAttempt((n) => n + 1)];
}

const pct = (v: number | null, digits = 1) => {
  if (v === null) return "—";
  const text = Math.abs(v).toFixed(digits);
  return Number(text) === 0 ? `${text}%` : `${v > 0 ? "+" : "−"}${text}%`;
};

function shortDate(iso: string): string {
  return `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`;
}

/** What makes a year less than a whole calendar year, in words. */
function yearNote(y: YearPath): string | null {
  const parts: string[] = [];
  if (y.flags.includes("starts_late")) parts.push(`from ${shortDate(y.basisDate)}`);
  if (y.flags.includes("current_year")) parts.push(`to ${shortDate(y.lastDate)}, in progress`);
  else if (y.flags.includes("ends_early")) parts.push(`to ${shortDate(y.lastDate)}`);
  return parts.length ? parts.join(", ") : null;
}

/**
 * Diverging cell fill: positive / negative token, strength by magnitude
 * relative to this listing's own typical month (90th percentile of |return|),
 * so a currency's ±2 % months and a coin's ±30 % months both read.
 */
function cellStyle(cell: MonthCell, cap: number): React.CSSProperties | undefined {
  if (cell.returnPct === null) return undefined;
  const a = Math.min(1, Math.abs(cell.returnPct) / cap) * (cell.status === "partial" ? 0.22 : 0.45) + 0.06;
  return { background: `rgb(var(${cell.returnPct >= 0 ? "--ts-positive-rgb" : "--ts-negative-rgb"}) / ${a.toFixed(3)})` };
}

export function SeasonalityView({ symbol, nowMs }: { symbol: string; nowMs?: number }): ReactNode {
  const [load, retry] = useDailyBars(symbol);
  const model = useMemo<Seasonality | null>(() => load.status !== "ready" ? null : seasonality({
    bars: load.bars, calendar: marketCalendarFor(symbol), nowMs: nowMs ?? Date.now(), sessionMarket: isSessionMarketId(symbol),
  }), [load, symbol, nowMs]);

  // R26 §2: the analysis views' one loading / error presentation.
  if (load.status === "loading") return <ViewState state={load} what="daily history" />;
  if (load.status === "error") {
    return <ViewState state={{ status: "error", reason: load.detail ? `${load.error} (${load.detail})` : load.error }} what="daily history" retry={retry} />;
  }
  if (!model || model.years.length === 0) {
    return <Notice tone="info">No completed daily bars are available for this listing yet, so there are no seasonals to show.</Notice>;
  }
  return <SeasonalityBody key={symbol} model={model} equity={isEquityInstrumentId(symbol)} session={isSessionMarketId(symbol)}
    inception={load.inception} />;
}

/*
 * ── R25 §3E: the seasonal chart is the primary experience ──────────────────
 *
 * One line per calendar year (cumulative % from the previous year's last
 * close, on one Jan–Dec axis), each year in its own data colour and
 * individually shown or hidden from the legend; a range of years to compare
 * (and to average); the average trajectory of the COMPLETE years in that
 * range, drawn as its own series and labelled with which years it uses; a
 * crosshair with every visible value at that date. The month-by-year table
 * and statistics are the second mode (Chart | Table). Calculations are the
 * R23 ones in lib/analysis/seasonality — nothing here recomputes a return.
 */

/** Categorical data-series colours (not chrome): distinct in dark and light. Year slot = recency. */
const YEAR_COLOURS = ["#3b82f6", "#f97316", "#10b981", "#d946ef", "#eab308", "#06b6d4", "#ef4444", "#8b5cf6", "#84cc16", "#9ca3af"];
const DEFAULT_YEARS = 6;

function colourOf(year: number, newest: number): string {
  return YEAR_COLOURS[((newest - year) % YEAR_COLOURS.length + YEAR_COLOURS.length) % YEAR_COLOURS.length]!;
}

/*
 * Review A2-5: past ten years the colours repeat, so the older cycle is dotted (2016 and 2026 are both
 * blue — 2016 dotted). Part-years keep their dash; the year in progress is solid and thicker.
 */
function dashOf(v: YearPath, newest: number): string | undefined {
  if (v.flags.includes("current_year")) return undefined;
  const older = Math.floor((newest - v.year) / YEAR_COLOURS.length) >= 1;
  const part = v.flags.length > 0;
  return older && part ? "6 2 1.5 2" : older ? "1.5 2.5" : part ? "5 3" : undefined;
}

function ViewIcon({ kind }: { kind: "chart" | "table" }): ReactNode {
  return kind === "chart" ? (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5"
      strokeLinecap="round" strokeLinejoin="round"><path d="M2 12l4-5 3 3 3-5 4 6" /></svg>
  ) : (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4">
      <rect x="2.5" y="3.5" width="13" height="11" rx="1" /><path d="M2.5 7.5h13M2.5 11h13M7 3.5v11M11.5 3.5v11" /></svg>
  );
}

function Swatch({ colour, dash, faded = false }: { colour: string; dash?: string; faded?: boolean }): ReactNode {
  return (
    <svg aria-hidden="true" width="16" height="4" className="shrink-0" style={{ opacity: faded ? 0.4 : 1 }}>
      <line x1="0" x2="16" y1="2" y2="2" stroke={colour} strokeWidth="3" strokeDasharray={dash} strokeLinecap={dash ? "butt" : "round"} />
    </svg>
  );
}

function SeasonalityBody({ model, equity, session, inception }: {
  model: Seasonality; equity: boolean; session: boolean;
  /** True: a read before the first bar came back empty. False: still more beyond the bounded read. Null: checking. */
  inception: Inception;
}): ReactNode {
  const allYears = model.years.filter((y) => y.points.length > 0);
  const first = allYears[0]!.year, last = allYears[allYears.length - 1]!.year;
  const [mode, setMode] = useState<"chart" | "table">("chart");
  const [range, setRange] = useState<[number, number]>(() => [Math.max(first, last - DEFAULT_YEARS + 1), last]);
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
  const [showAverage, setShowAverage] = useState(false);
  const [scale, setScale] = useState<"linear" | "log">("linear");
  const inRange = allYears.filter((y) => y.year >= range[0] && y.year <= range[1]);
  const visible = inRange.filter((y) => !hidden.has(y.year));
  const eligible = averageEligible(allYears, range[0], range[1]);
  const average = averagePath(eligible);
  const toggle = (year: number) => setHidden((h) => {
    const next = new Set(h);
    if (next.has(year)) next.delete(year); else next.add(year);
    return next;
  });
  const missing = model.years.reduce((n, y) => n + y.missingDays, 0);
  const excluded = model.cells.filter((c) => c.status === "excluded").length;

  return (
    <div data-seasonality-mode={mode}>
      {/*
       * Reference s110446: one toolbar — the chart | table switch on a chip ground at the left; "Average", the
       * scale menu ("Percent ⌄") on the right. Then the year range, the chart with its year tags, the months.
       */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Seasonals view" className="flex rounded-md p-[3px]" style={{ backgroundColor: "var(--ts-analysis-chip)" }}>
          {(["chart", "table"] as const).map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}
              title={m === "chart" ? "Seasonal chart" : "Monthly returns table"}
              className={`tvc-control flex h-[34px] w-[38px] items-center justify-center rounded ${
                mode === m ? "bg-state-active text-ink" : "text-ink-muted hover:text-ink"}`}>
              <ViewIcon kind={m} />
              <span className="sr-only">{m}</span>
            </button>
          ))}
        </div>
        {mode === "chart" && (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" aria-pressed={showAverage && !!average} disabled={!average} onClick={() => setShowAverage((v) => !v)}
              data-legend-average=""
              title={average ? `Mean of the complete years ${eligible.map((y) => y.year).join(", ")}` : "Needs at least two complete years in the range"}
              className={`tvc-control flex h-10 items-center gap-2 rounded-md border px-3 text-[16px] disabled:opacity-50 ${
                showAverage && average ? "border-border-strong bg-state-active text-ink" : "border-border-strong text-ink-muted hover:text-ink"}`}>
              <svg aria-hidden="true" width="20" height="12" viewBox="0 0 18 10" fill="none" stroke="currentColor" strokeWidth="1.5"
                strokeLinecap="round" strokeLinejoin="round"><path d="M1 8l4-4 3 3 4-5 5 4" strokeDasharray="3 2" /></svg>
              Average
            </button>
            <label className="relative flex h-10 items-center rounded-md border border-border-strong text-[16px] text-ink-muted hover:text-ink"
              title="Percent change from the previous year's close. Log: equal distances are equal multiples, so a +900 % year and a −90 % year read on comparable terms">
              <select aria-label="Scale" value={scale} onChange={(e) => setScale(e.target.value === "log" ? "log" : "linear")}
                data-seasonal-scale=""
                style={{ paddingLeft: 12, paddingRight: 34, width: 120, backgroundImage: "none" }} className="h-full cursor-pointer appearance-none rounded-md bg-transparent text-[16px] text-inherit outline-none focus-visible:ring-2 focus-visible:ring-accent/60">
                <option value="linear">Percent</option>
                <option value="log">Log %</option>
              </select>
              <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" className="pointer-events-none absolute right-3"
                fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3 4.5l3 3 3-3" /></svg>
            </label>
          </div>
        )}
      </div>

      {mode === "chart" ? (
        <>
          <div className="mt-4"><YearRange first={first} last={last} value={range} onChange={setRange} /></div>
          <section aria-label="Seasonal performance" className="mt-6">
            <SeasonalChart years={visible} newest={last} average={showAverage ? average : null} scale={scale}
              averageLabel={`Average ${eligible.length} yrs`} />
          </section>
          <div className="mt-6">
            <Legend years={inRange} newest={last} hidden={hidden} onToggle={toggle}
              onAll={() => setHidden(new Set())} onNone={() => setHidden(new Set(inRange.map((y) => y.year)))}
              average={average} eligible={eligible} />
          </div>
        </>
      ) : (
        <div className="mt-6"><MonthTable model={model} /></div>
      )}

      {/* Our summary of the chosen range — the reference has none; it follows the chart, as KeyFigures. */}
      <div className="mt-[72px]">
        <SummaryFigures inRange={inRange} eligible={eligible} average={average} />
      </div>

      <ViewFooter sources={[]} what="this listing">
      <p data-seasonality-source="">
        Daily closes {model.start} → {model.end}{session ? " (market dates)" : " (UTC)"} · {equity ? "split-adjusted, dividends excluded" : "this listing's own prices"} · history, not a forecast
      </p>
      <details className="group text-[14px] text-ink-muted" data-seasonality-method="">
        <summary className="flex w-max cursor-pointer list-none items-center gap-1.5 rounded-md py-1 text-ink-faint hover:text-ink">
          <span aria-hidden="true" className="inline-block transition-transform group-open:rotate-90">›</span>
          How seasonality is calculated
        </summary>
        <ul className="mt-2 max-w-[1100px] list-disc space-y-1 pl-5 leading-[22px] text-ink-faint">
          <li>Completed daily closes of this listing only{equity ? " (split-adjusted; dividends not included)" : ""}; today&apos;s forming bar is left out{model.formingExcluded ? " (it exists and was excluded)" : ""}.</li>
          <li>Each year is the cumulative change from the previous year&apos;s last close. A year without that close (the listing&apos;s first year, or a gap across the year end) starts from its own first close and is drawn dashed. The year in progress is drawn solid and thicker, with a dot at its latest close. Past ten years the colours repeat, so the older years are dotted.</li>
          <li>Years share one Jan–Dec axis by calendar date. 29 February is its own day; in other years the value there is 28 February&apos;s close — nothing is interpolated or filled{session ? "; closed market days simply have no bar" : ""}.</li>
          <li>The average uses only COMPLETE calendar years inside the chosen range — never the year in progress or a part-year — and at least two of them; on each date it is the mean of those years&apos; values as of that date.</li>
          <li>Units are percent change only — price levels are not comparable across years. The Log scale plots the growth
            factor (1 + change), so equal distances are equal multiples; values and labels stay in percent.</li>
          <li>Months run from one month-end close to the next; a month without both month-end closes is excluded with its reason, and only complete months enter the statistics.
            {missing > 0 && ` ${missing} day${missing === 1 ? "" : "s"} without a bar (not filled).`}
            {excluded > 0 && ` ${excluded} month${excluded === 1 ? "" : "s"} excluded.`}
            {model.droppedBars > 0 && ` ${model.droppedBars} unusable bar${model.droppedBars === 1 ? "" : "s"} ignored.`}</li>
          <li data-seasonality-start="">{inception === true
            ? <>History starts {model.start} — the first daily bar this listing&apos;s provider has (a read before it came back empty){allYears[0]!.flags.includes("starts_late") ? ", so that year is a part-year" : ""}.</>
            : inception === false
              ? <>Loaded from {model.start}: the read is bounded, and earlier history exists that is not shown{allYears[0]!.flags.includes("starts_late") ? `; ${allYears[0]!.year} is a part-year only because of that bound` : ""}.</>
              : inception === "unknown"
                ? <>Loaded from {model.start}; whether earlier history exists could not be checked (the older read failed).</>
                : <>Loaded from {model.start}; checking for earlier history…</>}
            {" "}Past patterns describe the past; they are not a forecast.</li>
        </ul>
      </details>
      </ViewFooter>
    </div>
  );
}

/** R26 §2: the headline over the chosen range of years — this year vs the average to the same date, best / worst, sample. */
function SummaryFigures({ inRange, eligible, average }: {
  inRange: YearPath[]; eligible: YearPath[]; average: { x: number; pct: number }[] | null;
}): ReactNode {
  const s = seasonalSummary(inRange, eligible, average);
  const yrs = (list: number[]) => list.length === 0 ? "none" : list.length > 2 && list[list.length - 1]! - list[0]! === list.length - 1
    ? `${list[0]}–${list[list.length - 1]}` : list.join(", ");
  const items: KeyFigure[] = [];
  if (s.current) {
    items.push({ key: "current", label: `${s.current.year} so far`, value: pct(s.current.pct), tone: s.current.pct < 0 ? "down" : s.current.pct > 0 ? "up" : undefined,
      sub: `to ${shortDate(s.current.asOf)} · year in progress`, help: "Change from the previous year's last close to the latest completed daily close." });
    items.push({ key: "average_at_date", label: `Average to ${shortDate(s.current.asOf)}`, value: pct(s.averageAtDate),
      missing: s.averageAtDate === null ? "needs two complete years in the range" : null,
      sub: s.averageAtDate === null ? undefined : `${s.current.year} ${s.current.pct < s.averageAtDate ? "trails" : "leads"} it by ${Math.abs(s.current.pct - s.averageAtDate).toFixed(1)} pts`,
      help: `Mean of the complete years ${yrs(s.complete)} on the same calendar date.` });
  }
  items.push({ key: "best", label: "Best complete year", value: s.best ? pct(s.best.pct) : "—", tone: s.best && s.best.pct < 0 ? "down" : s.best ? "up" : undefined,
    sub: s.best ? String(s.best.year) : undefined, missing: s.best ? null : "no complete year in the range" });
  items.push({ key: "worst", label: "Worst complete year", value: s.worst ? pct(s.worst.pct) : "—", tone: s.worst && s.worst.pct < 0 ? "down" : s.worst ? "up" : undefined,
    sub: s.worst ? String(s.worst.year) : undefined, missing: s.worst ? null : "needs two complete years" });
  items.push({ key: "sample", label: "Sample", value: `${s.complete.length} complete yr${s.complete.length === 1 ? "" : "s"}`,
    sub: `${s.complete.length ? `${s.up} up · ` : ""}${s.partial.length ? `part-years ${yrs(s.partial)} not averaged` : `${yrs(s.complete)}`}`,
    help: `Complete calendar years in the range: ${yrs(s.complete)}. Part-years (${yrs(s.partial)}) and the year in progress are drawn but never averaged.` });
  return <KeyFigures label="Seasonal summary" items={items} />;
}

/** A two-handle year range over the listing's history: pointer, touch and keyboard. */
function YearRange({ first, last, value, onChange }: {
  first: number; last: number; value: [number, number]; onChange: (v: [number, number]) => void;
}): ReactNode {
  const track = useRef<HTMLDivElement>(null);
  const [box, boxWidth] = useWidth<HTMLDivElement>(800);
  /** Labels closer than ~36 px (in % of the track) collide. */
  const minGap = (36 / Math.max(120, boxWidth)) * 100;
  const span = Math.max(1, last - first);
  const pos = (year: number) => ((year - first) / span) * 100;
  const yearAt = (clientX: number) => {
    const box = track.current!.getBoundingClientRect();
    return Math.round(first + Math.max(0, Math.min(1, (clientX - box.left) / box.width)) * span);
  };
  const set = (which: 0 | 1, year: number) => {
    const v: [number, number] = [...value];
    v[which] = which === 0 ? Math.min(year, value[1]) : Math.max(year, value[0]);
    if (v[0] !== value[0] || v[1] !== value[1]) onChange(v);
  };
  const drag = (which: 0 | 1) => (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture?.(e.pointerId);
    const move = (ev: PointerEvent) => set(which, yearAt(ev.clientX));
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  const key = (which: 0 | 1) => (e: React.KeyboardEvent) => {
    const step = e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : 0;
    if (e.key === "Home") { e.preventDefault(); set(which, first); }
    else if (e.key === "End") { e.preventDefault(); set(which, last); }
    else if (step) { e.preventDefault(); set(which, value[which] + step); }
  };
  /* Reference s110446: the selected window can be dragged as a whole by its grip (keyboard: ←/→ on the grip). */
  const shift = (delta: number) => {
    const d = Math.max(first - value[0], Math.min(last - value[1], delta));
    if (d) onChange([value[0] + d, value[1] + d]);
  };
  const dragWindow = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    const el = e.currentTarget, start = yearAt(e.clientX), from = value;
    el.setPointerCapture?.(e.pointerId);
    const move = (ev: PointerEvent) => {
      const d = Math.max(first - from[0], Math.min(last - from[1], yearAt(ev.clientX) - start));
      onChange([from[0] + d, from[1] + d]);
    };
    const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  if (first === last) return <p className="text-[12px] text-ink-faint">One calendar year of history ({first}).</p>;
  // Ends, the chosen years, and every other year between — never two labels on top of each other.
  const step = Math.max(1, Math.ceil(minGap / (100 / span)));
  const near = (yr: number) => [first, last, value[0], value[1]].some((k) => k !== yr && Math.abs(pos(k) - pos(yr)) < minGap);
  const labels = Array.from(new Set([first, last, value[0], value[1],
    ...Array.from({ length: span + 1 }, (_, i) => first + i).filter((yr) => (yr - first) % step === 0 && !near(yr))]))
    .filter((yr, _i, all) => yr === value[0] || yr === value[1] || !all.some((k) => (k === value[0] || k === value[1]) && k !== yr && Math.abs(pos(k) - pos(yr)) < minGap));
  return (
    <div ref={box} className="px-3" data-year-range="">
      <div className="relative h-6 text-[14px] tabular-nums text-ink-muted" aria-hidden="true">
        {labels.map((y) => (
          <span key={y} className={`absolute -translate-x-1/2 ${y === value[0] || y === value[1] ? "font-semibold text-ink" : ""}`}
            style={{ left: `${pos(y)}%` }}>{y}</span>
        ))}
      </div>
      <div ref={track} className="relative h-8 cursor-pointer touch-none"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          const y = yearAt(e.clientX);
          set(Math.abs(y - value[0]) <= Math.abs(y - value[1]) ? 0 : 1, y);
        }}>
        <div className="absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 rounded-full" style={{ backgroundColor: "var(--ts-analysis-chip)" }} />
        <div className="absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-ink"
          style={{ left: `${pos(value[0])}%`, width: `${pos(value[1]) - pos(value[0])}%` }} />
        {value[1] - value[0] >= 1 && value[1] - value[0] < span && (
          <button type="button" aria-label={`Move the range ${value[0]}–${value[1]} (arrow keys)`} data-range-grip=""
            onPointerDown={dragWindow}
            onKeyDown={(e) => {
              const d = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
              if (d) { e.preventDefault(); shift(d); }
            }}
            className="absolute top-1/2 flex h-7 w-9 -translate-x-1/2 -translate-y-1/2 cursor-grab items-center justify-center rounded-md active:cursor-grabbing"
            style={{ left: `${(pos(value[0]) + pos(value[1])) / 2}%` }}>
            <span aria-hidden="true" className="grid grid-cols-3 gap-[2px] rounded bg-surface px-1 py-0.5">
              {Array.from({ length: 6 }, (_, i) => <span key={i} className="block h-[3px] w-[3px] rounded-full bg-ink" />)}
            </span>
          </button>
        )}
        {([0, 1] as const).map((which) => (
          <button key={which} type="button" role="slider"
            aria-label={which === 0 ? "First year" : "Last year"} aria-valuemin={first} aria-valuemax={last}
            aria-valuenow={value[which]} aria-valuetext={String(value[which])}
            onPointerDown={drag(which)} onKeyDown={key(which)}
            className="absolute top-1/2 flex h-8 w-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full"
            style={{ left: `${pos(value[which])}%` }}>
            <span className="block h-[22px] w-[22px] rounded-full border-2 border-ink bg-surface shadow" />
          </button>
        ))}
      </div>
    </div>
  );
}

function Legend({ years, newest, hidden, onToggle, onAll, onNone, average, eligible }: {
  years: YearPath[]; newest: number; hidden: ReadonlySet<number>; onToggle: (y: number) => void;
  onAll: () => void; onNone: () => void;
  average: { x: number; pct: number }[] | null; eligible: YearPath[];
}): ReactNode {
  return (
    <div className="space-y-2">
      <div role="group" aria-label="Years shown" className="flex flex-wrap items-center gap-1">
        <span className="mr-2 text-[14px] text-ink-faint">Years</span>
        {[...years].reverse().map((y) => {
          const on = !hidden.has(y.year);
          const note = yearNote(y);
          const end = y.points[y.points.length - 1]!;
          return (
            <button key={y.year} type="button" aria-pressed={on} onClick={() => onToggle(y.year)} data-legend-year={y.year}
              title={note ? `${y.year}: ${note}` : `${y.year}: full year ${pct(y.returnPct, 2)}`}
              className={`ts-analysis-range gap-2 !px-2.5 !text-[14px] ${on ? "" : "!text-ink-faint line-through decoration-ink-faint/60"}`}>
              <Swatch colour={on ? colourOf(y.year, newest) : "currentColor"} dash={dashOf(y, newest)} faded={!on} />
              <span className="tabular-nums font-medium">{y.year}</span>
              <span className={`tabular-nums ${on ? (end.pct >= 0 ? "text-up" : "text-down") : ""}`}>{pct(end.pct)}</span>
              {note && <span className="text-[11px] text-ink-faint">{y.flags.includes("current_year") ? "YTD" : "part"}</span>}
            </button>
          );
        })}
        <span className="ml-2 flex items-center gap-1 text-[14px]">
          <button type="button" onClick={onAll} className="tvc-control h-9 rounded-md px-2 text-ink-faint hover:text-ink">Show all</button>
          <button type="button" onClick={onNone} className="tvc-control h-9 rounded-md px-2 text-ink-faint hover:text-ink">Hide all</button>
        </span>
      </div>
      <p className="text-[14px] text-ink-faint" data-average-basis="">
        {average
          ? `Average: mean of the ${eligible.length} complete calendar years in the range (${eligible[0]!.year}–${eligible[eligible.length - 1]!.year}${
            eligible.length < eligible[eligible.length - 1]!.year - eligible[0]!.year + 1 ? `, gaps: ${eligible.map((y) => y.year).join(", ")}` : ""}); part-years and the year in progress are not averaged.`
          : `No average: it needs at least two complete calendar years in the range (${eligible.length} here).`}
        {" "}Dashed lines: part-years.
      </p>
    </div>
  );
}

const MONTH_STARTS = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];
/* Plot insets; wide charts keep a right gutter for the year badges over the % scale (reference s110446). */
const SP_NARROW = { left: 8, right: 58, top: 14, bottom: 26 };
/* Review seasonality-time: the % scale has its own column, the badges the next one — a badge never hides a label. */
const SP_WIDE = { left: 2, right: 190, top: 16, bottom: 30 };
const SCALE_COL = 76;
/** Quarter boundaries (Mar, Jun, Sep, Dec) carry the vertical guides; months are labelled only. */
const GUIDE_MONTHS = [2, 5, 8, 11];

/** Black or white text on a year's colour, whichever reads. */
function inkOn(hex: string): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return "var(--ts-surface)";
  const n = parseInt(m[1]!, 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#111" : "#fff";
}

/** Axis label: "154.46%", "−20.00%" (two decimals, like the reference scale). */
const axisPct = (v: number, digits = 2) => `${v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}%`;

/*
 * Log scale: plots ln(1 + change) — the growth factor — so a year that rose 900 % and one that fell 90 % are
 * drawn on comparable terms (equal distances = equal multiples). Labels stay in percent; values are unchanged.
 */
const LOG_TICKS = [-99, -95, -90, -80, -75, -60, -50, -40, -30, -25, -20, -15, -10, -5, -2, 0, 2, 5, 10, 15, 20, 25, 30, 40, 50, 75,
  100, 150, 200, 300, 400, 500, 700, 900, 1400, 1900, 2900, 4900, 9900];
const toLog = (v: number) => Math.log(Math.max(1e-4, 1 + v / 100));

function SeasonalChart({ years, newest, average, averageLabel, scale = "linear" }: {
  years: YearPath[]; newest: number; average: { x: number; pct: number }[] | null; averageLabel: string;
  scale?: "linear" | "log";
}): ReactNode {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  /* Review A2-2: a tap pins the readout (a tap outside clears it); a drag scrubs; arrow keys move it. */
  const [pinned, setPinned] = useState(false);
  useEffect(() => {
    if (!pinned) return;
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) { setPinned(false); setHover(null); } };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [pinned, ref]);
  const w = Math.max(280, width);
  const wide = w >= 560;
  const SP = wide ? SP_WIDE : SP_NARROW;
  // The chart is the page: tall, as in the reference (≈ half its width, 300–640 px).
  const height = Math.round(Math.max(320, Math.min(600, w * 0.38)));
  const log = scale === "log";
  const f = (v: number) => (log ? toLog(v) : v);
  const values = [...years.flatMap((y) => y.points.map((p) => f(p.pct))), ...(average ?? []).map((p) => f(p.pct))];
  const lo = Math.min(0, ...values), hi = Math.max(0, ...values);
  const span = hi - lo || 1;
  const yMin = lo - span * 0.06, yMax = hi + span * 0.06;
  const plotW = w - SP.left - SP.right, plotH = height - SP.top - SP.bottom;
  const x = (d: number) => SP.left + (d / 365) * plotW;
  /** Screen y for a PERCENT value (either scale). */
  const y = (v: number) => SP.top + (1 - (f(v) - yMin) / (yMax - yMin)) * plotH;
  const line = (pts: { x: number; pct: number }[]) => pts.map((p, i) => `${i ? "L" : "M"}${x(p.x).toFixed(1)},${y(p.pct).toFixed(1)}`).join("");
  const ticks = log
    ? (() => {
      const inside = LOG_TICKS.filter((t) => toLog(t) >= yMin && toLog(t) <= yMax);
      // Keep labels at least ~28px apart.
      const kept: number[] = [];
      // 0 % first (the baseline always carries its label), then outward.
      for (const t of [...inside].sort((p, q) => Math.abs(toLog(p)) - Math.abs(toLog(q)))) {
        if (kept.every((k) => Math.abs(y(k) - y(t)) >= 22)) kept.push(t);
      }
      return kept;
    })()
    // Review seasonality-time: a readable scale — about one label per 40 px, 0 % always among them.
    : (() => {
      const t = niceTicks(yMin, yMax, Math.max(4, Math.round(plotH / 40))).map((v) => (Math.abs(v) < 1e-9 ? 0 : v));
      return t.includes(0) ? t : [...t, 0].sort((a, b) => a - b);
    })();
  // Review A2-1: `hover` is always a whole calendar day — rows, Average, label and crosshair share it.
  const byYear = new Map(years.map((v) => [v.year, v]));
  const tip = hover === null ? null : seasonalReadout(years, average, hover).rows.map((r) => r.year === "average"
    ? { key: "avg", label: "Average", colour: "var(--ts-ink)", dash: "4 2", value: r.pct }
    : { key: String(r.year), label: String(r.year), colour: colourOf(r.year, newest), dash: dashOf(byYear.get(r.year)!, newest), value: r.pct })
    .sort((a, b) => b.value - a.value);
  // End labels: nudged apart downward, then back up from the bottom edge, so none piles up at either edge.
  const GAP = wide ? 21 : 13, top = SP.top + (wide ? 9 : 4), bottom = SP.top + plotH - (wide ? 9 : 0);
  const placed = [
    ...years.map((v) => ({ year: v.year as number | "average", last: v.points[v.points.length - 1]!, ly: 0 })),
    ...(wide && average ? [{ year: "average" as const, last: average[average.length - 1]!, ly: 0 }] : []),
  ]
    .sort((a, b) => y(a.last.pct) - y(b.last.pct));
  placed.forEach((l, i) => { l.ly = Math.max(y(l.last.pct), top, i ? placed[i - 1]!.ly + GAP : -Infinity); });
  for (let i = placed.length - 1; i >= 0; i--) {
    placed[i]!.ly = Math.min(placed[i]!.ly, i === placed.length - 1 ? bottom : placed[i + 1]!.ly - GAP);
  }
  // More labels than fit: keep every other one rather than print them over each other.
  const crowded = placed.length * GAP > bottom - top;
  const dayAt = (clientX: number, box: DOMRect) => Math.max(0, Math.min(365, Math.round(((clientX - box.left - SP.left) / plotW) * 365)));
  const newestPath = years.find((v) => v.year === newest) ?? years[years.length - 1];

  return (
    <div ref={ref} className="relative w-full select-none">
      <svg width={w} height={height} role="img" data-seasonal-chart=""
        aria-label={`Seasonal performance: cumulative percent change from the previous year's close, by date. ${
          years.map((v) => `${v.year} ${pct(v.points.at(-1)!.pct)}`).join(", ") || "No year shown"}${average ? `; ${averageLabel}` : ""}.`}
        tabIndex={0} aria-keyshortcuts="ArrowLeft ArrowRight Home End Escape"
        className="block touch-pan-y outline-none focus-visible:ring-2 focus-visible:ring-accent/60 rounded-sm"
        onPointerDown={(e) => {
          setHover(dayAt(e.clientX, e.currentTarget.getBoundingClientRect()));
          if (e.pointerType !== "mouse") setPinned(true);
        }}
        onPointerMove={(e) => setHover(dayAt(e.clientX, e.currentTarget.getBoundingClientRect()))}
        onPointerLeave={(e) => { if (e.pointerType === "mouse" && !pinned) setHover(null); }}
        onKeyDown={(e) => {
          const start = hover ?? (newestPath ? newestPath.points[newestPath.points.length - 1]!.x : 0);
          const step = e.shiftKey ? 7 : 1;
          const next = e.key === "ArrowLeft" ? start - step : e.key === "ArrowRight" ? start + step
            : e.key === "Home" ? 0 : e.key === "End" ? 365 : e.key === "PageUp" ? start - 30 : e.key === "PageDown" ? start + 30 : null;
          if (e.key === "Escape" && hover !== null) { e.stopPropagation(); setHover(null); setPinned(false); return; }
          if (next === null) return;
          e.preventDefault();
          setHover(Math.max(0, Math.min(365, next))); setPinned(true);
        }}
        onBlur={() => { setPinned(false); setHover(null); }}>
        {ticks.map((v) => (
          <g key={v}>
            {!wide && <line x1={SP.left} x2={w - SP.right} y1={y(v)} y2={y(v)} stroke="var(--ts-chart-grid)" />}
            <text x={w - SP.right + 6} y={y(v) + 4} fontSize={wide ? 14 : 11} fill={wide ? "var(--ts-ink-muted)" : "var(--ts-ink-faint)"}
              textAnchor="start" className="tabular-nums" data-axis-tick={v}>
              {log ? pct(v, Math.abs(v) < 10 ? 1 : 0) : wide ? axisPct(v, Math.abs(yMax - yMin) > 2000 ? 0 : 2) : pct(v, Math.abs(v) < 10 ? 1 : 0)}
            </text>
          </g>
        ))}
        {MONTH_STARTS.map((d, m) => (
          <g key={m}>
            {GUIDE_MONTHS.includes(m) && <line x1={x(d)} x2={x(d)} y1={SP.top} y2={SP.top + plotH} stroke="var(--ts-chart-grid)" strokeDasharray="4 4" />}
            <text x={x(d)} y={height - 8} textAnchor={m === 0 ? "start" : "middle"} fontSize={wide ? 14 : 11} fill={wide ? "var(--ts-ink)" : "var(--ts-ink-faint)"}>
              {w < 520 ? MONTHS[m]!.slice(0, 1) : MONTHS[m]}
            </text>
          </g>
        ))}
        <line x1={SP.left} x2={w - SP.right + (wide ? 8 : 0)} y1={y(0)} y2={y(0)} stroke="var(--ts-ink-muted)" strokeOpacity={0.7} />
        <clipPath id="seasonal-plot"><rect x={SP.left} y={SP.top - 2} width={plotW + 4} height={plotH + 4} /></clipPath>
        <g clipPath="url(#seasonal-plot)">
          {years.map((v) => {
            const current = v.flags.includes("current_year");
            return (
              <path key={v.year} d={line(v.points)} fill="none" stroke={colourOf(v.year, newest)} data-year={v.year}
                strokeWidth={current ? 2.5 : 1.5} strokeLinejoin="round"
                strokeDasharray={dashOf(v, newest)}
                strokeOpacity={hover === null ? 1 : 0.85} />
            );
          })}
          {average && (
            <path d={line(average)} fill="none" stroke="var(--ts-ink)" strokeWidth={2.5} strokeDasharray="7 4"
              strokeLinejoin="round" data-average="" />
          )}
          {years.filter((v) => v.flags.includes("current_year")).map((v) => {
            const l = v.points[v.points.length - 1]!;
            return <circle key={v.year} cx={x(l.x)} cy={y(l.pct)} r={4} fill={colourOf(v.year, newest)} />;
          })}
        </g>
        {/*
         * R26 review A1: the summary compares the year in progress with the average ON THE SAME DATE; the "Avg yr"
         * badge at the right is the full-year average. The same-date point is marked on the average line and named.
         */}
        {average && years.filter((v) => v.flags.includes("current_year")).map((v) => {
          const l = v.points[v.points.length - 1]!;
          const a = average[l.x];
          if (!a) return null;
          const tx = x(l.x) - 8;
          return (
            <g key={`avg-now-${v.year}`} data-average-to-date="">
              <circle cx={x(l.x)} cy={y(a.pct)} r={4.5} fill="var(--ts-surface)" stroke="var(--ts-ink)" strokeWidth={2} />
              <text x={tx} y={y(a.pct) - 8} textAnchor="end" fontSize={11} fontWeight={600} fill="var(--ts-ink)"
                style={{ paintOrder: "stroke" }} stroke="var(--ts-surface)" strokeWidth={3}>
                avg to {templateLabel(l.x)} {pct(a.pct)}
              </text>
            </g>
          );
        })}
        {placed.filter((_, i) => !crowded || i % 2 === 0 || i === placed.length - 1).map((l) => {
          const colour = l.year === "average" ? "var(--ts-ink)" : colourOf(l.year, newest);
          if (!wide) {
            return l.year === "average" ? null : (
              <text key={l.year} x={Math.min(x(l.last.x) + 6, w - SP.right - 34)} y={l.ly + 4} fontSize={11} fontWeight={600}
                fill={colour} style={{ paintOrder: "stroke" }} stroke="var(--ts-surface)" strokeWidth={3}>
                {l.year}
              </text>
            );
          }
          // Reference s110446: each line ends in a badge on the scale — year and its latest change, in its colour.
          // "Avg yr": the badge sits at the year's end, so it is the FULL-YEAR average (the same-date one is marked on the line).
          const bx = w - SP.right + SCALE_COL, label = l.year === "average" ? "Avg yr" : String(l.year);
          return (
            <g key={l.year} data-year-badge={l.year}>
              <line x1={x(l.last.x)} x2={bx} y1={y(l.last.pct)} y2={l.ly} stroke={colour} strokeOpacity={0.35} />
              <rect x={bx} y={l.ly - 9} width={42} height={18} rx={2} fill={colour} />
              <text x={bx + 21} y={l.ly + 4} textAnchor="middle" fontSize={l.year === "average" ? 11 : 12} fontWeight={500}
                fill={l.year === "average" ? "var(--ts-surface)" : inkOn(colour)}>
                {l.year === "average" && <title>Full-year average of the complete years</title>}{label}</text>
              {/* Reference s110446: the value tag is filled in the year's colour too, a hairline apart from the year. */}
              <rect x={bx + 43} y={l.ly - 9} width={SP.right - SCALE_COL - 45} height={18} rx={2} fill={colour} />
              <text x={bx + 43 + (SP.right - SCALE_COL - 45) / 2} y={l.ly + 4} textAnchor="middle" fontSize={12} fontWeight={500}
                fill={l.year === "average" ? "var(--ts-surface)" : inkOn(colour)} className="tabular-nums">{pct(l.last.pct, 2)}</text>
            </g>
          );
        })}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={SP.top} y2={SP.top + plotH} stroke="var(--ts-chart-crosshair)" strokeDasharray="3 3" />}
      </svg>
      {tip && tip.length > 0 && (
        <div role="status" data-seasonal-tooltip=""
          className="tvc-popover pointer-events-none absolute top-2 z-10 min-w-[150px] px-2.5 py-2 text-[12px] text-ink"
          style={{ left: x(hover!) > w / 2 ? Math.max(0, x(hover!) - 170) : Math.min(x(hover!) + 12, w - 170) }}>
          <div className="mb-1 font-medium">{templateLabel(hover!)}</div>
          {tip.map((t) => (
            <div key={t.key} className="flex items-center justify-between gap-3 leading-5">
              <span className="flex items-center gap-1.5">
                <Swatch colour={t.colour} dash={t.dash} />
                {t.label}
              </span>
              <b className="tabular-nums font-medium">{pct(t.value, 2)}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MonthTable({ model }: { model: Seasonality }): ReactNode {
  const years = [...new Set(model.cells.map((c) => c.year))].sort((a, b) => b - a);
  const excluded = model.cells.filter((c) => c.status === "excluded");
  const sizes = model.cells.filter((c) => c.status === "complete" && c.returnPct !== null)
    .map((c) => Math.abs(c.returnPct!)).sort((a, b) => a - b);
  const cap = Math.max(1, sizes[Math.floor(sizes.length * 0.9)] ?? 10);
  const cell = (year: number, month: number) => model.cells.find((c) => c.year === year && c.month === month);
  const yearPath = (year: number) => model.years.find((y) => y.year === year);
  // Review A2-6: the Year total stays in view (sticky right); while months are hidden behind it, its edge casts a shadow.
  const [scrollRef, , onScroll, more] = useEdgeFade<HTMLDivElement>();
  const yearCol = `sticky right-0 bg-surface ${more ? "shadow-[-10px_0_10px_-8px_rgba(0,0,0,0.45)]" : ""}`;
  const stat = (label: string, value: (m: Seasonality["stats"][number]) => ReactNode, title: string) => (
    <tr className="border-t border-border">
      <th scope="row" title={title} className="sticky left-0 bg-surface px-2 py-1 text-left font-medium text-ink-muted">{label}</th>
      {model.stats.map((m) => <td key={m.month} className="whitespace-nowrap px-1 py-1 text-right tabular text-ink">{value(m)}</td>)}
      <td className={yearCol} />
    </tr>
  );
  return (
    <section aria-label="Monthly returns">
      <h3 className="mb-1 text-[13px] font-semibold text-ink">Monthly returns</h3>
      <div className="overflow-x-auto" ref={scrollRef} onScroll={onScroll} data-more={more ? "" : undefined}>
        <table className="w-full min-w-[760px] border-collapse text-[12px]">
          <thead>
            <tr className="text-ink-muted">
              <th scope="col" className="sticky left-0 bg-surface px-2 py-1 text-left font-medium">Year</th>
              {MONTHS.map((m) => <th key={m} scope="col" className="px-1 py-1 text-right font-medium">{m}</th>)}
              <th scope="col" className={`${yearCol} px-1.5 py-1 text-right font-medium`}>Year</th>
            </tr>
          </thead>
          <tbody>
            {years.map((year) => {
              const yp = yearPath(year);
              return (
                <tr key={year} className="border-t border-border">
                  <th scope="row" className="sticky left-0 bg-surface px-2 py-1 text-left font-medium tabular text-ink">{year}</th>
                  {MONTHS.map((_, m) => {
                    const c = cell(year, m);
                    if (!c) return <td key={m} className="px-1 py-1" />;
                    const label = c.status === "excluded" ? "—" : `${pct(c.returnPct)}${c.status === "partial" ? "*" : ""}`;
                    return (
                      <td key={m} style={cellStyle(c, cap)} data-status={c.status}
                        title={c.reason ?? `${MONTHS[m]} ${year}: ${pct(c.returnPct, 2)}`}
                        className={`whitespace-nowrap px-1 py-1 text-right tabular ${c.status === "excluded" ? "text-ink-faint" : "text-ink"} ${c.status === "partial" ? "italic" : ""}`}>
                        {label}
                        {c.reason && <span className="sr-only"> ({c.reason})</span>}
                      </td>
                    );
                  })}
                  <td className={`${yearCol} px-1.5 py-1 text-right tabular text-ink-muted`}
                    title={yp?.returnPct === null ? `Not a full year: ${yp ? yearNote(yp) : "no bars"}` : "Full calendar year"}>
                    {yp?.returnPct != null ? pct(yp.returnPct) : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot className="text-ink-muted">
            {stat("Count", (m) => String(m.count), "Complete months used")}
            {stat("Mean", (m) => pct(m.mean), "Average of complete months")}
            {stat("Median", (m) => pct(m.median), "Middle value of complete months")}
            {stat("Positive", (m) => m.positivePct === null ? "—" : `${Math.round(m.positivePct)}%`, "Share of complete months that rose")}
            {/* Low over high, so the widest row no longer sets every column's width (review A2-6). */}
            {stat("Range", (m) => m.min === null ? "—" : <><span className="block">{pct(m.max, 0)}</span><span className="block">{pct(m.min, 0)}</span></>,
              "Highest and lowest observed month")}
          </tfoot>
        </table>
      </div>
      <p className="mt-1 text-[11px] text-ink-faint">* month in progress (not in the statistics). Statistics use complete months only.</p>
      {excluded.length > 0 && (
        <ul className="mt-1 space-y-0.5 text-[11px] text-ink-faint" aria-label="Excluded months">
          {excluded.slice(0, 6).map((c) => <li key={`${c.year}-${c.month}`}>— {MONTHS[c.month]} {c.year}: {c.reason}</li>)}
          {excluded.length > 6 && <li>… and {excluded.length - 6} more (hover a — for its reason).</li>}
        </ul>
      )}
    </section>
  );
}
