"use client";
/**
 * Seasonality (R23 C2) for one listing: annual paths on one calendar axis and
 * the month-by-year return table with per-month statistics, from the
 * listing's own completed daily bars (`lib/analysis/seasonality`). One bounded
 * read (about ten years of daily bars, through the chart's own loader and
 * cache), only while this section is open. History, never a forecast.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Candle } from "@/lib/types";
import { loadCandleWindow } from "@/lib/useCandleHistory";
import { CancellableRequest, LatestRequest, isAbortError } from "@/lib/requestGuard";
import { causeText, failureReason } from "@/lib/errorCopy";
import { isEquityInstrumentId, isSessionMarketId, marketCalendarFor } from "@/lib/instrument";
import {
  MONTHS, SEASONALITY_BARS, seasonality, type MonthCell, type Seasonality, type YearPath,
} from "@/lib/analysis/seasonality";
import { niceTicks, useWidth } from "@/components/analysis/charts";
import { Notice } from "@/components/ui";

const MEMO_MS = 60_000;
const memo = new Map<string, { at: number; bars: Candle[] }>();
export function clearSeasonalityMemo(): void { memo.clear(); }

type Load = { status: "loading" } | { status: "ready"; bars: Candle[]; at: number }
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
    if (hit && Date.now() - hit.at < MEMO_MS) { setState({ status: "ready", bars: hit.bars, at: hit.at }); return; }
    setState({ status: "loading" });
    void loadCandleWindow({ symbol, interval: "1d", bars: SEASONALITY_BARS, ...(adjustment ? { adjustment } : {}) }, signal)
      .then((bars) => {
        if (!seq.current.isCurrent(token)) return;
        const at = Date.now();
        memo.set(key, { at, bars });
        if (memo.size > 8) memo.delete(memo.keys().next().value!);
        setState({ status: "ready", bars, at });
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
const SLOTS = ["var(--ts-viz-1)", "var(--ts-viz-2)", "var(--ts-viz-3)"];
const MAX_HIGHLIGHT = SLOTS.length;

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
  return <SeasonalityBody key={symbol} model={model} equity={isEquityInstrumentId(symbol)} session={isSessionMarketId(symbol)} />;
}

function SeasonalityBody({ model, equity, session }: { model: Seasonality; equity: boolean; session: boolean }): ReactNode {
  const latest = model.years[model.years.length - 1]!;
  const lastComplete = [...model.years].reverse().find((y) => y.flags.length === 0);
  // Colour follows the year: a slot is assigned when a year is picked and kept while it stays picked.
  const [picked, setPicked] = useState<Array<{ year: number; slot: number }>>(() =>
    [latest, lastComplete].filter((y, i, all): y is YearPath => !!y && all.findIndex((o) => o?.year === y.year) === i)
      .map((y, slot) => ({ year: y.year, slot })));
  const toggle = (year: number) => setPicked((current) => {
    if (current.some((p) => p.year === year)) return current.filter((p) => p.year !== year);
    if (current.length >= MAX_HIGHLIGHT) return current;
    const used = new Set(current.map((p) => p.slot));
    return [...current, { year, slot: [0, 1, 2].find((s) => !used.has(s))! }];
  });
  const missing = model.years.reduce((n, y) => n + y.missingDays, 0);
  const excluded = model.cells.filter((c) => c.status === "excluded").length;

  return (
    <div className="space-y-5">
      <div className="space-y-1 text-[13px] text-ink-muted">
        <p>
          Completed daily closes from <b className="font-medium text-ink">{model.start}</b> to{" "}
          <b className="font-medium text-ink">{model.end}</b>
          {session ? " (market dates; closed days have no bar)" : " (UTC days)"}.
          {" "}{equity ? "Split-adjusted prices; dividends not included." : "The listing's own prices, in its quote currency."}
        </p>
        <p className="text-[12px] text-ink-faint">
          Each year is measured from the previous year&apos;s last close. Months run from one month-end close to the next.
          {model.formingExcluded && " Today's forming bar is left out."}
          {missing > 0 && ` ${missing} day${missing === 1 ? "" : "s"} without a bar (not filled).`}
          {excluded > 0 && ` ${excluded} month${excluded === 1 ? "" : "s"} excluded where a month-end close is missing.`}
          {model.droppedBars > 0 && ` ${model.droppedBars} unusable bar${model.droppedBars === 1 ? "" : "s"} ignored.`}
          {" "}Past patterns, not a forecast.
        </p>
      </div>

      <section aria-label="Annual paths">
        <div className="mb-2 flex flex-wrap items-center gap-1.5" role="group" aria-label="Highlight years (up to three)">
          {[...model.years].reverse().map((y) => {
            const pick = picked.find((p) => p.year === y.year);
            const note = yearNote(y);
            return (
              <button key={y.year} type="button" aria-pressed={!!pick} onClick={() => toggle(y.year)}
                disabled={!pick && picked.length >= MAX_HIGHLIGHT}
                title={note ? `${y.year}: ${note}` : `${y.year}: full year ${pct(y.returnPct)}`}
                className="tvc-control flex h-7 items-center gap-1.5 rounded-md border border-border px-2 text-[12px] text-ink disabled:opacity-50">
                <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full"
                  style={{ background: pick ? SLOTS[pick.slot] : "var(--ts-ink-faint)", opacity: pick ? 1 : 0.5 }} />
                <span className="tabular">{y.year}</span>
                {note && <span className="text-ink-faint">· {y.flags.includes("current_year") ? "YTD" : "part"}</span>}
              </button>
            );
          })}
        </div>
        <PathChart years={model.years} picked={picked} />
      </section>

      <MonthTable model={model} />
    </div>
  );
}

const CP = { left: 52, right: 92, top: 10, bottom: 24 };
const MONTH_STARTS = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];

function PathChart({ years, picked }: { years: YearPath[]; picked: Array<{ year: number; slot: number }> }): ReactNode {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const height = 300;
  const shown = years.filter((y) => y.points.length > 0);
  // The scale fits the HIGHLIGHTED years (one outlier year must not flatten the rest); grey years are clipped to the plot.
  const focus = shown.filter((yr) => picked.some((p) => p.year === yr.year));
  const all = (focus.length ? focus : shown).flatMap((y) => y.points.map((p) => p.pct));
  const lo = Math.min(0, ...all), hi = Math.max(0, ...all);
  const span = hi - lo || 1;
  const yMin = lo - span * 0.05, yMax = hi + span * 0.05;
  const w = Math.max(300, width), plotW = w - CP.left - CP.right, plotH = height - CP.top - CP.bottom;
  const x = (d: number) => CP.left + (d / 365) * plotW;
  const y = (v: number) => CP.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;
  const path = (yr: YearPath) => yr.points.map((p, i) => `${i ? "L" : "M"}${x(p.x).toFixed(1)},${y(p.pct).toFixed(1)}`).join("");
  const highlighted = picked.map((p) => ({ ...p, path: shown.find((yr) => yr.year === p.year) }))
    .filter((p): p is { year: number; slot: number; path: YearPath } => !!p.path);
  // End labels, nudged apart so they never overlap.
  const labels = highlighted.map((h) => ({ ...h, last: h.path.points[h.path.points.length - 1]! }))
    .sort((a, b) => y(a.last.pct) - y(b.last.pct));
  let prev = -Infinity;
  const placed = labels.map((l) => { const ly = Math.max(y(l.last.pct), prev + 14); prev = ly; return { ...l, ly }; });
  const near = (yr: YearPath) => {
    if (hover === null) return null;
    let best: YearPath["points"][number] | null = null;
    for (const p of yr.points) if (!best || Math.abs(p.x - hover) < Math.abs(best.x - hover)) best = p;
    return best && Math.abs(best.x - hover) <= 4 ? best : null;
  };
  const tip = hover === null ? [] : highlighted.map((h) => ({ ...h, at: near(h.path) })).filter((h) => h.at);
  const ticks = niceTicks(yMin, yMax, 4);

  return (
    <div ref={ref} className="relative w-full">
      <svg width={w} height={height} role="img" className="block touch-pan-y"
        aria-label={`Annual paths, percent change from the previous year's close, by day of year. Highlighted: ${highlighted.map((h) => `${h.year} ${pct(h.path.points.at(-1)!.pct)}`).join(", ") || "none"}.`}
        onPointerMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          setHover(Math.max(0, Math.min(365, ((e.clientX - box.left - CP.left) / plotW) * 365)));
        }}
        onPointerLeave={() => setHover(null)}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={CP.left} x2={w - CP.right} y1={y(v)} y2={y(v)} stroke="var(--ts-chart-grid)" />
            <text x={CP.left - 6} y={y(v) + 3} textAnchor="end" fontSize={10} fill="var(--ts-ink-faint)">{pct(v, Math.abs(v) < 10 ? 1 : 0)}</text>
          </g>
        ))}
        <line x1={CP.left} x2={w - CP.right} y1={y(0)} y2={y(0)} stroke="var(--ts-chart-muted)" />
        {MONTH_STARTS.map((d, m) => (
          <text key={m} x={x(d + 15)} y={height - 8} textAnchor="middle" fontSize={10} fill="var(--ts-ink-faint)">
            {w < 520 ? MONTHS[m]!.slice(0, 1) : MONTHS[m]}
          </text>
        ))}
        <clipPath id="seasonality-plot"><rect x={CP.left} y={CP.top} width={plotW} height={plotH} /></clipPath>
        <g clipPath="url(#seasonality-plot)">
          {shown.filter((yr) => !picked.some((p) => p.year === yr.year)).map((yr) => (
            <path key={yr.year} d={path(yr)} fill="none" stroke="var(--ts-ink-faint)" strokeOpacity={0.35} strokeWidth={1} />
          ))}
        </g>
        {highlighted.map((h) => (
          <path key={h.year} d={path(h.path)} fill="none" stroke={SLOTS[h.slot]} strokeWidth={2} strokeLinejoin="round"
            strokeDasharray={h.path.flags.length ? "5 3" : undefined} data-year={h.year} />
        ))}
        {placed.map((l) => (
          <g key={l.year}>
            <circle cx={x(l.last.x)} cy={y(l.last.pct)} r={3} fill={SLOTS[l.slot]} />
            <text x={w - CP.right + 6} y={l.ly + 3} fontSize={11} fill="var(--ts-ink)">
              {l.year} <tspan fill="var(--ts-ink-muted)">{pct(l.last.pct)}</tspan>
            </text>
          </g>
        ))}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={CP.top} y2={CP.top + plotH} stroke="var(--ts-chart-crosshair)" strokeDasharray="3 3" />}
      </svg>
      {tip.length > 0 && (
        <div role="status" className="pointer-events-none absolute top-1 rounded border border-border bg-surface px-2 py-1 text-[11px] text-ink shadow"
          style={{ left: Math.min(Math.max(0, x(hover!) + 8), w - 150) }}>
          {tip.map((t) => (
            <div key={t.year} className="flex items-center gap-1.5">
              <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: SLOTS[t.slot] }} />
              <span className="text-ink-muted">{t.at!.date}</span> <b className="tabular font-medium">{pct(t.at!.pct, 2)}</b>
            </div>
          ))}
        </div>
      )}
      <p className="mt-1 text-[11px] text-ink-faint">Dashed: a part-year (starts late, ends early, or in progress). Grey: other years, cut at the edge of the scale, which fits the highlighted years.</p>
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
  const stat = (label: string, value: (m: Seasonality["stats"][number]) => string, title: string) => (
    <tr className="border-t border-border">
      <th scope="row" title={title} className="sticky left-0 bg-surface px-2 py-1 text-left font-medium text-ink-muted">{label}</th>
      {model.stats.map((m) => <td key={m.month} className="whitespace-nowrap px-1.5 py-1 text-right tabular text-ink">{value(m)}</td>)}
      <td />
    </tr>
  );
  return (
    <section aria-label="Monthly returns">
      <h3 className="mb-1 text-[13px] font-semibold text-ink">Monthly returns</h3>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-collapse text-[12px]">
          <thead>
            <tr className="text-ink-muted">
              <th scope="col" className="sticky left-0 bg-surface px-2 py-1 text-left font-medium">Year</th>
              {MONTHS.map((m) => <th key={m} scope="col" className="px-1.5 py-1 text-right font-medium">{m}</th>)}
              <th scope="col" className="px-1.5 py-1 text-right font-medium">Year</th>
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
                    if (!c) return <td key={m} className="px-1.5 py-1" />;
                    const label = c.status === "excluded" ? "—" : `${pct(c.returnPct)}${c.status === "partial" ? "*" : ""}`;
                    return (
                      <td key={m} style={cellStyle(c, cap)} data-status={c.status}
                        title={c.reason ?? `${MONTHS[m]} ${year}: ${pct(c.returnPct, 2)}`}
                        className={`px-1.5 py-1 text-right tabular ${c.status === "excluded" ? "text-ink-faint" : "text-ink"} ${c.status === "partial" ? "italic" : ""}`}>
                        {label}
                        {c.reason && <span className="sr-only"> ({c.reason})</span>}
                      </td>
                    );
                  })}
                  <td className="px-1.5 py-1 text-right tabular text-ink-muted"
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
            {stat("Range", (m) => m.min === null ? "—" : `${pct(m.min, 0)}…${pct(m.max, 0)}`, "Lowest and highest observed month")}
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
