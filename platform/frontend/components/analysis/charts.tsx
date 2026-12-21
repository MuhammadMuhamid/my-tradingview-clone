"use client";
/**
 * Small SVG charts for the analysis workspace (R23 §4). Drawn at the
 * container's real pixel width (no stretched text), one y-axis, recessive
 * grid, 2px lines, a crosshair + tooltip on hover/touch, and an accessible
 * name. Series colours come from `--ts-viz-*` (validated slots); text stays in
 * the text inks.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";

export function useWidth<T extends HTMLElement>(fallback = 640): [React.RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => { const w = el.getBoundingClientRect().width; if (w > 0) setWidth(Math.round(w)); };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** `935.32 B` — compact magnitude with a separating space. */
export function compact(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  const units: Array<[number, string]> = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
  const unit = units.find(([floor]) => abs >= floor);
  if (!unit) return value.toLocaleString(undefined, { maximumFractionDigits: digits });
  return `${(value / unit[0]).toLocaleString(undefined, { maximumFractionDigits: digits })} ${unit[1]}`;
}

/** Up to `count` round tick values covering [min, max]. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) return [min];
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

/**
 * R25: grouped bars per fiscal year (a company's annual figures as filed) —
 * one group per year, one bar per measure, negative values below the zero
 * line, hover/focus for the year's values. Colours: the categorical slots in
 * fixed order; text in the text inks.
 */
export function AnnualBars({ years, measures, label, format, period = (l) => `Fiscal year ${l}` }: {
  /** The tooltip's heading for one group ("Fiscal year FY26", "Quarter ending Jun 26"). */
  period?: (label: string) => string;
  /** Oldest first. */
  years: Array<{ key: string; label: string; values: Record<string, number | null> }>;
  measures: Array<{ key: string; label: string; colour: string }>;
  label: string;
  format: (v: number) => string;
}): ReactNode {
  const [ref, width] = useWidth<HTMLDivElement>(560);
  const [hover, setHover] = useState<number | null>(null);
  // The same card proportions as AnalyticsChart: taller on a laptop, compact on a phone.
  const height = width < 520 ? 220 : 280, pad = { left: 64, right: 12, top: 12, bottom: 26 };
  const all = years.flatMap((y) => measures.map((m) => y.values[m.key])).filter((v): v is number => v !== null && Number.isFinite(v));
  if (years.length === 0 || all.length === 0) return null;
  const lo = Math.min(0, ...all), hi = Math.max(0, ...all);
  const ticks = niceTicks(lo, hi, 4);
  const yMin = Math.min(lo, ticks[0] ?? lo), yMax = Math.max(hi, ticks[ticks.length - 1] ?? hi);
  const w = Math.max(280, width), plotW = w - pad.left - pad.right, plotH = height - pad.top - pad.bottom;
  const y = (v: number) => pad.top + (1 - (v - yMin) / (yMax - yMin || 1)) * plotH;
  const group = plotW / years.length, inner = Math.min(group * 0.72, measures.length * 26), bw = inner / measures.length;
  const h = hover !== null ? years[hover] : null;
  return (
    <div ref={ref} className="relative w-full" data-annual-bars="">
      <svg width={w} height={height} role="img" tabIndex={0} aria-label={`${label}, fiscal years ${years[0]!.label} to ${years[years.length - 1]!.label}`}
        onPointerMove={(e) => { const b = e.currentTarget.getBoundingClientRect(); const i = Math.floor((e.clientX - b.left - pad.left) / group); setHover(i >= 0 && i < years.length ? i : null); }}
        onPointerLeave={() => setHover(null)} onBlur={() => setHover(null)}
        onKeyDown={(e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); setHover((c) => Math.min(years.length - 1, Math.max(0, (c ?? years.length) + (e.key === "ArrowLeft" ? -1 : 1)))); } }}
        className="block rounded outline-none focus-visible:ring-1 focus-visible:ring-ring">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={pad.left} x2={w - pad.right} y1={y(v)} y2={y(v)} stroke={v === 0 ? "var(--ts-ink-faint)" : "var(--ts-chart-grid)"} strokeWidth={1} />
            <text x={pad.left - 8} y={y(v) + 3.5} textAnchor="end" fontSize={11} fill="var(--ts-ink-faint)">{format(v)}</text>
          </g>
        ))}
        {years.map((yr, i) => (
          <g key={yr.key}>
            {hover === i && <rect x={pad.left + i * group} y={pad.top} width={group} height={plotH} fill="var(--ts-ink-faint)" fillOpacity={0.08} />}
            {measures.map((m, k) => {
              const v = yr.values[m.key];
              if (v === null || v === undefined) return null;
              const x0 = pad.left + i * group + (group - inner) / 2 + k * bw;
              return <rect key={m.key} x={x0 + 1} y={Math.min(y(v), y(0))} width={Math.max(1, bw - 2)} height={Math.max(1, Math.abs(y(v) - y(0)))} rx={2} fill={m.colour} />;
            })}
            <text x={pad.left + i * group + group / 2} y={height - 8} textAnchor="middle" fontSize={11} fill="var(--ts-ink-muted)">{yr.label}</text>
          </g>
        ))}
      </svg>
      {h && hover !== null && (
        <div role="status" className="tvc-popover pointer-events-none absolute top-2 z-10 w-[220px] px-2.5 py-1.5 text-[12px] text-ink"
          style={{ left: Math.min(w - 224, Math.max(0, pad.left + hover * group + group / 2 + (hover > years.length / 2 ? -232 : 12))) }}>
          <div className="mb-1 font-medium text-ink-muted">{period(h.label)}</div>
          {measures.map((m) => (
            <div key={m.key} className="flex justify-between gap-2">
              <span className="flex items-center gap-1.5 text-ink-muted"><span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: m.colour }} />{m.label}</span>
              <b className="tabular font-medium">{h.values[m.key] === null || h.values[m.key] === undefined ? "not reported" : format(h.values[m.key]!)}</b>
            </div>
          ))}
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap gap-x-4 text-[12px] text-ink-muted">
        {measures.map((m) => <span key={m.key} className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-[3px] w-3 rounded-full" style={{ background: m.colour }} />{m.label}</span>)}
      </div>
    </div>
  );
}

/**
 * R26 visual parity: the reference's per-venue split (liquidations by exchange, 24h) — one row per venue, the
 * left side and the right side of a shared zero line (e.g. short liquidations left in the loss colour, long
 * liquidations right in the gain colour), a symmetric axis with light vertical guides, venue names on the left.
 * Values are magnitudes (≥ 0); a missing side is not drawn as zero — the row says "not reported".
 */
export function DivergingBars({ rows, left, right, label, format }: {
  rows: Array<{ key: string; label: string; left: number | null; right: number | null }>;
  left: { label: string; colour: string };
  right: { label: string; colour: string };
  label: string;
  format: (v: number) => string;
}): ReactNode {
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const [hover, setHover] = useState<number | null>(null);
  const all = rows.flatMap((r) => [r.left, r.right]).filter((v): v is number => v !== null && Number.isFinite(v));
  if (rows.length === 0 || all.length === 0) return null;
  const narrow = width < 520;
  const w = Math.max(280, width), rowH = narrow ? 44 : 60, barH = narrow ? 28 : 40;
  const pad = { left: narrow ? 84 : Math.min(200, Math.round(w * 0.16)), right: 24, top: 8, bottom: 30 };
  const plotW = w - pad.left - pad.right, height = pad.top + rows.length * rowH + pad.bottom;
  const ticks = niceTicks(0, Math.max(...all), narrow ? 2 : 3).filter((t) => t > 0);
  const max = Math.max(...all, ticks[ticks.length - 1] ?? 0) || 1;
  const mid = pad.left + plotW / 2, half = plotW / 2;
  const xOf = (v: number, side: -1 | 1) => mid + side * (v / max) * half;
  const h = hover !== null ? rows[hover] : null;
  return (
    <div ref={ref} className="relative w-full" data-diverging-bars="">
      <svg width={w} height={height} role="img" tabIndex={0}
        aria-label={`${label}: ${rows.map((r) => `${r.label} ${left.label} ${r.left === null ? "not reported" : format(r.left)}, ${right.label} ${r.right === null ? "not reported" : format(r.right)}`).join("; ")}`}
        onPointerMove={(e) => { const b = e.currentTarget.getBoundingClientRect(); const i = Math.floor((e.clientY - b.top - pad.top) / rowH); setHover(i >= 0 && i < rows.length ? i : null); }}
        onPointerLeave={() => setHover(null)} onBlur={() => setHover(null)}
        onKeyDown={(e) => { if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); setHover((c) => Math.min(rows.length - 1, Math.max(0, (c ?? -1) + (e.key === "ArrowUp" ? -1 : 1)))); } }}
        className="block rounded outline-none focus-visible:ring-1 focus-visible:ring-ring">
        {[0, ...ticks].flatMap((t) => (t === 0 ? [[t, 1]] : [[t, -1], [t, 1]]) as Array<[number, -1 | 1]>).map(([t, side]) => {
          const x = xOf(t, side);
          return (
            <g key={`${t}${side}`}>
              <line x1={x} x2={x} y1={pad.top} y2={pad.top + rows.length * rowH} stroke={t === 0 ? "var(--ts-ink-faint)" : "var(--ts-chart-grid)"} strokeWidth={1} />
              <text x={x} y={height - 8} textAnchor="middle" fontSize={12} fill="var(--ts-ink)" className="tabular">{t === 0 ? "0" : format(t)}</text>
            </g>);
        })}
        {rows.map((r, i) => {
          const cy = pad.top + i * rowH + rowH / 2;
          return (
            <g key={r.key}>
              {hover === i && <rect x={0} y={cy - rowH / 2} width={w} height={rowH} fill="var(--ts-ink-faint)" fillOpacity={0.08} />}
              <text x={0} y={cy + 4} fontSize={narrow ? 12 : 14} fill="var(--ts-ink-muted)">{r.label}</text>
              {r.left !== null && <rect x={xOf(r.left, -1)} y={cy - barH / 2} width={Math.max(1, mid - xOf(r.left, -1))} height={barH} fill={left.colour} />}
              {r.right !== null && <rect x={mid} y={cy - barH / 2} width={Math.max(1, xOf(r.right, 1) - mid)} height={barH} fill={right.colour} />}
              {(r.left === null || r.right === null) && <text x={mid + 6} y={cy + 4} fontSize={11} fill="var(--ts-ink-faint)">not reported</text>}
            </g>);
        })}
      </svg>
      {h && hover !== null && (
        <div role="status" className="tvc-popover pointer-events-none absolute z-10 w-[220px] px-2.5 py-1.5 text-[12px] text-ink"
          style={{ left: Math.min(w - 224, mid + 12), top: pad.top + hover * rowH }}>
          <div className="mb-1 font-medium text-ink-muted">{h.label}</div>
          {([[right, h.right], [left, h.left]] as const).map(([side, v]) => (
            <div key={side.label} className="flex justify-between gap-2">
              <span className="flex items-center gap-1.5 text-ink-muted"><span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ background: side.colour }} />{side.label}</span>
              <b className="tabular font-medium">{v === null ? "not reported" : format(v)}</b>
            </div>
          ))}
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-center gap-x-3 text-[12px] text-ink-muted" style={{ paddingLeft: pad.left }}>
        {[right, left].map((s) => <span key={s.label} className="inline-flex h-6 items-center gap-1.5 px-1"><span aria-hidden="true" className="inline-block h-[7px] w-[7px] rounded-full" style={{ background: s.colour }} />{s.label}</span>)}
      </div>
    </div>
  );
}
