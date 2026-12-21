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
  MONTHS, SEASONALITY_BARS, averageEligible, averagePath, seasonalReadout, seasonality, templateLabel,
  type MonthCell, type Seasonality, type YearPath,
} from "@/lib/analysis/seasonality";
import { niceTicks, useWidth } from "@/components/analysis/charts";
import { Notice } from "@/components/ui";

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

  if (load.status === "loading") {
    return <p role="status" className="py-8 text-sm text-ink-muted">Loading daily history…</p>;
  }
  if (load.status === "error") {
    return (
      <Notice tone="error">
        Daily history could not be loaded: {load.error}{" "}
        <button type="button" onClick={retry} className="underline">Try again</button>
        {load.detail && <span className="sr-only"> ({load.detail})</span>}
      </Notice>
    );
  }
  if (!model || model.years.length === 0) {
    return <Notice tone="info">No completed daily bars are available for this listing yet, so there is no seasonality to show.</Notice>;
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
const YEAR_COLOURS = ["#3b82f6", "#f97316", "#10b981", "#d946ef", "#eab308", "#06b6d4", "#ef4444", "#8b5cf6", "#84cc16", "#f59e0b"];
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
  const [showAverage, setShowAverage] = useState(true);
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
    <div className="space-y-4" data-seasonality-mode={mode}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Seasonality view" className="flex rounded-lg bg-surface-2 p-0.5">
          {(["chart", "table"] as const).map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}
              className={`tvc-control flex h-8 min-w-[72px] items-center justify-center rounded-md px-3 text-[13px] capitalize ${
                mode === m ? "bg-state-active font-medium text-ink" : "text-ink-muted hover:text-ink"}`}>
              {m}
            </button>
          ))}
        </div>
        <p className="text-[12px] text-ink-faint">
          Daily closes {model.start} → {model.end}{session ? " (market dates)" : " (UTC)"} · {equity ? "split-adjusted, dividends excluded" : "this listing's own prices"} · history, not a forecast
        </p>
      </div>

      {mode === "chart" ? (
        <>
          <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
            <div className="min-w-[240px] flex-1"><YearRange first={first} last={last} value={range} onChange={setRange} /></div>
            <div role="group" aria-label="Scale" className="flex rounded-lg bg-surface-2 p-0.5"
              title="Log: equal distances are equal multiples, so a +900 % year and a −90 % year read on comparable terms">
              {(["linear", "log"] as const).map((m) => (
                <button key={m} type="button" aria-pressed={scale === m} onClick={() => setScale(m)}
                  className={`tvc-control flex h-8 min-w-[64px] items-center justify-center rounded-md px-3 text-[13px] capitalize ${
                    scale === m ? "bg-state-active font-medium text-ink" : "text-ink-muted hover:text-ink"}`}>
                  {m}
                </button>
              ))}
            </div>
          </div>
          <section aria-label="Seasonal performance" className="rounded-lg border border-border bg-surface p-2 sm:p-3">
            <SeasonalChart years={visible} newest={last} average={showAverage ? average : null} scale={scale}
              averageLabel={`Average ${eligible.length} yrs`} />
          </section>
          <Legend years={inRange} newest={last} hidden={hidden} onToggle={toggle}
            onAll={() => setHidden(new Set())} onNone={() => setHidden(new Set(inRange.map((y) => y.year)))}
            average={average} eligible={eligible} showAverage={showAverage} onAverage={() => setShowAverage((v) => !v)} />
        </>
      ) : (
        <MonthTable model={model} />
      )}

      <details className="group text-[13px] text-ink-muted" data-seasonality-method="">
        <summary className="flex w-max cursor-pointer list-none items-center gap-1.5 rounded-md px-1 py-1 text-ink-faint hover:text-ink">
          <span aria-hidden="true" className="inline-block transition-transform group-open:rotate-90">›</span>
          How seasonality is calculated
        </summary>
        <ul className="mt-2 list-disc space-y-1 rounded-lg border border-border bg-surface-2 p-4 pl-8 leading-5">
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
    </div>
  );
}

/** A two-handle year range over the listing's history: pointer, touch and keyboard. */
function YearRange({ first, last, value, onChange }: {
  first: number; last: number; value: [number, number]; onChange: (v: [number, number]) => void;
}): ReactNode {
  const track = useRef<HTMLDivElement>(null);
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
  if (first === last) return <p className="text-[12px] text-ink-faint">One calendar year of history ({first}).</p>;
  const labels = span <= 10 ? Array.from({ length: span + 1 }, (_, i) => first + i)
    : Array.from(new Set([first, ...Array.from({ length: 5 }, (_, i) => Math.round(first + (span * (i + 1)) / 6)), last]));
  return (
    <div className="px-3" data-year-range="">
      <div className="relative h-5 text-[11px] tabular-nums text-ink-faint" aria-hidden="true">
        {labels.map((y) => (
          <span key={y} className={`absolute -translate-x-1/2 ${y >= value[0] && y <= value[1] ? "text-ink-muted" : ""}`} style={{ left: `${pos(y)}%` }}>{y}</span>
        ))}
      </div>
      <div ref={track} className="relative h-8 cursor-pointer touch-none"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          const y = yearAt(e.clientX);
          set(Math.abs(y - value[0]) <= Math.abs(y - value[1]) ? 0 : 1, y);
        }}>
        <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-surface-3" />
        <div className="absolute top-1/2 h-1 -translate-y-1/2 rounded-full bg-ink-muted"
          style={{ left: `${pos(value[0])}%`, width: `${pos(value[1]) - pos(value[0])}%` }} />
        {([0, 1] as const).map((which) => (
          <button key={which} type="button" role="slider"
            aria-label={which === 0 ? "First year" : "Last year"} aria-valuemin={first} aria-valuemax={last}
            aria-valuenow={value[which]} aria-valuetext={String(value[which])}
            onPointerDown={drag(which)} onKeyDown={key(which)}
            className="absolute top-1/2 flex h-8 w-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full"
            style={{ left: `${pos(value[which])}%` }}>
            <span className="block h-4 w-4 rounded-full border-2 border-ink bg-surface shadow" />
          </button>
        ))}
      </div>
    </div>
  );
}

function Legend({ years, newest, hidden, onToggle, onAll, onNone, average, eligible, showAverage, onAverage }: {
  years: YearPath[]; newest: number; hidden: ReadonlySet<number>; onToggle: (y: number) => void;
  onAll: () => void; onNone: () => void;
  average: { x: number; pct: number }[] | null; eligible: YearPath[]; showAverage: boolean; onAverage: () => void;
}): ReactNode {
  return (
    <div className="space-y-2">
      <div role="group" aria-label="Years shown" className="flex flex-wrap items-center gap-1.5">
        {[...years].reverse().map((y) => {
          const on = !hidden.has(y.year);
          const note = yearNote(y);
          const end = y.points[y.points.length - 1]!;
          return (
            <button key={y.year} type="button" aria-pressed={on} onClick={() => onToggle(y.year)} data-legend-year={y.year}
              title={note ? `${y.year}: ${note}` : `${y.year}: full year ${pct(y.returnPct, 2)}`}
              className={`tvc-control flex h-9 items-center gap-2 rounded-md border px-2.5 text-[13px] ${
                on ? "border-border-strong text-ink" : "border-border text-ink-faint"}`}>
              <Swatch colour={on ? colourOf(y.year, newest) : "currentColor"} dash={dashOf(y, newest)} faded={!on} />
              <span className="tabular-nums font-medium">{y.year}</span>
              <span className={`tabular-nums ${on ? (end.pct >= 0 ? "text-up" : "text-down") : ""}`}>{pct(end.pct)}</span>
              {note && <span className="text-[11px] text-ink-faint">{y.flags.includes("current_year") ? "YTD" : "part"}</span>}
            </button>
          );
        })}
        <button type="button" aria-pressed={showAverage && !!average} disabled={!average} onClick={onAverage} data-legend-average=""
          title={average ? `Mean of ${eligible.map((y) => y.year).join(", ")}` : "Needs at least two complete years in the range"}
          className={`tvc-control flex h-9 items-center gap-2 rounded-md border px-2.5 text-[13px] disabled:opacity-50 ${
            showAverage && average ? "border-border-strong text-ink" : "border-border text-ink-faint"}`}>
          <span aria-hidden="true" className="inline-block w-4 border-t-2 border-dashed border-current" />
          Average
        </button>
        <span className="ml-1 flex items-center gap-1 text-[12px]">
          <button type="button" onClick={onAll} className="tvc-control h-9 rounded-md px-2 text-ink-muted hover:text-ink">Show all</button>
          <button type="button" onClick={onNone} className="tvc-control h-9 rounded-md px-2 text-ink-muted hover:text-ink">Hide all</button>
        </span>
      </div>
      <p className="text-[12px] text-ink-faint" data-average-basis="">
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
const SP = { left: 8, right: 58, top: 14, bottom: 26 };

/*
 * Log scale: plots ln(1 + change) — the growth factor — so a year that rose 900 % and one that fell 90 % are
 * drawn on comparable terms (equal distances = equal multiples). Labels stay in percent; values are unchanged.
 */
const LOG_TICKS = [-99, -95, -90, -80, -75, -50, -25, 0, 25, 50, 100, 200, 300, 500, 900, 1900, 4900, 9900];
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
  const height = Math.round(Math.max(280, Math.min(520, w * 0.46)));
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
        if (kept.every((k) => Math.abs(y(k) - y(t)) >= 28)) kept.push(t);
      }
      return kept;
    })()
    : niceTicks(yMin, yMax, Math.max(3, Math.round(plotH / 70)));
  // Review A2-1: `hover` is always a whole calendar day — rows, Average, label and crosshair share it.
  const byYear = new Map(years.map((v) => [v.year, v]));
  const tip = hover === null ? null : seasonalReadout(years, average, hover).rows.map((r) => r.year === "average"
    ? { key: "avg", label: "Average", colour: "var(--ts-ink)", dash: "4 2", value: r.pct }
    : { key: String(r.year), label: String(r.year), colour: colourOf(r.year, newest), dash: dashOf(byYear.get(r.year)!, newest), value: r.pct })
    .sort((a, b) => b.value - a.value);
  // End labels: nudged apart downward, then back up from the bottom edge, so none piles up at either edge.
  const GAP = 13, top = SP.top + 4, bottom = SP.top + plotH;
  const placed = years.map((v) => ({ year: v.year, last: v.points[v.points.length - 1]!, ly: 0 }))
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
            <line x1={SP.left} x2={w - SP.right} y1={y(v)} y2={y(v)} stroke="var(--ts-chart-grid)" />
            <text x={w - SP.right + 6} y={y(v) + 4} fontSize={11} fill="var(--ts-ink-faint)">{pct(v, Math.abs(v) < 10 ? 1 : 0)}</text>
          </g>
        ))}
        {MONTH_STARTS.map((d, m) => (
          <g key={m}>
            {m > 0 && <line x1={x(d)} x2={x(d)} y1={SP.top} y2={SP.top + plotH} stroke="var(--ts-chart-grid)" strokeDasharray="2 4" />}
            <text x={x(d + 15)} y={height - 8} textAnchor="middle" fontSize={11} fill="var(--ts-ink-faint)">
              {w < 520 ? MONTHS[m]!.slice(0, 1) : MONTHS[m]}
            </text>
          </g>
        ))}
        <line x1={SP.left} x2={w - SP.right} y1={y(0)} y2={y(0)} stroke="var(--ts-chart-muted)" />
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
        {placed.filter((_, i) => !crowded || i % 2 === 0 || i === placed.length - 1).map((l) => (
          <text key={l.year} x={Math.min(x(l.last.x) + 6, w - SP.right - 34)} y={l.ly + 4} fontSize={11} fontWeight={600}
            fill={colourOf(l.year, newest)} style={{ paintOrder: "stroke" }} stroke="var(--ts-surface)" strokeWidth={3}>
            {l.year}
          </text>
        ))}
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
