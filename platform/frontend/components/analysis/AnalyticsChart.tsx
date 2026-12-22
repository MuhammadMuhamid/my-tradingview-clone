"use client";
/**
 * R25: the analysis workspace's one analytical chart — every Financials,
 * Network, Ownership and Derivatives history is drawn by it.
 *
 *  - Title, one-line description, and the exact definition behind an ⓘ.
 *  - Time ranges (1M · 3M · 6M · 1Y · 5Y · All — only those the data spans)
 *    and, where the measure is positive and spans decades, Linear/Log.
 *  - The metric on the left axis; the asset's PRICE, when shown for context,
 *    on its own right axis, always in the price colour, and labelled as such
 *    (the reference's metric-vs-price reading; the legend names both).
 *  - Hover / touch / ←→ keys: a crosshair and every visible series' value on
 *    that day; the latest value is tagged at its axis.
 *  - Legend entries toggle their series (identity is never colour alone).
 *  - Daily values with gaps: a missing day is a gap, never zero. Thousands
 *    of days are drawn as a per-pixel min/max envelope, so spikes survive.
 *  - A table view (the last 30 values of every series) for screen readers
 *    and for anyone who wants the numbers.
 *
 * Colours: categorical `--ts-viz-*` slots in a FIXED order (validated with
 * the dataviz validator for both themes, incl. slots 4–5 here until the
 * theme lane promotes them to tokens), price always slot 2, up/down meaning
 * uses the gain/loss tokens. Text stays in the text inks.
 */
import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { DailySeries, Panel, RangeKey } from "@/lib/analysis/types";
import { InfoTip } from "@/components/ui";
import { compact, niceTicks, useWidth } from "@/components/analysis/charts";

const DAY = 86_400_000;
const RANGE_DAYS: Record<Exclude<RangeKey, "All">, number> = { "1M": 31, "3M": 92, "6M": 183, "1Y": 366, "5Y": 1827 };

/** Series colours in fixed order; slots 4–5 validated (dark #000 / light #fff surfaces). */
const SLOT = [
  "var(--ts-viz-1)", "var(--ts-viz-3)",
  "var(--ts-viz-4, light-dark(#8a5ae0, #a477f2))", "var(--ts-viz-5, light-dark(#b08000, #c99400))",
];
const PRICE = "var(--ts-viz-2)";
/** Known entities keep their colour whichever others are present (colour follows the entity). */
const FIXED_SLOT: Record<string, number> = {
  oi_okx: 0, funding_okx: 0, oi_gate: 1, funding_gate: 1, oi_kraken: 2, funding_kraken: 2, funding_hyperliquid: 3, oi_htx: 3,
};

export function seriesColour(s: DailySeries, index: number): string {
  // A funding panel never carries a price line, so its fifth venue may wear slot 2.
  if (s.key === "funding_deribit") return PRICE;
  /*
   * R26 visual parity: liquidations as the reference draws them — LONG liquidations up in the gain colour, SHORT
   * liquidations down in the loss colour (the series' own tone); the legend names each side.
   */
  if (s.tone === "up") return "var(--ts-positive)";
  // A loss measure (drawdown) and a downward magnitude wear the loss token.
  if (s.tone === "down" || s.tone === "loss") return "var(--ts-negative)";
  if (s.role === "price") return PRICE;
  return SLOT[FIXED_SLOT[s.key] ?? index % SLOT.length]!;
}

// ── formatting ───────────────────────────────────────────────────────────────

const SI: Array<[number, string]> = [[1e21, "Z"], [1e18, "E"], [1e15, "P"], [1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"]];

/** A value in its unit; `precise` for the tooltip, short for axes. */
export function formatValue(v: number | null | undefined, unit: string, precise = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const sign = v < 0 ? "−" : "";
  const a = Math.abs(v);
  switch (unit) {
    case "USD":
      if (a >= 1e5 || (!precise && a >= 1e4)) return `${sign}$${compact(a, precise ? 2 : 1)}`;
      return `${sign}$${a.toLocaleString("en-US", precise && a >= 1
        ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
        : { maximumFractionDigits: a >= 100 ? 0 : a >= 1 ? 2 : 4 })}`;
    case "%": return `${sign}${a.toFixed(precise || a < 10 ? 2 : 1)}%`;
    // A funding rate per 8 hours: thousandths of a percent matter (the reference's "−0.0005%").
    case "%/8h": return `${sign}${a.toFixed(4)}%`;
    case "ratio": return `${sign}${a.toFixed(a >= 100 ? 0 : a >= 10 ? 1 : 2)}`;
    case "count": return `${sign}${precise && a < 1e7 ? Math.round(a).toLocaleString("en-US") : compact(a, precise ? 2 : 1)}`;
    case "TH/s": {
      const h = a * 1e12;
      const [div, p] = SI.find(([d]) => h >= d) ?? [1, ""];
      return `${sign}${(h / div).toLocaleString("en-US", { maximumFractionDigits: precise ? 2 : 1 })} ${p}H/s`;
    }
    case "difficulty": return `${sign}${compact(a, precise ? 3 : 1)}`;
    case "USD/PH/s/day": return `${sign}$${a.toLocaleString("en-US", { maximumFractionDigits: a >= 100 ? 0 : 2 })}${precise ? " per PH/s/day" : ""}`;
    default: return `${sign}${compact(a, precise ? 2 : 1)} ${unit}`;
  }
}

/**
 * A latest-value tag: three significant figures for compact magnitudes ("$4.02 B", "57.2 M"), as the reference tags
 * read — "$4 B" next to "$46.4 K" read as a rounding error. Other units keep their axis format.
 */
export function tagValue(v: number, unit: string): string {
  const a = Math.abs(v), sign = v < 0 ? "−" : "";
  const units: Array<[number, string]> = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
  const u = units.find(([floor]) => a >= floor);
  if ((unit === "USD" || unit === "count") && u && a >= 1e4) {
    const n = Number((a / u[0]).toPrecision(3)).toLocaleString("en-US", { maximumFractionDigits: 2 });
    return `${sign}${unit === "USD" ? "$" : ""}${n} ${u[1]}`;
  }
  return formatValue(v, unit);
}

const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const dayLabel = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCDate()} ${MONTH[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

/** Calendar ticks for a time span: years, quarters, months or weeks. */
export function timeTicks(t0: number, t1: number, maxTicks: number): Array<{ t: number; label: string; major: boolean }> {
  const spanDays = (t1 - t0) / DAY;
  const out: Array<{ t: number; label: string; major: boolean }> = [];
  if (spanDays > 365 * 2.5) {
    const y0 = new Date(t0).getUTCFullYear() + 1, y1 = new Date(t1).getUTCFullYear();
    const step = Math.max(1, Math.ceil((y1 - y0 + 1) / maxTicks));
    for (let y = y0; y <= y1; y += step) out.push({ t: Date.UTC(y, 0, 1), label: String(y), major: true });
    return out;
  }
  if (spanDays > 45) {
    const months = spanDays > 300 ? 3 : spanDays > 150 ? 2 : 1;
    const step = Math.max(months, Math.ceil(spanDays / 30.4 / maxTicks));
    const d = new Date(t0);
    let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
    // Align to the step (quarters start Jan/Apr/Jul/Oct), so labels read as a calendar.
    while (m % step !== 0) m += 1;
    while (m > 11) { m -= 12; y += 1; }
    for (; Date.UTC(y, m, 1) <= t1; m += step) {
      while (m > 11) { m -= 12; y += 1; }
      const t = Date.UTC(y, m, 1);
      if (t > t1) break;
      out.push({ t, label: m === 0 ? String(y) : MONTH[m]!, major: m === 0 });
    }
    return out;
  }
  const step = Math.max(1, Math.ceil(spanDays / maxTicks));
  for (let t = Math.ceil(t0 / DAY) * DAY; t <= t1; t += step * DAY) {
    const d = new Date(t);
    out.push({ t, label: d.getUTCDate() === 1 ? MONTH[d.getUTCMonth()]! : `${d.getUTCDate()} ${MONTH[d.getUTCMonth()]}`, major: false });
  }
  return out;
}

/** Log-axis ticks: 1·2·5 × powers of ten inside [lo, hi], thinned to `count`. */
export function logTicks(lo: number, hi: number, count = 5): number[] {
  if (!(lo > 0) || !(hi > lo)) return [];
  const out: number[] = [];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) {
    for (const m of [1, 2, 5]) { const v = m * 10 ** e; if (v >= lo && v <= hi) out.push(v); }
  }
  if (out.length <= count) return out;
  const decades = out.filter((v) => Math.abs(Math.log10(v) - Math.round(Math.log10(v))) < 1e-9);
  if (decades.length >= 2 && decades.length <= count) return decades;
  // Thinning keeps the TOP of the axis (counted from the last tick down): thinning from the bottom dropped the
  // highest decades of a wide price history ($0.05 → $50 K ended its ticks at $1,000).
  const thin = <T,>(list: T[], k: number): T[] => list.filter((_, i) => (list.length - 1 - i) % k === 0);
  if (decades.length > count) return thin(decades, Math.ceil(decades.length / count));
  return thin(out, Math.ceil(out.length / count));
}

/** Which ranges the data supports (a range longer than the history is just "All"). */
export function availableRanges(spanDays: number): RangeKey[] {
  const out: RangeKey[] = [];
  // The reference's presets: 1M · 6M · 1Y · 5Y · All. A short history (under ~10 months) keeps 3M, so it still has a middle step.
  const keys = spanDays < 300 ? (["1M", "3M", "6M", "1Y", "5Y"] as const) : (["1M", "6M", "1Y", "5Y"] as const);
  for (const k of keys) if (RANGE_DAYS[k] < spanDays * 0.9) out.push(k);
  out.push("All");
  return out;
}

// ── geometry ─────────────────────────────────────────────────────────────────

interface Visible { s: DailySeries; colour: string; from: number; to: number }

const valueAt = (s: DailySeries, t: number): number | null => {
  const i = Math.round((t - s.t0) / DAY);
  return i >= 0 && i < s.values.length ? s.values[i] ?? null : null;
};

function extent(list: Visible[], log: boolean): [number, number] | null {
  let lo = Infinity, hi = -Infinity;
  for (const v of list) for (let i = v.from; i <= v.to; i++) {
    const x = v.s.values[i];
    if (x === null || x === undefined || (log && x <= 0)) continue;
    if (x < lo) lo = x; if (x > hi) hi = x;
  }
  return Number.isFinite(lo) ? [lo, hi] : null;
}

function scaleFor(ext: [number, number], log: boolean, bars: boolean, refs: number[]) {
  let [lo, hi] = ext;
  for (const r of refs) { if (!log || r > 0) { lo = Math.min(lo, r); hi = Math.max(hi, r); } }
  if (log) {
    const a = Math.log10(lo), b = Math.log10(hi), pad = (b - a || 1) * 0.06;
    return { lo: 10 ** (a - pad), hi: 10 ** (b + pad), log: true, ticks: logTicks(10 ** (a - pad), 10 ** (b + pad)) };
  }
  if (bars) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  const span = hi - lo || Math.abs(hi) || 1;
  const pad = span * 0.06;
  const l = bars && lo === 0 ? 0 : lo - pad, h = bars && hi === 0 ? 0 : hi + pad;
  return { lo: l, hi: h, log: false, ticks: niceTicks(l, h, 5) };
}

const PAD = { top: 12, bottom: 30 };

const UNIT_NAME: Record<string, string> = { USD: "USD", "%": "%", "%/8h": "% per 8 hours", ratio: "ratio", count: "count", "TH/s": "H/s" };
/** "Drawdown from high, %" / "Price, USD · log" — what an axis measures, for a two-axis chart's captions. */
function axisCaption(list: Array<{ s: DailySeries }>, unit: string, log: boolean): string {
  const names = list.map((v) => v.s.label).join(" · ");
  return `${names}, ${UNIT_NAME[unit] ?? unit}${log ? " · log scale" : ""}`;
}

/**
 * The one chart heading of the analysis views (AnalyticsChart and the filings bar charts), in the reference's
 * type: a card's 16px semibold title over its 16px description; a full-width chart's 20px title over an 18px
 * description. The exact definition and the sources are behind the ⓘ — off the chart.
 */
export function ChartHeading({ title, description, definition, sourceNote, size = "card" }: {
  title: string; description: string; definition?: ReactNode; sourceNote?: ReactNode; size?: "card" | "section";
}): ReactNode {
  const section = size === "section";
  return (
    <div className="min-w-[240px] flex-1" data-chart-heading="">
      <h3 className={`flex items-center gap-1.5 font-semibold text-ink-muted ${section ? "text-[20px] leading-7" : "text-[16px] leading-6"}`}>
        {title}
        <InfoTip label={title}>
          {description && <span className="block">{description}</span>}
          {definition && <span className="mt-1 block">{definition}</span>}
          {sourceNote && <span className="mt-1 block">{sourceNote}</span>}
        </InfoTip>
      </h3>
      {/* A sub-chart under a section heading (the reference's "Historical trend") has no description line of its own. */}
      {description && <p className={`text-ink-muted ${section ? "mt-1 text-[18px] leading-[26px]" : "mt-0.5 text-[16px] leading-6"}`} data-panel-description="">{description}</p>}
    </div>
  );
}

// ── component ────────────────────────────────────────────────────────────────

export function AnalyticsChart({ panel, height: wideHeight, toolbar, switcher, sourceNote, size = "card", title, description }: {
  panel: Panel;
  /** R26: the reference's sub-chart wording ("Historical trend") in place of the panel's own title / description ("" hides the line). */
  title?: string;
  description?: string;
  /** Plot height on a laptop/desktop (card 270, full width 300); a phone-width card draws at most 240px. */
  height?: number;
  /** Extra controls beside the heading. */
  toolbar?: ReactNode;
  /** A panel group's measure pills (Puell multiple · Daily revenue · Hashprice), under the description. */
  switcher?: ReactNode;
  /** Sources and through-date, shown in the title's ⓘ. */
  sourceNote?: ReactNode;
  /** "section": a full-width chart with the larger heading. */
  size?: "card" | "section";
}): ReactNode {
  const [ref, width] = useWidth<HTMLDivElement>(720);
  const base = wideHeight ?? (size === "section" ? 330 : 310);
  const height = width < 520 ? Math.min(base, 240) : base;
  const ranges = useMemo(() => {
    // The panel spans its MEASURE's history; a context price line is clipped to it, never widens it.
    const span = panel.series.some((s) => s.role !== "price") ? panel.series.filter((s) => s.role !== "price") : panel.series;
    const starts = span.map((s) => s.t0), ends = span.map((s) => s.t0 + (s.values.length - 1) * DAY);
    return { t0: Math.min(...starts), t1: Math.max(...ends) };
  }, [panel]);
  const spanDays = (ranges.t1 - ranges.t0) / DAY + 1;
  const offered = availableRanges(spanDays).filter((r) => r === "All" || !panel.ranges || panel.ranges.includes(r));
  const [range, setRange] = useState<RangeKey>(offered.includes(panel.defaultRange) ? panel.defaultRange
    : panel.defaultRange === "3M" && offered.includes("6M") ? "6M" : "All");
  const [log, setLog] = useState(panel.logAllowed && panel.scale === "log");
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [hover, setHover] = useState<number | null>(null);
  const tableId = useId();
  const svgRef = useRef<SVGSVGElement>(null);

  const w = Math.max(280, width);
  const tEnd = ranges.t1;
  const tStart = range === "All" ? ranges.t0 : Math.max(ranges.t0, tEnd - (RANGE_DAYS[range] - 1) * DAY);

  const visible: Visible[] = panel.series.map((s, i) => {
    const from = Math.max(0, Math.ceil((tStart - s.t0) / DAY)), to = Math.min(s.values.length - 1, Math.floor((tEnd - s.t0) / DAY));
    return { s, colour: seriesColour(s, panel.series.filter((x) => x.role !== "price").indexOf(s) >= 0
      ? panel.series.filter((x) => x.role !== "price").indexOf(s) : i), from, to };
  }).filter((v) => v.to >= v.from && !hidden.has(v.s.key));

  const left = visible.filter((v) => v.s.axis === "left"), right = visible.filter((v) => v.s.axis === "right");
  /*
   * R26: a stacked panel (open interest by venue) draws its left-axis areas as bands, each on the ones before it, on
   * the days EVERY visible layer has a value (a missing layer-day leaves the day out — it is never stacked as zero).
   * `bands` maps a series to its bottom/top per day from tStart; tooltips keep each layer's own value.
   */
  const bands = useMemo(() => {
    if (!panel.stacked) return null;
    const layers = left.filter((v) => v.s.kind === "area");
    if (layers.length === 0) return null;
    const days = Math.round((tEnd - tStart) / DAY) + 1;
    const out = new Map<string, { bottom: Array<number | null>; top: Array<number | null> }>();
    for (const v of layers) out.set(v.s.key, { bottom: new Array(days).fill(null), top: new Array(days).fill(null) });
    for (let d = 0; d < days; d++) {
      const t = tStart + d * DAY;
      const vals = layers.map((v) => valueAt(v.s, t));
      if (vals.some((x) => x === null)) continue;
      let acc = 0;
      layers.forEach((v, k) => { const b = out.get(v.s.key)!; b.bottom[d] = acc; acc += vals[k]!; b.top[d] = acc; });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel, tStart, tEnd, left.map((v) => v.s.key).join("|")]);
  const leftUnit = panel.series.find((s) => s.axis === "left")?.unit ?? "";
  const rightUnit = panel.series.find((s) => s.axis === "right")?.unit ?? "";
  // Log applies to the metric axis when offered; the price axis is log whenever the price spans > 10×.
  const stackTop = bands ? Math.max(0, ...[...bands.values()].flatMap((b) => b.top.filter((x): x is number => x !== null))) : null;
  const leftExt: [number, number] | null = bands ? (stackTop! > 0 ? [0, stackTop!] : null) : extent(left, log);
  const rightExtLin = extent(right, false);
  const rightLog = !!rightExtLin && rightExtLin[0] > 0 && rightExtLin[1] / rightExtLin[0] > 10;
  const rightExt = rightLog ? extent(right, true) : rightExtLin;
  const refsL = (panel.refLines ?? []).filter((r) => r.axis === "left").map((r) => r.value);
  const yL = leftExt ? scaleFor(leftExt, log, left.some((v) => v.s.kind === "bar"), refsL) : null;
  const yR = rightExt ? scaleFor(rightExt, rightLog, false, []) : null;

  // Axis gutters sized to their widest tick label or latest-value tag (≈6.2px per glyph at 10.5–11px).
  // ≈6.9px per glyph: the axis labels are 12px (an estimate at 6.2 clipped "0.0100%" at the plot's left edge).
  const textW = (t: string) => t.length * 6.9 + 10;
  const layer = (v: Visible) => v.s.kind === "bar" ? 0 : v.s.role === "price" ? 1 : 2;
  const lastText = (list: Visible[]) => list.map((v) => { for (let i = v.to; i >= v.from; i--) { const val = v.s.values[i]; if (val !== null && val !== undefined) return tagValue(val, v.s.unit); } return ""; });
  const gutter = (ticks: number[] | undefined, unit: string, list: Visible[]) =>
    Math.ceil(Math.max(0, ...(ticks ?? []).map((t) => textW(formatValue(t, unit)) + 2), ...lastText(list).map((t) => textW(t) + 4)));
  const padL = Math.max(48, gutter(yL?.ticks, leftUnit, left));
  const padR = yR ? Math.max(48, gutter(yR.ticks, rightUnit, right)) : 16;
  const plotW = w - padL - padR, plotH = height - PAD.top - PAD.bottom;
  const x = (t: number) => padL + ((t - tStart) / Math.max(DAY, tEnd - tStart)) * plotW;
  const yOf = (sc: NonNullable<typeof yL>) => (v: number) => {
    const f = sc.log ? (Math.log10(v) - Math.log10(sc.lo)) / (Math.log10(sc.hi) - Math.log10(sc.lo)) : (v - sc.lo) / (sc.hi - sc.lo || 1);
    return PAD.top + (1 - f) * plotH;
  };

  /** A line/area path drawn as a per-pixel min/max envelope when days outnumber pixels. */
  const pathFor = (v: Visible, y: (n: number) => number, logScale: boolean, base: number): { line: string; area: string | null } => {
    const n = v.to - v.from + 1;
    const pts: Array<[number, number] | null> = [];
    const usable = (val: number | null | undefined): val is number => val !== null && val !== undefined && (!logScale || val > 0);
    if (n > plotW * 1.5) {
      const cols = Math.ceil(plotW);
      let lastCol = -1, lo = Infinity, hi = -Infinity, sawGap = false;
      const flush = (col: number) => {
        if (lastCol < 0) return;
        if (lo === Infinity) { pts.push(null); return; }
        const cx = padL + lastCol + 0.5;
        if (sawGap) pts.push(null);
        pts.push([cx, y(hi)]); if (lo !== hi) pts.push([cx, y(lo)]);
        void col;
      };
      for (let i = v.from; i <= v.to; i++) {
        const t = v.s.t0 + i * DAY;
        const col = Math.min(cols - 1, Math.floor(x(t) - padL));
        if (col !== lastCol) { flush(col); lastCol = col; lo = Infinity; hi = -Infinity; sawGap = false; }
        const val = v.s.values[i];
        if (usable(val)) { if (val < lo) lo = val; if (val > hi) hi = val; } else sawGap = lo === Infinity ? sawGap : true;
      }
      flush(cols);
    } else {
      for (let i = v.from; i <= v.to; i++) {
        const val = v.s.values[i];
        pts.push(usable(val) ? [x(v.s.t0 + i * DAY), y(val)] : null);
      }
    }
    let line = "", start = true;
    const runs: Array<Array<[number, number]>> = [];
    let run: Array<[number, number]> = [];
    for (const p of pts) {
      if (!p) { start = true; if (run.length) runs.push(run); run = []; continue; }
      line += `${start ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`;
      start = false; run.push(p);
    }
    if (run.length) runs.push(run);
    const area = v.s.kind === "area" ? runs.filter((r) => r.length > 1).map((r) =>
      `M${r[0]![0].toFixed(1)},${base}` + r.map((p) => `L${p[0].toFixed(1)},${p[1].toFixed(1)}`).join("") + `L${r[r.length - 1]![0].toFixed(1)},${base}Z`).join("") : null;
    return { line, area };
  };

  const pick = (clientX: number) => {
    const box = svgRef.current?.getBoundingClientRect();
    if (!box) return;
    const t = tStart + ((clientX - box.left - padL) / plotW) * (tEnd - tStart);
    setHover(Math.min(tEnd, Math.max(tStart, Math.round(t / DAY) * DAY)));
  };
  const onKey = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 30 : 1;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const cur = hover ?? tEnd;
      setHover(Math.min(tEnd, Math.max(tStart, cur + (e.key === "ArrowLeft" ? -step : step) * DAY)));
    } else if (e.key === "Escape" && hover !== null) {
      // The first Escape clears the readout and is consumed (the page's Escape → chart skips a handled key);
      // a second Escape, with nothing to clear, closes the view as everywhere else.
      e.preventDefault();
      setHover(null);
    }
  };

  const ticksX = timeTicks(tStart, tEnd, Math.max(3, Math.floor(plotW / 90)));
  const lastOf = (v: Visible): { t: number; value: number } | null => {
    for (let i = v.to; i >= v.from; i--) { const val = v.s.values[i]; if (val !== null && val !== undefined) return { t: v.s.t0 + i * DAY, value: val }; }
    return null;
  };
  /*
   * Latest-value tags: only for a series that is current with the panel (its last value no more than 2 days
   * before the panel's last day — a lagging series is named "to <date>" in the legend instead of being tagged
   * as latest); pushed apart vertically so they never overlap; a tick label under a tag is not drawn.
   */
  const tagsFor = (list: Visible[], sc: typeof yL) => {
    if (!sc) return [];
    const tags = list.flatMap((v) => {
      const l = lastOf(v);
      if (!l || (sc.log && l.value <= 0) || tEnd - l.t > 2 * DAY) return [];
      return [{ v, value: l.value, y: Math.min(PAD.top + plotH, Math.max(PAD.top, yOf(sc)(l.value))) }];
    }).sort((a, b) => a.y - b.y);
    for (let i = 1; i < tags.length; i++) tags[i]!.y = Math.max(tags[i]!.y, tags[i - 1]!.y + 17);
    const over = tags.length ? tags[tags.length - 1]!.y - (PAD.top + plotH + 6) : 0;
    if (over > 0) for (const t of tags) t.y -= over;
    return tags;
  };
  // A stacked layer's own value is not its height on the axis, so stacked layers carry no latest-value tag.
  const tagsL = bands ? [] : tagsFor(left, yL), tagsR = tagsFor(right, yR);
  const clear = (y: number, tags: Array<{ y: number }>) => tags.every((t) => Math.abs(t.y - y) > 11);
  /** A series' end when it stops > 2 days before the panel's last day (legend says "to <date>"). */
  const lagging = (s: DailySeries): string | null => {
    for (let i = s.values.length - 1; i >= 0; i--) {
      if (s.values[i] !== null) { const t = s.t0 + i * DAY; return ranges.t1 - t > 2 * DAY ? new Date(t).toISOString().slice(0, 10) : null; }
    }
    return null;
  };
  /** Shown value: a "down" series (short liquidations) is drawn below zero but its amount is a magnitude. */
  const shown = (s: DailySeries, v: number) => s.tone === "down" ? Math.abs(v) : v;
  const hoverRows = hover === null ? [] : visible.map((v) => ({ v, value: valueAt(v.s, hover) }));
  const tipW = Math.min(280, w - 8);
  const tipLeft = hover === null ? 0 : x(hover) > w / 2 ? Math.max(4, x(hover) - tipW - 12) : Math.min(w - tipW - 4, x(hover) + 12);
  const barW = (n: number) => Math.max(1, plotW / n - (plotW / n > 4 ? 1.5 : 0));
  const firstLastLabel = `${dayLabel(tStart)} to ${dayLabel(tEnd)}`;

  return (
    <figure className="min-w-0" data-analytics-chart={panel.key}>
      <figcaption className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <ChartHeading title={title ?? panel.title} description={description ?? panel.description}
          definition={description === "" ? <>{panel.description} {panel.definition}</> : panel.definition} sourceNote={sourceNote} size={size} />
        {toolbar}
      </figcaption>
      {switcher && <div className="mt-4">{switcher}</div>}
      {/* Two value axes: the legend names both series; each axis is described for assistive tech (no captions over the plot). */}
      {left.length > 0 && right.length > 0 && (
        <p className="sr-only" data-axis-captions="">
          <span data-axis-caption="left">Left axis: {axisCaption(left, leftUnit, !!yL?.log)}.</span>{" "}
          <span data-axis-caption="right">Right axis: {axisCaption(right, rightUnit, rightLog)}.</span>
        </p>
      )}
      <div className="h-5" aria-hidden="true" />
      <div ref={ref} className="relative w-full">
        <svg ref={svgRef} width={w} height={height} role="img" tabIndex={0}
          aria-label={`${panel.title}, ${firstLastLabel}. ${visible.map((v) => { const l = lastOf(v); return `${v.s.label} latest ${formatValue(l?.value, v.s.unit, true)}`; }).join("; ")}. Use left and right arrow keys to read daily values.`}
          aria-describedby={tableId}
          onPointerMove={(e) => pick(e.clientX)} onPointerDown={(e) => pick(e.clientX)} onPointerLeave={() => setHover(null)}
          onKeyDown={onKey} onBlur={() => setHover(null)}
          className="block touch-pan-y rounded outline-none focus-visible:ring-1 focus-visible:ring-ring">
          {/* grid + left axis */}
          {yL && yL.ticks.map((v) => { const y = yOf(yL)(v); return (
            <g key={`l${v}`}>
              {/* The reference draws no grid: the zero line alone, where the axis crosses zero (a ratio's 1.0 is a ref line). */}
              {v === 0 && yL.lo < 0 && <line x1={padL} x2={padL + plotW} y1={y} y2={y} stroke="var(--ts-chart-grid)" strokeWidth={1} />}
              {clear(y, tagsL) && <text x={padL - 8} y={y + 4} textAnchor="end" fontSize={12} fill="var(--ts-ink)" className="tabular">{formatValue(v, leftUnit)}</text>}
            </g>); })}
          {yR && yR.ticks.filter((v) => clear(yOf(yR)(v), tagsR)).map((v) => (
            <text key={`r${v}`} x={padL + plotW + 8} y={yOf(yR)(v) + 4} fontSize={12} fill="var(--ts-ink)" className="tabular">{formatValue(v, rightUnit)}</text>
          ))}
          {ticksX.map((tk) => (
            <text key={tk.t} x={x(tk.t)} y={height - 6} textAnchor="middle" fontSize={12}
              fill={tk.major ? "var(--ts-ink)" : "var(--ts-ink-muted)"} fontWeight={tk.major ? 600 : 400}>{tk.label}</text>
          ))}
          {/* reference lines */}
          {yL && (panel.refLines ?? []).filter((r) => r.axis === "left" && (!yL.log || r.value > 0)).map((r) => {
            const y = yOf(yL)(r.value);
            return y >= PAD.top && y <= PAD.top + plotH ? (
              <g key={`ref${r.value}`}>
                <line x1={padL} x2={padL + plotW} y1={y} y2={y} stroke="var(--ts-ink-faint)" strokeOpacity={0.7} strokeWidth={1} />
                {r.label && <text x={padL + 6} y={y - 4} fontSize={10.5} fill="var(--ts-ink-muted)">{r.label}</text>}
              </g>) : null;
          })}
          {/* series: bars at the back (the reference draws the price line OVER a bar history), then price, then metric lines */}
          {[...visible].sort((a, b) => layer(a) - layer(b)).map((v) => {
            const sc = v.s.axis === "left" ? yL : yR;
            if (!sc) return null;
            const y = yOf(sc);
            const band = bands?.get(v.s.key);
            if (band) {
              // Runs of days with a value: the band's top forward, its bottom back; the top edge as a line.
              const step = Math.max(1, Math.ceil(band.top.length / Math.max(1, plotW)));
              const idx = band.top.map((_, d) => d).filter((d) => d % step === 0 || d === band.top.length - 1);
              let fill = "", edge = "", run: number[] = [];
              const flush = () => {
                if (run.length > 1) {
                  const px = (d: number) => x(tStart + d * DAY).toFixed(1);
                  edge += run.map((d, k) => `${k ? "L" : "M"}${px(d)},${y(band.top[d]!).toFixed(1)}`).join("");
                  fill += run.map((d, k) => `${k ? "L" : "M"}${px(d)},${y(band.top[d]!).toFixed(1)}`).join("")
                    + [...run].reverse().map((d) => `L${px(d)},${y(band.bottom[d]!).toFixed(1)}`).join("") + "Z";
                }
                run = [];
              };
              for (const d of idx) { if (band.top[d] === null) flush(); else run.push(d); }
              flush();
              return (
                <g key={v.s.key}>
                  <path d={fill} fill={v.colour} fillOpacity={0.32} stroke="none" />
                  <path d={edge} fill="none" stroke={v.colour} strokeWidth={1.5} strokeLinejoin="round" />
                </g>);
            }
            if (v.s.kind === "bar" && !sc.log) {
              const n = v.to - v.from + 1;
              const zero = y(Math.max(sc.lo, Math.min(sc.hi, 0)));
              if (n > plotW) {
                // Envelope (more days than pixels): per pixel column, the largest bar each way. Between plotW/2 and
                // plotW days, 1px columns left irregular gaps (striped bars at 1280); thin adjoining bars are drawn instead.
                const cols = new Map<number, [number, number]>();
                for (let i = v.from; i <= v.to; i++) {
                  const val = v.s.values[i]; if (val === null || val === undefined) continue;
                  const c = Math.floor(x(v.s.t0 + i * DAY));
                  const cur = cols.get(c) ?? [0, 0];
                  cols.set(c, [Math.min(cur[0], val), Math.max(cur[1], val)]);
                }
                return <path key={v.s.key} d={[...cols].map(([c, [lo, hi]]) => `M${c + 0.5},${y(lo).toFixed(1)}L${c + 0.5},${y(hi).toFixed(1)}`).join("")}
                  stroke={v.colour} strokeWidth={1} />;
              }
              const bw = barW(n);
              return (
                <g key={v.s.key} fill={v.colour}>
                  {v.s.values.slice(v.from, v.to + 1).map((val, k) => {
                    if (val === null || val === undefined) return null;
                    const cx = x(v.s.t0 + (v.from + k) * DAY), top = Math.min(y(val), zero), h = Math.max(1, Math.abs(y(val) - zero));
                    return <rect key={k} x={cx - bw / 2} y={top} width={bw} height={h} rx={bw > 6 ? 1.5 : 0} />;
                  })}
                </g>);
            }
            // An area fills toward zero when zero is on the axis (a drawdown hangs from 0), else toward the bottom.
            const { line, area } = pathFor(v, y, sc.log, !sc.log && sc.lo <= 0 && sc.hi >= 0 ? y(0) : PAD.top + plotH);
            return (
              <g key={v.s.key}>
                {/* Plain lines, as the reference draws them; a loss measure (drawdown) keeps its shaded depth. */}
                {area && (v.s.tone === "loss" || v.s.tone === "down") && <path d={area} fill={v.colour} fillOpacity={0.16} stroke="none" />}
                <path d={line} fill="none" stroke={v.colour} strokeWidth={v.s.role === "price" ? 1.25 : 1.75}
                  strokeOpacity={v.s.role === "price" ? 0.85 : 1} strokeLinejoin="round" />
              </g>);
          })}
          {/* latest-value tags */}
          {[...tagsL, ...tagsR].map(({ v, value, y }) => {
            const text = tagValue(shown(v.s, value), v.s.unit);
            const tw = text.length * 6.2 + 10;
            const tx = v.s.axis === "left" ? padL - tw - 2 : padL + plotW + 2;
            return (
              <g key={`tag${v.s.key}`} aria-hidden="true">
                <rect x={tx} y={y - 8} width={tw} height={16} rx={3} fill={v.colour} />
                <text x={tx + tw / 2} y={y + 3.5} textAnchor="middle" fontSize={10.5} fontWeight={600} fill="var(--ts-plot)" className="tabular">{text}</text>
              </g>);
          })}
          {hover !== null && (
            <g pointerEvents="none">
              <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + plotH} stroke="var(--ts-chart-crosshair)" strokeDasharray="3 3" />
              {hoverRows.map(({ v, value }) => {
                const sc = v.s.axis === "left" ? yL : yR;
                if (!sc || value === null || (sc.log && value <= 0) || v.s.kind === "bar" || bands?.has(v.s.key)) return null;
                return <circle key={v.s.key} cx={x(hover)} cy={yOf(sc)(value)} r={3.5} fill={v.colour} stroke="var(--ts-plot)" strokeWidth={2} />;
              })}
            </g>
          )}
        </svg>
        {hover !== null && (
          <div role="status" aria-live="polite" data-chart-tooltip=""
            className="tvc-popover pointer-events-none absolute top-2 z-10 w-[min(280px,92vw)] px-2.5 py-1.5 text-[12px] text-ink"
            style={{ left: tipLeft }}>
            <div className="mb-1 font-medium text-ink-muted">{dayLabel(hover)}</div>
            {hoverRows.map(({ v, value }) => (
              <div key={v.s.key} className="flex items-baseline justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-ink-muted">
                  <span aria-hidden="true" className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: v.colour }} />
                  <span className="min-w-0 break-words">{v.s.label}</span>
                </span>
                <b className="tabular shrink-0 font-medium">{value === null ? "no value" : formatValue(shown(v.s, value), v.s.unit, true)}</b>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-x-3 gap-y-1" role="group" aria-label={`${panel.title} series`}>
        {panel.series.map((s, i) => {
          const off = hidden.has(s.key);
          const nonPrice = panel.series.filter((x) => x.role !== "price");
          const colour = seriesColour(s, nonPrice.indexOf(s) >= 0 ? nonPrice.indexOf(s) : i);
          return (
            <button key={s.key} type="button" aria-pressed={!off} data-legend={s.key}
              onClick={() => setHidden((h) => { const n = new Set(h); if (n.has(s.key)) n.delete(s.key); else n.add(s.key); return n; })}
              title={`${off ? "Show" : "Hide"} ${s.label}${s.axis === "right" && panel.series.some((x) => x.axis === "left") ? " (right axis)" : ""}`}
              className={`inline-flex h-6 items-center gap-1.5 rounded px-1 text-[12px] hover:text-ink focus-visible:outline focus-visible:outline-1 focus-visible:outline-ring ${off ? "text-ink-faint line-through" : "text-ink-muted"}`}>
              <span aria-hidden="true" className="inline-block h-[7px] w-[7px] rounded-full" style={{ background: off ? "var(--ts-ink-faint)" : colour }} />
              {s.label}{s.axis === "right" && panel.series.some((x) => x.axis === "left") ? <span className="sr-only"> (right axis)</span> : null}
              {lagging(s) && <span className="text-warn"> · to {lagging(s)}</span>}
            </button>
          );
        })}
      </div>
      {/* The reference's range row: plain words under the chart, the current one on a filled chip; Log at its end. */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-2" data-chart-ranges="">
        <span role="group" aria-label={`${panel.title} time range`} className="flex flex-wrap items-center gap-1">
          {offered.map((r) => (
            <button key={r} type="button" aria-pressed={r === range} title={r === "All" ? "Full history" : `Last ${r}`}
              onClick={() => { if (r !== range) { setRange(r); setHover(null); } }} className="ts-analysis-range">{r}</button>
          ))}
        </span>
        {panel.logAllowed && (
          <button type="button" aria-pressed={log} onClick={() => setLog(!log)} title="Logarithmic scale for the measure's axis"
            aria-label={`${panel.title}: logarithmic scale`} className="ts-analysis-range">Log</button>
        )}
      </div>
      {/* Visually hidden table view (screen readers); in its own scroll container like every table. */}
      <div className="sr-only overflow-x-auto"><table id={tableId} className="min-w-[320px]">
        <caption>{panel.title}: last 30 days of each series</caption>
        <thead><tr><th scope="col">Day</th>{panel.series.map((s) => <th key={s.key} scope="col">{s.label}</th>)}</tr></thead>
        <tbody>
          {Array.from({ length: Math.min(30, spanDays) }, (_, k) => ranges.t1 - k * DAY).map((t) => (
            <tr key={t}><th scope="row">{dayLabel(t)}</th>{panel.series.map((s) => <td key={s.key}>{formatValue(valueAt(s, t), s.unit, true)}</td>)}</tr>
          ))}
        </tbody>
      </table></div>
    </figure>
  );
}
